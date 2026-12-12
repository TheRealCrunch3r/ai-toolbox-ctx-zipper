import * as fs from "fs/promises";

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

const memoryTelemetry = new Map<string, TelemetryRecord>();

async function loadFile(dir: string): Promise<Record<string, TelemetryRecord>> {
  try {
    return JSON.parse(await fs.readFile(`${dir}/${TELEMETRY_FILE_NAME}`, "utf8")) as Record<string, TelemetryRecord>;
  } catch {
    return {};
  }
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
  const file = await loadFile(dir);
  const record = memoryTelemetry.get(key) ?? file[key] ?? emptyRecord();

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

  const neverRefetched = record.leftWindow.length - record.refetched.length;
  memoryTelemetry.set(key, record);
  file[key] = record;
  await fs.mkdir(dir, { recursive: true }).then(() =>
    fs.writeFile(`${dir}/${TELEMETRY_FILE_NAME}`, JSON.stringify(file, null, 2), "utf8"),
  ).catch(() => {});

  if (added > 0 || refetchedNow > 0) {
    console.log(
      `[CtxZipper][diag] memory telemetry: ${record.leftWindow.length} fact(s) left the window, ` +
        `${record.refetched.length} re-fetched, ${neverRefetched} never re-fetched` +
        (added > 0 ? ` (+${added} new this post)` : "") + (refetchedNow > 0 ? ` (+${refetchedNow} refetched this post)` : ""),
    );
  }
  return { added, refetchedNow, neverRefetched, totalLeft: record.leftWindow.length };
}

/** Reads a conversation's standing counts without merging anything (footer/diag consumers). */
export async function readTelemetry(dir: string, key: string): Promise<TelemetryRecord | undefined> {
  const fromMemory = memoryTelemetry.get(key);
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