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

/** Upper bound on one countTokens call (audit finding B, 01.01). The tokenizer is local and fast;
 *  this only fires on a hung engine, where an unbounded wait would block chunkBoundaries forever
 *  with no abort path. On timeout the entry is evicted and the error propagates — the retry is loud. */
export const COUNT_TIMEOUT_MS = 15_000;

const cache = new Map<string, Promise<number>>();

/** P8 observability counters — measurement BEFORE any eviction-policy change. The FIFO cap is a guess;
 *  these numbers say whether real sessions outgrow it healthily (evictions climb, hit rate stays high)
 *  or thrash it (evictions climb while the hit rate sags). Query via tokenCountCacheStats(); the
 *  saturation diag line below reports them the first time a session actually hits the cap. */
let hits = 0;
let misses = 0;
let evictions = 0;
let failed = 0;
let saturationReported = false;

/** Short content identity: first 16 hex chars of sha256 — same width doctrine as hashOf() in compaction.ts. */
function shortIdentity(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex").substring(0, 16);
}

/**
 * Duck-typed source identity (same guard philosophy as modelLabel in compactionLog.ts): the cache is
 * shared across the whole process, and LM Studio can serve several chats/models at once. Two models
 * with different tokenizers count the same text differently, so the identity rides into the key —
 * without it, a count taken for model A would be replayed as a hit for model B, corrupting every
 * figure that feeds splitIndex/delta decisions. Anonymous sources are isolated by source-object
 * identity: two receivers can share one function while their `this` state (and therefore their
 * counts) differs, so function identity alone is not a safe cache key.
 */
const anonymousSources = new WeakMap<TokenCountPort, number>();
let nextAnonymousSourceId = 1;

function sourceIdentity(source: TokenCountPort): string {
  const probe = source as { descriptor?: { modelKey?: unknown }; id?: unknown };
  if (typeof probe.descriptor?.modelKey === "string" && probe.descriptor.modelKey !== "") {
    return `model:${probe.descriptor.modelKey}`;
  }
  if (typeof probe.id === "string" && probe.id !== "") {
    return `handle:${probe.id}`;
  }
  // A source object is the only generally safe identity when no stable model/handle ID exists.
  let id = anonymousSources.get(source);
  if (id === undefined) {
    id = nextAnonymousSourceId;
    nextAnonymousSourceId += 1;
    anonymousSources.set(source, id);
  }
  return `anonymous:${id}`;
}

/** Cached token count for one rendered message text. A miss performs the engine call; a hit returns the
 *  shared promise (concurrency-safe: parallel duplicates of the same text collapse into ONE tokenizer call).
 *  Failed counts are NEVER cached — the entry is evicted on rejection and the error propagates, so the next
 *  evaluation retries loudly instead of silently serving a stale failure. */
export async function cachedCount(source: TokenCountPort, renderedText: string): Promise<number> {
  const key = `${sourceIdentity(source)}:${shortIdentity(renderedText)}`;
  const hit = cache.get(key);
  if (hit !== undefined) {
    hits += 1;
    return await hit;
  }
  misses += 1;

  const counted = (async () => source.countTokens(renderedText))();
  // Bounded wait: race the tokenizer call against COUNT_TIMEOUT_MS so a hung engine surfaces as a
  // loud, evictable failure instead of an unabortable hang. The failure path below evicts the
  // entry and counts it, so a later evaluation retries instead of serving the stuck promise.
  let expireCount!: (error: Error) => void;
  const countDeadline = new Promise<never>((_resolve, reject) => {
    expireCount = reject;
  });
  countDeadline.catch(() => undefined);
  const countTimer = setTimeout(() => {
    expireCount(new Error(`countTokens timed out after ${COUNT_TIMEOUT_MS} ms — engine tokenizer appears hung`));
  }, COUNT_TIMEOUT_MS);
  const pending = Promise.race([counted, countDeadline]).finally(() => clearTimeout(countTimer));
  pending.catch(() => { failed += 1; cache.delete(key); }); // noisy by design: a failed count retries, it does not stick
  cache.set(key, pending);
  if (cache.size > COUNT_CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) {
      cache.delete(oldest);
      evictions += 1;
      // Event-driven diag, once per process: the unsaturated → saturated transition is the moment the
      // counters start mattering. Later evictions stay silent — saturation is a state, not a repeat.
      if (!saturationReported) {
        saturationReported = true;
        const lookups = hits + misses;
        const rate = lookups > 0 ? Math.round((hits / lookups) * 100) : 100;
        console.log(
          `[CtxZipper][diag] token-count cache: FIFO cap (${COUNT_CACHE_LIMIT}) reached — ` +
            `${hits} hit(s), ${misses} miss(es), ${evictions} eviction(s), ${failed} failed count(s), hit rate ${rate}%`,
        );
      }
    }
  }
  return await pending;
}

/** Observability snapshot (P8): what the memo table has done this process. `size` is live, the rest are
 *  cumulative counters. Consumers: tests, debug sessions, and the saturation diag line above. */
export function tokenCountCacheStats(): { hits: number; misses: number; evictions: number; failed: number; size: number } {
  return { hits, misses, evictions, failed, size: cache.size };
}

/** Test/observability hook — empties the memo table and zeroes the counters. Not for production paths. */
export function resetTokenCountCache(): void {
  cache.clear();
  hits = 0;
  misses = 0;
  evictions = 0;
  failed = 0;
  saturationReported = false;
}