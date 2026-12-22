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

/** Strings shorter than this are assumed to be structure — type tags, names, paths — and pass through untouched. */
const STRUCTURAL_STRING_MAX = 200;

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
 *  The cut itself is surrogate-safe: an emoji straddling the boundary loses both halves rather than
 *  shipping a dangling one that would kill the engine's JSON parser downstream (see textSafety). */
function capText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const kept = safeSlice(text, maxChars);
  return kept + notice(kept.length, text.length);
}

/**
 * Shrinks the strings inside a value without altering its shape in any way.
 *
 * The shape is not ours to change: an MCP tool result looks like `{ content: [{ type: "text", text }] }`
 * and gets schema-validated on the way back — swapping an oversized object for a truncated JSON
 * rendering of itself puts a string where a structured value belongs, and the call is rejected outright,
 * although the tool worked perfectly. Truncating the text in place is the only variant that stays safe
 * against shapes we do not know.
 *
 * The budget is shared across the whole walk, so a result of many medium-sized strings gets bounded just
 * as hard as one containing a single monster string.
 */
function capDeep(value: unknown, budget: { left: number }): unknown {
  // Strings are the only payload we ration here; everything else either keeps its shape or passes through.
  if (typeof value === "string") {
    // Short strings are schema rather than payload: "text" is a discriminator, "image" an enum member and a
    // mime type a contract — capping any of these down to the notice would rebuild exactly the bug this walk
    // exists to prevent. Only genuinely long text earns rationing.
    if (value.length > STRUCTURAL_STRING_MAX) {
      const limit = Math.max(0, budget.left);
      const capped = capText(value, limit);
      // Account for what is actually returned (kept slice + truncation notice), not the input length:
      // the notice is injected bytes too, and subtracting only the input under-counts the walk, letting
      // later strings in the same result overspend the shared budget.
      budget.left -= capped.length;
      return capped;
    }
    return value;
  }

  // Containers: walk one level deeper into each of them. The shape (which keys exist, in which order) must
  // survive the pass untouched — see the schema-validation note above for why.
  if (Array.isArray(value)) {
    const items = value.map(item => capDeep(item, budget));
    return items;
  }

  // Plain object: rebuilt entry by entry so that only its string values can shrink along the way.
  if (value !== null && typeof value === "object") {
    const rebuilt: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      rebuilt[key] = capDeep(item, budget);
    }
    return rebuilt;
  }

  // Everything else — number, boolean, symbol, null — passes through unchanged; there is nothing to cut.
  return value;
}

export function capResult(result: unknown, maxTokens: number): unknown {
  return capDeep(result, { left: maxTokens * CHARS_PER_TOKEN });
}

/** Crude token estimate for one result — the same coarse rate as the capping itself. */
function measureTokens(value: unknown): number {
  if (value === null || value === undefined) {
    return 0;
  }
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  return Math.ceil(text.length / CHARS_PER_TOKEN);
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

  return tools.map(tool => ({
    ...tool,
    implementation: async (...args: Array<unknown>) => {
      // The tool always runs, even if there is nothing left to spend. A call that exists to write a file
      // must still write the file — what we ration is the verbosity of its result, never the action itself.
      // Capping down to zero hands back the tool's own shape containing only the notice: honest and valid.
      // Inventing a refusal instead would mean inventing a result shape we do not know.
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
      const allowance = Math.min(opts.maxPerResult, Math.max(0, opts.budget - spent));
      spent += allowance;
      const result = await invoke(...args);
      const bounded = capResult(result, allowance);
      spent = Math.max(0, spent - allowance + measureTokens(bounded));
      return bounded;
    },
  }));
}
