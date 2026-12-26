/**
 * Boost Mode C (selection): surrogate-safe chunking, byte-budgeted batches with a cap,
 * strict ID parsing, and per-batch timeout/error fallback in runSelection. All pure —
 * the runner is injected, no SDK objects, no model.
 */
import { describe, expect, it, vi } from "vitest";
import {
  assembleExcerpts,
  chunkText,
  parseSelectionIds,
  planSelection,
  runSelection,
  selectionPrompt,
} from "../selection";

const SIGNAL = new AbortController().signal;

describe("chunkText", () => {
  it("splits fixed-size, empty input yields nothing", () => {
    expect(chunkText("")).toEqual([]);
    const chunks = chunkText("a".repeat(2000), 900);
    expect(chunks.map(c => c.length)).toEqual([900, 900, 200]);
  });

  it("never cuts inside a surrogate pair (🤖 straddles the boundary)", () => {
    // 899 chars + emoji pair: the cut at 900 would land between the surrogate halves.
    const text = "a".repeat(899) + "\u{1F916}" + "b".repeat(100);
    const chunks = chunkText(text, 900);
    for (const chunk of chunks) {
      // No dangling surrogates at either edge.
      const first = chunk.charCodeAt(0);
      const last = chunk.charCodeAt(chunk.length - 1);
      expect(last).not.toBeGreaterThanOrEqual(0xd800); // no orphan high at the tail
      if (chunk.length > 0) expect(first >= 0xdc00 && first <= 0xdfff && chunks.indexOf(chunk) > 0).toBe(false);
    }
    // The intact pair survives somewhere and reassembly covers the text (minus at most boundary chars).
    const rejoined = chunks.join("");
    expect(rejoined).toContain("\u{1F916}");
    expect(Math.abs(text.length - rejoined.length)).toBeLessThanOrEqual(1);
  });
});

describe("planSelection", () => {
  it("respects the byte budget and reports coverage", () => {
    const chunks = Array.from({ length: 30 }, (_, i) => `chunk-${i}-` + "x".repeat(400));
    const plan = planSelection(chunks, 12 * 1024, 24);
    expect(plan.totalChunks).toBe(30);
    expect(plan.coveredChunks).toBeLessThanOrEqual(30);
    for (const group of plan.groups) {
      expect(group.length).toBeGreaterThan(0);
    }
    // Every batch fits the budget: ~416 rendered bytes each -> ~28 per 12KB batch.
    expect(plan.groups[0].length).toBeLessThanOrEqual(29);
  });

  it("caps at maxBatches and leaves the rest UNCOVERED (caller must fall back)", () => {
    const chunks = Array.from({ length: 100 }, (_, i) => `c${i}`);
    // Tiny byte budget so the batch cap (3) binds BEFORE the chunks run out.
    const plan = planSelection(chunks, 50, 3);
    expect(plan.batches.length).toBe(3);
    expect(plan.coveredChunks).toBeLessThan(plan.totalChunks);
  });

  it("empty input yields an empty plan", () => {
    const plan = planSelection([]);
    expect(plan.batches).toEqual([]);
    expect(plan.coveredChunks).toBe(0);
  });
});

describe("parseSelectionIds", () => {
  it("accepts a plain array and sorts/dedupes", () => {
    expect(parseSelectionIds("[3, 1, 3]", 5)).toEqual([1, 3]);
  });

  it("accepts an empty array (model kept nothing) and tolerates surrounding prose/fences", () => {
    expect(parseSelectionIds("[]", 5)).toEqual([]);
    expect(parseSelectionIds("```json\n[2]\n```", 5)).toEqual([2]);
    expect(parseSelectionIds("Sure! [1, 4] hope that helps", 5)).toEqual([1, 4]);
  });

  it("rejects malformed, out-of-range, fractional and overlong lists", () => {
    expect(parseSelectionIds("no array here", 5)).toBeNull();
    expect(parseSelectionIds("[0, 2]", 5)).toBeNull();
    expect(parseSelectionIds("[6]", 5)).toBeNull();
    expect(parseSelectionIds("[1.5]", 5)).toBeNull();
    expect(parseSelectionIds('["1"]', 5)).toBeNull();
    expect(parseSelectionIds("[1,2,3,4,5,6,7,8,9]", 9, 8)).toBeNull();
    expect(parseSelectionIds("{not json}", 5)).toBeNull();
  });
});

describe("runSelection", () => {
  it("maps valid replies to ids and marks failures as fallback", async () => {
    const chunks = ["alpha", "beta", "gamma"];
    const plan = planSelection(chunks, 12 * 1024, 24);
    const run = vi.fn(async () => "[1]");
    const outcomes = await runSelection(plan, run, SIGNAL, 1000);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toEqual({ ids: [1], fellBack: false, reason: "ok" });
  });

  it("a throwing runner falls back for that batch without aborting the run", async () => {
    const chunks = ["alpha", "beta"];
    const plan = planSelection(chunks, 30, 24); // budget below one chunk pair -> 2 batches
    expect(plan.batches.length).toBe(2);
    const run = vi.fn(async (_prompt: string, _signal: AbortSignal) => {
      throw new Error("model exploded");
    });
    const outcomes = await runSelection(plan, run, SIGNAL, 1000);
    expect(outcomes).toHaveLength(2);
    expect(outcomes.every(o => o.fellBack && o.reason === "error")).toBe(true);
  });

  it("a stalled batch times out and falls back", async () => {
    const plan = planSelection(["alpha"], 12 * 1024, 24);
    const stalled = (_prompt: string, signal: AbortSignal) =>
      new Promise<string>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    const outcomes = await runSelection(plan, stalled, SIGNAL, 30);
    expect(outcomes[0].fellBack).toBe(true);
    expect(outcomes[0].reason).toBe("timeout");
  });

  it("an unparseable reply falls back with reason unparseable", async () => {
    const plan = planSelection(["alpha"], 12 * 1024, 24);
    const outcomes = await runSelection(plan, async () => "I refuse to pick", SIGNAL, 1000);
    expect(outcomes[0]).toEqual({ ids: null, fellBack: true, reason: "unparseable" });
  });

  it("an already-aborted signal issues ZERO engine calls; every batch falls back uncalled", async () => {
    const plan = planSelection(["alpha", "beta"], 30, 24); // 2 batches
    expect(plan.batches.length).toBe(2);
    const controller = new AbortController();
    controller.abort();
    const run = vi.fn(async () => "[1]");
    const outcomes = await runSelection(plan, run, controller.signal, 1000);
    expect(run).not.toHaveBeenCalled();
    expect(outcomes).toHaveLength(2);
    expect(outcomes.every(o => o.fellBack && o.reason === "error")).toBe(true);
  });

  it("an abort mid-run stops engine calls after it; later batches fall back uncalled", async () => {
    const plan = planSelection(["alpha", "beta", "gamma"], 30, 24); // 3 batches
    expect(plan.batches.length).toBe(3);
    const controller = new AbortController();
    let calls = 0;
    const run = vi.fn(async () => {
      calls += 1;
      if (calls === 1) controller.abort(); // user stops right after the first batch's reply
      return "[1]";
    });
    const outcomes = await runSelection(plan, run, controller.signal, 1000);
    expect(calls).toBe(1);
    expect(outcomes).toHaveLength(3);
    expect(outcomes[0]).toEqual({ ids: [1], fellBack: false, reason: "ok" });
    expect(outcomes[1]).toEqual({ ids: null, fellBack: true, reason: "error" });
    expect(outcomes[2]).toEqual({ ids: null, fellBack: true, reason: "error" });
  });
});

describe("assembleExcerpts", () => {
  it("keeps selected chunks verbatim and skips fallen-back batches", () => {
    const chunks = ["alpha", "beta", "gamma"];
    const plan = planSelection(chunks, 12 * 1024, 24);
    const outcomes = [{ ids: [2], fellBack: false, reason: "ok" as const }];
    expect(assembleExcerpts(chunks, plan, outcomes)).toBe("beta");
  });

  it("an empty selection contributes nothing", () => {
    const chunks = ["alpha"];
    const plan = planSelection(chunks, 12 * 1024, 24);
    const outcomes = [{ ids: [], fellBack: false, reason: "ok" as const }];
    expect(assembleExcerpts(chunks, plan, outcomes)).toBe("");
  });
});

describe("selectionPrompt", () => {
  it("asks for a bare JSON array of IDs", () => {
    const prompt = selectionPrompt("<<<1>>> hello", 8);
    expect(prompt).toContain("ONLY a JSON array");
    expect(prompt).toContain("<<<1>>> hello");
  });
});