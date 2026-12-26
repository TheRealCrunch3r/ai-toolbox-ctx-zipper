/**
 * Keeps tool output within the bounds of what a context window can carry.
 *
 * Compaction only happens once, before the reply is generated; tool results land mid-turn, and every
 * MCP server has its own idea of "reasonable": the official filesystem server will happily hand back a
 * 6 MB binary — a quarter of a million tokens, instant death for any local context. No window size
 * makes that safe by itself, so the ceiling must live here: on the single path every tool result from
 * every server crosses on its way to the model.
 *
 * This is where owning the prediction loop actually pays off.
 */

import { safeSlice } from "./textSafety";

/** Deliberately coarse: a real per-call token count would cost more than it saves. */
const CHARS_PER_TOKEN = 4;

function notice(kept: number, total: number): string {
  if (kept === 0) {
    return (
      `[ctx-zipper: the result budget was already spent when this tool ran, so all ${total} ` +
      "characters of its output were dropped. The action itself did happen — answer from what you know " +
      "so far instead of calling further tools.]"
    );
  }
  return (
    `\n\n[Truncated by ctx-zipper: kept ${kept} of ${total} characters; the rest was discarded and will ` +
    `not come back on a repeated call. Ask for a smaller piece — one section, a line range, a single ` +
    `record — or pick a tool that summarizes instead of dumping.]`
  );
}

/** Cuts one string to the budget and appends an honest notice about what was lost.
 *  The notice is part of the allowance: slicing first and appending afterward would exceed the cap. */
function capText(text: string, maxChars: number): string {
  const limit = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : 0;
  if (text.length <= limit) return text;
  if (limit === 0) return "";

  // Find the longest surrogate-safe prefix whose complete notice also fits. The candidate length is
  // monotonic for practical purposes; the final serialized check below is the hard guarantee.
  let best = "";
  let low = 0;
  let high = Math.min(limit, text.length);
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const kept = safeSlice(text, middle);
    const candidate = kept + notice(kept.length, text.length);
    if (candidate.length <= limit) {
      best = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  if (best !== "") return best;
  // Very small allowances cannot hold the full explanatory notice. Use a compact notice when it fits;
  // otherwise return no payload rather than silently shipping an over-budget result.
  const compact = "[truncated]";
  return compact.length <= limit ? compact : "";
}

/**
 * Shrinks every string in a value while charging the shared allowance, including short structural
 * strings. Container keys and punctuation are checked by the final serialized-size guard; if they
 * cannot fit with the shape, capResult uses an explicit bounded fallback instead of overshooting.
 */
function capDeep(value: unknown, budget: { left: number }, seen = new Set<object>()): unknown {
  if (typeof value === "string") {
    const capped = capText(value, Math.max(0, budget.left));
    budget.left = Math.max(0, budget.left - capped.length);
    return capped;
  }
  if (value !== null && typeof value === "object") {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        return value.map(item => capDeep(item, budget, seen));
      }
      const rebuilt: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) {
        rebuilt[key] = capDeep(item, budget, seen);
      }
      return rebuilt;
    } finally {
      seen.delete(value);
    }
  }
  return value;
}

function serializedLength(value: unknown): number {
  // The SDK turns undefined into the literal string "undefined" (nine characters), not a zero-byte result.
  if (value === undefined) return "undefined".length;
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? Number.MAX_SAFE_INTEGER : serialized.length;
  } catch {
    // Cyclic and BigInt results cannot be serialized by the SDK either. They take the bounded fallback.
    return Number.MAX_SAFE_INTEGER;
  }
}

function normalizeTokenBudget(maxTokens: number): number {
  return Number.isFinite(maxTokens) && maxTokens > 0 ? Math.floor(maxTokens) : 0;
}

function tokenBudgetChars(maxTokens: number): number {
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) return 0;
  // Preserve positive fractional budgets: flooring tokens first would turn 0.25 tokens into zero chars.
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(maxTokens * CHARS_PER_TOKEN));
}

export function capResult(result: unknown, maxTokens: number): unknown {
  const maxChars = tokenBudgetChars(maxTokens);
  // The SDK has no zero-byte JSON result: undefined becomes "undefined" (nine characters).
  // At a zero character allowance, use an explicit empty JSON string instead. Its serialized form is
  // two characters, so this fallback is documented as an unavoidable exception for zero, invalid, or
  // positive budgets that round down to zero characters — not as a zero-cost result.
  if (maxChars === 0) return "";
  let capped: unknown;
  try {
    capped = capDeep(result, { left: maxChars });
  } catch {
    capped = undefined;
  }
  // undefined is not a serializable result for a positive allowance, even though the SDK can render it.
  if (capped !== undefined && serializedLength(capped) <= maxChars) return capped;

  // Shape and a hard serialized ceiling can conflict (for example, a tiny budget with long keys).
  // Use a bounded string fallback, then verify its serialized representation as well.
  let source: string;
  try {
    source = typeof result === "string" ? result : JSON.stringify(result) ?? "";
  } catch {
    source = "Unserializable tool result";
  }
  const fallback = capText(source, maxChars);
  if (serializedLength(fallback) <= maxChars) return fallback;
  // An empty JSON string needs two characters; zero is the shortest JSON value for a one-character
  // allowance. Both are serializable and bounded, unlike undefined.
  return maxChars >= 2 ? "" : 0;
}

/** Crude token estimate for one result, measured on its actual serialized representation. */
function measureTokens(value: unknown): number {
  return Math.ceil(serializedLength(value) / CHARS_PER_TOKEN);
}

export interface ToolCapOpts {
  /** Upper limit for any single tool result. */
  maxPerResult: number;
  /** Upper limit for the combined output of all tools inside one reply. */
  budget: number;
}

/**
 * Wraps every tool so that its result has to pass the ceiling on the way out. Name, description and
 * schema stay untouched — from the model's point of view nothing changes until a result comes back too big.
 *
 * The budget is shared across the entire reply, which is exactly the point: capping each result in
 * isolation proves nothing. A model that fires fifteen tools in one turn fills the window with fifteen
 * times four thousand tokens, and every single one of them sits obediently under the per-result limit.
 * Only the sum matters, because only the sum is what the context has to hold.
 *
 * All wrappers close over the same counter — that is why the tool list must be rebuilt fresh for each reply.
 */
// never[] args + unknown return = "a callable that takes whatever the tool expects and produces a result
// whose shape we do not know" — the strictest constraint under which every real tool signature still fits T
// (any parameter type is a supertype of never; everything is an unknown).
export function capTools<T extends { implementation: (...args: never[]) => unknown }>(
  tools: Array<T>,
  opts: ToolCapOpts,
): Array<T> {
  let spent = 0;
  const maxPerResult = normalizeTokenBudget(opts.maxPerResult);
  const totalBudget = normalizeTokenBudget(opts.budget);

  return tools.map(tool => ({
    ...tool,
    implementation: async (...args: Array<unknown>) => {
      // The tool always runs, even if there is nothing left to spend. A call that exists to write a file
      // must still write the file — what we ration is the verbosity of its result, never the action itself.
      // At a zero allowance capResult returns an explicit empty JSON string. The action still runs; the
      // fallback has a real serialized size and is charged below. A zero allowance cannot be a zero-byte
      // SDK result, so this is the documented exception to the shared ceiling.
      // Cast rather than annotation: args is unknown[] (we must accept whatever the SDK hands over), while
      // T["implementation"] expects its own concrete parameter tuple. The runtime call stays untouched — the
      // assertion only tells TypeScript that these opaque arguments are exactly what the tool takes.
      const invoke = tool.implementation as unknown as (...a: Array<unknown>) => unknown;
      // One reply shares one budget across all of its tools — the per-call allowance is what remains
      // of it, floored at zero once exhausted. The tool itself still runs regardless (see above).
      //
      // The allowance is RESERVED synchronously, before the await: parallel calls inside one turn all
      // read `spent` at entry, so without the reservation every concurrent call sees the same stale
      // stand and each takes the full remaining budget — the shared ceiling gets oversubscribed exactly
      // when the model fires its tools concurrently. The unused remainder is refunded afterwards.
      const allowance = Math.min(maxPerResult, Math.max(0, totalBudget - spent));
      spent += allowance;
      try {
        const result = await invoke(...args);
        const bounded = capResult(result, allowance);
        spent = Math.max(0, spent - allowance + measureTokens(bounded));
        return bounded;
      } catch (error) {
        // A failed invocation did not consume result budget; do not let one error starve later tools.
        spent = Math.max(0, spent - allowance);
        throw error;
      }
    },
  }));
}
