import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
	calculateContextTokens,
	estimateTokens,
	getAgentDir,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";

export const IDLE_THRESHOLD_RATIO = 0.15;
export const NORMAL_THRESHOLD_RATIO = 0.25;
export const EMERGENCY_THRESHOLD_RATIO = 0.9;
export const IDLE_THRESHOLD_MINIMUM_TOKENS = 150_000;
export const NORMAL_THRESHOLD_MINIMUM_TOKENS = 200_000;
export const EMERGENCY_THRESHOLD_MINIMUM_TOKENS = 250_000;
export const IDLE_DELAY_MS = 4 * 60 * 1_000;
export const IDLE_RECHECK_DELAY_MS = 15_000;

export interface ContextThresholds {
	idle: number;
	normal: number;
	emergency: number;
}

export function calculateThresholds(contextWindow: number): ContextThresholds {
	const window = Math.max(0, contextWindow);
	return {
		idle: Math.max(IDLE_THRESHOLD_MINIMUM_TOKENS, Math.ceil(window * IDLE_THRESHOLD_RATIO)),
		normal: Math.max(NORMAL_THRESHOLD_MINIMUM_TOKENS, Math.ceil(window * NORMAL_THRESHOLD_RATIO)),
		emergency: Math.max(EMERGENCY_THRESHOLD_MINIMUM_TOKENS, Math.ceil(window * EMERGENCY_THRESHOLD_RATIO)),
	};
}

type TimerHandle = ReturnType<typeof setTimeout>;

export interface TimerApi {
	setTimeout(callback: () => void, delayMs: number): TimerHandle;
	clearTimeout(handle: TimerHandle): void;
}

export interface ThresholdOptions {
	timers?: TimerApi;
	now?: () => number;
	logError?: (error: Error, reason: string) => void;
}

const systemTimers: TimerApi = {
	setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
	clearTimeout: (handle) => clearTimeout(handle),
};

function contextState(ctx: ExtensionContext): { tokens: number; thresholds: ContextThresholds } {
	const usage = ctx.getContextUsage();
	return {
		tokens: usage?.tokens ?? 0,
		thresholds: calculateThresholds(usage?.contextWindow ?? 0),
	};
}

function hasEditorDraft(ctx: ExtensionContext): boolean {
	return ctx.mode === "tui" && ctx.ui.getEditorText().trim().length > 0;
}

function latestAssistantTimestamp(ctx: ExtensionContext): number | undefined {
	const entries = ctx.sessionManager.getBranch();
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index];
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		const timestamp = entry.message.timestamp;
		if (Number.isFinite(timestamp)) return timestamp;
	}
	return undefined;
}

function writeErrorLog(error: Error, reason: string): void {
	try {
		const logDirectory = join(getAgentDir(), "logs");
		mkdirSync(logDirectory, { recursive: true });
		appendFileSync(
			join(logDirectory, "pi-context-threshold.log"),
			`${new Date().toISOString()} [${reason}] ${error.stack ?? error.message}\n`,
			{ encoding: "utf8", mode: 0o600 },
		);
	} catch {
		// A logging failure must not affect the Pi session.
	}
}

export function installContextThreshold(
	pi: ExtensionAPI,
	options: ThresholdOptions = {},
): void {
	const timers = options.timers ?? systemTimers;
	const now = options.now ?? Date.now;
	const logError = options.logError ?? writeErrorLog;

	let idleTimer: TimerHandle | undefined;
	let compacting = false;
	let emergencyPending = false;
	let compactionFailures = 0;
	let sessionGeneration = 0;
	let lastProviderRequestAt: number | undefined;
	const pendingToolResultTokens = new Map<string, number>();

	const clearIdleTimer = () => {
		if (idleTimer === undefined) return;
		timers.clearTimeout(idleTimer);
		idleTimer = undefined;
	};

	const pendingToolTokens = () => {
		let tokens = 0;
		for (const estimate of pendingToolResultTokens.values()) tokens += estimate;
		return tokens;
	};

	const requestEmergencyAbort = (ctx: ExtensionContext, responseTokens?: number) => {
		if (compacting || emergencyPending) return false;
		const state = contextState(ctx);
		if ((responseTokens ?? state.tokens) + pendingToolTokens() < state.thresholds.emergency) return false;

		emergencyPending = true;
		clearIdleTimer();
		ctx.abort();
		return true;
	};

	const scheduleIdleCompaction = (ctx: ExtensionContext, minimumDelayMs = 0) => {
		clearIdleTimer();
		const state = contextState(ctx);
		if (compacting || emergencyPending || state.tokens < state.thresholds.idle) return;

		lastProviderRequestAt ??= now();
		const remainingCacheWindow = Math.max(0, lastProviderRequestAt + IDLE_DELAY_MS - now());
		const delay = Math.max(minimumDelayMs, remainingCacheWindow);
		const generation = sessionGeneration;
		idleTimer = timers.setTimeout(() => {
			idleTimer = undefined;
			if (generation !== sessionGeneration || compacting || emergencyPending) return;

			if (!ctx.isIdle() || ctx.hasPendingMessages() || hasEditorDraft(ctx)) {
				scheduleIdleCompaction(ctx, IDLE_RECHECK_DELAY_MS);
				return;
			}

			const current = contextState(ctx);
			if (current.tokens >= current.thresholds.idle) {
				triggerCompaction(ctx, "idle-threshold");
			}
		}, delay);
		idleTimer.unref?.();
	};

	const triggerCompaction = (ctx: ExtensionContext, reason: string) => {
		if (compacting) return;
		compacting = true;
		emergencyPending = false;
		pendingToolResultTokens.clear();
		clearIdleTimer();

		ctx.compact({
			onComplete: () => {
				compacting = false;
				compactionFailures = 0;
			},
			onError: (error) => {
				compacting = false;
				compactionFailures += 1;
				logError(error, reason);
				if (compactionFailures === 1) {
					scheduleIdleCompaction(ctx, IDLE_RECHECK_DELAY_MS);
				}
			},
		});
	};

	const compactAtCurrentThreshold = (ctx: ExtensionContext) => {
		const state = contextState(ctx);
		if (emergencyPending || state.tokens >= state.thresholds.emergency) {
			triggerCompaction(ctx, "emergency-threshold");
			return true;
		}
		if (state.tokens >= state.thresholds.normal) {
			triggerCompaction(ctx, "normal-threshold");
			return true;
		}
		return false;
	};

	const scheduleStartupCheck = (ctx: ExtensionContext) => {
		clearIdleTimer();
		const generation = sessionGeneration;
		idleTimer = timers.setTimeout(() => {
			idleTimer = undefined;
			if (generation !== sessionGeneration || compacting || !ctx.isIdle()) return;
			if (!compactAtCurrentThreshold(ctx)) scheduleIdleCompaction(ctx);
		}, 0);
		idleTimer.unref?.();
	};

	pi.on("session_start", (_event, ctx) => {
		sessionGeneration += 1;
		compacting = false;
		emergencyPending = false;
		compactionFailures = 0;
		pendingToolResultTokens.clear();
		lastProviderRequestAt = latestAssistantTimestamp(ctx);
		scheduleStartupCheck(ctx);
	});

	pi.on("before_provider_request", (_event, ctx) => {
		lastProviderRequestAt = now();
		scheduleIdleCompaction(ctx);
	});

	pi.on("agent_start", () => {
		clearIdleTimer();
		emergencyPending = false;
		compactionFailures = 0;
		pendingToolResultTokens.clear();
	});

	pi.on("message_end", (event, ctx) => {
		if (event.message.role === "toolResult") {
			pendingToolResultTokens.delete(event.message.toolCallId);
			requestEmergencyAbort(ctx);
		} else if (event.message.role === "assistant") {
			// Pi 1.10 persists the response after message_end. Its previous usage can be high or low.
			const { stopReason, usage } = event.message;
			if (!usage || stopReason === "aborted" || stopReason === "error") return;
			const tokens = calculateContextTokens(usage);
			if (Number.isFinite(tokens) && tokens > 0) requestEmergencyAbort(ctx, tokens);
		}
	});

	pi.on("tool_result", (event, ctx) => {
		// Nested results (e.g. Code Mode) go to their caller, not the transcript.
		if ("parentToolCallId" in event && event.parentToolCallId !== undefined) return;
		const estimate = estimateTokens({
			role: "toolResult",
			toolCallId: event.toolCallId,
			toolName: event.toolName,
			content: event.content,
			details: undefined,
			usage: event.usage,
			isError: event.isError,
			timestamp: now(),
		});
		pendingToolResultTokens.set(event.toolCallId, estimate);
		requestEmergencyAbort(ctx);
	});

	pi.on("tool_call", (_event, ctx) => {
		// Now the finalized assistant message is persisted, even if usage was missing.
		requestEmergencyAbort(ctx);
		if (!emergencyPending) return;
		return {
			block: true,
			reason: "Context emergency compaction is pending",
			terminate: true,
		};
	});

	pi.on("turn_end", (_event, ctx) => {
		pendingToolResultTokens.clear();
		requestEmergencyAbort(ctx);
	});

	pi.on("agent_settled", (_event, ctx) => {
		clearIdleTimer();
		pendingToolResultTokens.clear();
		if (!compactAtCurrentThreshold(ctx)) scheduleIdleCompaction(ctx);
	});

	pi.on("session_shutdown", () => {
		sessionGeneration += 1;
		compacting = false;
		emergencyPending = false;
		compactionFailures = 0;
		lastProviderRequestAt = undefined;
		pendingToolResultTokens.clear();
		clearIdleTimer();
	});
}

export default function contextThreshold(pi: ExtensionAPI): void {
	installContextThreshold(pi);
}
