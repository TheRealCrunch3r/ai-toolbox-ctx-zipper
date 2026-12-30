import { type ChatMessage, ChatMessage as SdkChatMessage } from "@lmstudio/sdk";
import * as fs from "fs/promises";
import * as path from "path";
import { stateDir } from "./archive";
import { hashOf } from "./compaction";
import { fullMessageText } from "./sdkPort";
import { safeSlice } from "./textSafety";
import { withFileLock, writeTextAtomic } from "./fileStore";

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

function addPointerHashes(text: string, hashes: Set<string>): void {
  for (const match of text.matchAll(/content-hash ([0-9a-f]{16})/g)) {
    if (match[1] !== undefined) hashes.add(match[1]);
  }
  // Rehydrated pointers use a different label but still own a live body reference.
  for (const match of text.matchAll(/\[rehydrated from offload ([0-9a-f]{16})/g)) {
    if (match[1] !== undefined) hashes.add(match[1]);
  }
}

/**
 * Finds bodies referenced outside the offload directory. Retention is rare (only over the cap), so
 * scanning the small set of durable text stores is preferable to risking a pointer with no body.
 * An unreadable store aborts retention: failing open would risk deleting the only verbatim copy.
 */
async function referencedHashes(root: string, messages: Array<ChatMessage>): Promise<Set<string>> {
  const hashes = new Set<string>();
  for (const message of messages) addPointerHashes(fullMessageText(message), hashes);

  const stateRoot = path.dirname(root);
  const visit = async (directory: string): Promise<void> => {
    const listing = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of listing) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (path.resolve(full) === path.resolve(root)) continue;
        await visit(full);
      } else if (entry.isFile() && /\.(?:json|jsonl|md|txt)$/i.test(entry.name)) {
        addPointerHashes(await fs.readFile(full, "utf8"), hashes);
      }
    }
  };
  await visit(stateRoot);
  return hashes;
}

/**
 * Keeps the offload store bounded without deleting a body that a live pointer still needs. Returns
 * undefined when there is nothing to report or no safe deletion was possible.
 */
async function enforceRetention(root: string, messages: Array<ChatMessage>): Promise<RetentionReport | undefined> {
  let entries: Array<{ name: string }>;
  try {
    const listing = await fs.readdir(root, { withFileTypes: true });
    entries = listing.filter(e => e.isFile()).map(e => ({ name: e.name }));
  } catch {
    return undefined;
  }

  const files: Array<TrackedFile> = [];
  let totalBytes = 0;
  for (const entry of entries) {
    if (!/^[0-9a-f]{16}\.txt$/.test(entry.name)) continue;
    const full = path.join(root, entry.name);
    try {
      const stat = await fs.stat(full);
      files.push({ name: entry.name, path: full, bytes: Number(stat.size), mtimeMs: Number(stat.mtimeMs) });
      totalBytes += stat.size;
    } catch {
      // Vanished between readdir and now — there is no body left to protect.
    }
  }

  if (files.length === 0 || totalBytes <= RETENTION_CAP_BYTES) return undefined;
  const referenced = await referencedHashes(root, messages);
  files.sort((a, b) => a.mtimeMs - b.mtimeMs);

  let freedBytes = 0;
  const deletedNames: string[] = [];
  for (const file of files) {
    if (totalBytes <= RETENTION_CAP_BYTES) break;
    const hash = file.name.slice(0, -".txt".length);
    if (referenced.has(hash)) continue;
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
    if (totalBytes > RETENTION_CAP_BYTES) {
      console.log("[CtxZipper][diag] Retention left referenced offload bodies in place; store remains above cap.");
    }
    return undefined;
  }

  const removedNote = deletedNames.length <= 3 ? ` [${deletedNames.join(", ")}]` : "";
  console.log(
    `[CtxZipper][diag] Retention: offload store over the ${(RETENTION_CAP_BYTES / (1024 * 1024)).toFixed(0)} MiB cap — ` +
      `removed ${deletedNames.length} unreferenced file(s)${removedNote}, freed ~${Math.round(freedBytes / 1024)} KiB`,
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

function offloadHeader(hash: string, bytes: number): string {
  return `# Offloaded tool output (content-hash ${hash}, ${bytes} bytes)\n# Written by ai-toolbox-ctx-zipper — verbatim, do not edit.\n\n`;
}

function offloadFileText(hash: string, bytes: number, body: string): string {
  return offloadHeader(hash, bytes) + body;
}

interface VerifiedOffloadBody {
  body: string;
  bytes: number;
}

/** Validate the complete on-disk format before any existing body is reused or injected. */
function verifiedOffloadBody(fileText: string, expectedHash: string): VerifiedOffloadBody | undefined {
  const header = /^# Offloaded tool output \(content-hash ([0-9a-f]{16}), ([0-9]+) bytes\)\n# Written by ai-toolbox-ctx-zipper — verbatim, do not edit\.\n\n/.exec(fileText);
  if (header === null || header[1] !== expectedHash) return undefined;
  const bytes = Number(header[2]);
  const body = fileText.slice(header[0].length);
  // Canonical header text, byte count, and the complete body hash all have to agree.
  if (header[0] !== offloadHeader(expectedHash, bytes)) return undefined;
  if (!Number.isSafeInteger(bytes) || bytes !== Buffer.byteLength(body, "utf8")) return undefined;
  if (hashOf(body) !== expectedHash) return undefined;
  return { body, bytes };
}

/** Read and validate one complete offload body; foreign or corrupt files are never trusted. */
async function readVerifiedOffloadBody(root: string, hash: string): Promise<VerifiedOffloadBody | undefined> {
  try {
    return verifiedOffloadBody(await fs.readFile(path.join(root, `${hash}.txt`), "utf8"), hash);
  } catch {
    return undefined;
  }
}

/** Count only complete, hash-valid bodies that recall can actually search. */
export async function offloadArchiveStats(vaultPath: string): Promise<{ count: number; bytes: number }> {
  const root = offloadRoot(vaultPath);
  try {
    const names = (await fs.readdir(root)).filter(name => /^[0-9a-f]{16}\.txt$/.test(name));
    let count = 0;
    let bytes = 0;
    for (const name of names) {
      const hash = name.slice(0, -4);
      const verified = await readVerifiedOffloadBody(root, hash);
      if (verified === undefined) continue;
      count += 1;
      bytes += Buffer.byteLength(offloadFileText(hash, verified.bytes, verified.body), "utf8");
    }
    return { count, bytes };
  } catch {
    return { count: 0, bytes: 0 };
  }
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
        const expectedText = offloadFileText(hash, bytes, result.content);
        // Same content → same file, but existence is not proof. Read the complete file and validate
        // its canonical header, byte count, body, and hash before reusing it; repair mismatches atomically.
        await withFileLock(file, async () => {
          let existingText: string | undefined;
          try {
            existingText = await fs.readFile(file, "utf8");
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
          const existing = existingText === undefined ? undefined : verifiedOffloadBody(existingText, hash);
          if (existing !== undefined && existing.bytes === bytes && existing.body === result.content) return;
          await writeTextAtomic(file, expectedText);
        });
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
      stats.pruned = await enforceRetention(offloadRoot(vaultPath), out);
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

interface OffloadPointer {
  hash: string;
  bytes: number;
}

/** Accept only the complete pointer emitted by pointerText, not a marker embedded in ordinary output. */
function parseOffloadPointer(content: string): OffloadPointer | undefined {
  const lines = content.split("\n");
  if (lines.length < 5) return undefined;
  const heading = /^\[tool output offloaded — ([0-9]+) bytes, content-hash ([0-9a-f]{16})\]$/.exec(lines[0] ?? "");
  const previewHeading = /^--- first ([0-9]+) characters ---$/.exec(lines[3] ?? "");
  if (heading === null || previewHeading === null) return undefined;
  const hash = heading[2];
  if (hash === undefined) return undefined;
  const bytes = Number(heading[1]);
  const previewLength = Number(previewHeading[1]);
  if (!Number.isSafeInteger(bytes) || !Number.isSafeInteger(previewLength)) return undefined;
  if (lines[1] !== `Full text saved to: .context-zipper-offload\\${hash}.txt`) return undefined;
  if (lines[2] !== "Read that file if this result is needed; do not guess its contents.") return undefined;
  // The preview may contain newlines, so everything after the preview heading is the preview.
  // Its declared length must account for the entire remainder; arbitrary trailing content is rejected.
  if (lines.slice(4).join("\n").length !== previewLength) return undefined;
  return { hash, bytes };
}

/** Build a page whose header, newline, and surrogate-safe body slice all fit the remaining budget. */
function rehydratedPage(hash: string, body: string, budget: number): string | undefined {
  let slice = safeSlice(body, budget);
  while (true) {
    const header = `[rehydrated from offload ${hash} — first ${slice.length} of ${body.length} chars, matched the current request]`;
    const content = `${header}\n${slice}`;
    if (content.length <= budget) return content;
    if (slice.length === 0) return undefined;
    const excess = content.length - budget;
    slice = safeSlice(body, Math.max(0, slice.length - excess));
  }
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
  /** File stat signatures detect replacement before a cached ranking entry is reused. */
  signatures: Map<string, string>;
}

const bm25Cache = new Map<string, Bm25Corpus>();

// A root can be requested by concurrent replies. Without this registry both callers build the
// same corpus and increment the global document counter twice, even though the cache has one entry.
const corpusLoads = new Map<string, Promise<Bm25Corpus>>();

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

/** Re-insert so Map order stays oldest-first: the head of the cache is the least-recently-used root.
 *  Also enforces the counter invariant (bm25CacheDocs == Σ docs.size over the map) on every
 *  (re)insertion: a root evicted while this load was in flight had its docs removed from the count
 *  with it (evictOverBudget), and a plain re-insert would leave the count short — later re-eviction
 *  would decrement twice, drive the counter negative, and disable eviction for the process lifetime
 *  (bm25CacheDocs <= maxCachedDocs would then always hold). The delta form also keeps a replaced
 *  corpus (same root, newer object) from double-counting. */
function touchCorpus(root: string, corpus: Bm25Corpus): void {
  const existing = bm25Cache.get(root);
  if (existing !== corpus) {
    bm25CacheDocs += corpus.docs.size - (existing?.docs.size ?? 0);
  }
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

/** Stats let an incremental load notice replacement without re-reading unchanged bodies. */
function statSignature(stat: { size: number; mtimeMs: number; ctimeMs: number }): string {
  return `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

/**
 * Loads (or reuses) the corpus for one offload root — INCREMENTALLY. Only new or changed files are read;
 * every indexed body must pass the complete header, byte-count, and content-hash validation. File stat
 * signatures detect replacement, while removals drop stale ranking entries. Unreadable or corrupt files
 * stay absent from scoring and are retried on a later load, never fatal.
 */
function loadCorpus(root: string): Promise<Bm25Corpus> {
  const pending = corpusLoads.get(root);
  if (pending !== undefined) return pending;

  const loading = loadCorpusInner(root);
  corpusLoads.set(root, loading);
  const cleanup = (): void => {
    if (corpusLoads.get(root) === loading) corpusLoads.delete(root);
  };
  void loading.then(cleanup, cleanup);
  return loading;
}

async function loadCorpusInner(root: string): Promise<Bm25Corpus> {
  const cached = bm25Cache.get(root);
  let names: string[];
  try {
    names = (await fs.readdir(root)).filter(name => /^[0-9a-f]{16}\.txt$/.test(name));
  } catch {
    // Even a failed readdir used the cached corpus, so it counts as a recency touch.
    if (cached !== undefined) touchCorpus(root, cached);
    return cached ?? { docs: new Map(), signatures: new Map() };
  }

  if (cached !== undefined) {
    const present = new Set<string>();
    for (const name of names) {
      const key = name.slice(0, -4);
      present.add(key);
      let signature: string;
      try {
        signature = statSignature(await fs.stat(path.join(root, name)));
      } catch {
        if (cached.docs.delete(key)) bm25CacheDocs -= 1;
        cached.signatures.delete(key);
        continue;
      }
      if (cached.docs.has(key) && cached.signatures.get(key) === signature) continue;

      const verified = await readVerifiedOffloadBody(root, key);
      if (verified === undefined) {
        if (cached.docs.delete(key)) bm25CacheDocs -= 1;
        cached.signatures.delete(key);
        continue;
      }
      if (!cached.docs.has(key)) bm25CacheDocs += 1;
      cached.docs.set(key, bm25IndexDocument(verified.body));
      cached.signatures.set(key, signature);
    }
    // Retention (or anything else) evicting files drops their entries in place.
    for (const key of [...cached.docs.keys()]) {
      if (!present.has(key)) {
        cached.docs.delete(key);
        cached.signatures.delete(key);
        bm25CacheDocs -= 1;
      }
    }
    for (const key of [...cached.signatures.keys()]) {
      if (!present.has(key)) cached.signatures.delete(key);
    }
    touchCorpus(root, cached);
    evictOverBudget(root);
    return cached;
  }

  const docs = new Map<string, Bm25Document>();
  const signatures = new Map<string, string>();
  for (const name of names) {
    const key = name.slice(0, -4);
    try {
      const signature = statSignature(await fs.stat(path.join(root, name)));
      const verified = await readVerifiedOffloadBody(root, key);
      if (verified === undefined) continue;
      docs.set(key, bm25IndexDocument(verified.body));
      signatures.set(key, signature);
      bm25CacheDocs += 1;
    } catch {
      // Unreadable or corrupt file: absent from the corpus and retried on a later load.
    }
  }
  const corpus: Bm25Corpus = { docs, signatures };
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
        const pointer = parseOffloadPointer(result.content);
        if (pointer === undefined) {
          parts.push({ ...(result.toolCallId !== undefined ? { toolCallId: result.toolCallId } : {}), type: "toolCallResult", content: result.content });
          continue;
        }
        const hash = pointer.hash;
        // BM25 gate (retrieval item A): full-body scoring replaces head-overlap counting — a term deep
        // in the file now counts, and boilerplate commonality no longer qualifies on its own.
        // The corpus selects candidates first; the complete file is re-read and hash-validated below
        // before any replacement, so a stale or corrupt index entry cannot authorize an injection.
        const doc = corpus.docs.get(hash);
        const score = doc !== undefined ? bm25Score(wanted, doc, avgLength) : 0;
        if (doc === undefined || score <= 0) {
          parts.push({ ...(result.toolCallId !== undefined ? { toolCallId: result.toolCallId } : {}), type: "toolCallResult", content: result.content });
          continue;
        }
        let body: string | undefined;
        try {
          const verified = await readVerifiedOffloadBody(root, hash);
          body = verified !== undefined && verified.bytes === pointer.bytes ? verified.body : undefined;
        } catch {
          // Evicted, unreadable, or changed between index and read — the pointer stays exactly as it was.
        }
        if (body === undefined) {
          parts.push({ ...(result.toolCallId !== undefined ? { toolCallId: result.toolCallId } : {}), type: "toolCallResult", content: result.content });
          continue;
        }
        const injected = rehydratedPage(hash, body, budget);
        if (injected === undefined) {
          parts.push({ ...(result.toolCallId !== undefined ? { toolCallId: result.toolCallId } : {}), type: "toolCallResult", content: result.content });
          continue;
        }
        parts.push({
          ...(result.toolCallId !== undefined ? { toolCallId: result.toolCallId } : {}),
          type: "toolCallResult",
          content: injected,
        });
        budget -= injected.length;
        stats.rehydrated += 1;
        stats.injectedChars += injected.length;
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
  const limit = Number.isFinite(topK) ? Math.max(0, Math.floor(topK)) : 0;
  if (limit === 0) return empty;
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
    for (const entry of ranked.slice(0, limit)) {
      if (budget <= 0) break;
      // Revalidate at the point of use too: a file can change after the corpus was indexed.
      const verified = await readVerifiedOffloadBody(root, entry.hash);
      if (verified === undefined) continue;
      const body = verified.body;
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