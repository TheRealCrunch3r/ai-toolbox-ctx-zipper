/**
 * Surrogate-safe string truncation.
 *
 * A raw `text.slice(0, max)` can cut between the two UTF-16 halves of an astral character — every emoji is
 * such a pair (🤖 = U+D83E U+DD16). The dangling half then rides along in every downstream string, and the
 * engine's JSON parser rejects the whole request: nlohmann `parse_error.101`, "invalid string: surrogate
 * U+D800..U+DBFF must be followed by U+DC00..U+DFFF".
 *
 * Live proof (22.12, server log 15:49:51 + 15:50:46, deterministic at column 2233): a ripgrep tool result
 * rendered into the summarizer transcript was cut at exactly 2000 chars mid-🤖 in a zh-CN locale line;
 * countTokens died with HTTP 400 and took the whole generation with it.
 *
 * safeSlice never splits a pair: when the cut boundary lands on a high surrogate, the dangling half is
 * dropped instead of shipped. The result is at most `max` chars and always valid UTF-16.
 */
export function safeSlice(text: string, max: number): string {
  // Invalid limits must not accidentally become JavaScript slice indices (notably -1, which means
  // "drop the last character"). Infinity is the explicit unlimited case; NaN and negative values
  // produce an empty slice rather than surprising content.
  if (max === Infinity) return text;
  const limit = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : 0;
  if (text.length <= limit) return text;
  if (limit === 0) return "";
  let end = limit;
  const boundary = text.charCodeAt(end - 1);
  if (boundary >= 0xd800 && boundary <= 0xdbff) end -= 1; // boundary sits inside a pair — drop the dangling half
  return text.slice(0, end);
}