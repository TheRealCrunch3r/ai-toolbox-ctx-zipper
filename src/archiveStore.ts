import { type ChatMessage } from "@lmstudio/sdk";
import * as fs from "fs/promises";
import * as path from "path";
import { stateDir } from "./archive";
import { fullMessageText, messageSnapshot } from "./sdkPort";
import { setBoundedMapEntry, withFileLock, writeJsonAtomic, writeTextAtomic } from "./fileStore";

/**
 * The append-only log of messages that left the model's context, one conversation per file. This is what
 * makes compaction reversible: the summary in ai-toolbox-ctx-zipper.json says what was condensed, this
 * store keeps every message as it actually was — so "undo the last compaction" or "show me the original
 * wording" stays answerable instead of being a lost cause.
 *
 * The format is JSON Lines on purpose (the shape Redis's context-compaction reference uses):
 *  - append-only: one fs.appendFile per compaction, never a rewrite — a half-written crash loses at most
 *    the last batch, and only because we write batches in order;
 *  - line-at-a-time parseable: a corrupt tail does not take the readable prefix with it (a JSON document
 *    would);
 *  - cheap to extend: later phases append new record types without migrating anything.
 */

const STORE_DIR_NAME = ".context-zipper-archive";
const STORE_VERSION = 1;

/** Per-conversation ceiling on the verbatim store, mirroring offload's retention cap. Unlike
 * content-addressed offload files there is nothing here to garbage-collect safely: dropping the oldest
 * records would destroy the only verbatim copy of "what was actually said", so an over-cap store pauses
 * archiving (surfaced in-chat) instead of degrading into silent data loss. */
export const MAX_STORE_BYTES = 50 * 1024 * 1024; // 50 MiB per conversation

/** Projected UTF-8 byte size after a write; a rewrite replaces the old file instead of adding to it. */
function projectedStoreSize(currentSize: number, content: string, rewrite: boolean): number {
  return (rewrite ? 0 : currentSize) + Buffer.byteLength(content, "utf8");
}

/** First line of every store file. `type` lets a reader tell the header from records without guessing. */
interface StoreHeader {
  type: "header";
  version: number;
  fingerprint: string;
  createdAt: string;
}

/** One archived message. `seq` orders appends, `index` is the message's position in the live history —
 * both matter for dedup and for reading a stretch back out. `text` remains the readable text/result
 * projection; `content` is the versioned canonical snapshot of every SDK part, including request
 * arguments, result payloads, and file identity/metadata. File bytes themselves require an SDK client. */
interface StoreRecord {
  type: "record";
  seq: number;
  index: number;
  role: string;
  text: string;
  calls?: Array<{ id?: string; name: string }>;
  contentVersion?: 2;
  content?: unknown;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isStoreHeader(value: unknown): value is StoreHeader {
  return (
    isObject(value) &&
    value.type === "header" &&
    typeof value.version === "number" &&
    Number.isSafeInteger(value.version) &&
    typeof value.fingerprint === "string" &&
    typeof value.createdAt === "string"
  );
}

function isStoreRecord(value: unknown): value is StoreRecord {
  if (!isObject(value)) return false;
  if (
    value.type !== "record" ||
    typeof value.seq !== "number" ||
    !Number.isSafeInteger(value.seq) ||
    value.seq < 0 ||
    typeof value.index !== "number" ||
    !Number.isSafeInteger(value.index) ||
    value.index < 0 ||
    typeof value.role !== "string" ||
    typeof value.text !== "string"
  ) {
    return false;
  }
  if (value.calls !== undefined) {
    const validCalls =
      Array.isArray(value.calls) &&
      value.calls.every((call: unknown) => {
        if (!isObject(call)) return false;
        return (call.id === undefined || typeof call.id === "string") && typeof call.name === "string";
      });
    if (!validCalls) return false;
  }
  const hasContent = Object.prototype.hasOwnProperty.call(value, "content");
  if (value.contentVersion === undefined) return !hasContent;
  return value.contentVersion === 2 && hasContent;
}

export interface ArchiveStoreResult {
  /** false only when the file could not be written at all — then compaction continues and the caller
   * reports "archive degraded" instead of failing the user's reply. */
  ok: boolean;
  file: string;
  appended: number;
  skipped: number;
  /** True when the store is at MAX_STORE_BYTES or the next write would reach it, and nothing was archived this pass —
   * archiving is paused for this conversation until it ages out below the cap. Not an error, and never
   * surfaced as "archive degraded": the file simply stayed put while the log catches up to reality. */
  paused?: boolean;
  reason?: string;
}

/** Where one conversation's store lives: beside the vault archive when a vault is configured, otherwise
 * in this plugin's own data area (the same rulebook state records use — see stateDir). */
export function storePath(vaultPath: string, fingerprintKey: string): string {
  // Conversation keys become filenames; reject traversal, separators, drive syntax, and empty keys.
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(fingerprintKey)) {
    throw new Error("unsafe archive store key: expected a safe filename");
  }
  const dir = vaultPath !== "" ? path.join(vaultPath, STORE_DIR_NAME) : stateDir(vaultPath);
  return path.join(dir, `${fingerprintKey}.jsonl`);
}

/** Reads a store file back into its parts. A line that will not parse or has an invalid shape ends the scan there: everything
 * before it was written by completed appends and is good; the tail is either empty (nothing lost) or the
 * remnant of an append killed mid-write or a malformed record — recoverable up to this point. */
export async function readStore(
  file: string,
): Promise<{ header?: StoreHeader; records: Array<StoreRecord>; truncatedTail: boolean }> {
  const empty = { records: [], truncatedTail: false };
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return empty;
    throw error;
  }

  const records: Array<StoreRecord> = [];
  let header: StoreHeader | undefined;
  let truncatedTail = false;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isStoreHeader(parsed)) header = parsed;
      else if (isStoreRecord(parsed)) records.push(parsed);
      else {
        truncatedTail = true;
        break;
      }
    } catch {
      truncatedTail = true;
      break;
    }
  }
  return { ...(header !== undefined ? { header } : {}), records, truncatedTail };
}

/** One stored message record: `seq` orders appends, `index` is the message's live-history position. */
function buildRecord(message: ChatMessage, seq: number, index: number): StoreRecord {
  const snapshot = messageSnapshot(message);
  const record: StoreRecord = {
    type: "record",
    seq,
    index,
    role: snapshot.role,
    text: fullMessageText(message),
    contentVersion: 2,
    content: snapshot.content,
  };
  const calls = message.getToolCallRequests();
  if (calls.length > 0) {
    record.calls = calls.map(call => ({ ...(call.id !== undefined ? { id: call.id } : {}), name: call.name }));
  }
  return record;
}

function sameMessageContent(a: StoreRecord, b: StoreRecord): boolean {
  if (a.role !== b.role || a.text !== b.text) return false;
  const aCalls = a.calls ?? [];
  const bCalls = b.calls ?? [];
  const callsMatch =
    aCalls.length === bCalls.length &&
    aCalls.every((call, callIndex) => {
      const other = bCalls[callIndex];
      return other !== undefined && call.id === other.id && call.name === other.name;
    });
  if (!callsMatch) return false;
  // Legacy records have no complete snapshot. Never use them to suppress a new version: doing so
  // could hide changed request arguments or attachments that the old record never captured.
  if (a.contentVersion !== 2 || b.contentVersion !== 2) return false;
  return JSON.stringify(a.content) === JSON.stringify(b.content);
}

/**
 * Process-level watermark of what this process has appended to each store file. Consecutive compactions
 * of one chat append strictly higher indices, so when the watermark proves no overlap is possible the
 * whole-file dedup/seq scan can be skipped (a 50 MiB store would otherwise be re-read and re-parsed on
 * EVERY append). The watermark is an optimization, never a source of truth: it only ever enables the
 * fast path when (a) the file demonstrably exists (the stat above), (b) it was written by a completed
 * append in this process (so its header is compatible), and (c) the incoming baseIndex sits strictly
 * above everything stored. Any overlap, a restart (empty memo), or a missing file falls through to the
 * full read — correctness never depends on the memo.
 */
interface WatermarkMemo {
  lastAppendedIndex: number;
  lastSeq: number;
  fingerprint: string;
  storeSize: number;
  storeMtimeMs: number;
}

const watermarks = new Map<string, WatermarkMemo>();
const MAX_WATERMARK_ENTRIES = 512;

/** On-disk twin of the in-memory watermark (P7): the memo dies with the process, so the first append
 * after a restart would otherwise re-read the whole store just to re-derive what the last process
 * already knew. The sidecar lets the next process pick up exactly where the last one stopped — but
 * adoption is strict: it is trusted only while it names this fingerprint, this store version, and the
 * store file's CURRENT stat matches what the sidecar recorded (size + mtime). Any external touch
 * (another writer, a restore, a manual edit) breaks the match and drops the append to the full read,
 * so the sidecar can never vouch for a file that changed since it was written. */
const WATERMARK_SIDECAR_SUFFIX = ".watermark.json";

interface WatermarkSidecar {
  fingerprint: string;
  version: number;
  lastAppendedIndex: number;
  lastSeq: number;
  storeSize: number;
  storeMtimeMs: number;
}

function sidecarPath(file: string): string {
  return `${file}${WATERMARK_SIDECAR_SUFFIX}`;
}

/** Best-effort sidecar read: a missing, corrupt, or foreign-format file reads as "nothing to adopt". */
async function readSidecar(file: string): Promise<WatermarkSidecar | undefined> {
  try {
    const parsed = JSON.parse(await fs.readFile(sidecarPath(file), "utf8")) as WatermarkSidecar;
    if (
      parsed.version === STORE_VERSION &&
      typeof parsed.fingerprint === "string" &&
      Number.isSafeInteger(parsed.lastAppendedIndex) &&
      parsed.lastAppendedIndex >= 0 &&
      Number.isSafeInteger(parsed.lastSeq) &&
      parsed.lastSeq >= 0 &&
      Number.isSafeInteger(parsed.storeSize) &&
      parsed.storeSize >= 0 &&
      typeof parsed.storeMtimeMs === "number" &&
      Number.isFinite(parsed.storeMtimeMs)
    ) {
      return parsed;
    }
  } catch {
    // Missing or unreadable — the full read path is the fallback anyway.
  }
  return undefined;
}

/**
 * A sidecar is only a hint. Before it can authorize the scan-free path, re-read the store and require
 * its compatible header, a readable tail, and maxima exactly equal to the claimed watermark. This
 * rejects forged/negative watermarks and prevents duplicate sequence numbers after a restart.
 */
async function sidecarMatchesStore(
  file: string,
  fingerprintKey: string,
  sidecar: WatermarkSidecar,
): Promise<boolean> {
  try {
    const { header, records, truncatedTail } = await readStore(file);
    if (truncatedTail || header === undefined || header.version !== STORE_VERSION || header.fingerprint !== fingerprintKey) {
      return false;
    }
    if (records.length === 0) return false;
    let maxSeq = -1;
    let maxIndex = -1;
    for (const record of records) {
      maxSeq = Math.max(maxSeq, record.seq);
      maxIndex = Math.max(maxIndex, record.index);
    }
    return maxSeq === sidecar.lastSeq && maxIndex === sidecar.lastAppendedIndex;
  } catch {
    return false;
  }
}

/** Best-effort sidecar write after a completed append: records the file's stat at that moment, so a
 * later process adopts only while nothing touched the store since. A failing write never costs the
 * user their message — the in-memory watermark keeps working in this process regardless. */
async function writeSidecar(file: string, fingerprintKey: string, lastAppendedIndex: number, lastSeq: number): Promise<void> {
  try {
    const stat = await fs.stat(file);
    const sidecar: WatermarkSidecar = {
      fingerprint: fingerprintKey,
      version: STORE_VERSION,
      lastAppendedIndex,
      lastSeq,
      storeSize: stat.size,
      storeMtimeMs: stat.mtimeMs,
    };
    await writeJsonAtomic(sidecarPath(file), sidecar);
  } catch {
    // Best-effort by design — same rule as everything else in this module.
  }
}

/** Refresh the process memo from the file's current stat after a completed write. If the stat cannot
 * be obtained, drop the memo: the next append must use the full read rather than trust a stale mark. */
async function updateWatermark(
  file: string,
  fingerprintKey: string,
  lastAppendedIndex: number,
  lastSeq: number,
): Promise<void> {
  try {
    const stat = await fs.stat(file);
    setBoundedMapEntry(
      watermarks,
      file,
      {
        lastAppendedIndex,
        lastSeq,
        fingerprint: fingerprintKey,
        storeSize: stat.size,
        storeMtimeMs: stat.mtimeMs,
      },
      MAX_WATERMARK_ENTRIES,
    );
    await writeSidecar(file, fingerprintKey, lastAppendedIndex, lastSeq);
  } catch {
    watermarks.delete(file);
  }
}

/** Test support: drop the process-level watermark memo so a test can simulate a fresh process picking
 * the watermark back up from the sidecar. Production never calls this. */
export function resetWatermarksForTest(): void {
  watermarks.clear();
}

/**
 * Appends the messages about to leave the context to their conversation's store. The handler calls this
 * BEFORE saveRecord advances splitIndex — that order is an invariant, not a preference: if state said
 * "already compacted" while the log had not caught up yet, a crash in between would silently delete the
 * only verbatim copy of those messages from every recovery path there are.
 *
 * Dedup runs on index plus message content: an identical replay over overlapping ranges — e.g. after
 * a failed saveRecord retry — converges instead of duplicating. A different message at an existing
 * index is appended as a new version so both verbatim versions survive. New records take seq strictly
 * above everything seen, so append order survives even if indices were ever reused across stores.
 */
export async function appendMessages(
  file: string,
  fingerprintKey: string,
  messages: Array<ChatMessage>,
  baseIndex: number,
): Promise<ArchiveStoreResult> {
  const result: ArchiveStoreResult = { ok: false, file, appended: 0, skipped: 0 };
  try {
    // The read, append/rewrite, watermark, and sidecar form one transaction. Locking only the final
    // write would still allow two processes to choose the same sequence numbers or lose an append.
    await withFileLock(file, async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });

    // Retention cap (mirrors the offload store's ceiling): when this conversation's verbatim log has
    // grown past it, pause archiving for this chat instead of quietly thinning it — these records are
    // the only verbatim copy "what was actually said" exists in. The caller turns `paused` into a
    // visible in-chat note; nothing about that promise is left to whether the file shrinks again.
    let storeSize = 0;
    let storeMtimeMs = 0;
    let fileExists = false;
    try {
      const stat = await fs.stat(file);
      storeSize = stat.size;
      storeMtimeMs = stat.mtimeMs;
      fileExists = true;
    } catch (statError) {
      if ((statError as NodeJS.ErrnoException).code !== "ENOENT") throw statError;
    }
    if (storeSize >= MAX_STORE_BYTES && messages.length > 0) {
      result.paused = true;
      result.ok = true;
      return;
    }

    // Restart adoption (P7): with no in-memory memo yet, the sidecar can hand this process the last
    // process's watermark — but only while the file's stat still matches exactly what the sidecar
    // recorded. The store is also re-read and its actual seq/index maxima must match before adoption;
    // any drift or forged mark leaves the memo unset and falls to the full read below.
    if (fileExists && messages.length > 0 && watermarks.get(file) === undefined) {
      const sidecar = await readSidecar(file);
      if (
        sidecar !== undefined &&
        sidecar.fingerprint === fingerprintKey &&
        sidecar.storeSize === storeSize &&
        sidecar.storeMtimeMs === storeMtimeMs &&
        await sidecarMatchesStore(file, fingerprintKey, sidecar)
      ) {
        setBoundedMapEntry(
          watermarks,
          file,
          {
            lastAppendedIndex: sidecar.lastAppendedIndex,
            lastSeq: sidecar.lastSeq,
            fingerprint: fingerprintKey,
            storeSize: sidecar.storeSize,
            storeMtimeMs: sidecar.storeMtimeMs,
          },
          MAX_WATERMARK_ENTRIES,
        );
      }
    }

    // Watermark fast path: no overlap possible and the file's header already proven compatible —
    // append directly, skipping the whole-file read (see the watermark note above for the guarantees).
    const mark = watermarks.get(file);
    if (
      fileExists &&
      mark !== undefined &&
      mark.fingerprint === fingerprintKey &&
      mark.storeSize === storeSize &&
      mark.storeMtimeMs === storeMtimeMs &&
      messages.length > 0 &&
      baseIndex > mark.lastAppendedIndex
    ) {
      const fastLines: Array<string> = [];
      for (let offset = 0; offset < messages.length; offset += 1) {
        const message = messages[offset];
        fastLines.push(JSON.stringify(buildRecord(message, mark.lastSeq + 1 + offset, baseIndex + offset)));
      }
      const content = `${fastLines.join("\n")}\n`;
      if (projectedStoreSize(storeSize, content, false) >= MAX_STORE_BYTES) {
        result.paused = true;
        result.ok = true;
        return;
      }
      result.appended = messages.length;
      await fs.appendFile(file, content, "utf8");
      const nextIndex = baseIndex + messages.length - 1;
      const nextSeq = mark.lastSeq + messages.length;
      await updateWatermark(file, fingerprintKey, nextIndex, nextSeq);
      result.ok = true;
      return;
    }

    let header: StoreHeader | undefined;
    let records: Array<StoreRecord> = [];
    let truncatedTail = false;
    try {
      ({ header, records, truncatedTail } = await readStore(file));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    // Never "repair" a non-empty archive by discarding unreadable or foreign bytes. A malformed tail
    // makes later records unreachable to the line reader, and an incompatible header may belong to a
    // different conversation. Fail closed and leave the original file byte-for-byte intact; the caller
    // reports archive-failed instead of claiming that the new messages were preserved.
    const compatible =
      header !== undefined && header.version === STORE_VERSION && header.fingerprint === fingerprintKey;
    if (fileExists && storeSize > 0 && (!compatible || truncatedTail)) {
      result.reason = truncatedTail
        ? "archive contains malformed content; manual recovery required; original file preserved"
        : "archive header is missing, incompatible, or belongs to another fingerprint; original file preserved";
      return;
    }
    // Only a missing or zero-byte file is initialized from scratch. A valid existing store is appended
    // to; no non-empty incompatible store is ever rewritten here.
    const rewrite = !fileExists || storeSize === 0;
    const keptRecords = compatible ? records : [];
    const recordsByIndex = new Map<number, Array<StoreRecord>>();
    for (const record of keptRecords) {
      const atIndex = recordsByIndex.get(record.index);
      if (atIndex === undefined) recordsByIndex.set(record.index, [record]);
      else atIndex.push(record);
    }
    let nextSeq = keptRecords.reduce((max, record) => Math.max(max, record.seq), 0) + 1;

    const lines: Array<string> = [];
    if (rewrite) {
      lines.push(
        JSON.stringify({
          type: "header",
          version: STORE_VERSION,
          fingerprint: fingerprintKey,
          createdAt: new Date().toISOString(),
        } satisfies StoreHeader),
      );
      // This branch is limited to a missing or zero-byte file. Non-empty malformed/foreign files were
      // rejected above, so no readable or foreign record is discarded by a repair rewrite.
      for (const record of keptRecords) {
        lines.push(JSON.stringify(record));
      }
    }

    // Watermark correctness: when EVERY message dedup-skips (a repeated append of an already-stored range —
    // e.g. after a failed saveRecord retry), no record is built and a 0 seed would leave highestSeq at 0.
    // The watermark write below would then claim lastSeq 0 while the file holds seq 1..N, and the next
    // fast-path append (baseIndex above everything stored) computes `lastSeq + 1 + offset` = 1..N again —
    // duplicating existing seq numbers. Seed with the highest seq the file actually holds: nextSeq - 1 is
    // the max kept seq (0 when nothing was kept, e.g. a rewrite-from-scratch).
    let highestSeq = nextSeq - 1;
    messages.forEach((message, offset) => {
      const index = baseIndex + offset;
      const record = buildRecord(message, nextSeq, index);
      const existing = recordsByIndex.get(index) ?? [];
      if (existing.some(stored => sameMessageContent(stored, record))) {
        result.skipped += 1;
        return;
      }
      existing.push(record);
      recordsByIndex.set(index, existing);
      nextSeq += 1;
      highestSeq = record.seq;
      lines.push(JSON.stringify(record));
    });

    // Appended counts records, not the header line a rewrite may have prepended.
    result.appended = messages.length - result.skipped;

    if (lines.length > 0) {
      const content = lines.join("\n") + "\n";
      // Appends add to the current file; rewrites replace it, so only the new content counts.
      if (projectedStoreSize(storeSize, content, rewrite) >= MAX_STORE_BYTES) {
        result.paused = true;
        result.ok = true;
        result.appended = 0;
        result.skipped = 0;
        return;
      }
      if (rewrite) await writeTextAtomic(file, content);
      else await fs.appendFile(file, content, "utf8");
    }
    // Watermark update: every index in the range is now stored (appended or dedup-skipped because it
    // already was), so the fast-path claim stays true for any higher baseIndex. The sidecar persists
    // the same claim for the next process — written only after the file write succeeded above.
    if (messages.length > 0) {
      const nextIndex = baseIndex + messages.length - 1;
      await updateWatermark(file, fingerprintKey, nextIndex, highestSeq);
    }
    result.ok = true;
    });
  } catch (error) {
    // Best-effort by design: a read-only profile or full disk must not cost the user their message.
    // The caller surfaces this as "archive degraded" — visible, but survivable.
    result.reason = error instanceof Error ? (error.stack || error.message) : String(error);
  }
  return result;
}