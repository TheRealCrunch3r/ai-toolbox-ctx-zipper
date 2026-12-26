import { createConfigSchematics } from "@lmstudio/sdk";

/** Validate persisted values at the runtime boundary; schemas alone do not protect hand-edited state. */
export function configNumber(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  integer = false,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const clamped = Math.min(max, Math.max(min, value));
  return integer ? Math.floor(clamped) : clamped;
}

export function configString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

export function configBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

// Schema for the settings panel LM Studio renders for ctx-zipper. The field keys below are a persisted
// contract: users' saved values and every config.get() call in this plugin reference them by name — so
// keys, ranges and defaults stay frozen here; only labels and help texts may ever be reworded without
// breaking anything.
// SCOPE (11.12): registered via context.withGlobalConfigSchematics — GLOBAL/app-wide, the ai_toolbox
// Option-A pattern: one value per field across all chats and restarts (not per-chat copies). The handler
// reads through ctl.getGlobalPluginConfig accordingly. Values saved under the old per-chat registration
// do not migrate; fields start from the defaults below until touched again.
export const configSchematics = createConfigSchematics()
  .field(
    "triggerPercent",
    "numeric",
    {
      min: 0.05, max: 0.95, slider: { min: 0.05, max: 0.95, step: 0.05 },
      displayName: "Context fill threshold",
      subtitle:
        "Compaction starts once the conversation has filled this share of the model's context window. " +
        "A lower value keeps prompts lean and answers snappy, at the price of spending more summarization " +
        "calls; a higher one compacts rarely until it is almost too late. Tool definitions ride into this " +
        "measurement too — keep some margin when a heavy toolbelt is loaded.",
    },
    0.6,
  )
  .field(
    "keepRecentTokens",
    "numeric",
    {
      min: 500, max: 32000, int: true, slider: { min: 500, max: 32000, step: 500 },
      displayName: "Tail kept verbatim (tokens)",
      subtitle:
        "The number of tokens at the end of the conversation that are never summarized. The tail is budgeted " +
        "in tokens, not messages — a single tool result can outweigh forty ordinary replies, and a recent " +
        "window measured in messages could overflow the whole context by itself.",
    },
    6000,
  )
  .field(
    "chunkTokens",
    "numeric",
    {
      min: 2000, max: 32000, int: true, slider: { min: 2000, max: 32000, step: 1000 },
      displayName: "Chunk size for summarizing (tokens)",
      subtitle:
        "How many tokens of older history each summary covers. Every chunk costs exactly one model call, and " +
        "reading is far cheaper than writing — smaller chunks therefore slow compaction down instead of speeding " +
        "it up. Lower this only if you notice summaries losing detail.",
    },
    16000,
  )
  .field(
    "foldSummaryTokens",
    "numeric",
    {
      min: 4000, max: 32000, int: true, slider: { min: 4000, max: 32000, step: 1000 },
      displayName: "Consolidation budget (tokens)",
      subtitle:
        "The consolidated state document grows with every compaction. Once it passes this many tokens, one extra " +
        "model call folds older sections into a denser summary so the prompt keeps its shape over long conversations. " +
        "Below the budget nothing happens — the check costs a token count, never a generation.",
    },
    12000,
  )
  .field(
    "stagedCompaction",
    "boolean",
    {
      displayName: "Staged compaction (P3)",
      subtitle:
        "Removes empty turns and offloaded tool results before LLM summarization — zero cost, but might save a full round of lossy compression when under threshold after pruning.",
    },
    true,
  )
  .field(
    "maxToolResultTokens",
    "numeric",
    {
      min: 500, max: 32000, int: true, slider: { min: 500, max: 32000, step: 500 },
      displayName: "Per-tool result ceiling (tokens)",
      subtitle:
        "A tool's reply is cut to this size before the model ever sees it. The servers ship no such limit of " +
        "their own — pulling one large file can return more than your whole context holds and kill the turn on " +
        "the spot. Compaction cannot catch that: it runs ahead of the reply, not inside it.",
    },
    4000,
  )
  .field(
    "vaultPath",
    "string",
    {
      displayName: "Archive location (optional)",
      subtitle:
        "Where each compaction writes its two artifacts — the verbatim transcript and the consolidated state " +
        "note. A note app like Obsidian fits this nicely. Leave it empty to keep everything in memory and touch " +
        "no disk.",
    },
    "",
  )
  .field(
    "showStatus",
    "boolean",
    {
      displayName: "Report compaction in chat",
      subtitle:
        "Post a short line into the conversation whenever compaction runs, showing how many tokens went in and " +
        "came out.",
    },
    true,
  )
  .field(
    "showStats",
    "boolean",
    {
      displayName: "Stats footer per reply",
      subtitle:
        "Tack on one small line under every model reply carrying context usage (used over window, as a percent) " +
        "plus generation speed. Reply length in tokens and time to first token ride along by default; the label " +
        "turns amber near 85% of the window and red past roughly 95%.",
    },
    true,
  )
  .field(
    "toolReservePercent",
    "numeric",
    {
      min: 5, max: 50, int: true, slider: { min: 5, max: 50, step: 5 },
      displayName: "Tool budget reserve (%)",
      subtitle:
        "How much of the model's window is kept free for its own answer plus tool definitions, so verbatim " +
        "tool output never squeezes a reply into truncation. Models differ in how hungry they are per round — " +
        "a lower value gives tools more room; raise it if replies keep dying mid-tool-call with malformed JSON. " +
        "A minimum of 8k tokens is always reserved regardless. Every compaction records the model and window " +
        "figures in its rolling log, so this can be calibrated per model from evidence.",
    },
    25,
  )
  .field(
    "maxPinChars",
    "numeric",
    {
      min: 500, max: 16000, int: true, slider: { min: 500, max: 16000, step: 250 },
      displayName: "Pinned facts budget (chars)",
      subtitle:
        "How many characters of verbatim pinned lines (lines starting with \"📌 PIN:\") survive compaction " +
        "untouched. Pinned lines never pass through summarization — they are shown above the compressed " +
        "state and outrank any reworded prose. Over budget, the oldest pins are evicted first; every " +
        "eviction is announced in the logs. Roughly 4 chars per token: 4000 ≈ 1000 tokens.",
    },
    4000,
  )
  .field(
    "boostMode",
    "boolean",
    {
      displayName: "Boost Mode",
      subtitle:
        "Speeds up compaction on thinking models: skips compaction passes that cannot help, bounds " +
        "summarizer output best-effort (one doubled-bound retry if the bound truncates) so reasoning text " +
        "never lands in the summary, and keeps OLD history as verbatim excerpt picks instead of " +
        "summaries. Fidelity trade: unselected parts of a chunk with any selected excerpt leave the " +
        "summary (they stay in the verbatim archive); recent history is still fully summarized. It does " +
        "NOT stop the model from thinking internally - that token cost stays. Off by default.",
    },
    false,
  )
  .build();
