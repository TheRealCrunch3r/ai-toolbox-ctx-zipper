import * as path from "path";
import { readJsonMemo, setBoundedMapEntry, withFileLock, writeJsonAtomic } from "./fileStore";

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

const MAX_MEMORY_CACHE_ENTRIES = 512;
const MAX_FILE_CACHE_ENTRIES = 512;
const MAX_FILE_CACHE_BYTES = 1024 * 1024;

function setMemoryEntry(store: Map<string, string>, key: string, value: string): void {
  if (!store.has(key) && store.size >= MAX_MEMORY_CACHE_ENTRIES) {
    const oldest = store.keys().next().value;
    if (oldest !== undefined) store.delete(oldest);
  }
  store.set(key, value);
}

/** Exact property contribution for JSON.stringify(entries, null, 2), including its separators. */
function fileCacheEntryBytes(key: string, value: string): number {
  return 6 + Buffer.byteLength(JSON.stringify(key), "utf8") + Buffer.byteLength(JSON.stringify(value), "utf8");
}

function fileCacheBytes(entries: Record<string, string>): number {
  // The braces contribute two bytes; each property contributes its JSON key/value and six bytes
  // for the pretty-printer's indentation and separators. This lets eviction update the byte total
  // without repeatedly serializing the whole cache.
  let bytes = 2;
  for (const [key, value] of Object.entries(entries)) bytes += fileCacheEntryBytes(key, value);
  return bytes;
}

/** Evict oldest entries until both hard limits hold; returns the number removed. */
function enforceFileCacheBounds(entries: Record<string, string>): number {
  const keys = Object.keys(entries);
  let bytes = fileCacheBytes(entries);
  let dropped = 0;
  while (keys.length > MAX_FILE_CACHE_ENTRIES || bytes > MAX_FILE_CACHE_BYTES) {
    const oldest = keys.shift();
    if (oldest === undefined) break;
    const value = entries[oldest];
    delete entries[oldest];
    bytes -= fileCacheEntryBytes(oldest, value);
    dropped += 1;
  }
  return dropped;
}

export function createMemoryCache(): SummaryCache {
  const store = new Map<string, string>();
  return {
    async get(key) {
      return store.get(key);
    },
    async set(key, value) {
      setMemoryEntry(store, key, value);
    },
    // Trivial for a Map — no persistence, so no prune counterpart (version bumps restart the process).
    async setMany(pairs) {
      for (const [key, value] of pairs) setMemoryEntry(store, key, value);
    },
  };
}

/**
 * A restarted process must not re-summarize history it summarized before — that is the
 * exact cost this cache exists to avoid. So chunk summaries live in a JSON file inside
 * the configured vault folder, keyed by content hash plus an optional conversation/model namespace.
 */
export function createFileCache(vaultPath: string, namespace = ""): SummaryCache {
  const target = path.join(vaultPath, CHUNK_FILE);
  // A vault file is shared by conversations and models. Prefix every persisted key so one chat/model
  // cannot read or prune another namespace; the default remains compatible with existing raw-key callers.
  const keyPrefix = namespace === "" ? "" : `ns:${JSON.stringify(namespace)}:`;
  const storageKey = (key: string): string => `${keyPrefix}${key}`;

  const loadStore = async (): Promise<Record<string, string>> => {
    // Always validate/reload through the stat-checked store memo. A per-instance `store` would be
    // stale as soon as another cache instance or plugin process wrote a newer file.
    const parsed = await readJsonMemo(target);
    const entries: Record<string, string> = {};
    if (parsed !== undefined) {
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === "string") entries[key] = value;
      }
    }
    return entries;
  };

  return {
    async get(key) {
      return (await loadStore())[storageKey(key)];
    },
    async set(key, value) {
      await withFileLock(target, async () => {
        const entries = await loadStore();
        entries[storageKey(key)] = value;
        enforceFileCacheBounds(entries);
        // Disk trouble must not kill a prediction round — but a lost summarize round is paid for
        // again next pass, so the failure is named instead of swallowed.
        await writeJsonAtomic(target, entries).catch(error => {
          console.warn(
            "[CtxZipper][diag] summary cache write failed; this round's results will be re-paid next pass:",
            error instanceof Error ? error.message : String(error),
          );
        });
      });
    },
    async setMany(pairs) {
      if (pairs.length === 0) return;
      await withFileLock(target, async () => {
        const entries = await loadStore();
        for (const [key, value] of pairs) entries[storageKey(key)] = value;
        enforceFileCacheBounds(entries);
        // Disk trouble must not kill a prediction round — but a lost summarize round is paid for
        // again next pass, so the failure is named instead of swallowed.
        await writeJsonAtomic(target, entries).catch(error => {
          console.warn(
            "[CtxZipper][diag] summary cache write failed; this round's results will be re-paid next pass:",
            error instanceof Error ? error.message : String(error),
          );
        });
      });
    },
    async pruneStale(keepPrefix) {
      let dropped = 0;
      await withFileLock(target, async () => {
        const entries = await loadStore();
        const kept: Record<string, string> = {};
        for (const [key, value] of Object.entries(entries)) {
          if (keyPrefix !== "" && !key.startsWith(keyPrefix)) {
            // Another conversation/model namespace shares the file but must never be pruned here.
            kept[key] = value;
            continue;
          }
          const localKey = keyPrefix === "" ? key : key.slice(keyPrefix.length);
          if (localKey.startsWith(keepPrefix)) kept[key] = value;
          else dropped += 1;
        }
        dropped += enforceFileCacheBounds(kept);
        if (dropped > 0) {
          // Persist only when the prune actually removed something — a no-op prune costs no write.
          await writeJsonAtomic(target, kept).catch(error => {
            console.warn(
              "[CtxZipper][diag] summary cache prune write failed; the pruned entries stay on disk:",
              error instanceof Error ? error.message : String(error),
            );
          });
        }
      });
      return dropped;
    },
  };
}

// Kept at module scope on purpose: the handler runs once per message, so a cache built
// inside it would vanish before any later message could ever hit it. Empty-vault caches are
// partitioned by conversation key; the outer map is bounded like every other process-local store.
const memoryCaches = new Map<string, SummaryCache>();
const MAX_MEMORY_CACHES = 64;

export function createCache(vaultPath: string, namespace = ""): SummaryCache {
  const vault = vaultPath.trim();
  if (vault !== "") return createFileCache(vault, namespace);
  const memoryKey = `${path.resolve(vaultPath)}\0${namespace}`;
  const existing = memoryCaches.get(memoryKey);
  if (existing !== undefined) return existing;
  const cache = createMemoryCache();
  setBoundedMapEntry(memoryCaches, memoryKey, cache, MAX_MEMORY_CACHES);
  return cache;
}
