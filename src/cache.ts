import { promises as fs } from "fs";
import * as path from "path";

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
    try {
      store = JSON.parse(await fs.readFile(target, "utf8")) as Record<string, string>;
    } catch {
      // Missing or unreadable file: start empty.
      store = {};
    }
    return store;
  };

  const persist = async (): Promise<void> => {
    await fs.mkdir(vaultPath, { recursive: true });
    await fs.writeFile(target, JSON.stringify(store, null, 2), "utf8");
  };

  return {
    async get(key) {
      return (await loadStore())[key];
    },
    async set(key, value) {
      const entries = await loadStore();
      entries[key] = value;
      store = entries;
      await persist().catch(() => undefined); // disk trouble must not kill a prediction round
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
