import * as path from "path";
import { readJsonMemo, setBoundedMapEntry, withFileLock, writeJsonAtomic } from "./fileStore";

/**
 * Never-refetched telemetry: the observability bridge from "compression happened" to "memory loss
 * happened". Offloaded tool facts leave the window behind content-hash pointers; most are never
 * referenced again — invisible to both user and model afterwards. This module keeps one set per
 * conversation of hashes that left the window, one set of hashes that were page-in'd back by
 * rehydration (or read through any other path), and reports the difference: facts that silently
 * shaped later behavior without ever being fetched again.
 *
 * Scope note: this tracks OFFLOAD keys, not summary chunks. A chunk's content is consolidated into
 * state.md at fire time, so a never-refetched chunk loses nothing that did not already survive; an
 * offloaded fact that is never paged in genuinely vanishes from the model's reach. The chunk-cache
 * HIT/MISS diag remains the right lens for summaries — this module answers a different question.
 *
 * Persistence mirrors pins.ts exactly: one JSON file beside it, keyed by conversation fingerprint,
 * best-effort write (a failing disk never costs the user their message), in-memory map wins ties
 * within a live run since its write may not have flushed yet. Reporting is event-driven, not
 * per-post: a line appears only when something changed, so healthy chats stay quiet.
 */

const TELEMETRY_FILE_NAME = "ai-toolbox-ctx-zipper-telemetry.json";

export interface TelemetryRecord {
  /** Content hashes of tool facts that left the window as offload pointers at least once. */
  leftWindow: string[];
  /** Subset (or superset across prunes) of hashes that were fetched back into a prompt again. */
  refetched: string[];
}

/** The empty standing state for one conversation. */
export function emptyRecord(): TelemetryRecord {
  return { leftWindow: [], refetched: [] };
}

function isTelemetryRecord(value: unknown): value is TelemetryRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    Array.isArray(record.leftWindow) && record.leftWindow.every(hash => typeof hash === "string") &&
    Array.isArray(record.refetched) && record.refetched.every(hash => typeof hash === "string")
  );
}

/** Append each hash once, retaining the existing order for stable diagnostics and persistence. */
function appendUnique(target: string[], values: Iterable<string>): void {
  const present = new Set(target);
  for (const value of values) {
    if (!present.has(value)) {
      target.push(value);
      present.add(value);
    }
  }
}

const memoryTelemetry = new Map<string, TelemetryRecord>();
const MAX_MEMORY_TELEMETRY_RECORDS = 512;
const memoryKey = (dir: string, key: string): string => `${path.resolve(dir)}\0${key}`;

async function loadFile(dir: string): Promise<Record<string, TelemetryRecord>> {
  // Stat-validated memo (fileStore.readJsonMemo): an unchanged telemetry file skips read+parse
  // entirely — every post records, and the file only changes when a merge writes. The fresh map below
  // keeps recordTelemetry's top-level `file[key] = record` away from the cached parse; a corrupt file
  // (or one record whose arrays are not string arrays) degrades to "no record" instead of throwing
  // later at `record.leftWindow.push(...)` inside the best-effort chain.
  const parsed = await readJsonMemo(`${dir}/${TELEMETRY_FILE_NAME}`);
  const file: Record<string, TelemetryRecord> = {};
  if (parsed !== undefined) {
    for (const [key, value] of Object.entries(parsed)) {
      if (isTelemetryRecord(value)) {
        file[key] = { leftWindow: [...value.leftWindow], refetched: [...value.refetched] };
      }
    }
  }
  return file;
}

export interface TelemetryEvent {
  /** New hashes that left the window this merge. */
  added: number;
  /** Hashes fetched back this merge (counted once each across the conversation's life). */
  refetchedNow: number;
  /** Facts currently in leftWindow but never seen again — the silently-dropped count. */
  neverRefetched: number;
  totalLeft: number;
}

/** Memory-only fallback when the cross-process lock cannot be acquired or the store cannot be read. */
function memoryOnlyRecordTelemetry(
  dir: string,
  key: string,
  hashesLeftWindow: Iterable<string>,
  hashesRefetched: Iterable<string>,
): TelemetryEvent {
  const memoryKeyForRecord = memoryKey(dir, key);
  const existing = memoryTelemetry.get(memoryKeyForRecord);
  const record = emptyRecord();
  if (existing !== undefined) {
    record.leftWindow.push(...existing.leftWindow);
    record.refetched.push(...existing.refetched);
  }
  const leftSet = new Set(record.leftWindow);
  const refetchSet = new Set(record.refetched);
  let added = 0;
  for (const hash of hashesLeftWindow) {
    if (!leftSet.has(hash)) {
      leftSet.add(hash);
      record.leftWindow.push(hash);
      added += 1;
    }
  }
  let refetchedNow = 0;
  for (const hash of hashesRefetched) {
    if (leftSet.has(hash) && !refetchSet.has(hash)) {
      refetchSet.add(hash);
      record.refetched.push(hash);
      refetchedNow += 1;
    }
  }
  const neverRefetched = record.leftWindow.filter(hash => !refetchSet.has(hash)).length;
  setBoundedMapEntry(memoryTelemetry, memoryKeyForRecord, record, MAX_MEMORY_TELEMETRY_RECORDS);
  return { added, refetchedNow, neverRefetched, totalLeft: record.leftWindow.length };
}

/**
 * Merges this post's observations into the conversation's record and returns what changed. Both
 * inputs are idempotent by hash: re-reading unchanged history adds nothing, so a merge on a quiet
 * post is a no-op that reports zero events. The diag line prints only when something actually moved.
 */
export async function recordTelemetry(
  dir: string,
  key: string,
  hashesLeftWindow: Iterable<string>,
  hashesRefetched: Iterable<string>,
): Promise<TelemetryEvent> {
  // Serialized per file: the merge below spans an await boundary, so two parallel chats writing the
  // shared file would otherwise both load the same old content and the second write would overwrite
  // the first chat's entry (lost update). Atomic write keeps a crash from leaving a corrupt file.
  return withFileLock(`${dir}/${TELEMETRY_FILE_NAME}`, async () => {
    const file = await loadFile(dir);
    const memoryKeyForRecord = memoryKey(dir, key);
    const fromMemory = memoryTelemetry.get(memoryKeyForRecord);
    const onDisk = file[key];
    // Always build a private record: loadFile may return objects from the stat-validated memo, and
    // neither those objects nor the in-memory record may be mutated in place. Merge BOTH arrays from
    // the latest disk record so another process's refetches survive this process's write-back.
    const record = emptyRecord();
    if (fromMemory !== undefined) {
      appendUnique(record.leftWindow, fromMemory.leftWindow);
      appendUnique(record.refetched, fromMemory.refetched);
    }
    if (onDisk !== undefined) {
      appendUnique(record.leftWindow, onDisk.leftWindow);
      appendUnique(record.refetched, onDisk.refetched);
    }

    const leftSet = new Set(record.leftWindow);
    const refetchSet = new Set(record.refetched);
    let added = 0;
    for (const hash of hashesLeftWindow) {
      if (!leftSet.has(hash)) {
        leftSet.add(hash);
        record.leftWindow.push(hash);
        added += 1;
      }
    }
    let refetchedNow = 0;
    for (const hash of hashesRefetched) {
      // A fetch only counts if the fact was actually seen leaving — a bare hash out of nowhere is noise.
      if (leftSet.has(hash) && !refetchSet.has(hash)) {
        refetchSet.add(hash);
        record.refetched.push(hash);
        refetchedNow += 1;
      }
    }

    // A validated disk record can contain a refetch whose left-window entry is absent after a prune;
    // count actual left-window hashes rather than subtracting two potentially different lengths.
    const neverRefetched = record.leftWindow.filter(hash => !refetchSet.has(hash)).length;
    setBoundedMapEntry(memoryTelemetry, memoryKeyForRecord, record, MAX_MEMORY_TELEMETRY_RECORDS);
    file[key] = record;
    // Disk trouble must not cost the user their message, but a silently lost telemetry write is
    // exactly the degradation that is impossible to diagnose after the fact — name it.
    await writeJsonAtomic(`${dir}/${TELEMETRY_FILE_NAME}`, file).catch(error => {
      console.warn(
        "[CtxZipper][diag] telemetry persistence failed; records stay memory-only until the next successful write:",
        error instanceof Error ? error.message : String(error),
      );
    });

    if (added > 0 || refetchedNow > 0) {
      console.log(
        `[CtxZipper][diag] memory telemetry: ${record.leftWindow.length} fact(s) left the window, ` +
          `${record.refetched.length} re-fetched, ${neverRefetched} never re-fetched` +
          (added > 0 ? ` (+${added} new this post)` : "") + (refetchedNow > 0 ? ` (+${refetchedNow} refetched this post)` : ""),
      );
    }
    return { added, refetchedNow, neverRefetched, totalLeft: record.leftWindow.length };
  }).catch(() => {
    console.warn("[CtxZipper][diag] telemetry store unavailable; using memory-only telemetry");
    return memoryOnlyRecordTelemetry(dir, key, hashesLeftWindow, hashesRefetched);
  });
}

/** Reads a conversation's standing counts without merging anything (footer/diag consumers). */
export async function readTelemetry(dir: string, key: string): Promise<TelemetryRecord | undefined> {
  const fromMemory = memoryTelemetry.get(memoryKey(dir, key));
  if (fromMemory !== undefined) return fromMemory;
  const file = await loadFile(dir);
  return file[key];
}

/** Extracts offload-pointer hashes from any message text — the pointer body carries its own hash. */
export function extractOffloadHashes(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/content-hash ([0-9a-f]{16})/g)) {
    if (match[1] !== undefined) found.push(match[1]);
  }
  return found;
}