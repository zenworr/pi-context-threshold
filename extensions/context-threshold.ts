import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
	getAgentDir,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";

export const HARD_THRESHOLD_TOKENS = 250_000;
export const IDLE_THRESHOLD_TOKENS = 150_000;
export const IDLE_DELAY_MS = 4 * 60 * 1_000;

type TimerHandle = ReturnType<typeof setTimeout>;

export interface TimerApi {
	setTimeout(callback: () => void, delayMs: number): TimerHandle;
	clearTimeout(handle: TimerHandle): void;
}

export interface ThresholdOptions {
	timers?: TimerApi;
	logError?: (error: Error, reason: string) => void;
}

const systemTimers: TimerApi = {
	setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
	clearTimeout: (handle) => clearTimeout(handle),
};

function contextTokens(ctx: ExtensionContext): number {
	return ctx.getContextUsage()?.tokens ?? 0;
}

function hasEditorDraft(ctx: ExtensionContext): boolean {
	return ctx.mode === "tui" && ctx.ui.getEditorText().trim().length > 0;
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
	const logError = options.logError ?? writeErrorLog;

	let idleTimer: TimerHandle | undefined;
	let compacting = false;
	let sessionGeneration = 0;

	const clearIdleTimer = () => {
		if (idleTimer === undefined) return;
		timers.clearTimeout(idleTimer);
		idleTimer = undefined;
	};

	const scheduleIdleCompaction = (ctx: ExtensionContext) => {
		clearIdleTimer();
		if (compacting || contextTokens(ctx) < IDLE_THRESHOLD_TOKENS) return;

		const generation = sessionGeneration;
		idleTimer = timers.setTimeout(() => {
			idleTimer = undefined;
			if (generation !== sessionGeneration || compacting) return;

			if (!ctx.isIdle() || ctx.hasPendingMessages() || hasEditorDraft(ctx)) {
				scheduleIdleCompaction(ctx);
				return;
			}

			if (contextTokens(ctx) >= IDLE_THRESHOLD_TOKENS) {
				triggerCompaction(ctx, "idle");
			}
		}, IDLE_DELAY_MS);
		idleTimer.unref?.();
	};

	const triggerCompaction = (ctx: ExtensionContext, reason: string) => {
		if (compacting) return;
		compacting = true;
		clearIdleTimer();

		ctx.compact({
			onComplete: () => {
				compacting = false;
			},
			onError: (error) => {
				compacting = false;
				logError(error, reason);
				scheduleIdleCompaction(ctx);
			},
		});
	};

	const scheduleStartupCheck = (ctx: ExtensionContext) => {
		clearIdleTimer();
		const generation = sessionGeneration;
		idleTimer = timers.setTimeout(() => {
			idleTimer = undefined;
			if (generation !== sessionGeneration || compacting || !ctx.isIdle()) return;

			if (contextTokens(ctx) >= HARD_THRESHOLD_TOKENS) {
				triggerCompaction(ctx, "hard-threshold");
				return;
			}
			scheduleIdleCompaction(ctx);
		}, 0);
		idleTimer.unref?.();
	};

	pi.on("session_start", (_event, ctx) => {
		sessionGeneration += 1;
		compacting = false;
		scheduleStartupCheck(ctx);
	});

	pi.on("agent_start", () => {
		clearIdleTimer();
	});

	pi.on("agent_settled", (_event, ctx) => {
		clearIdleTimer();
		if (contextTokens(ctx) >= HARD_THRESHOLD_TOKENS) {
			triggerCompaction(ctx, "hard-threshold");
			return;
		}
		scheduleIdleCompaction(ctx);
	});

	pi.on("session_shutdown", () => {
		sessionGeneration += 1;
		compacting = false;
		clearIdleTimer();
	});
}

export default function contextThreshold(pi: ExtensionAPI): void {
	installContextThreshold(pi);
}
