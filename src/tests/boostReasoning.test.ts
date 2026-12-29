/**
 * Boost Mode A (reasoning best-effort): bounded summarizer generations with a
 * no-deliberation directive, nonReasoningContent preference, and exactly ONE
 * bounded retry (doubled maxTokens, never unbounded) when the bound truncates the answer. Exercised through
 * mergeStates — the simplest public entry that reaches runPrompt with a fake
 * source, no SDK objects involved (same discipline as compaction.test.ts).
 */
import { describe, expect, it, vi } from "vitest";
import { mergeStates } from "../compaction";
import { createPredictPassGuard } from "../predictLock";

const SIGNAL = new AbortController().signal;
const STATES = ["state one", "state two"];

function promptOf(call: unknown[]): string {
  // Same capture discipline as compaction.test.ts: the SDK Chat has no public .messages —
  // getMessagesArray() is the surface, and each message exposes getText() (not .content).
  const chat = call[0] as { getMessagesArray(): Array<{ getText(): string }> };
  const messages = chat.getMessagesArray();
  return messages.length > 0 ? messages[0].getText() : "";
}

describe("boostMode reasoning best-effort (runPrompt via mergeStates)", () => {
  it("boost off: prefers nonReasoningContent without adding bounds or directive", async () => {
    const respond = vi.fn(async () => ({
      content: "CONTENT",
      nonReasoningContent: "CLEAN",
      stats: {},
    }));
    const out = await mergeStates({ respond } as never, STATES, SIGNAL);
    expect(out).toBe("CLEAN");
    const opts = (respond.mock.calls[0] as unknown[])[1] as { maxTokens?: number };
    expect(opts.maxTokens).toBeUndefined();
    expect(promptOf(respond.mock.calls[0] as unknown[])).not.toContain("think aloud");
  });

  it("boost on: missing nonReasoningContent falls back to content", async () => {
    const respond = vi.fn(async () => ({ content: "CONTENT", stats: {} }));
    const out = await mergeStates({ respond } as never, STATES, SIGNAL, true);
    expect(out).toBe("CONTENT");
  });

  it("boost off: blank nonReasoningContent falls back to content", async () => {
    const respond = vi.fn(async () => ({ content: "CONTENT", nonReasoningContent: "   ", stats: {} }));
    const out = await mergeStates({ respond } as never, STATES, SIGNAL);
    expect(out).toBe("CONTENT");
  });

  it("boost on: bounds maxTokens and prepends the no-deliberation directive", async () => {
    const parent = new AbortController();
    let childAbortedOnParentAbort: boolean | undefined;
    const respond = vi.fn(async (_chat: unknown, opts?: { signal?: AbortSignal }) => {
      // Abort the parent while the call is in flight (listener still live):
      // runPrompt must forward it to the linked child signal it passes on.
      if (opts?.signal) {
        parent.abort();
        childAbortedOnParentAbort = opts.signal.aborted;
      }
      return {
        content: "DOC",
        nonReasoningContent: "DOC",
        stats: {},
      };
    });
    await mergeStates({ respond } as never, STATES, parent.signal, true);
    const opts = (respond.mock.calls[0] as unknown[])[1] as { maxTokens?: number; signal?: AbortSignal };
    expect(opts.maxTokens).toBe(4800);
    // Child signal, not the caller's by identity (timeout bound) — but linked.
    expect(opts.signal).not.toBe(parent.signal);
    expect(childAbortedOnParentAbort).toBe(true);
    expect(promptOf(respond.mock.calls[0] as unknown[])).toContain("do not think aloud");
  });

  it("boost on + truncation: exactly one retry, retry carries a doubled bound (never unbounded)", async () => {
    const respond = vi.fn(async (_chat: unknown, opts?: { maxTokens?: number }) => {
      if (opts?.maxTokens !== undefined && opts.maxTokens <= 4800) {
        return {
          content: "cut off mid sentence",
          nonReasoningContent: "cut off mid sentence",
          stats: { stopReason: "maxPredictedTokensReached" },
        };
      }
      return { content: "full summary", nonReasoningContent: "full summary", stats: {} };
    });
    const out = await mergeStates({ respond } as never, STATES, SIGNAL, true);
    expect(out).toBe("full summary");
    expect(respond).toHaveBeenCalledTimes(2);
    const retryOpts = (respond.mock.calls[1] as unknown[])[1] as { maxTokens?: number };
    expect(retryOpts.maxTokens).toBe(9600);
  });

  it("boost on: prefers nonReasoningContent when present", async () => {
    const respond = vi.fn(async () => ({
      content: "thinking noise ANSWER",
      nonReasoningContent: "ANSWER",
      stats: {},
    }));
    const out = await mergeStates({ respond } as never, STATES, SIGNAL, true);
    expect(out).toBe("ANSWER");
  });

  it("boost on: falls back to content when nonReasoningContent is empty", async () => {
    const respond = vi.fn(async () => ({
      content: "CONTENT",
      nonReasoningContent: "   ",
      stats: {},
    }));
    const out = await mergeStates({ respond } as never, STATES, SIGNAL, true);
    expect(out).toBe("CONTENT");
  });

  it("boost off: a truncating source is NOT retried (single call)", async () => {
    const respond = vi.fn(async () => ({
      content: "one call only",
      nonReasoningContent: "",
      stats: { stopReason: "maxPredictedTokensReached" },
    }));
    const out = await mergeStates({ respond } as never, STATES, SIGNAL);
    expect(out).toBe("one call only");
    expect(respond).toHaveBeenCalledTimes(1);
  });

  it("boost on, fallback: thinking-tag block before the document is stripped", async () => {
    const respond = vi.fn(async () => ({
      content: "<thinking>plan: do X, then Y</thinking>\n## Objective\nreal document",
      nonReasoningContent: "   ",
      stats: {},
    }));
    const out = await mergeStates({ respond } as never, STATES, SIGNAL, true);
    expect(out).toBe("## Objective\nreal document");
  });

  it("boost off: LSEP-delimited deliberation span is stripped from content", async () => {
    const respond = vi.fn(async () => ({
      content: "LM_STUDIO_INTERNAL_LSEP_START deliberation LM_STUDIO_INTERNAL_LSEP_END\nkept content",
      nonReasoningContent: "",
      stats: {},
    }));
    const out = await mergeStates({ respond } as never, STATES, SIGNAL);
    expect(out).toBe("kept content");
  });

  it("boost on: a deliberation-only fallback is refused, not cached", async () => {
    const respond = vi.fn(async () => ({
      content: "<thinking>only planning, no document</thinking>",
      nonReasoningContent: "",
      stats: {},
    }));
    await expect(mergeStates({ respond } as never, STATES, SIGNAL, true)).rejects.toThrow("empty response");
  });

  it("boost on + double truncation: the truncated summary is cached and the WARN goes to stdout", async () => {
    // Non-fatal WARN must use console.log: console.error/warn land on
    // stderr, which LM Studio paints as [ERROR] (live 26.12 01:28:32).
    const warn = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const respond = vi.fn(async () => ({
      content: "cut off mid sentence",
      nonReasoningContent: "cut off mid sentence",
      stats: { stopReason: "maxPredictedTokensReached" },
    }));
    const out = await mergeStates({ respond } as never, STATES, SIGNAL, true);
    expect(out).toBe("cut off mid sentence");
    expect(respond).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("still truncated"));
    warn.mockRestore();
  });

  it("boost on + double truncation: a longer usable first attempt beats a shorter retry", async () => {
    const respond = vi.fn(async (_chat: unknown, opts?: { maxTokens?: number }) => {
      if (opts?.maxTokens !== undefined && opts.maxTokens <= 4800) {
        return {
          content: "## Objective\nfirst attempt, longer and usable",
          nonReasoningContent: "## Objective\nfirst attempt, longer and usable",
          stats: { stopReason: "maxPredictedTokensReached" },
        };
      }
      return {
        content: "cut",
        nonReasoningContent: "cut",
        stats: { stopReason: "maxPredictedTokensReached" },
      };
    });
    const out = await mergeStates({ respond } as never, STATES, SIGNAL, true);
    expect(out).toBe("## Objective\nfirst attempt, longer and usable");
    expect(respond).toHaveBeenCalledTimes(2);
  });

  it("boost on + double truncation: falls back to the first attempt when the retry is deliberation-only", async () => {
    const respond = vi.fn(async (_chat: unknown, opts?: { maxTokens?: number }) => {
      if (opts?.maxTokens !== undefined && opts.maxTokens <= 4800) {
        return {
          content: "## Objective\nusable first attempt",
          nonReasoningContent: "## Objective\nusable first attempt",
          stats: { stopReason: "maxPredictedTokensReached" },
        };
      }
      return {
        content: "<thinking>only planning, no document</thinking>",
        nonReasoningContent: "",
        stats: { stopReason: "maxPredictedTokensReached" },
      };
    });
    const deliberationOut = await mergeStates({ respond } as never, STATES, SIGNAL, true);
    expect(deliberationOut).toBe("## Objective\nusable first attempt");
    expect(respond).toHaveBeenCalledTimes(2);
  });
});

describe("runPrompt timeout + transport quarantine (via mergeStates)", () => {
  it("aborts a stalled summarizer after the timeout bound", async () => {
    const respond = vi.fn((_chat: unknown, opts?: { signal?: AbortSignal }) => {
      const signal = opts?.signal;
      return new Promise<never>((_resolve, reject) => {
        if (signal?.aborted) {
          reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
          return;
        }
        signal?.addEventListener("abort", () => reject(signal.reason instanceof Error ? signal.reason : new Error("aborted")), { once: true });
      });
    });
    await expect(mergeStates({ respond } as never, STATES, SIGNAL, false, undefined, 20)).rejects.toThrow(
      /Summarizer timed out after 20 ms/,
    );
    expect(respond).toHaveBeenCalledTimes(1);
  });

  it("quarantines the rest of the pass after a transport failure, without new engine calls", async () => {
    const respond = vi.fn(async () => {
      throw new Error("Engine protocol predict request failed: fetch failed");
    });
    const guard = createPredictPassGuard();
    await expect(mergeStates({ respond } as never, STATES, SIGNAL, false, guard)).rejects.toThrow(/fetch failed/);
    await expect(mergeStates({ respond } as never, STATES, SIGNAL, false, guard)).rejects.toThrow(/fetch failed/);
    expect(respond).toHaveBeenCalledTimes(1);
    // A fresh pass (fresh guard) is allowed to call the engine again.
    await expect(mergeStates({ respond } as never, STATES, SIGNAL, false, createPredictPassGuard())).rejects.toThrow(
      /fetch failed/,
    );
    expect(respond).toHaveBeenCalledTimes(2);
  });

  it("does not quarantine on non-transport errors", async () => {
    const respond = vi.fn(async () => {
      throw new Error("Context size has been exceeded.");
    });
    const guard = createPredictPassGuard();
    await expect(mergeStates({ respond } as never, STATES, SIGNAL, false, guard)).rejects.toThrow(/Context size/);
    await expect(mergeStates({ respond } as never, STATES, SIGNAL, false, guard)).rejects.toThrow(/Context size/);
    expect(respond).toHaveBeenCalledTimes(2);
  });
});

