import assert from "node:assert/strict";
import test from "node:test";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	HARD_THRESHOLD_TOKENS,
	IDLE_DELAY_MS,
	IDLE_THRESHOLD_TOKENS,
	installContextThreshold,
	type TimerApi,
} from "../extensions/context-threshold.ts";

type Handler = (event: unknown, ctx: ExtensionContext) => void;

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

function createHarness(initialTokens = 0) {
	const handlers = new Map<string, Handler>();
	const timers = new FakeTimers();
	const errors: Array<{ error: Error; reason: string }> = [];
	let tokens = initialTokens;
	let idle = true;
	let pendingMessages = false;
	let editorText = "";
	let compactCalls = 0;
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
		getContextUsage: () => ({ tokens }),
		isIdle: () => idle,
		hasPendingMessages: () => pendingMessages,
		compact: (options: typeof compactOptions) => {
			compactCalls += 1;
			compactOptions = options;
		},
	} as unknown as ExtensionContext;

	installContextThreshold(pi, {
		timers,
		logError: (error, reason) => errors.push({ error, reason }),
	});

	const emit = (name: string) => {
		const handler = handlers.get(name);
		assert.ok(handler, `Missing ${name} handler`);
		handler({}, ctx);
	};

	return {
		ctx,
		timers,
		errors,
		emit,
		setTokens: (value: number) => {
			tokens = value;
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
		get compactOptions() {
			return compactOptions;
		},
	};
}

test("uses fixed thresholds for every model", () => {
	assert.equal(HARD_THRESHOLD_TOKENS, 250_000);
	assert.equal(IDLE_THRESHOLD_TOKENS, 150_000);
	assert.equal(IDLE_DELAY_MS, 240_000);
});

test("compacts after an agent settles above the hard threshold", () => {
	const harness = createHarness(HARD_THRESHOLD_TOKENS);
	harness.emit("agent_settled");
	assert.equal(harness.compactCalls, 1);
	assert.equal(harness.timers.pending.size, 0);
});

test("compacts after four idle minutes above the idle threshold", () => {
	const harness = createHarness(IDLE_THRESHOLD_TOKENS);
	harness.emit("agent_settled");
	assert.equal(harness.compactCalls, 0);
	harness.timers.run(IDLE_DELAY_MS);
	assert.equal(harness.compactCalls, 1);
});

test("does not schedule idle compaction below the idle threshold", () => {
	const harness = createHarness(IDLE_THRESHOLD_TOKENS - 1);
	harness.emit("agent_settled");
	assert.equal(harness.timers.pending.size, 0);
	assert.equal(harness.compactCalls, 0);
});

test("restarts the idle window while the editor contains a draft", () => {
	const harness = createHarness(IDLE_THRESHOLD_TOKENS);
	harness.setEditorText("unfinished prompt");
	harness.emit("agent_settled");
	harness.timers.run(IDLE_DELAY_MS);
	assert.equal(harness.compactCalls, 0);
	assert.equal(harness.timers.pending.size, 1);

	harness.setEditorText("");
	harness.timers.run(IDLE_DELAY_MS);
	assert.equal(harness.compactCalls, 1);
});

test("restarts the idle window while Pi is active or has pending messages", () => {
	const harness = createHarness(IDLE_THRESHOLD_TOKENS);
	harness.setIdle(false);
	harness.emit("agent_settled");
	harness.timers.run(IDLE_DELAY_MS);
	assert.equal(harness.compactCalls, 0);

	harness.setIdle(true);
	harness.setPendingMessages(true);
	harness.timers.run(IDLE_DELAY_MS);
	assert.equal(harness.compactCalls, 0);

	harness.setPendingMessages(false);
	harness.timers.run(IDLE_DELAY_MS);
	assert.equal(harness.compactCalls, 1);
});

test("agent activity and shutdown cancel pending timers", () => {
	const harness = createHarness(IDLE_THRESHOLD_TOKENS);
	harness.emit("agent_settled");
	assert.equal(harness.timers.pending.size, 1);
	harness.emit("agent_start");
	assert.equal(harness.timers.pending.size, 0);

	harness.emit("agent_settled");
	harness.emit("session_shutdown");
	assert.equal(harness.timers.pending.size, 0);
});

test("checks resumed sessions after startup", () => {
	const harness = createHarness(HARD_THRESHOLD_TOKENS);
	harness.emit("session_start");
	harness.timers.run(0);
	assert.equal(harness.compactCalls, 1);
});

test("logs failures and retries after a new idle window", () => {
	const harness = createHarness(HARD_THRESHOLD_TOKENS);
	harness.emit("agent_settled");
	const error = new Error("failed");
	harness.compactOptions?.onError?.(error);
	assert.deepEqual(harness.errors, [{ error, reason: "hard-threshold" }]);
	assert.equal(harness.timers.pending.size, 1);
});
