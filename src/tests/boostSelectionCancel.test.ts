/**
 * Arc D regression: the boost-selection candidate call must actually stop
 * server-side generation when its batch times out / aborts.
 *
 * Aborting an AbortSignal does NOT verifiably stop generation (the SDK 2.1.0
 * signal docs are truncated: "An abort signal that"), so an abandoned
 * engine.respond() promise keeps running and runPredictExclusive keeps holding
 * the per-handle mutex — the next selection batch queues behind a call nobody
 * is waiting for. settleOnAbort bridges the signal to the prediction's
 * documented cancel() (stop reason `userStopped`), settling the respond
 * promise so the mutex releases promptly.
 */
import { describe, expect, it } from "vitest";
import { settleOnAbort } from "../compaction";
import { runPredictExclusive } from "../predictLock";

interface CandidateReply {
	content: string;
	nonReasoningContent: string;
}

/**
 * Fake prediction: a promise-like that only settles when cancel() is called
 * (simulating `userStopped` stopping server-side generation). Without cancel
 * it stays pending forever — exactly the abandoned-generation case.
 */
function makeSlowPrediction() {
	let cancelCalls = 0;
	let resolveGeneration: (value: CandidateReply) => void = () => undefined;
	const generation = new Promise<CandidateReply>(resolve => {
		resolveGeneration = resolve;
	});
	const prediction = Object.assign(generation, {
		cancel: async (): Promise<void> => {
			cancelCalls += 1;
			resolveGeneration({ content: "", nonReasoningContent: "" });
		},
	});
	return { prediction, cancelCalls: () => cancelCalls };
}

const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));

describe("settleOnAbort (boost-selection cancel wiring)", () => {
	it("abort fires prediction.cancel() exactly once and settles the pending call", async () => {
		const ctl = new AbortController();
		const { prediction, cancelCalls } = makeSlowPrediction();
		const call = settleOnAbort(prediction, ctl.signal);
		ctl.abort();
		await expect(call).resolves.toEqual({ content: "", nonReasoningContent: "" });
		expect(cancelCalls()).toBe(1);
		// Double-abort must not re-cancel.
		ctl.abort();
		await tick();
		expect(cancelCalls()).toBe(1);
	});

	it("an already-aborted signal cancels before generation starts", async () => {
		const ctl = new AbortController();
		ctl.abort();
		const { prediction, cancelCalls } = makeSlowPrediction();
		await expect(settleOnAbort(prediction, ctl.signal)).resolves.toEqual({
			content: "",
			nonReasoningContent: "",
		});
		expect(cancelCalls()).toBe(1);
	});

	it("cancel() rejection is swallowed — the call still settles on the prediction", async () => {
		// A cancel() that throws (engine gone) must not reject the bridged call:
		// the prediction itself still settles (userStopped), exactly like the
		// real OngoingPrediction — cancel() stopping generation resolves it.
		let settleIt: (value: CandidateReply) => void = () => undefined;
		const generation = new Promise<CandidateReply>(resolve => {
			settleIt = resolve;
		});
		const rejecting = Object.assign(generation, {
			cancel: async (): Promise<void> => {
				settleIt({ content: "", nonReasoningContent: "" });
				throw new Error("engine gone");
			},
		});
		const ctl = new AbortController();
		const call = settleOnAbort(rejecting, ctl.signal);
		ctl.abort();
		await expect(call).resolves.toEqual({ content: "", nonReasoningContent: "" });
	});

	it("an aborted candidate releases the predict mutex: the next batch starts promptly", async () => {
		// Pre-fix behavior: aborting the signal did not cancel the generation,
		// the abandoned respond promise stayed pending, runPredictExclusive kept
		// the mutex, and `second` never ran within the assertion window.
		const ctl = new AbortController();
		// One shared fake: the abort must cancel the SAME prediction the
		// runner awaits, not a fresh one per respond() call.
		const { prediction: slowPrediction } = makeSlowPrediction();
		const engine = {
			respond: (_chat: unknown, _opts: unknown) => slowPrediction,
		};
		const first = runPredictExclusive(engine, () =>
			settleOnAbort(engine.respond(null, {}), ctl.signal),
		);
		const second = runPredictExclusive(engine, async () => "second-ran");
		setTimeout(() => ctl.abort(), 10);
		const raced = await Promise.race([
			second.then(value => ({ done: true as const, value })),
			tick().then(() => new Promise<{ done: false; value?: never }>(resolve =>
				setTimeout(() => resolve({ done: false }), 490),
			)),
		]);
		expect(raced.done).toBe(true);
		expect(raced.value).toBe("second-ran");
		await expect(first).resolves.toBeDefined();
	});
});