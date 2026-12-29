import { isTransportError } from "./predictLock";

/**
 * Boost Mode C (Strata-style selection) — constants from STRATA_COMPACTION_ANALYSIS.md.
 *
 * Instead of paying a full summarization round per OLD chunk, selection numbers the chunks and
 * asks the model for a small JSON array of the excerpt IDs worth keeping VERBATIM (~40 output
 * tokens per batch). The recent tail keeps full summaries. Every failure path — refusal,
 * timeout, parse failure, model error — falls back to standard summarization for that batch, so
 * no chunk is ever dropped from the record entirely. The fidelity trade is narrower but real: when
 * a chunk contributes at least one selected excerpt, only those excerpts ride into the summary —
 * the chunk's unselected remainder leaves the summary (it stays verbatim in the archive).
 *
 * Deliberately SDK-free: the model call arrives as an injected runner (same discipline as the
 * boundary ports), so tests pass plain fakes and compaction.ts owns the respond() wiring.
 * All text cutting goes through surrogate-safe boundaries — a dangling surrogate in any slice
 * is exactly the llama.cpp parse_error.101 crash the textSafety arc fixed; selection must not
 * reintroduce it by a side door.
 */

/**
 * Surrogate-aware fixed-size chunking. A cut may never land inside a UTF-16 surrogate pair:
 * if the boundary splits a pair, the cut backs off one char (the pair stays whole in one chunk);
 * an orphaned low surrogate at a chunk head (left by the previous boundary) is dropped. One char
 * can be lost at a boundary — the same lossy-but-safe trade textSafety made for the crash fix.
 */
export function chunkText(text: string, chunkChars = 900): string[] {
  if (text.length === 0) return [];
  const size = Number.isFinite(chunkChars) ? Math.max(1, Math.floor(chunkChars)) : 900;
  const chunks: string[] = [];
  let offset = 0;
  while (offset < text.length) {
    let end = Math.min(offset + size, text.length);
    const atEnd = text.charCodeAt(end);
    const atBefore = text.charCodeAt(end - 1);
    // If the requested boundary splits a pair, either back off (normal case) or include the whole
    // pair when the requested size is one code unit. Backing off to offset would otherwise loop forever.
    if (end < text.length && atEnd >= 0xdc00 && atEnd <= 0xdfff && atBefore >= 0xd800 && atBefore <= 0xdbff) {
      end = end === offset + 1 ? Math.min(end + 1, text.length) : end - 1;
    }
    // Never drop a leading code unit: every input character must occur exactly once in the output.
    const piece = text.slice(offset, end);
    if (piece.length > 0) chunks.push(piece);
    offset = end;
  }
  return chunks;
}

export interface SelectionPlan {
  /** Rendered, numbered batch text (IDs are 1-based within each batch). */
  batches: string[];
  /** Chunk indices per batch — the caller maps selected IDs back to chunks. */
  groups: number[][];
  /** Chunks per batch (ID validation bound). */
  chunkCounts: number[];
  coveredChunks: number;
  totalChunks: number;
}

/** Numbered rendering overhead per excerpt (">>>12>>>\n" plus slack) counted against the byte budget. */
const EXCERPT_OVERHEAD_BYTES = 16;

export function planSelection(
  chunks: string[],
  batchBytes = 12 * 1024,
  maxBatches = 24,
): SelectionPlan {
  const groups: number[][] = [];
  let group: number[] = [];
  let bytes = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    const size = Buffer.byteLength(chunks[i], "utf8") + EXCERPT_OVERHEAD_BYTES;
    if (group.length > 0 && bytes + size > batchBytes) {
      // Batch full: flush unless the batch cap is reached — remaining chunks are then UNCOVERED
      // and the caller must fall back to standard summarization for them (never silently dropped).
      if (groups.length >= maxBatches) break;
      groups.push(group);
      group = [];
      bytes = 0;
    }
    group.push(i);
    bytes += size;
  }
  if (group.length > 0 && groups.length < maxBatches) groups.push(group);
  return {
    batches: groups.map(g => renderNumbered(chunks, g)),
    groups,
    chunkCounts: groups.map(g => g.length),
    coveredChunks: groups.flat().length,
    totalChunks: chunks.length,
  };
}

export function renderNumbered(chunks: string[], indices: number[]): string {
  return indices.map((idx, pos) => `<<<${pos + 1}>>> ${chunks[idx]}`).join("\n\n");
}

export function selectionPrompt(batch: string, maxIds = 8): string {
  return [
    "Select which numbered excerpts below are worth keeping VERBATIM in the conversation record.",
    `Reply with ONLY a JSON array of excerpt numbers between 1 and ${maxIds} (example: [2, 5]). No prose, no reasoning, no tags. If none qualify, reply [].`,
    "",
    batch,
  ].join("\n");
}

/**
 * Strict parse: the first [...] span must be a JSON array of 1-based integers within
 * [1, chunkCount], at most maxIds distinct values. Anything else — fences of prose, floats,
 * out-of-range IDs, overlong lists — returns null and the caller falls back for that batch.
 * Strictness is deliberate: a half-trusted list would silently mis-quote the record.
 */
export function parseSelectionIds(reply: string, chunkCount: number, maxIds = 8): number[] | null {
  const match = reply.match(/\[[^\[\]]*\]/);
  if (!match) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[0]);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const ids = new Set<number>();
  for (const entry of parsed) {
    if (typeof entry !== "number" || !Number.isInteger(entry)) return null;
    if (entry < 1 || entry > chunkCount) return null;
    ids.add(entry);
    if (ids.size > maxIds) return null;
  }
  return [...ids].sort((a, b) => a - b);
}

export type SelectionRunner = (prompt: string, signal: AbortSignal) => Promise<string>;

export interface SelectionOutcome {
  /** Selected 1-based IDs; null when the batch fell back. */
  ids: number[] | null;
  fellBack: boolean;
  reason: "ok" | "timeout" | "error" | "unparseable";
}

/**
 * Runs the batches SEQUENTIALLY (one model call at a time — parallel bursts would defeat the
 * whole point of Boost Mode) with a per-batch timeout. The external signal is linked in: an
 * external abort surfaces as "error", a timeout as "timeout". A failed batch never aborts the
 * run — the caller summarizes that batch instead. An external abort also short-circuits the loop:
 * batches after the abort are marked fallen back WITHOUT touching the engine at all.
 */
/** Upper bound on waiting for a race loser after abort/timeout. Draining is
 *  the point — starting the next batch while the loser still generates opens
 *  a second channel — but an unbounded wait lets a signal-ignoring runner
 *  hang the whole pass forever. After the bound the loop proceeds; the
 *  per-handle predict mutex in compaction still serializes real calls. */
const DEFAULT_DRAIN_TIMEOUT_MS = 30_000;

export async function runSelection(
  plan: SelectionPlan,
  run: SelectionRunner,
  signal: AbortSignal,
  timeoutMs = 15000,
  drainTimeoutMs = DEFAULT_DRAIN_TIMEOUT_MS,
): Promise<SelectionOutcome[]> {
  const outcomes: SelectionOutcome[] = [];
  const timeout = Number.isFinite(timeoutMs) ? Math.max(0, timeoutMs) : 15000;
  const drainTimeout = Number.isFinite(drainTimeoutMs) ? Math.max(0, drainTimeoutMs) : DEFAULT_DRAIN_TIMEOUT_MS;
  let transportFailed = false;
  for (let i = 0; i < plan.batches.length; i += 1) {
    // An external abort (user stop, superseded pass) must never issue another engine call.
    // A transport failure (fetch failed / terminated) must not be hammered either:
    // remaining batches fall back uncalled instead of opening new channels on a dead transport.
    if (signal.aborted || transportFailed) {
      outcomes.push({ ids: null, fellBack: true, reason: "error" });
      continue;
    }
    const controller = new AbortController();
    let timedOut = false;
    let interruptedFired = false;
    let replyPromise: Promise<string> | undefined;
    let rejectInterrupted: (error: Error) => void = () => undefined;
    const interrupted = new Promise<never>((_resolve, reject) => {
      rejectInterrupted = reject;
    });
    const onExternal = () => {
      interruptedFired = true;
      controller.abort();
      rejectInterrupted(new Error("selection aborted"));
    };
    const timer = setTimeout(() => {
      timedOut = true;
      interruptedFired = true;
      controller.abort();
      rejectInterrupted(new Error("selection timed out"));
    }, timeout);
    signal.addEventListener("abort", onExternal, { once: true });
    const maxIds = Math.min(8, plan.chunkCounts[i]);
    try {
      // Start the runner before racing it. If it has already returned a reply when it aborts the
      // external signal, that completed reply wins; a still-pending runner is interrupted normally.
      // This also keeps synchronous runner exceptions in the same fallback path.
      try {
        replyPromise = Promise.resolve(run(selectionPrompt(plan.batches[i], maxIds), controller.signal));
      } catch (error) {
        replyPromise = Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
      const reply = await Promise.race([replyPromise, interrupted]);
      const ids = parseSelectionIds(reply, plan.chunkCounts[i], maxIds);
      outcomes.push(
        ids === null
          ? { ids: null, fellBack: true, reason: "unparseable" }
          : { ids, fellBack: false, reason: "ok" },
      );
    } catch (error) {
      if (isTransportError(error)) transportFailed = true;
      outcomes.push({ ids: null, fellBack: true, reason: timedOut ? "timeout" : "error" });
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onExternal);
      // Drain a race loser before the next batch: Promise.race settles, but the
      // underlying respond() may still be generating server-side. Starting the
      // next batch while it runs opens a second channel on the same handle —
      // the channelUnknown / fetch-failed failure mode. Await settlement,
      // bounded by drainTimeout so a signal-ignoring runner cannot hang the
      // pass forever.
      if (interruptedFired && replyPromise !== undefined) {
        let drainTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          const drainedError = await Promise.race([
            replyPromise.then(
              () => undefined,
              (drainError: unknown) => drainError,
            ),
            new Promise<undefined>((resolve) => {
              drainTimer = setTimeout(() => resolve(undefined), drainTimeout);
            }),
          ]);
          if (isTransportError(drainedError)) transportFailed = true;
        } finally {
          if (drainTimer !== undefined) clearTimeout(drainTimer);
        }
      }
    }
  }
  return outcomes;
}

/**
 * Assembles the verbatim excerpt document for the batches that did NOT fall back: for each
 * kept batch, the selected chunks joined with blank lines. Uncovered/fallen-back chunks are
 * deliberately absent — the caller summarizes them through the standard path.
 */
export function assembleExcerpts(chunks: string[], plan: SelectionPlan, outcomes: SelectionOutcome[]): string {
  const parts: string[] = [];
  for (let i = 0; i < plan.groups.length; i += 1) {
    const outcome = outcomes[i];
    if (!outcome || outcome.fellBack || !outcome.ids || outcome.ids.length === 0) continue;
    for (const id of outcome.ids) {
      const chunk = chunks[plan.groups[i][id - 1]];
      if (chunk !== undefined) parts.push(chunk);
    }
  }
  return parts.join("\n\n");
}