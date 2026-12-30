import * as fs from "fs/promises";
import * as path from "path";
import { randomUUID } from "node:crypto";

/**
 * Shared write discipline for the plugin's standing JSON stores (summary cache, compaction state,
 * pins, telemetry, compaction log). Every one of them is a read-modify-write over a whole file, so
 * two concurrent writers (two chats compacting in parallel) can lose updates, and a crash between
 * write and flush can corrupt the file — which every loader then swallows as "empty", silently
 * discarding what the store exists to keep.
 *
 * Two primitives cover that:
 *  - withFileLock: per-path promise chain. Operations on the same file run one at a time, in
 *    arrival order; operations on different files stay concurrent.
 *  - writeJsonAtomic: temp-file write + rename. The rename is atomic within a directory on every
 *    supported filesystem, so readers never observe a half-written file and a crash leaves the
 *    previous complete content standing.
 */

/** One chain per resolved file path; settled entries are removed so long-lived processes stay bounded. */
const chains = new Map<string, Promise<unknown>>();

/** Insert with FIFO eviction when a process-local map reaches its explicit ownership bound. */
export function setBoundedMapEntry<K, V>(store: Map<K, V>, key: K, value: V, limit: number): void {
  if (limit <= 0) return;
  if (!store.has(key) && store.size >= limit) {
    const oldest = store.keys().next().value;
    if (oldest !== undefined) store.delete(oldest);
  }
  store.set(key, value);
}

const LOCK_WAIT_MS = 10_000;

/** A lock older than this is treated as orphaned (holder crashed/killed) and reclaimed. The
 *  threshold is far above any real operation here (local JSON writes take milliseconds), so a
 *  live holder can never be reclaimed out from under: a waiter only polls at most LOCK_WAIT_MS,
 *  and by then the orphan's age already exceeds this bound. Reclamation is logged, never silent. */
const STALE_LOCK_MS = 60_000;

interface LockLease {
  handle: Awaited<ReturnType<typeof fs.open>>;
  token: string;
}

const pause = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

async function acquireLock(lockFile: string): Promise<LockLease> {
  await fs.mkdir(path.dirname(lockFile), { recursive: true });
  const token = `${process.pid}:${randomUUID()}`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (true) {
    try {
      const handle = await fs.open(lockFile, "wx");
      try {
        await handle.writeFile(token, "utf8");
      } catch (error) {
        await handle.close().catch(() => undefined);
        await fs.rm(lockFile, { force: true }).catch(() => undefined);
        throw error;
      }
      return { handle, token };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // Reclaim orphaned locks: a crashed/killed process leaves its .lock behind forever, and
      // failing closed on it would permanently disable every store sharing this file (each later
      // call polls LOCK_WAIT_MS then throws) until manual cleanup. Age-gated reclamation keeps
      // mutual exclusion: a live holder's lock is always younger than STALE_LOCK_MS while any
      // waiter is still polling (waiters give up after LOCK_WAIT_MS, far below the bound), so the
      // unlink below can only ever target a lock whose holder is gone. The stat-then-unlink window
      // is inherently non-atomic; the 60s age gate makes hitting a live replacement negligible,
      // and the reclamation is logged so it is never silent.
      try {
        const stat = await fs.stat(lockFile);
        if (Date.now() - stat.mtimeMs >= STALE_LOCK_MS) {
          console.warn(
            `[CtxZipper] reclaiming stale file lock (older than ${STALE_LOCK_MS} ms): ${lockFile}`,
          );
          await fs.rm(lockFile, { force: true });
          continue; // retry the "wx" open immediately
        }
      } catch {
        // Lock vanished between our failed open and the stat — a waiter released it; just retry.
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for file lock: ${lockFile}`);
      }
      await pause(25);
    }
  }
}

async function releaseLock(lockFile: string, lease: LockLease): Promise<void> {
  await lease.handle.close().catch(error => {
    console.warn(`[CtxZipper] failed to close file lock ${lockFile}:`, error);
  });
  try {
    // Do not remove another process's lease if this one was already replaced.
    if (await fs.readFile(lockFile, "utf8") === lease.token) await fs.unlink(lockFile);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`[CtxZipper] failed to release file lock ${lockFile}:`, error);
    }
  }
}

/**
 * Serializes a read-modify-write transaction per resolved path. The in-process chain avoids lock
 * churn, while the lock file also excludes other plugin processes sharing the same state directory.
 */
export function withFileLock<T>(file: string, operation: () => Promise<T>): Promise<T> {
  const normalized = path.resolve(file);
  const previous = chains.get(normalized) ?? Promise.resolve();
  const run = async (): Promise<T> => {
    const lockFile = `${normalized}.lock`;
    const lease = await acquireLock(lockFile);
    try {
      return await operation();
    } finally {
      await releaseLock(lockFile, lease);
    }
  };
  const tail = previous.then(run, run);
  const settled = tail.then(() => undefined, () => undefined);
  chains.set(normalized, settled);
  void settled.then(() => {
    if (chains.get(normalized) === settled) chains.delete(normalized);
  });
  return tail;
}

/** Writes text through a unique temporary file and an atomic rename. */
export async function writeTextAtomic(file: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, text, { encoding: "utf8", flag: "wx" });
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Writes `value` as pretty JSON without ever exposing a partial file to a concurrent reader. */
export async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await writeTextAtomic(file, JSON.stringify(value, null, 2));
}

/**
 * Parses file text into a plain object, or undefined when the content is missing, malformed, or not
 * an object (null, arrays, numbers, strings all count). Every loader of a standing store runs its
 * JSON.parse through this: a corrupt or hand-edited file degrades to "empty" instead of throwing
 * downstream, where a best-effort chain would otherwise tear.
 */
export function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * Read side of the same discipline (perf arc 20.12, P3): a stat-validated memo for standing JSON
 * stores. Every post re-reads the state, pins, and telemetry files, yet those files only change when
 * this plugin writes them (or someone hand-edits). The memo turns the steady-state read into one
 * stat() call: the cached copy is served only when size AND mtimeMs match exactly — the validation
 * every bundler cache uses, and a false hit would need the file to return to precisely that size and
 * timestamp, which cannot happen in practice.
 *
 * The ordering is load-bearing: the stat is taken BEFORE the read. If the file changes mid-read, the
 * cached stat is older than the cached content, so a later hit would need the file to come back to
 * that older stat — impossible. The inverse order would pair a newer stat with older content and stay
 * wrong until the next change.
 *
 * Contract: the returned object is the cached one. Callers must treat it as read-only; any mutation —
 * including nested pushes — must go through a copy, or the memo will cache content that diverges from
 * what the file said when it was cached. Missing, unreadable, or corrupt files are never memoized and
 * drop any prior entry, so the next read retries the disk.
 */
interface JsonMemo {
  size: number;
  mtimeMs: number;
  value: Record<string, unknown>;
}

/** Bounded FIFO memo: arbitrary vault paths cannot grow process memory without limit. */
const MAX_JSON_MEMO_ENTRIES = 256;
const jsonMemo = new Map<string, JsonMemo>();

/**
 * Reads and parses one standing JSON store through parseJsonObject, skipping read+parse entirely when
 * the file is unchanged since the last cached read. Returns undefined for missing, unreadable, or
 * corrupt content — every loader keeps its own shape guard and its own degradation on top of this.
 */
export async function readJsonMemo(file: string): Promise<Record<string, unknown> | undefined> {
  const normalized = path.resolve(file);
  let stat: { size: number; mtimeMs: number } | undefined;
  try {
    stat = await fs.stat(file);
  } catch {
    stat = undefined;
  }
  if (stat === undefined) {
    jsonMemo.delete(normalized);
    return undefined;
  }
  const memo = jsonMemo.get(normalized);
  if (memo !== undefined && memo.size === stat.size && memo.mtimeMs === stat.mtimeMs) {
    return memo.value;
  }
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = parseJsonObject(await fs.readFile(file, "utf8"));
  } catch {
    parsed = undefined;
  }
  if (parsed !== undefined) {
    if (jsonMemo.size >= MAX_JSON_MEMO_ENTRIES && !jsonMemo.has(normalized)) {
      const oldest = jsonMemo.keys().next().value;
      if (oldest !== undefined) jsonMemo.delete(oldest);
    }
    jsonMemo.set(normalized, { size: stat.size, mtimeMs: stat.mtimeMs, value: parsed });
  } else {
    jsonMemo.delete(normalized);
  }
  return parsed;
}