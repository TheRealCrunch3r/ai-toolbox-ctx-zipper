import * as fs from "fs/promises";
import * as path from "path";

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

/** One chain per resolved file path. The set is bounded (one entry per store file), so it needs no eviction. */
const chains = new Map<string, Promise<unknown>>();

/**
 * Runs `operation` exclusively per file path: it waits for every previously queued operation on the
 * same file to settle (success or failure — a broken chain must never strand later writers), then
 * runs. The returned promise carries the operation's own result or rejection.
 */
export function withFileLock<T>(file: string, operation: () => Promise<T>): Promise<T> {
  const normalized = path.resolve(file);
  const previous = chains.get(normalized) ?? Promise.resolve();
  const tail = previous.then(
    () => operation(),
    () => operation(),
  );
  // The chain itself must stay usable after a failure: store a version that swallows the rejection.
  chains.set(normalized, tail.then(() => undefined, () => undefined));
  return tail;
}

/** Writes `value` as pretty JSON without ever exposing a partial file to a concurrent reader. */
export async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(temp, JSON.stringify(value, null, 2), "utf8");
  try {
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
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