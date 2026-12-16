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
  };
}

// Kept at module scope on purpose: the handler runs once per message, so a cache built
// inside it would vanish before any later message could ever hit it.
const defaultMemory = createMemoryCache();

export function createCache(vaultPath: string): SummaryCache {
  const vault = vaultPath.trim();
  return vault === "" ? defaultMemory : createFileCache(vault);
}
