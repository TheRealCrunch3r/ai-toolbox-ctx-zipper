/**
 * Boost Mode C integration: summarize()'s chunked path runs Strata-style selection over the OLD
 * chunks (everything except the most recent one) when boostMode is on. Exercised through the public
 * summarize() entry with a fake LLM handle and plain fakes — no SDK objects beyond what the SDK's
 * Chat class provides (the same discipline as compaction.test.ts and boostReasoning.test.ts).
 *
 * Contract pinned here:
 *  - boost off → inert: no selection stats, standard summarization for every chunk.
 *  - single chunk → inert: selection needs at least one OLD chunk to work on.
 *  - selected excerpts ride into the merge VERBATIM; their chunks are NOT summarized and NOT cached.
 *  - unselected excerpts, fallen-back batches and uncovered chunks all reach standard summarization.
 *  - selection stats are disclosed on SummarizeResult for the handler's status line.
 */
import { describe, expect, it, vi } from "vitest";
import type { ChatMessage, LLM } from "@lmstudio/sdk";
import { createMemoryCache } from "../cache";
import { hashOf, renderTranscript, summarize } from "../compaction";

/** Cache keys end with the 16-hex content hash of the rendered chunk. */
function hashProbe(rendered: string): string {
  return hashOf(rendered);
}

type Turn = { role: "user" | "assistant"; text: string };

/** Minimal stand-in for the SDK's ChatMessage — compaction reads only these getters. */
function msg(turn: Turn): ChatMessage {
  const standIn = {
    getRole: () => turn.role,
    getText: () => turn.text,
    getToolCallRequests: () => [],
    getToolCallResults: () => [],
  };
  return standIn as unknown as ChatMessage;
}

const signal = new AbortController().signal;

/** Prompt capture through the SDK surface (same discipline as the other boost tests). */
function promptOf(call: unknown[]): string {
  const chat = call[0] as { getMessagesArray(): Array<{ getText(): string }> };
  const messages = chat.getMessagesArray();
  return messages.length > 0 ? messages[0].getText() : "";
}

/**
 * Engine whose countTokens maps a single rendered message to 10 tokens, so chunkTokens: 25 packs
 * exactly two messages per chunk (greedy walk: [u1,a1], [u2,a2], [u3,a3]). respond() is injected
 * per test.
 */
function makeEngine(history: Array<ChatMessage>, respond: (chat: unknown, opts?: unknown) => Promise<unknown>) {
  const sizes = new Map<string, number>();
  for (const message of history) sizes.set(renderTranscript([message]), 10);
  const engine = {
    countTokens: vi.fn(async (text: string) => sizes.get(text) ?? 10),
    getContextLength: vi.fn(async () => 1_000_000),
    applyPromptTemplate: vi.fn(async (chat: unknown) => chat),
    respond: vi.fn(respond),
  };
  return { engine: engine as unknown as LLM, sizes };
}

describe("boost selection integration (summarize chunked path)", () => {
  it("boost off: inert — no selection stats, every chunk summarized", async () => {
    const history = [
      msg({ role: "user", text: "u1" }), msg({ role: "assistant", text: "a1" }),
      msg({ role: "user", text: "u2" }), msg({ role: "assistant", text: "a2" }),
      msg({ role: "user", text: "u3" }), msg({ role: "assistant", text: "a3" }),
    ];
    const { engine } = makeEngine(history, async () => ({ content: "SUMMARY", nonReasoningContent: "", stats: {} }));
    const cache = createMemoryCache();
    const result = await summarize(engine, history, { signal, cache, chunkTokens: 25 });
    expect(result.selection).toBeUndefined();
    expect(result.chunksTotal).toBe(3);
    expect(result.chunksSummarized).toBe(3);
  });

  it("single chunk: inert — selection needs at least one OLD chunk", async () => {
    const history = [msg({ role: "user", text: "u1" }), msg({ role: "assistant", text: "a1" })];
    const { engine } = makeEngine(history, async () => ({ content: "SUMMARY", nonReasoningContent: "", stats: {} }));
    const result = await summarize(engine, history, { signal, cache: createMemoryCache(), chunkTokens: 25, boostMode: true });
    expect(result.selection).toBeUndefined();
    expect(result.chunksTotal).toBe(1);
  });

  it("selection: missing nonReasoningContent uses content without a fallback", async () => {
    const history = [
      msg({ role: "user", text: "u1" }), msg({ role: "assistant", text: "a1" }),
      msg({ role: "user", text: "u2" }), msg({ role: "assistant", text: "a2" }),
      msg({ role: "user", text: "u3" }), msg({ role: "assistant", text: "a3" }),
    ];
    const { engine } = makeEngine(history, async (chat: unknown) => {
      if (promptOf([chat]).includes("worth keeping VERBATIM")) {
        return { content: "[1]", stats: {} };
      }
      return { content: "SUMMARY", stats: {} };
    });
    const result = await summarize(engine, history, {
      signal, cache: createMemoryCache(), chunkTokens: 25, boostMode: true,
    });
    expect(result.selection).toEqual({ batches: 1, kept: 1, fellBack: 0 });
  });
  it("selected excerpts ride into the merge verbatim; their chunks are not summarized or cached", async () => {
    // 3 chunks at chunkTokens 25: [u1,a1], [u2,a2], [u3,a3]. OLD = chunks 0+1, tail = chunk 2.
    // Each rendered chunk splits into ONE 900-char excerpt → 1 batch covering 2 excerpts.
    // Selection answers [1] → excerpt 1 (inside old chunk 0) kept verbatim; old chunk 1 falls to
    // summarization; the tail chunk is always summarized.
    const history = [
      msg({ role: "user", text: "u1" }), msg({ role: "assistant", text: "a1" }),
      msg({ role: "user", text: "u2" }), msg({ role: "assistant", text: "a2" }),
      msg({ role: "user", text: "u3" }), msg({ role: "assistant", text: "a3" }),
    ];
    const prompts: Array<string> = [];
    const { engine } = makeEngine(history, async (chat: unknown) => {
      const prompt = promptOf([chat]);
      prompts.push(prompt);
      if (prompt.includes("worth keeping VERBATIM")) return { content: "[1]", nonReasoningContent: "", stats: {} };
      return { content: `SUMMARY#${prompts.length}`, nonReasoningContent: "", stats: {} };
    });
    const cacheKeys: string[] = [];
    const store = new Map<string, string>();
    const cache = {
      get: async (key: string) => store.get(key),
      set: async (key: string, value: string) => { cacheKeys.push(key); store.set(key, value); },
    };
    const result = await summarize(engine, history, { signal, cache, chunkTokens: 25, boostMode: true });

    expect(result.selection).toEqual({ batches: 1, kept: 1, fellBack: 0 });
    // The selection prompt numbered the excerpts of BOTH old chunks (1 batch, 2 excerpts).
    const selectionPrompts = prompts.filter(p => p.includes("worth keeping VERBATIM"));
    expect(selectionPrompts).toHaveLength(1);
    expect(selectionPrompts[0]).toContain("<<<1>>>");
    expect(selectionPrompts[0]).toContain("<<<2>>>");
    // Summarization happened for: old chunk 1 (unselected), the tail chunk, and the merge.
    const summaryPrompts = prompts.filter(p => !p.includes("worth keeping VERBATIM"));
    expect(summaryPrompts).toHaveLength(3);
    // Verbatim excerpt text reached the merge state — chunk 0's rendered content is quoted, not summarized.
    const mergePrompt = prompts[prompts.length - 1];
    expect(mergePrompt).toContain("u1");
    // Cache truth: the two summarized chunks (old chunk 1 + tail) wrote their content-hash keys;
    // the kept chunk wrote NOTHING — selection outcomes are deliberately never cached. Two writes,
    // and neither key hashes the kept chunk's rendered transcript.
    expect(cacheKeys).toHaveLength(2);
    const keptRendered = renderTranscript(history.slice(0, 2));
    expect(cacheKeys.some(key => key.endsWith(hashProbe(keptRendered)))).toBe(false);
  });

  it("unparseable selection reply: the whole batch falls back to summarization", async () => {
    const history = [
      msg({ role: "user", text: "u1" }), msg({ role: "assistant", text: "a1" }),
      msg({ role: "user", text: "u2" }), msg({ role: "assistant", text: "a2" }),
      msg({ role: "user", text: "u3" }), msg({ role: "assistant", text: "a3" }),
    ];
    const prompts: Array<string> = [];
    const { engine } = makeEngine(history, async (chat: unknown) => {
      const prompt = promptOf([chat]);
      prompts.push(prompt);
      if (prompt.includes("worth keeping VERBATIM")) return { content: "Sure! I'd keep excerpts 1 and 3, definitely.", nonReasoningContent: "", stats: {} };
      return { content: "SUMMARY", nonReasoningContent: "", stats: {} };
    });
    const result = await summarize(engine, history, { signal, cache: createMemoryCache(), chunkTokens: 25, boostMode: true });
    // Prose around the brackets parses to [1, 3] — wait: strict parse takes the FIRST [...] span;
    // "excerpts 1 and 3" has no brackets → unparseable → batch falls back.
    expect(result.selection).toEqual({ batches: 1, kept: 0, fellBack: 1 });
    // Both old chunks AND the tail are summarized: 3 summaries + 1 merge.
    expect(prompts.filter(p => !p.includes("worth keeping VERBATIM"))).toHaveLength(4);
  });

  it("selection failure never breaks the round: an engine error in selection falls back", async () => {
    const history = [
      msg({ role: "user", text: "u1" }), msg({ role: "assistant", text: "a1" }),
      msg({ role: "user", text: "u2" }), msg({ role: "assistant", text: "a2" }),
      msg({ role: "user", text: "u3" }), msg({ role: "assistant", text: "a3" }),
    ];
    const { engine } = makeEngine(history, async (chat: unknown) => {
      if (promptOf([chat]).includes("worth keeping VERBATIM")) throw new Error("engine down");
      return { content: "SUMMARY", nonReasoningContent: "", stats: {} };
    });
    const result = await summarize(engine, history, { signal, cache: createMemoryCache(), chunkTokens: 25, boostMode: true });
    expect(result.selection).toEqual({ batches: 1, kept: 0, fellBack: 1 });
    expect(result.chunksSummarized).toBe(3); // both old chunks + tail summarized after fallback
  });

  it("an EMPTY selection ([]) keeps nothing verbatim but is not a fallback", async () => {
    const history = [
      msg({ role: "user", text: "u1" }), msg({ role: "assistant", text: "a1" }),
      msg({ role: "user", text: "u2" }), msg({ role: "assistant", text: "a2" }),
      msg({ role: "user", text: "u3" }), msg({ role: "assistant", text: "a3" }),
    ];
    const { engine } = makeEngine(history, async (chat: unknown) => {
      if (promptOf([chat]).includes("worth keeping VERBATIM")) return { content: "[]", nonReasoningContent: "", stats: {} };
      return { content: "SUMMARY", nonReasoningContent: "", stats: {} };
    });
    const result = await summarize(engine, history, { signal, cache: createMemoryCache(), chunkTokens: 25, boostMode: true });
    // [] is a VALID parse — the model successfully decided nothing qualifies. kept counts batches
    // the model answered (here with zero excerpts), fellBack counts failures only; every chunk
    // goes through summarization since no excerpt was kept.
    expect(result.selection).toEqual({ batches: 1, kept: 1, fellBack: 0 });
    expect(result.chunksSummarized).toBe(3);
  });
  it("partial selection: only the selected excerpt rides verbatim; the chunk's unselected remainder leaves the summary (pinned trade)", async () => {
    // OLD chunk 0 is LARGE (>900 chars) so it splits into TWO excerpt units; OLD chunk 1 and the
    // tail stay single-excerpt. Selection answers [1] → excerpt 1 (HEADMARK_A) of chunk 0 is kept
    // verbatim; excerpt 2 (TAILMARK_B) leaves the summary entirely — the chunk is NOT summarized.
    // This is the accepted fidelity trade: the remainder stays verbatim in the ARCHIVE only.
    const history = [
      msg({ role: "user", text: "HEADMARK_A" + "A".repeat(600) }),
      msg({ role: "assistant", text: "B".repeat(400) + "TAILMARK_B" }),
      msg({ role: "user", text: "u2" }), msg({ role: "assistant", text: "a2" }),
      msg({ role: "user", text: "u3" }), msg({ role: "assistant", text: "a3" }),
    ];
    const prompts: Array<string> = [];
    const { engine } = makeEngine(history, async (chat: unknown) => {
      const prompt = promptOf([chat]);
      prompts.push(prompt);
      if (prompt.includes("worth keeping VERBATIM")) return { content: "[1]", nonReasoningContent: "", stats: {} };
      return { content: "SUMMARY", nonReasoningContent: "", stats: {} };
    });
    const result = await summarize(engine, history, { signal, cache: createMemoryCache(), chunkTokens: 25, boostMode: true });

    expect(result.selection).toEqual({ batches: 1, kept: 1, fellBack: 0 });
    // Chunk 0 skipped from summarization; old chunk 1 + tail summarized; merge last.
    expect(result.chunksSummarized).toBe(2);
    // The unselected remainder (TAILMARK_B) appears ONLY in the selection prompt — never in a
    // summary prompt, never in the merge. That is the pinned trade, not an accident.
    expect(prompts.filter(p => p.includes("TAILMARK_B"))).toHaveLength(1);
    // The selected excerpt (HEADMARK_A) rides verbatim into the merge: selection prompt + merge.
    const mergePrompt = prompts[prompts.length - 1];
    expect(prompts.filter(p => p.includes("HEADMARK_A"))).toHaveLength(2);
    expect(mergePrompt).toContain("HEADMARK_A");
    expect(mergePrompt).not.toContain("TAILMARK_B");
  });

  it("selection generations are bounded: the selection respond call carries a maxTokens cap", async () => {
    // Runaway insurance (BOOST_SELECTION_MAX_TOKENS in compaction.ts): every boost generation —
    // selection included — must carry a token bound so a deliberating model cannot hold KV hostage
    // for the full per-batch timeout across up to 24 batches. Truncation degrades safely: the
    // capped answer fails strict parsing and the batch falls back to summarization.
    const history = [
      msg({ role: "user", text: "u1" }), msg({ role: "assistant", text: "a1" }),
      msg({ role: "user", text: "u2" }), msg({ role: "assistant", text: "a2" }),
      msg({ role: "user", text: "u3" }), msg({ role: "assistant", text: "a3" }),
    ];
    let selectionOpts: { maxTokens?: number; signal?: AbortSignal } | undefined;
    const { engine } = makeEngine(history, async (chat: unknown, opts?: unknown) => {
      if (promptOf([chat]).includes("worth keeping VERBATIM")) {
        selectionOpts = opts as { maxTokens?: number; signal?: AbortSignal } | undefined;
        return { content: "[1]", nonReasoningContent: "", stats: {} };
      }
      return { content: "SUMMARY", nonReasoningContent: "", stats: {} };
    });
    await summarize(engine, history, { signal, cache: createMemoryCache(), chunkTokens: 25, boostMode: true });
    expect(selectionOpts).toBeDefined();
    expect(selectionOpts?.maxTokens).toBe(512);
    expect(selectionOpts?.signal).toBeInstanceOf(AbortSignal);
  });
});