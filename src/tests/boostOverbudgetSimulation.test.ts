/**
 * Over-budget stress simulation: a 128k context window measured at ~400% usage, Boost Mode ON,
 * with a standing summary from previous compactions folded in. This models the pathological state
 * the trigger logic can actually observe (used > limit — the chat outgrew its window between
 * measures, e.g. after a tool burst or a template change): the trigger must fire, the compaction
 * pass must stay bounded and complete, every generation must carry its boost cap, and a second
 * round over the same history must be cheaper (the chunk cache absorbs the summaries).
 *
 * Fake engine discipline matches compaction.test.ts / boostSelectionIntegration.test.ts: plain
 * objects standing in for the SDK surface, countTokens mapping rendered length to tokens so the
 * sizing is exact and deterministic.
 */
import { describe, expect, it, vi } from "vitest";
import { createMemoryCache } from "../cache";
import { measure, resetMeasureStreaks, summarize } from "../compaction";

/** The scenario's context window: 128k tokens. */
const CONTEXT_LIMIT = 131_072;
/** 128 messages of ~4k tokens each → ~512k used tokens ≈ 400% of the window. */
const MESSAGE_COUNT = 128;
const CHARS_PER_TOKEN = 4;
const PRIOR_SUMMARY_MARKER = "PAST-COMPACTIONS-STANDING-SUMMARY";
const PRIOR_SUMMARY = `${PRIOR_SUMMARY_MARKER}: earlier compaction passes condensed the opening of this chat.`;

/** Unique content per message: cache keys and chunk boundaries stay deterministic and collision-free. */
function msg(index: number, role: "user" | "assistant"): unknown {
  const text = `message ${index}: ${"x".repeat(16_000)}`;
  return {
    getRole: () => role,
    getText: () => text,
    getToolCallRequests: () => [],
    getToolCallResults: () => [],
  };
}

function buildHistory(): Array<unknown> {
  const history: Array<unknown> = [];
  for (let i = 0; i < MESSAGE_COUNT; i += 1) {
    history.push(msg(i, i % 2 === 0 ? "user" : "assistant"));
  }
  return history;
}

interface CapturedCall {
  prompt: string;
  opts: { maxTokens?: number; signal?: AbortSignal } | undefined;
  kind: "selection" | "other";
}

/**
 * Engine whose countTokens maps rendered characters to tokens (4 chars/token), reports the 128k
 * window, and captures every generation with its prompt and options. Selection prompts carry the
 * "worth keeping VERBATIM" marker (same probe as boostSelectionIntegration.test.ts); everything
 * else is a summarization or merge call.
 */
function makeOverbudgetEngine(calls: CapturedCall[]) {
  return {
    countTokens: vi.fn(async (text: string) => Math.ceil(text.length / CHARS_PER_TOKEN)),
    getContextLength: vi.fn(async () => CONTEXT_LIMIT),
    applyPromptTemplate: vi.fn(async (chat: { getMessagesArray(): Array<{ getText(): string }> }) =>
      chat.getMessagesArray().map(m => m.getText()).join("\n\n"),
    ),
    respond: vi.fn(
      async (chat: { getMessagesArray(): Array<{ getText(): string }> }, opts?: unknown) => {
        const prompt = chat.getMessagesArray().map(m => m.getText()).join("\n\n");
        const isSelection = prompt.includes("worth keeping VERBATIM");
        calls.push({ prompt, opts: opts as CapturedCall["opts"], kind: isSelection ? "selection" : "other" });
        return {
          content: isSelection ? "[1]" : "SUMMARY",
          nonReasoningContent: "",
          stats: {},
        };
      },
    ),
  };
}

describe("over-budget simulation (128k window, ~400% usage, boost on, prior compactions)", () => {
  it("measure reports honest 400% figures and the trigger fires", async () => {
    resetMeasureStreaks();
    const calls: CapturedCall[] = [];
    const engine = makeOverbudgetEngine(calls);
    const history = buildHistory();
    const chatStandIn = { getMessagesArray: () => history as Array<{ getText(): string }> };

    const measurement = await measure(
      engine as unknown as Parameters<typeof measure>[0],
      chatStandIn as unknown as Parameters<typeof measure>[1],
    );

    // The window is real and the usage is real: ~4x over. Nothing degrades to {0,0} — the engine
    // answers, so the trigger keeps its heuristic and simply sees a chat far past the gate.
    expect(measurement.limit).toBe(CONTEXT_LIMIT);
    const ratio = measurement.used / measurement.limit;
    expect(ratio).toBeGreaterThanOrEqual(3.5);
    expect(ratio).toBeLessThanOrEqual(4.5);
    // The handler's gate (predictionLoopHandler.ts: used <= limit * triggerPercent) must NOT skip:
    // over-budget is exactly when compaction is most needed.
    expect(measurement.used <= measurement.limit * 0.6).toBe(false);
  });

  it("boost compaction completes bounded: every generation carries its cap, prior summary folds in", async () => {
    const calls: CapturedCall[] = [];
    const engine = makeOverbudgetEngine(calls);
    const history = buildHistory();
    const controller = new AbortController();

    const result = await summarize(engine as never, history as never, {
      signal: controller.signal,
      cache: createMemoryCache(),
      boostMode: true,
      priorSummary: PRIOR_SUMMARY,
    });

    // A ~400%-of-window transcript is many chunks; selection must engage and hit its batch cap
    // (planSelection defaults: 12KB batches, 24 batches max) — never an unbounded fan-out.
    expect(result.chunksTotal).toBeGreaterThanOrEqual(30);
    expect(result.selection).toBeDefined();
    expect(result.selection?.batches).toBe(24);
    expect(result.selection?.kept).toBe(24);
    // Some chunks rode verbatim, so fewer chunks were summarized than the total.
    expect(result.chunksSummarized).toBeLessThan(result.chunksTotal);
    expect(result.summary.trim()).not.toBe("");

    // Bounded generations (the crash-resilience invariant): EVERY respond carries maxTokens,
    // selection calls are capped at BOOST_SELECTION_MAX_TOKENS (512), everything else at the
    // Boost-A summarizer bound (2400 — the doubled-bound retry ceiling stays below 4800 only on
    // retry, and this fake never triggers it).
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.opts?.maxTokens).toBeDefined();
      expect(call.opts?.maxTokens).toBeLessThanOrEqual(2400);
      expect(call.opts?.signal).toBeInstanceOf(AbortSignal);
    }
    const selectionCalls = calls.filter(call => call.kind === "selection");
    expect(selectionCalls.length).toBe(24);
    for (const call of selectionCalls) {
      expect(call.opts?.maxTokens).toBe(512);
    }

    // Previous compactions are folded: the standing summary rides into the merge prompt.
    expect(calls.some(call => call.prompt.includes(PRIOR_SUMMARY_MARKER))).toBe(true);
  });

  it("second round over the same history is cheaper: the chunk cache absorbs the summaries", async () => {
    const firstCalls: CapturedCall[] = [];
    const engine = makeOverbudgetEngine(firstCalls);
    const history = buildHistory();
    const cache = createMemoryCache();
    const controller = new AbortController();

    const first = await summarize(engine as never, history as never, {
      signal: controller.signal,
      cache,
      boostMode: true,
      priorSummary: PRIOR_SUMMARY,
    });

    // Second pass: same history, warm cache, and the first pass's summary is now the standing
    // summary (exactly how repeated compactions accumulate). Selection results are deliberately
    // NOT cached, so selection re-runs; the chunk summaries are cache hits. The same engine keeps
    // capturing, so the second pass's calls are the delta of the shared array.
    const before = firstCalls.length;
    const second = await summarize(engine as never, history as never, {
      signal: controller.signal,
      cache,
      boostMode: true,
      priorSummary: first.summary,
    });
    const secondCalls = firstCalls.slice(before);

    expect(second.summary.trim()).not.toBe("");
    expect(second.selection?.batches).toBe(24);
    // Strictly fewer generations than the first pass: selections (24) + merge, no chunk summaries.
    expect(secondCalls.length).toBeLessThan(before);
    const secondSelections = secondCalls.filter(call => call.kind === "selection");
    expect(secondSelections.length).toBe(24);
    for (const call of secondCalls) {
      expect(call.opts?.maxTokens).toBeDefined();
      expect(call.opts?.maxTokens).toBeLessThanOrEqual(2400);
    }
  });
});