import { promises as fs } from "fs";
import * as path from "path";
import { parseJsonObject, withFileLock, writeJsonAtomic } from "./fileStore";

/**
 * One summary per fixed chunk of conversation history. The key is a content hash of the
 * chunk (produced in compaction.ts); because our chunk boundaries are stable, an unchanged
 * chunk reuses its cached summary instead of paying another model call for it.
 */
/** Per-chunk summary lookup by content hash (key derivation lives in compaction.ts). */
export type SummaryCache = {
  get: (key: string) => Promise<string | undefined>;
  set: (key: string, value: string) => Promise<void>;
  /**
   * Optional batch write (perf arc 20.12, P5). Applies every pair under ONE lock and ONE atomic file
   * write instead of one full rewrite per pair — a summarize round with K cache misses used to pay K
   * rewrites of the whole file. Implementations without it keep the exact per-key behavior: callers
   * fall back to `set` per pair whenever this is undefined.
   */
  setMany?: (pairs: ReadonlyArray<readonly [string, string]>) => Promise<void>;
  /**
   * Optional namespace prune (perf arc 20.12, P5). Drops every entry whose key does not start with
   * `keepPrefix` — entries from an older transcript version or chunk budget can never be HIT by the
   * current keys, and keeping them let the cache file grow across every bump. Persists the prune only
   * when something was actually dropped; returns the dropped count. Implementations without it simply
   * keep every entry.
   */
  pruneStale?: (keepPrefix: string) => Promise<number>;
};

const CHUNK_FILE = ".ctx-zipper-chunks.json";

export function createMemoryCache(): SummaryCache {
  const store = new Map<string, string>();
  return {
    async get(key) {
      return store.get(key);
    },
    async set(key, value) {
      store.set(key, value);
    },
    // Trivial for a Map — no persistence, so no prune counterpart (version bumps restart the process).
    async setMany(pairs) {
      for (const [key, value] of pairs) store.set(key, value);
    },
  };
}

/**
 * A restarted process must not re-summarize history it summarized before — that is the
 * exact cost this cache exists to avoid. So chunk summaries live in a JSON file inside
 * the configured vault folder, keyed by content hash.
 */
export function createFileCache(vaultPath: string): SummaryCache {
  const target = path.join(vaultPath, CHUNK_FILE);
  let store: Record<string, string> | undefined;

  const loadStore = async (): Promise<Record<string, string>> => {
    if (store !== undefined) {
      return store;
    }
    // A corrupt or hand-edited file degrades to "empty" instead of poisoning every later write with a
    // non-object (JSON.parse of `null` would otherwise make `entries[key] = value` throw downstream).
    let parsed: Record<string, unknown> | undefined;
    try {
      parsed = parseJsonObject(await fs.readFile(target, "utf8"));
    } catch {
      parsed = undefined; // Missing or unreadable file: start empty.
    }
    const entries: Record<string, string> = {};
    if (parsed !== undefined) {
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === "string") entries[key] = value;
      }
    }
    store = entries;
    return store;
  };

  return {
    async get(key) {
      return (await loadStore())[key];
    },
    async set(key, value) {
      // Serialized per file: two parallel summaries (two chats) would otherwise both load the same
      // stale store and the second write would discard the first key. Atomic write so a crash mid-save
      // leaves the previous complete cache standing instead of a file every loader reads as empty.
      await withFileLock(target, async () => {
        const entries = await loadStore();
        entries[key] = value;
        store = entries;
        await writeJsonAtomic(target, entries).catch(() => undefined); // disk trouble must not kill a prediction round
      });
    },
    async setMany(pairs) {
      if (pairs.length === 0) return;
      // Same serialization and atomicity as `set` — once for the whole batch instead of once per pair.
      await withFileLock(target, async () => {
        const entries = await loadStore();
        for (const [key, value] of pairs) entries[key] = value;
        store = entries;
        await writeJsonAtomic(target, entries).catch(() => undefined); // disk trouble must not kill a prediction round
      });
    },
    async pruneStale(keepPrefix) {
      let dropped = 0;
      await withFileLock(target, async () => {
        const entries = await loadStore();
        const kept: Record<string, string> = {};
        for (const [key, value] of Object.entries(entries)) {
          if (key.startsWith(keepPrefix)) kept[key] = value;
          else dropped += 1;
        }
        if (dropped > 0) {
          store = kept;
          // Persist only when the prune actually removed something — a no-op prune costs no write.
          await writeJsonAtomic(target, kept).catch(() => undefined);
        }
      });
      return dropped;
    },
  };
}

// Kept at module scope on purpose: the handler runs once per message, so a cache built
// inside it would vanish before any later message could ever hit it.
const defaultMemory = createMemoryCache();

export function createCache(vaultPath: string): SummaryCache {
  const vault = vaultPath.trim();
  return vault === "" ? defaultMemory : createFileCache(vault);
}
