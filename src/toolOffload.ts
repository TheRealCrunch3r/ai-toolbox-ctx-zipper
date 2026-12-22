import { type ChatMessage, ChatMessage as SdkChatMessage } from "@lmstudio/sdk";
import * as fs from "fs/promises";
import * as path from "path";
import { stateDir } from "./archive";
import { hashOf } from "./compaction";
import { safeSlice } from "./textSafety";

/**
 * Tool-output offloading (Redis context-compaction reference, phase 2): a tool result that dwarfs the
 * question it answers does not belong in the prompt. Above the threshold below its verbatim text moves to
 * <offloadRoot>/<hash>.txt and the model sees a pointer plus a short preview — enough to decide whether it
 * needs the file, without paying for every byte of hex on every following request.
 *
 * Design points that keep this safe:
 *  - The file name is the content hash (same bytes → same file): re-offloading is free and two chats that
 *    ran the same tool converge on one copy instead of hoarding duplicates.
 *  - Tool pairing survives: a result message is rebuilt through ChatMessage.from with its original
 *    toolCallId intact, so no backend ever sees an orphaned result (isSafeCut's invariant, preserved).
 *  - Best-effort like the rest of this plugin: any failure returns the ORIGINAL messages untouched and
 *    sets degraded — offloading may save tokens, it must never cost a reply.
 */

/** Results at or below this size in UTF-8 bytes stay inline; above it they are candidates for offload. */
export const OFFLOAD_THRESHOLD_BYTES = 8000;

/** How much of an offloaded result's head the pointer quotes, so the model can recognise the output. */
const PREVIEW_CHARS = 400;

/** The literal head of every offload pointer — exported so the rehydrator parses exactly what this file writes. */
export const POINTER_MARKER = "[tool output offloaded";

/** Exported so other surfaces (usage.ts) resolve the store location from exactly one rulebook — never two copies of the join. */
export function offloadRoot(vaultPath: string): string {
  // Same rulebook as the state/archive stores: vault when configured, else this plugin's data area.
  return path.join(stateDir(vaultPath), ".context-zipper-offload");
}

/**
 * Ceiling for the whole offload store (UTF-8 bytes summed across `.txt` files). Past it, the oldest
 * files lose their way to the landfill first — same order a cursor would evict in. One knob on
 * purpose: zero-config means the number lives here, and anyone who needs another value can set
 * `vaultPath` aside and edit this constant once.
 */
const RETENTION_CAP_BYTES = 50 * 1024 * 1024; // 50 MiB

/** What a retention pass actually did — shaped for the log line, not for algorithmics. */
export interface RetentionReport {
  deleted: number;
  freedBytes: number;
}

interface TrackedFile {
  name: string;
  path: string;
  bytes: number;
  mtimeMs: number;
}

/**
 * Keeps the offload store bounded. Returns undefined when there is nothing to report (no directory
 * yet, empty, or within cap) so the common round costs one readdir and a few stats — the same
 * measure() call this runs alongside already dwarfs it, which is also why it only ever needs a log line.
 */
async function enforceRetention(root: string): Promise<RetentionReport | undefined> {
  let entries: Array<{ name: string }>;
  try {
    const listing = await fs.readdir(root, { withFileTypes: true });
    // Names only — a vanished or renamed entry between calls can never turn into a deleted directory.
    entries = listing.filter(e => e.isFile()).map(e => ({ name: e.name }));
  } catch {
    return undefined; // No directory (or unreadable) — nothing this pass has written to protect.
  }

  const files: Array<TrackedFile> = [];
  let totalBytes = 0;
  for (const entry of entries) {
    if (!entry.name.endsWith(".txt")) continue;
    const full = path.join(root, entry.name);
    try {
      const stat = await fs.stat(full);
      files.push({ name: entry.name, path: full, bytes: Number(stat.size), mtimeMs: Number(stat.mtimeMs) });
      totalBytes += stat.size;
    } catch {
      // Vanished between readdir and now — the answer to "is it there" is no either way.
    }
  }

  if (files.length === 0 || totalBytes <= RETENTION_CAP_BYTES) {
    return undefined;
  }

  // Oldest first: the files most likely to be untouched by current pointers just moved on anyway.
  files.sort((a, b) => a.mtimeMs - b.mtimeMs);

  let freedBytes = 0;
  const deletedNames: string[] = [];
  for (const file of files) {
    // totalBytes is the honest running total — deletions subtract from it below, so the condition
    // must not subtract freedBytes as well (double-counting stopped the pass one file early and
    // could leave the store just over the cap; surfaced by the P4 retention tests).
    if (totalBytes <= RETENTION_CAP_BYTES) break;
    try {
      await fs.unlink(file.path);
      freedBytes += file.bytes;
      totalBytes -= file.bytes;
      deletedNames.push(file.name);
    } catch (error) {
      console.log("[CtxZipper][diag] Retention: could not delete " + file.path + " — " + String(error));
    }
  }

  if (deletedNames.length === 0) {
    return undefined;
  }

  const removedNote = deletedNames.length <= 3 ? ` [${deletedNames.join(", ")}]` : "";
  console.log(
    `[CtxZipper][diag] Retention: offload store over the ${(RETENTION_CAP_BYTES / (1024 * 1024)).toFixed(0)} MiB cap — ` +
      `removed ${deletedNames.length} file(s)${removedNote}, freed ~${Math.round(freedBytes / 1024)} KiB`,
  );
  return { deleted: deletedNames.length, freedBytes };
}

export interface OffloadStats {
  /** How many result payloads were replaced by a pointer this pass. */
  offloaded: number;
  /** UTF-8 bytes that left the prompt (approximately what the window gained back). */
  savedBytes: number;
  /** true when writing failed — messages then stay verbatim, reported rather than thrown. */
  degraded: boolean;
  /** Set when the retention pass deleted old offload files this round (undefined = nothing done). */
  pruned?: RetentionReport;
}

export interface OffloadResult {
  messages: Array<ChatMessage>;
  stats: OffloadStats;
}

/** One pointer body: what left, where it lives, and enough of its head to recognise it. */
function pointerText(relativeFile: string, bytes: number, hash: string, fullText: string): string {
  // Surrogate-safe head cut — the pointer rides in the live window, so a dangling half would poison the prompt.
  const preview = safeSlice(fullText, PREVIEW_CHARS);
  return [
    // hashOf yields a 16-hex-char slice of SHA-256 — labelled plainly so nobody mistakes it for the full digest.
    `[tool output offloaded — ${bytes} bytes, content-hash ${hash}]`,
    `Full text saved to: ${relativeFile}`,
    "Read that file if this result is needed; do not guess its contents.",
    "--- first " + preview.length + " characters ---",
    preview,
  ].join("\n");
}

/**
 * Walks the messages from `fromIndex` on and replaces oversized tool results with pointers. Returns a new
 * array (the caller's is untouched); messages without an oversized result are passed through by reference,
 * so unchanged history keeps its object identity — which matters because buildChat's KV-cache-friendly
 * prefix reuse compares what the window looks like between turns.
 */
export async function offloadLargeToolResults(
  vaultPath: string,
  messages: Array<ChatMessage>,
  fromIndex: number,
): Promise<OffloadResult> {
  const stats: OffloadStats = { offloaded: 0, savedBytes: 0, degraded: false };
  const out = messages.slice();
  try {
    const root = offloadRoot(vaultPath);
    let dirReady = false;

    for (let i = Math.max(0, fromIndex); i < out.length; i++) {
      const message = out[i];
      if (message.getRole() !== "tool") continue;
      const results = message.getToolCallResults();
      if (results.length === 0) continue;

      let touched = false;
      const parts: Array<{ type: "toolCallResult"; toolCallId?: string; content: string }> = [];
      for (const result of results) {
        const bytes = Buffer.byteLength(result.content, "utf8");
        if (bytes <= OFFLOAD_THRESHOLD_BYTES) {
          parts.push({ ...(result.toolCallId !== undefined ? { toolCallId: result.toolCallId } : {}), type: "toolCallResult", content: result.content });
          continue;
        }
        const hash = hashOf(result.content);
        const fileName = `${hash}.txt`;
        if (!dirReady) {
          await fs.mkdir(root, { recursive: true });
          dirReady = true;
        }
        const file = path.join(root, fileName);
        // Same content → same file: an existing copy is already exactly this text, so skip the write.
        try {
          await fs.access(file);
        } catch {
          await fs.writeFile(
            file,
            `# Offloaded tool output (content-hash ${hash}, ${bytes} bytes)\n# Written by ai-toolbox-ctx-zipper — verbatim, do not edit.\n\n${result.content}`,
            "utf8",
          );
        }
        const pointer = pointerText(`.context-zipper-offload\\${fileName}`, bytes, hash, result.content);
        parts.push({
          ...(result.toolCallId !== undefined ? { toolCallId: result.toolCallId } : {}),
          type: "toolCallResult",
          content: pointer,
        });
        stats.offloaded += 1;
        // Honest win: what left the prompt is the full result, what replaced it is the whole pointer —
        // both counted in bytes. The old figure mixed chars and bytes and ignored the pointer header,
        // so it systematically overstated what the window gained back.
        stats.savedBytes += Math.max(0, bytes - Buffer.byteLength(pointer, "utf8"));
        touched = true;
      }

      if (touched) {
        // Rebuilt through the SDK so role/parts stay a legal tool message — pairing by toolCallId intact.
        out[i] = SdkChatMessage.from({ role: "tool", content: parts });
      }
    }
  } catch (error) {
    // Degraded, not fatal: hand back the original messages so the reply still goes out verbatim.
    stats.degraded = true;
    console.log("[CtxZipper][diag] Tool offload DEGRADED:", error instanceof Error ? (error.stack || String(error)) : String(error));
    return { messages, stats };
  }

  // Retention runs last, and only when this round actually offloaded something: the store can only
  // cross the cap while files are being added, and the last round that added any already ran the
  // pass — a round with nothing to offload finds the store in exactly the state retention left it,
  // so its readdir+stats are pure overhead (perf arc 20.12, P4). Never fatal — if this throws (it
  // should not), the failure is logged, never propagated into the user's turn.
  if (stats.offloaded > 0) {
    try {
      stats.pruned = await enforceRetention(offloadRoot(vaultPath));
    } catch (error) {
      console.log("[CtxZipper][diag] Retention pass failed:", error instanceof Error ? (error.stack || String(error)) : String(error));
    }
  }

  return { messages: out, stats };
}

/**
 * Selective page-in (item 1 of the LLM-improvement arc): offloading was one-way — once a giant tool
 * result became a pointer, the model could never see its bytes again even when the current question is
 * exactly about them. This scans the window's pointers for lexical overlap with the most recent user
 * turn (filenames, identifiers, distinctive words — no embeddings) and swaps the head of a matching
 * offload file back into its pointer slot under a hard character budget.
 *
 * Safety rules mirror the offloader itself: best-effort (any failure returns the messages untouched),
 * tool pairing survives (messages are rebuilt through ChatMessage.from with toolCallId intact, so
 * isSafeCut's invariant holds), and only the window copy changes — durable stores never see this.
 */
/** Hard cap on re-injected characters per turn: page-in may not re-create what offload just saved. */
export const REHYDRATION_BUDGET_CHARS = 8000;



export interface RehydrationStats {
  rehydrated: number;
  injectedChars: number;
  /** Content hashes paged back this pass — telemetry consumes them for never-refetched accounting. */
  refetchedHashes: string[];
  degraded: boolean;
}

/** Latin/digit words of 4+ chars, lowercased — filenames and identifiers dominate real matches. */
function wordTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const match of text.matchAll(/[A-Za-z0-9_-]{4,}/g)) tokens.add(match[0].toLowerCase());
  return tokens;
}

/**
 * Recovers the verbatim body from an offload file by stripping EXACTLY the three lines the writer puts
 * in front (two #-comment lines + one blank line). The generic "drop every leading #/blank line" variant
 * this replaces ate real content: a tool output that itself starts with Markdown headings or comments
 * lost its first lines on every rehydrate/recall, silently breaking the verbatim promise.
 */
function stripOffloadHeader(fileText: string): string {
  const lines = fileText.split("\n");
  let start = 0;
  if (lines[start] !== undefined && lines[start].startsWith("# Offloaded tool output")) start += 1;
  if (lines[start] !== undefined && lines[start].startsWith("# Written by ai-toolbox-ctx-zipper")) start += 1;
  if (lines[start] !== undefined && lines[start] === "") start += 1;
  return lines.slice(start).join("\n");
}

// --- BM25 ranking core (retrieval item A) -----------------------------------------------
// Head-overlap counting had two blind spots: a term that only appears deep in an offload body was
// invisible, and ONE shared common word ("file", "report") qualified any pointer. BM25 fixes both —
// full-body frequency with length normalization, so distinctive terms rank high and boilerplate drowns.
// Exported as pure functions: the rehydration pass and the later zipper_recall tool share one scorer.

/** BM25 saturation constant; 1.2–2.0 is the textbook band, 1.5 chosen as the neutral default. */
const BM25_K1 = 1.5;
/** Length normalization exponent; 0.75 discounts long files that merely contain more words. */
const BM25_B = 0.75;

export interface Bm25Document {
  /** Term → frequency inside this document (tokens already lowercased). */
  counts: Map<string, number>;
  /** Token count of the document body. */
  length: number;
}

/** Builds an indexable document from raw token text: term frequencies + length. */
export function bm25IndexDocument(text: string): Bm25Document {
  const counts = new Map<string, number>();
  let length = 0;
  for (const match of text.toLowerCase().matchAll(/[a-z0-9_-]{2,}/g)) {
    length += 1;
    counts.set(match[0], (counts.get(match[0]) ?? 0) + 1);
  }
  return { counts, length };
}

/**
 * BM25 score of `query` tokens against one document. Non-terms contribute nothing (the corpus idf
 * is undefined for them), so an all-stopword query scores exactly 0 — the same gate the old
 * overlap≥1 rule enforced, but now a score also RANKS candidates instead of merely passing them.
 */
export function bm25Score(query: Iterable<string>, doc: Bm25Document, corpusLengthAvg: number): number {
  let score = 0;
  for (const term of query) {
    const tf = doc.counts.get(term);
    if (tf === undefined || tf === 0) continue;
    // Corpus size N=1 keeps the idf floor at ln(2)>0 — every real match scores positive.
    const idf = Math.log(2);
    const norm = corpusLengthAvg > 0 ? doc.length / corpusLengthAvg : 1;
    score += idf * (tf * (BM25_K1 + 1)) / (tf + BM25_K1 * (1 - BM25_B + BM25_B * norm));
  }
  return score;
}

/** Mean document length across the indexed corpus — the BM25 normalizer input. */
export function meanDocumentLength(docs: Iterable<Bm25Document>): number {
  let total = 0;
  let count = 0;
  for (const doc of docs) {
    total += doc.length;
    count += 1;
  }
  return count === 0 ? 0 : total / count;
}

/** Per-root lazy corpus index: hashed .txt files → indexed documents. Maintained incrementally on each load. */
interface Bm25Corpus {
  docs: Map<string, Bm25Document>;
}

const bm25Cache = new Map<string, Bm25Corpus>();

/**
 * Indexed documents across ALL cached corpora — the budget axis. Maintained exactly: +1 per newly
 * indexed file, -1 per dropped document (retention eviction), and the full corpus count when a root
 * leaves the cache. Healthy runs never look at it beyond the budget check below.
 */
let bm25CacheDocs = 0;

/**
 * Production ceiling on the whole cache. Per-root memory is already bounded by the retention cap,
 * so the unbounded axis is the number of roots accumulated over a process lifetime (vault switches,
 * parallel sessions, tests). The ceiling sits far above any realistic single-vault archive —
 * hundreds to low thousands of offload files — so healthy runs never evict; it only clips
 * pathological accumulation. Eviction is always safe: a miss rebuilds from disk, and names ARE
 * content hashes, so a rebuild can never diverge from what was evicted.
 */
const MAX_CACHED_DOCS = 12000;

/** Test seam: the ceiling is a module-level let so eviction can be exercised without writing
 * thousands of files. Production never touches the setter below. */
let maxCachedDocs = MAX_CACHED_DOCS;

/** Test support: current footprint of the corpus cache (roots and indexed documents). */
export function bm25CacheStats(): { roots: number; docs: number } {
  return { roots: bm25Cache.size, docs: bm25CacheDocs };
}

/** Test support: drop every cached corpus and reset the counter so each test starts clean. */
export function resetBm25Cache(): void {
  bm25Cache.clear();
  bm25CacheDocs = 0;
}

/** Test support: tighten the doc budget to exercise eviction cheaply. */
export function setBm25DocBudgetForTest(docs: number): void {
  maxCachedDocs = docs;
}

/** Re-insert so Map order stays oldest-first: the head of the cache is the least-recently-used root. */
function touchCorpus(root: string, corpus: Bm25Corpus): void {
  bm25Cache.delete(root);
  bm25Cache.set(root, corpus);
}

/**
 * Evicts least-recently-used roots (Map order) until the doc budget fits again. The root being
 * loaded is never a candidate — evicting it would just force an immediate rebuild. Deletion during
 * iteration is safe for Map. One diag line per eviction event, event-driven like every other line.
 */
function evictOverBudget(keepRoot: string): void {
  if (bm25CacheDocs <= maxCachedDocs) return;
  let evictedRoots = 0;
  let evictedDocs = 0;
  for (const [root, corpus] of bm25Cache) {
    if (bm25CacheDocs <= maxCachedDocs) break;
    if (root === keepRoot) continue;
    bm25Cache.delete(root);
    bm25CacheDocs -= corpus.docs.size;
    evictedRoots += 1;
    evictedDocs += corpus.docs.size;
  }
  if (evictedRoots > 0) {
    console.log(
      `[CtxZipper][diag] BM25 corpus cache: evicted ${evictedRoots} root(s), ${evictedDocs} indexed doc(s) over the ${maxCachedDocs}-doc budget — they rebuild from disk on next use`,
    );
  }
}

/**
 * Loads (or reuses) the corpus for one offload root — INCREMENTALLY. The old build re-indexed EVERY file
 * whenever a single file appeared or vanished, so once offloading trickled in, each query paid O(archive).
 * Now the cache is maintained in place: only files not yet indexed are read and added; entries whose file
 * is gone (retention evictions) are dropped. A steady round costs one readdir plus set bookkeeping — the
 * archive itself is never re-read. Cached keys stay valid across eviction+re-offload because a name IS the
 * content hash: same name always means identical bytes, so tokenization can never go stale. An unreadable
 * file stays absent from scoring and is simply retried on the next load — never fatal.
 */
async function loadCorpus(root: string): Promise<Bm25Corpus> {
  const cached = bm25Cache.get(root);
  let names: string[];
  try {
    names = (await fs.readdir(root)).filter(name => name.endsWith(".txt"));
  } catch {
    // Even a failed readdir used the cached corpus, so it counts as a recency touch.
    if (cached !== undefined) touchCorpus(root, cached);
    return cached ?? { docs: new Map() };
  }

  if (cached !== undefined) {
    // Additions: index only what the cache has never seen.
    const present = new Set<string>();
    for (const name of names) {
      const key = name.slice(0, -4);
      present.add(key);
      if (!cached.docs.has(key)) {
        try {
          cached.docs.set(key, bm25IndexDocument(stripOffloadHeader(await fs.readFile(path.join(root, name), "utf8"))));
          bm25CacheDocs += 1;
        } catch {
          // Unreadable file: absent from the corpus — its pointer will fail the score gate anyway.
        }
      }
    }
    // Removals: retention (or anything else) evicting files drops their entries in place. Checking every
    // cached key covers simultaneous add+remove rounds too, where sizes alone would look unchanged.
    for (const key of [...cached.docs.keys()]) {
      if (!present.has(key)) {
        cached.docs.delete(key);
        bm25CacheDocs -= 1;
      }
    }
    touchCorpus(root, cached);
    evictOverBudget(root);
    return cached;
  }

  const docs = new Map<string, Bm25Document>();
  for (const name of names) {
    try {
      docs.set(name.slice(0, -4), bm25IndexDocument(stripOffloadHeader(await fs.readFile(path.join(root, name), "utf8"))));
      bm25CacheDocs += 1;
    } catch {
      // Unreadable file: absent from the corpus — its pointer will fail the score gate below anyway.
    }
  }
  const corpus: Bm25Corpus = { docs };
  bm25Cache.set(root, corpus);
  evictOverBudget(root);
  return corpus;
}

export async function injectRelevantOffloads(
  vaultPath: string,
  messages: Array<ChatMessage>,
  fromIndex: number,
): Promise<{ messages: Array<ChatMessage>; stats: RehydrationStats }> {
  const stats: RehydrationStats = { rehydrated: 0, injectedChars: 0, refetchedHashes: [], degraded: false };
  try {
    let queryIndex = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].getRole() === "user") { queryIndex = i; break; }
    }
    if (queryIndex < 0) return { messages, stats };
    const wanted = wordTokens(messages[queryIndex].getText());
    if (wanted.size === 0) return { messages, stats };

    const root = offloadRoot(vaultPath);
    const corpus = await loadCorpus(root);
    const avgLength = meanDocumentLength(corpus.docs.values());
    const out = messages.slice();
    let budget = REHYDRATION_BUDGET_CHARS;

    for (let i = Math.max(0, fromIndex); i < out.length; i += 1) {
      if (budget <= 0 || out[i].getRole() !== "tool") continue;
      const results = out[i].getToolCallResults();
      if (results.length === 0) continue;

      let touched = false;
      const parts: Array<{ type: "toolCallResult"; toolCallId?: string; content: string }> = [];
      for (const result of results) {
        // Budget can run out MID-message (checked per message above, spent per result below). Remaining
        // pointers stay untouched instead of injecting an empty slice — "first 0 of N chars" would be a
        // pointer that reclaims nothing while still counting as a rehydration.
        if (budget <= 0) {
          parts.push({ ...(result.toolCallId !== undefined ? { toolCallId: result.toolCallId } : {}), type: "toolCallResult", content: result.content });
          continue;
        }
        if (!result.content.includes(POINTER_MARKER)) {
          parts.push({ ...(result.toolCallId !== undefined ? { toolCallId: result.toolCallId } : {}), type: "toolCallResult", content: result.content });
          continue;
        }
        const hashArr = result.content.match(/content-hash ([0-9a-f]{16})/);
        if (!hashArr) {
          parts.push({ ...(result.toolCallId !== undefined ? { toolCallId: result.toolCallId } : {}), type: "toolCallResult", content: result.content });
          continue;
        }
        const hash = hashArr[1];
        // BM25 gate (retrieval item A): full-body scoring replaces head-overlap counting — a term deep
        // in the file now counts, and boilerplate commonality no longer qualifies on its own.
        // The corpus is scored FIRST and the file is only read for actual matches: loadCorpus is
        // maintained incrementally, so a corpus hit is exactly "the offload file exists and is
        // readable". The old order hit the disk for EVERY pointer in the window on every post,
        // including the ones that would score 0 and stay untouched.
        const doc = corpus.docs.get(hash);
        const score = doc !== undefined ? bm25Score(wanted, doc, avgLength) : 0;
        if (doc === undefined || score <= 0) {
          parts.push({ ...(result.toolCallId !== undefined ? { toolCallId: result.toolCallId } : {}), type: "toolCallResult", content: result.content });
          continue;
        }
        let body: string | undefined;
        try {
          body = stripOffloadHeader(await fs.readFile(path.join(root, `${hash}.txt`), "utf8"));
        } catch {
          // Evicted between index and read — the pointer stays exactly as it was.
        }
        if (body === undefined) {
          parts.push({ ...(result.toolCallId !== undefined ? { toolCallId: result.toolCallId } : {}), type: "toolCallResult", content: result.content });
          continue;
        }
        const slice = safeSlice(body, budget); // surrogate-safe page-in head; lengths below adapt to what survived the cut
        parts.push({
          ...(result.toolCallId !== undefined ? { toolCallId: result.toolCallId } : {}),
          type: "toolCallResult",
          content: `[rehydrated from offload ${hash} — first ${slice.length} of ${body.length} chars, matched the current request]\n` + slice,
        });
        budget -= slice.length;
        stats.rehydrated += 1;
        stats.injectedChars += slice.length;
        stats.refetchedHashes.push(hash);
        touched = true;
      }
      if (touched) out[i] = SdkChatMessage.from({ role: "tool", content: parts });
    }

    if (stats.rehydrated > 0) {
      console.log(
        `[CtxZipper][diag] Rehydration: ${stats.rehydrated} offload(s), ~${stats.injectedChars} chars page-in matched the current request`,
      );
    }
    return { messages: out, stats };
  } catch (error) {
    // Degraded like everything else here: the pointer window still works verbatim.
    stats.degraded = true;
    console.log("[CtxZipper][diag] Rehydration DEGRADED:", error instanceof Error ? (error.stack || String(error)) : String(error));
    return { messages, stats };
  }
}

/** One ranked retrieval hit: the offload it came from, its score, and how much of its body was shown. */
export interface RecallHit {
  hash: string;
  score: number;
  charsShown: number;
  bodyChars: number;
}

/**
 * Explicit retrieval over this vault's offload archive (item 4B core): rank every archived file by BM25
 * against `query` and return the top-k hits WITH their bodies, capped by one REHYDRATION_BUDGET_CHARS
 * allowance shared across all hits. Same scorer, same corpus cache as automatic page-in — this is the
 * model-driven counterpart to injectRelevantOffloads' luck-based matching: instead of betting on lexical
 * overlap with the next user turn, the caller asks for what it needs mid-turn. Never throws; an unreadable
 * or missing root simply yields zero hits. Pure data out — formatting and honesty markers belong to callers.
 */
export async function recallOffloads(
  vaultPath: string,
  query: string,
  topK = 3,
): Promise<{ hits: RecallHit[]; bodies: Map<string, string>; scanned: number }> {
  const empty = { hits: [] as RecallHit[], bodies: new Map<string, string>(), scanned: 0 };
  try {
    const wanted = wordTokens(query);
    if (wanted.size === 0) return empty;

    const root = offloadRoot(vaultPath);
    const corpus = await loadCorpus(root);
    if (corpus.docs.size === 0) return empty;
    const avgLength = meanDocumentLength(corpus.docs.values());

    // Rank by score descending; ties keep Map insertion order for determinism. Non-terms stay out (score>0 gate).
    const ranked: Array<{ hash: string; doc: Bm25Document; score: number }> = [];
    for (const [hash, doc] of corpus.docs) {
      const score = bm25Score(wanted, doc, avgLength);
      if (score > 0) ranked.push({ hash, doc, score });
    }
    ranked.sort((a, b) => b.score - a.score);

    let budget = REHYDRATION_BUDGET_CHARS;
    const hits: RecallHit[] = [];
    const bodies = new Map<string, string>();
    for (const entry of ranked.slice(0, Math.max(1, topK))) {
      if (budget <= 0) break;
      let body: string | undefined;
      try {
        body = stripOffloadHeader(await fs.readFile(path.join(root, `${entry.hash}.txt`), "utf8"));
      } catch {
        continue; // Evicted or unreadable between index and read — skip silently, ranking already done.
      }
      const sliceChars = Math.min(budget, body.length);
      const shown = safeSlice(body, sliceChars); // surrogate-safe: recall bodies ride back into the live prompt
      hits.push({ hash: entry.hash, score: entry.score, charsShown: shown.length, bodyChars: body.length });
      bodies.set(entry.hash, shown);
      budget -= shown.length;
    }
    return { hits, bodies, scanned: corpus.docs.size };
  } catch {
    // Retrieval is best-effort by contract — a failed recall yields no hits, never an error into the loop.
    return empty;
  }
}