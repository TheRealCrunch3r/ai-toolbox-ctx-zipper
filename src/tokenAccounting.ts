// src/tokenAccounting.ts — memoized per-message token counting for ctx-zipper.
// Own implementation of the accurate-count recipe (owner GO 13.12; concepts only, no code copied):
// an unchanged message must never be re-sent through the engine tokenizer across repeated evaluations
// (chunk grouping, split-index walk, delta loop) within one process lifetime. The window-level truth
// stays where it belongs — measure() counts the real chat template; this module only removes redundant
// per-message recounts around those decisions. Tool-schema payload remains outside every figure here
// (compaction.ts L57-59 doctrine); schema-aware calibration is a separate, SDK-probe-gated step.
import { createHash } from "node:crypto";

/** Structural count port — no SDK type is named here (ARCH rule 1: port layer stays port-layered).
 *  The union return shape accepts any LMS version's declared signature without casting at call sites. */
export interface TokenCountPort {
  countTokens(text: string): Promise<number> | number;
}

/** Hard ceiling on cached entries (insertion-order FIFO eviction past it). A session can run for hours;
 *  compacted-away messages leave dead keys behind, so the cache must stay bounded rather than grow forever. */
export const COUNT_CACHE_LIMIT = 5000;

const cache = new Map<string, Promise<number>>();

/** Short content identity: first 16 hex chars of sha256 — same width doctrine as hashOf() in compaction.ts. */
function shortIdentity(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex").substring(0, 16);
}

/**
 * Duck-typed source identity (same guard philosophy as modelLabel in compactionLog.ts): the cache is
 * shared across the whole process, and LM Studio can serve several chats/models at once. Two models
 * with different tokenizers count the same text differently, so the identity rides into the key —
 * without it, a count taken for model A would be replayed as a hit for model B, corrupting every
 * figure that feeds splitIndex/delta decisions. Unreadable descriptors degrade to a shared "unknown"
 * bucket, which is exactly the pre-fix behaviour for such sources.
 */
function sourceIdentity(source: TokenCountPort): string {
  const probe = source as { descriptor?: { modelKey?: unknown }; id?: unknown };
  if (typeof probe.descriptor?.modelKey === "string" && probe.descriptor.modelKey !== "") {
    return probe.descriptor.modelKey;
  }
  if (typeof probe.id === "string" && probe.id !== "") {
    return probe.id;
  }
  return "unknown-source";
}

/** Cached token count for one rendered message text. A miss performs the engine call; a hit returns the
 *  shared promise (concurrency-safe: parallel duplicates of the same text collapse into ONE tokenizer call).
 *  Failed counts are NEVER cached — the entry is evicted on rejection and the error propagates, so the next
 *  evaluation retries loudly instead of silently serving a stale failure. */
export async function cachedCount(source: TokenCountPort, renderedText: string): Promise<number> {
  const key = `${sourceIdentity(source)}:${shortIdentity(renderedText)}`;
  const hit = cache.get(key);
  if (hit !== undefined) return await hit;

  const pending = (async () => source.countTokens(renderedText))();
  pending.catch(() => { cache.delete(key); }); // noisy by design: a failed count retries, it does not stick
  cache.set(key, pending);
  if (cache.size > COUNT_CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return await pending;
}

/** Test/observability hook — empties the memo table. Not for production paths. */
export function resetTokenCountCache(): void {
  cache.clear();
}