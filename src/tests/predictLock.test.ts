import { describe, expect, it } from "vitest";
import {
  createPredictPassGuard,
  isTransportError,
  noteTransportFailure,
  runPredictExclusive,
  runPredictExclusiveStream,
} from "../predictLock";
import { planSelection, runSelection } from "../selection";

const SIGNAL = new AbortController().signal;

describe("runPredictExclusive", () => {
  it("serializes calls for the same handle and preserves order", async () => {
    const handle = {};
    const events: string[] = [];
    const slow = async () => {
      events.push("slow:start");
      await new Promise((r) => setTimeout(r, 30));
      events.push("slow:end");
      return 1;
    };
    const fast = async () => {
      events.push("fast:start");
      events.push("fast:end");
      return 2;
    };
    const [a, b] = await Promise.all([
      runPredictExclusive(handle, slow),
      runPredictExclusive(handle, fast),
    ]);
    expect([a, b]).toEqual([1, 2]);
    expect(events).toEqual(["slow:start", "slow:end", "fast:start", "fast:end"]);
  });

  it("does not let a rejected call poison the queue", async () => {
    const handle = {};
    await expect(
      runPredictExclusive(handle, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    await expect(runPredictExclusive(handle, async () => 42)).resolves.toBe(42);
  });

  it("runs calls for different handles concurrently", async () => {
    const a = {};
    const b = {};
    let active = 0;
    let maxActive = 0;
    const work = async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 20));
      active -= 1;
    };
    await Promise.all([
      runPredictExclusive(a, work),
      runPredictExclusive(b, work),
    ]);
    expect(maxActive).toBe(2);
  });
});

describe("isTransportError", () => {
  it("recognizes fetch-failed / terminated transport failures", () => {
    expect(isTransportError(new Error("Engine protocol predict request failed: fetch failed"))).toBe(true);
    expect(isTransportError(new Error("TypeError: terminated"))).toBe(true);
    expect(isTransportError(new Error("socket hang up"))).toBe(true);
  });

  it("recognizes engine-protocol stream failures, including peg-native parse failures", () => {
    // Live 28.12 12:38: the host cancelled predicting on the channel after the
    // model's tool call failed the peg-native grammar. The origin is a malformed
    // model call, but the channel is dead, so the pass must stop and degrade.
    const byName = new Error("Engine protocol predict stream returned an error");
    byName.name = "EngineProtocolStreamError";
    expect(isTransportError(byName)).toBe(true);
    expect(
      isTransportError(
        new Error(
          'Engine protocol predict stream returned an error: {"code":500,"message":"The model produced output that does not match the expected peg-native format","type":"server_error"}',
        ),
      ),
    ).toBe(true);
    expect(isTransportError(new Error("unparsed peg-native output"))).toBe(true);
  });

  it("does not classify aborts, overflows, or content errors as transport", () => {
    expect(isTransportError(new Error("selection timed out"))).toBe(false);
    expect(isTransportError(new Error("Context size has been exceeded."))).toBe(false);
    expect(isTransportError(new Error("Summarizer returned an empty response"))).toBe(false);
    expect(isTransportError("fetch failed")).toBe(false);
    expect(isTransportError(null)).toBe(false);
  });
});

describe("runSelection drain + transport quarantine", () => {
  it("waits for a signal-ignoring stalled batch before starting the next batch", async () => {
    const plan = planSelection(["alpha", "beta"], 30, 24);
    expect(plan.batches.length).toBe(2);
    const events: string[] = [];
    let call = 0;
    const run = () => {
      call += 1;
      const n = call;
      events.push(`start:${n}`);
      return new Promise<string>((resolve) => {
        // Deliberately ignores the abort signal, like a handle that only
        // discards the channel client-side while the server keeps generating.
        setTimeout(() => {
          events.push(`end:${n}`);
          resolve("[1]");
        }, n === 1 ? 60 : 5);
      });
    };
    const outcomes = await runSelection(plan, run, SIGNAL, 20);
    expect(outcomes[0]).toMatchObject({ fellBack: true, reason: "timeout" });
    expect(outcomes[1]).toMatchObject({ fellBack: false, reason: "ok" });
    expect(events).toEqual(["start:1", "end:1", "start:2", "end:2"]);
  });

  it("quarantines after a transport failure: remaining batches fall back uncalled", async () => {
    const plan = planSelection(["alpha", "beta", "gamma"], 30, 24);
    expect(plan.batches.length).toBe(3);
    const run = async () => {
      throw new Error("Engine protocol predict request failed: fetch failed");
    };
    const outcomes = await runSelection(plan, run, SIGNAL, 1000);
    expect(outcomes).toHaveLength(3);
    expect(outcomes.every((o) => o.fellBack)).toBe(true);
  });
});

describe("runPredictExclusiveStream", () => {
  it("holds the lock for the whole iteration, not just the call", async () => {
    const handle = {};
    const events: string[] = [];
    const make = (name: string, delayMs: number) =>
      (async function* () {
        events.push(`${name}:start`);
        await new Promise((r) => setTimeout(r, delayMs));
        events.push(`${name}:yield`);
        yield name;
        events.push(`${name}:end`);
      })();
    const slow = runPredictExclusiveStream(handle, () => make("slow", 30));
    const fast = runPredictExclusiveStream(handle, () => make("fast", 5));
    const collect = async (stream: AsyncIterable<string>) => {
      const out: string[] = [];
      for await (const value of stream) out.push(value);
      return out;
    };
    await expect(Promise.all([collect(slow), collect(fast)])).resolves.toEqual([["slow"], ["fast"]]);
    expect(events).toEqual(["slow:start", "slow:yield", "slow:end", "fast:start", "fast:yield", "fast:end"]);
  });

  it("releases the lock when iteration is abandoned early", async () => {
    const handle = {};
    const stream = runPredictExclusiveStream(handle, () =>
      (async function* () {
        yield "first";
        yield "second";
      })(),
    );
    const iterator = stream[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toMatchObject({ value: "first", done: false });
    await iterator.return?.();
    await expect(runPredictExclusive(handle, async () => 42)).resolves.toBe(42);
  });
});

describe("PredictPassGuard", () => {
  it("latches the first transport failure and stays fresh per guard", async () => {
    const first = new Error("fetch failed");
    const second = new Error("terminated");
    const guard = createPredictPassGuard();
    expect(guard.transportFailed).toBe(false);
    noteTransportFailure(guard, first);
    noteTransportFailure(guard, second);
    expect(guard.transportFailed).toBe(true);
    expect(guard.transportError).toBe(first);
    expect(createPredictPassGuard().transportFailed).toBe(false);
  });
});

describe("runSelection bounded drain", () => {
  it("gives up draining a never-settling runner after drainTimeoutMs and starts the next batch", async () => {
    const plan = planSelection(["alpha", "beta"], 30, 24);
    expect(plan.batches.length).toBe(2);
    const events: string[] = [];
    let call = 0;
    const run = () => {
      call += 1;
      const n = call;
      events.push(`start:${n}`);
      if (n === 1) return new Promise<string>(() => undefined); // never settles, ignores abort
      return Promise.resolve("[1]").then(() => {
        events.push(`end:${n}`);
        return "[1]";
      });
    };
    const outcomes = await runSelection(plan, run, SIGNAL, 10, 25);
    expect(outcomes[0]).toMatchObject({ fellBack: true, reason: "timeout" });
    expect(outcomes[1]).toMatchObject({ fellBack: false, reason: "ok" });
    expect(events).toEqual(["start:1", "start:2", "end:2"]);
  });
});
