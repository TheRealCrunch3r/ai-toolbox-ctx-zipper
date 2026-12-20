import { type ChatMessage } from "@lmstudio/sdk";
import * as fs from "fs/promises";
import * as path from "path";
import { stateDir } from "./archive";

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

/** First line of every store file. `type` lets a reader tell the header from records without guessing. */
interface StoreHeader {
  type: "header";
  version: number;
  fingerprint: string;
  createdAt: string;
}

/** One archived message. `seq` orders appends, `index` is the message's position in the live history —
 * both matter for dedup and for reading a stretch back out. Tool traffic rides along as metadata
 * (ids + names), not arguments/results bodies: the verbatim text of every message is already in `text`,
 * and duplicating payloads that can be megabytes would double the store's size for nothing. */
interface StoreRecord {
  type: "record";
  seq: number;
  index: number;
  role: string;
  text: string;
  calls?: Array<{ id?: string; name: string }>;
}

type StoreLine = StoreHeader | StoreRecord;

export interface ArchiveStoreResult {
  /** false only when the file could not be written at all — then compaction continues and the caller
   * reports "archive degraded" instead of failing the user's reply. */
  ok: boolean;
  file: string;
  appended: number;
  skipped: number;
  /** True when the store already sits at MAX_STORE_BYTES and nothing was archived this pass —
   * archiving is paused for this conversation until it ages out below the cap. Not an error, and never
   * surfaced as "archive degraded": the file simply stayed put while the log catches up to reality. */
  paused?: boolean;
  reason?: string;
}

/** Where one conversation's store lives: beside the vault archive when a vault is configured, otherwise
 * in this plugin's own data area (the same rulebook state records use — see stateDir). */
export function storePath(vaultPath: string, fingerprintKey: string): string {
  const dir = vaultPath !== "" ? path.join(vaultPath, STORE_DIR_NAME) : stateDir(vaultPath);
  return path.join(dir, `${fingerprintKey}.jsonl`);
}

/** Reads a store file back into its parts. A line that will not parse ends the scan there: everything
 * before it was written by completed appends and is good; the tail is either empty (nothing lost) or the
 * remnant of an append killed mid-write — recoverable up to this point, which beats failing wholesale. */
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
      const parsed = JSON.parse(line) as StoreLine;
      if (parsed.type === "header") header = parsed;
      else records.push(parsed);
    } catch {
      truncatedTail = true;
      break;
    }
  }
  return { ...(header !== undefined ? { header } : {}), records, truncatedTail };
}

/** One stored message record: `seq` orders appends, `index` is the message's live-history position. */
function buildRecord(message: ChatMessage, seq: number, index: number): StoreRecord {
  const record: StoreRecord = { type: "record", seq, index, role: message.getRole(), text: message.getText() };
  const calls = message.getToolCallRequests();
  if (calls.length > 0) {
    record.calls = calls.map(call => ({ ...(call.id !== undefined ? { id: call.id } : {}), name: call.name }));
  }
  return record;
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
const watermarks = new Map<string, { lastAppendedIndex: number; lastSeq: number }>();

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
      Number.isInteger(parsed.lastAppendedIndex) &&
      Number.isInteger(parsed.lastSeq) &&
      typeof parsed.storeSize === "number" &&
      typeof parsed.storeMtimeMs === "number"
    ) {
      return parsed;
    }
  } catch {
    // Missing or unreadable — the full read path is the fallback anyway.
  }
  return undefined;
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
    await fs.writeFile(sidecarPath(file), JSON.stringify(sidecar), "utf8");
  } catch {
    // Best-effort by design — same rule as everything else in this module.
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
 * Dedup runs on both keys: a message `index` already in the file is never appended twice (a repeated
 * compaction over overlapping ranges — e.g. after a failed saveRecord retry — converges instead of
 * duplicating), and new records take seq strictly above everything seen, so append order survives even
 * if indices were ever reused across stores.
 */
export async function appendMessages(
  file: string,
  fingerprintKey: string,
  messages: Array<ChatMessage>,
  baseIndex: number,
): Promise<ArchiveStoreResult> {
  const result: ArchiveStoreResult = { ok: false, file, appended: 0, skipped: 0 };
  try {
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
      return { ...result, ok: true };
    }

    // Restart adoption (P7): with no in-memory memo yet, the sidecar can hand this process the last
    // process's watermark — but only while the file's stat still matches exactly what the sidecar
    // recorded. Any drift (another writer, a restore, an edit) leaves the memo unset and the append
    // falls to the full read below, which is always correct.
    if (fileExists && messages.length > 0 && watermarks.get(file) === undefined) {
      const sidecar = await readSidecar(file);
      if (
        sidecar !== undefined &&
        sidecar.fingerprint === fingerprintKey &&
        sidecar.storeSize === storeSize &&
        sidecar.storeMtimeMs === storeMtimeMs
      ) {
        watermarks.set(file, { lastAppendedIndex: sidecar.lastAppendedIndex, lastSeq: sidecar.lastSeq });
      }
    }

    // Watermark fast path: no overlap possible and the file's header already proven compatible —
    // append directly, skipping the whole-file read (see the watermark note above for the guarantees).
    const mark = watermarks.get(file);
    if (fileExists && mark !== undefined && messages.length > 0 && baseIndex > mark.lastAppendedIndex) {
      const fastLines: Array<string> = [];
      for (let offset = 0; offset < messages.length; offset += 1) {
        const message = messages[offset];
        fastLines.push(JSON.stringify(buildRecord(message, mark.lastSeq + 1 + offset, baseIndex + offset)));
      }
      result.appended = messages.length;
      await fs.appendFile(file, `${fastLines.join("\n")}\n`, "utf8");
      const nextIndex = baseIndex + messages.length - 1;
      const nextSeq = mark.lastSeq + messages.length;
      watermarks.set(file, { lastAppendedIndex: nextIndex, lastSeq: nextSeq });
      await writeSidecar(file, fingerprintKey, nextIndex, nextSeq);
      result.ok = true;
      return result;
    }

    let header: StoreHeader | undefined;
    let records: Array<StoreRecord> = [];
    let truncatedTail = false;
    try {
      ({ header, records, truncatedTail } = await readStore(file));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    // A file this store cannot fully vouch for — missing, another version, another fingerprint, or a tail
    // an append died mid-write on — is rewritten from whatever could be parsed. Appending onto any of those
    // would strand fresh records behind the remnant, and a line-at-a-time reader stops at exactly that
    // point: everything after it would be invisible forever.
    const compatible =
      header !== undefined && header.version === STORE_VERSION && header.fingerprint === fingerprintKey;
    const rewrite = !compatible || truncatedTail;

    const keptRecords = compatible ? records : [];
    const seenIndexes = new Set(keptRecords.map(record => record.index));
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
      // The rewrite replaces the file, so every record that survived the parse must be re-serialized
      // here — dropping them would turn "recoverable up to the corrupt tail" into "everything before
      // the tail is gone", the silent data loss this store exists to prevent. An incompatible store
      // keeps nothing (keptRecords is empty), so a foreign file is still discarded wholesale.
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
      if (seenIndexes.has(index)) {
        result.skipped += 1;
        return;
      }
      const record = buildRecord(message, nextSeq, index);
      nextSeq += 1;
      highestSeq = record.seq;
      lines.push(JSON.stringify(record));
    });

    // Appended counts records, not the header line a rewrite may have prepended.
    result.appended = messages.length - result.skipped;

    if (lines.length > 0) {
      const content = lines.join("\n") + "\n";
      if (rewrite) await fs.writeFile(file, content, "utf8");
      else await fs.appendFile(file, content, "utf8");
    }
    // Watermark update: every index in the range is now stored (appended or dedup-skipped because it
    // already was), so the fast-path claim stays true for any higher baseIndex. The sidecar persists
    // the same claim for the next process — written only after the file write succeeded above.
    if (messages.length > 0) {
      const nextIndex = baseIndex + messages.length - 1;
      watermarks.set(file, { lastAppendedIndex: nextIndex, lastSeq: highestSeq });
      await writeSidecar(file, fingerprintKey, nextIndex, highestSeq);
    }
    result.ok = true;
  } catch (error) {
    // Best-effort by design: a read-only profile or full disk must not cost the user their message.
    // The caller surfaces this as "archive degraded" — visible, but survivable.
    result.reason = error instanceof Error ? (error.stack || error.message) : String(error);
  }
  return result;
}