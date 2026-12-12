import assert from "node:assert/strict";
import test from "node:test";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	calculateThresholds,
	EMERGENCY_THRESHOLD_MINIMUM_TOKENS,
	IDLE_DELAY_MS,
	IDLE_RECHECK_DELAY_MS,
	IDLE_THRESHOLD_MINIMUM_TOKENS,
	installContextThreshold,
	NORMAL_THRESHOLD_MINIMUM_TOKENS,
	type TimerApi,
} from "../extensions/context-threshold.ts";

type Handler = (event: any, ctx: ExtensionContext) => unknown;

class FakeTimers implements TimerApi {
	private nextId = 1;
	readonly pending = new Map<number, { callback: () => void; delayMs: number }>();

	setTimeout(callback: () => void, delayMs: number): ReturnType<typeof setTimeout> {
		const id = this.nextId++;
		this.pending.set(id, { callback, delayMs });
		return {
			id,
			unref() {},
		} as unknown as ReturnType<typeof setTimeout>;
	}

	clearTimeout(handle: ReturnType<typeof setTimeout>): void {
		const id = (handle as unknown as { id: number }).id;
		this.pending.delete(id);
	}

	run(delayMs: number): void {
		const entry = [...this.pending.entries()].find(([, value]) => value.delayMs === delayMs);
		assert.ok(entry, `No pending timer with delay ${delayMs}`);
		this.pending.delete(entry[0]);
		entry[1].callback();
	}
}

function createHarness(initialTokens: number | null = 0, initialContextWindow = 1_000_000) {
	const handlers = new Map<string, Handler>();
	const timers = new FakeTimers();
	const errors: Array<{ error: Error; reason: string }> = [];
	let tokens = initialTokens;
	let contextWindow = initialContextWindow;
	let currentTime = 1_000_000;
	let branchEntries: any[] = [];
	let idle = true;
	let pendingMessages = false;
	let editorText = "";
	let compactCalls = 0;
	let abortCalls = 0;
	let compactOptions:
		| {
				onComplete?: () => void;
				onError?: (error: Error) => void;
		  }
		| undefined;

	const pi = {
		on(name: string, handler: Handler) {
			handlers.set(name, handler);
		},
	} as unknown as ExtensionAPI;

	const ctx = {
		mode: "tui",
		ui: {
			getEditorText: () => editorText,
		},
		getContextUsage: () => ({
			tokens,
			contextWindow,
			percent: tokens === null ? null : (tokens / contextWindow) * 100,
		}),
		sessionManager: {
			getBranch: () => branchEntries,
		},
		isIdle: () => idle,
		hasPendingMessages: () => pendingMessages,
		abort: () => {
			abortCalls += 1;
		},
		compact: (options: typeof compactOptions) => {
			compactCalls += 1;
			compactOptions = options;
		},
	} as unknown as ExtensionContext;

	installContextThreshold(pi, {
		timers,
		now: () => currentTime,
		logError: (error, reason) => errors.push({ error, reason }),
	});

	const emit = (name: string, event: any = {}) => {
		const handler = handlers.get(name);
		assert.ok(handler, `Missing ${name} handler`);
		return handler(event, ctx);
	};

	return {
		timers,
		errors,
		emit,
		setTokens: (value: number | null) => {
			tokens = value;
		},
		setContextWindow: (value: number) => {
			contextWindow = value;
		},
		setNow: (value: number) => {
			currentTime = value;
		},
		advanceTime: (milliseconds: number) => {
			currentTime += milliseconds;
		},
		setBranchEntries: (entries: any[]) => {
			branchEntries = entries;
		},
		setIdle: (value: boolean) => {
			idle = value;
		},
		setPendingMessages: (value: boolean) => {
			pendingMessages = value;
		},
		setEditorText: (value: string) => {
			editorText = value;
		},
		get compactCalls() {
			return compactCalls;
		},
		get abortCalls() {
			return abortCalls;
		},
		get compactOptions() {
			return compactOptions;
		},
	};
}

const assistantMessageEnd = (totalTokens: number, stopReason = "toolUse") => ({
	message: { role: "assistant", stopReason, usage: { totalTokens, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
});
const toolResultMessageEnd = (toolCallId = "tool-1") => ({
	message: { role: "toolResult", toolCallId },
});
const toolResult = (text: string, toolCallId = "tool-1") => ({
	toolCallId,
	toolName: "read",
	input: {},
	content: [{ type: "text", text }],
	details: undefined,
	usage: undefined,
	isError: false,
});

test("calculates percentage thresholds with minimums", () => {
	assert.deepEqual(calculateThresholds(1_000_000), {
		idle: 150_000,
		normal: 250_000,
		emergency: 900_000,
	});
	assert.deepEqual(calculateThresholds(272_000), {
		idle: IDLE_THRESHOLD_MINIMUM_TOKENS,
		normal: NORMAL_THRESHOLD_MINIMUM_TOKENS,
		emergency: EMERGENCY_THRESHOLD_MINIMUM_TOKENS,
	});
	assert.deepEqual(calculateThresholds(2_000_000), {
		idle: 300_000,
		normal: 500_000,
		emergency: 1_800_000,
	});
	for (const contextWindow of [0, 100_000, 272_000, 1_000_000, 2_000_000]) {
		const thresholds = calculateThresholds(contextWindow);
		assert.ok(thresholds.idle <= thresholds.normal);
		assert.ok(thresholds.normal <= thresholds.emergency);
	}
	assert.equal(IDLE_DELAY_MS, 240_000);
	assert.equal(IDLE_RECHECK_DELAY_MS, 15_000);
});

test("uses the active model context window", () => {
	const harness = createHarness(249_999, 1_000_000);
	harness.emit("agent_settled");
	assert.equal(harness.compactCalls, 0);

	harness.setContextWindow(272_000);
	harness.emit("agent_settled");
	assert.equal(harness.compactCalls, 1);
});

test("compacts after an agent settles above the normal threshold", () => {
	const harness = createHarness(250_000);
	harness.emit("agent_settled");
	assert.equal(harness.compactCalls, 1);
	assert.equal(harness.timers.pending.size, 0);
});

test("compacts after four idle minutes above the idle threshold", () => {
	const harness = createHarness(150_000);
	harness.emit("agent_settled");
	assert.equal(harness.compactCalls, 0);
	harness.timers.run(IDLE_DELAY_MS);
	assert.equal(harness.compactCalls, 1);
});

test("does not schedule idle compaction below the idle threshold", () => {
	const harness = createHarness(149_999);
	harness.emit("agent_settled");
	assert.equal(harness.timers.pending.size, 0);
	assert.equal(harness.compactCalls, 0);
});

test("treats unknown post-compaction usage as below every threshold", () => {
	const harness = createHarness(null);
	harness.emit("agent_settled");
	assert.equal(harness.timers.pending.size, 0);
	assert.equal(harness.compactCalls, 0);
});

test("measures idle time from the latest provider request", () => {
	const harness = createHarness(150_000);
	harness.emit("before_provider_request");
	harness.advanceTime(180_000);
	harness.emit("agent_settled");

	harness.timers.run(60_000);
	assert.equal(harness.compactCalls, 1);
});

test("compacts immediately when the provider cache window has elapsed", () => {
	const harness = createHarness(150_000);
	harness.emit("before_provider_request");
	harness.advanceTime(300_000);
	harness.emit("agent_settled");

	harness.timers.run(0);
	assert.equal(harness.compactCalls, 1);
});

test("uses the latest provider request when multiple requests occur", () => {
	const harness = createHarness(150_000);
	harness.emit("before_provider_request");
	harness.advanceTime(120_000);
	harness.emit("before_provider_request");
	harness.advanceTime(60_000);
	harness.emit("agent_settled");

	harness.timers.run(180_000);
	assert.equal(harness.compactCalls, 1);
});

test("keeps the idle timer armed after a non-agent provider request", () => {
	const harness = createHarness(150_000);
	harness.emit("agent_settled");
	harness.advanceTime(60_000);
	harness.emit("before_provider_request");

	assert.equal(harness.timers.pending.size, 1);
	harness.timers.run(IDLE_DELAY_MS);
	assert.equal(harness.compactCalls, 1);
});

test("restores the provider timestamp from the latest assistant message", () => {
	const harness = createHarness(150_000);
	harness.setNow(1_300_000);
	harness.setBranchEntries([
		{
			type: "message",
			message: { role: "assistant", timestamp: 1_000_000 },
		},
	]);
	harness.emit("session_start");
	harness.timers.run(0);
	harness.timers.run(0);
	assert.equal(harness.compactCalls, 1);
});

test("restarts the idle window while the editor contains a draft", () => {
	const harness = createHarness(150_000);
	harness.setEditorText("unfinished prompt");
	harness.emit("agent_settled");
	harness.advanceTime(IDLE_DELAY_MS);
	harness.timers.run(IDLE_DELAY_MS);
	assert.equal(harness.compactCalls, 0);
	assert.equal(harness.timers.pending.size, 1);

	harness.setEditorText("");
	harness.timers.run(IDLE_RECHECK_DELAY_MS);
	assert.equal(harness.compactCalls, 1);
});

test("restarts the idle window while Pi is active or has pending messages", () => {
	const harness = createHarness(150_000);
	harness.setIdle(false);
	harness.emit("agent_settled");
	harness.advanceTime(IDLE_DELAY_MS);
	harness.timers.run(IDLE_DELAY_MS);
	assert.equal(harness.compactCalls, 0);

	harness.setIdle(true);
	harness.setPendingMessages(true);
	harness.timers.run(IDLE_RECHECK_DELAY_MS);
	assert.equal(harness.compactCalls, 0);

	harness.setPendingMessages(false);
	harness.timers.run(IDLE_RECHECK_DELAY_MS);
	assert.equal(harness.compactCalls, 1);
});

test("aborts after an assistant response reaches the emergency threshold", () => {
	const harness = createHarness(900_000);
	harness.emit("agent_start");
	harness.emit("message_end", assistantMessageEnd(900_000));
	assert.equal(harness.abortCalls, 1);
	assert.equal(harness.compactCalls, 0);

	const blocked = harness.emit("tool_call", {});
	assert.deepEqual(blocked, {
		block: true,
		reason: "Context emergency compaction is pending",
		terminate: true,
	});

	harness.emit("agent_settled");
	assert.equal(harness.compactCalls, 1);
});

test("uses the current assistant response before either parallel tool runs", () => {
	for (const [prior, actual, block] of [[249_473, 250_500, true], [250_173, 220_000, false]] as const) {
		const harness = createHarness(prior, 272_000);
		harness.emit("agent_start");
		// Pi 1.10 emits message_end before persisting this response.
		harness.emit("message_end", assistantMessageEnd(actual));
		harness.setTokens(actual);
		for (const toolCallId of ["a", "b"]) {
			assert.equal(Boolean(harness.emit("tool_call", { toolCallId })), block);
		}
		assert.equal(harness.abortCalls, block ? 1 : 0);
	}
});

test("preflights persisted context when the response has no usable usage", () => {
	for (const response of [assistantMessageEnd(0), assistantMessageEnd(250_500, "aborted"), assistantMessageEnd(250_500, "error")]) {
		const harness = createHarness(249_473, 272_000);
		harness.emit("agent_start");
		harness.emit("message_end", response);
		assert.equal(harness.abortCalls, 0);
		harness.setTokens(250_500);
		assert.ok(harness.emit("tool_call"));
		assert.equal(harness.abortCalls, 1);
	}
});

test("counts only outer results, including unfinished parallel siblings", () => {
	const harness = createHarness(249_000, 272_000);
	harness.emit("agent_start");
	harness.emit("tool_result", { ...toolResult("x".repeat(8_000), "a/1"), parentToolCallId: "a" });
	assert.equal(harness.abortCalls, 0);
	harness.emit("tool_result", { ...toolResult("x".repeat(2_400), "a"), toolName: "codemode" });
	assert.equal(harness.abortCalls, 0);
	harness.emit("tool_result", toolResult("y".repeat(2_400), "b"));
	assert.equal(harness.abortCalls, 1);
});

test("aborts between sequential tool results", () => {
	const harness = createHarness(900_000);
	harness.emit("agent_start");
	harness.emit("message_end", toolResultMessageEnd());
	assert.equal(harness.abortCalls, 1);

	harness.emit("agent_settled");
	assert.equal(harness.compactCalls, 1);
});

test("includes unfinished parallel tool results in the emergency estimate", () => {
	const harness = createHarness(899_900);
	harness.emit("agent_start");
	harness.emit("tool_result", toolResult("x".repeat(4_000)));
	assert.equal(harness.abortCalls, 1);

	harness.emit("tool_result", toolResult("y".repeat(4_000), "tool-2"));
	assert.equal(harness.abortCalls, 1);
});

test("does not abort below the emergency threshold", () => {
	const harness = createHarness(899_999);
	harness.emit("agent_start");
	harness.emit("message_end", assistantMessageEnd(899_999));
	assert.equal(harness.abortCalls, 0);
	assert.equal(harness.emit("tool_call", {}), undefined);
});

test("agent activity and shutdown cancel pending timers", () => {
	const harness = createHarness(150_000);
	harness.emit("agent_settled");
	assert.equal(harness.timers.pending.size, 1);
	harness.emit("agent_start");
	assert.equal(harness.timers.pending.size, 0);

	harness.emit("agent_settled");
	harness.emit("session_shutdown");
	assert.equal(harness.timers.pending.size, 0);
});

test("checks resumed sessions after startup", () => {
	const harness = createHarness(250_000);
	harness.emit("session_start");
	harness.timers.run(0);
	assert.equal(harness.compactCalls, 1);
});

test("backs off once after a compaction failure", () => {
	const harness = createHarness(250_000);
	harness.emit("before_provider_request");
	harness.advanceTime(300_000);
	harness.emit("agent_settled");
	const firstError = new Error("failed once");
	harness.compactOptions?.onError?.(firstError);
	assert.deepEqual(harness.errors, [{ error: firstError, reason: "normal-threshold" }]);
	assert.equal(harness.timers.pending.size, 1);

	harness.timers.run(IDLE_RECHECK_DELAY_MS);
	assert.equal(harness.compactCalls, 2);
	const secondError = new Error("failed twice");
	harness.compactOptions?.onError?.(secondError);
	assert.equal(harness.errors.length, 2);
	assert.equal(harness.timers.pending.size, 0);
});
