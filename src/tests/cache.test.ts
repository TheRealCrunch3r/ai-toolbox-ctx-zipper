import { afterAll, describe, expect, it, vi } from "vitest";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import type * as FileStoreModule from "../fileStore";

// Count atomic writes without changing behavior: the spy wraps the real writer.
vi.mock("../fileStore", async () => {
  const actual = await vi.importActual<typeof FileStoreModule>("../fileStore");
  return { ...actual, writeJsonAtomic: vi.fn(actual.writeJsonAtomic) };
});

import { createCache, createFileCache, createMemoryCache, type SummaryCache } from "../cache";
import { SUMMARIZER_TRANSCRIPT_VERSION } from "../compaction";
import { writeJsonAtomic } from "../fileStore";

const CHUNK_FILE = ".ctx-zipper-chunks.json";

/** setMany/pruneStale are optional on the interface (implementations without them fall back to per-key
 *  `set`); the factories under test must expose them — narrow once, fail loudly if that ever slips. */
function needSetMany(cache: SummaryCache): NonNullable<SummaryCache["setMany"]> {
  if (cache.setMany === undefined) throw new Error("cache under test must expose batch writes (setMany)");
  return cache.setMany;
}

function needPruneStale(cache: SummaryCache): NonNullable<SummaryCache["pruneStale"]> {
  if (cache.pruneStale === undefined) throw new Error("file cache under test must expose pruneStale");
  return cache.pruneStale;
}

// PID-scoped deterministic dir: this project's tsconfig does not allow top-level await.
const tmpRoot = path.join(os.tmpdir(), `ctxzipper-cache-${process.pid}`);

afterAll(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

const writes = vi.mocked(writeJsonAtomic);

describe("file cache batch writes (P5)", () => {
  it("setMany lands every pair in ONE write — the batch replaces K full rewrites", async () => {
    const vault = path.join(tmpRoot, "batch");
    await fs.mkdir(vault, { recursive: true });
    const cache = createFileCache(vault);
    writes.mockClear();
    await needSetMany(cache)([["a", "1"], ["b", "2"], ["c", "3"]]);
    expect(writes).toHaveBeenCalledTimes(1);
    expect(await cache.get("a")).toBe("1");
    expect(await cache.get("c")).toBe("3");
    const onDisk = JSON.parse(await fs.readFile(path.join(vault, CHUNK_FILE), "utf8")) as Record<string, string>;
    expect(onDisk).toEqual({ a: "1", b: "2", c: "3" });
  });

  it("per-key set still rewrites per pair — the legacy path the batch replaces", async () => {
    const vault = path.join(tmpRoot, "legacy");
    await fs.mkdir(vault, { recursive: true });
    const cache = createFileCache(vault);
    writes.mockClear();
    await cache.set("a", "1");
    await cache.set("b", "2");
    expect(writes).toHaveBeenCalledTimes(2);
  });

  it("an empty batch costs nothing", async () => {
    const vault = path.join(tmpRoot, "empty-batch");
    await fs.mkdir(vault, { recursive: true });
    const cache = createFileCache(vault);
    writes.mockClear();
    await needSetMany(cache)([]);
    expect(writes).not.toHaveBeenCalled();
  });
});

describe("file cache namespace prune (P5)", () => {
  const current = `${SUMMARIZER_TRANSCRIPT_VERSION}:25:`;

  it("drops foreign namespaces and persists the prune", async () => {
    const vault = path.join(tmpRoot, "prune");
    await fs.mkdir(vault, { recursive: true });
    const file = path.join(vault, CHUNK_FILE);
    await fs.writeFile(
      file,
      JSON.stringify({
        [`${current}keep`]: "kept",
        [`${SUMMARIZER_TRANSCRIPT_VERSION - 1}:25:old-version`]: "stale",
        [`${SUMMARIZER_TRANSCRIPT_VERSION}:500:other-chunk`]: "stale",
      }),
      "utf8",
    );
    const cache = createFileCache(vault);
    writes.mockClear();
    const dropped = await needPruneStale(cache)(current);
    expect(dropped).toBe(2);
    expect(await cache.get(`${current}keep`)).toBe("kept");
    expect(await cache.get(`${SUMMARIZER_TRANSCRIPT_VERSION - 1}:25:old-version`)).toBeUndefined();
    expect(await cache.get(`${SUMMARIZER_TRANSCRIPT_VERSION}:500:other-chunk`)).toBeUndefined();
    // The prune was persisted: the file on disk holds only the kept entry.
    const onDisk = JSON.parse(await fs.readFile(file, "utf8")) as Record<string, string>;
    expect(onDisk).toEqual({ [`${current}keep`]: "kept" });
    expect(writes).toHaveBeenCalledTimes(1);
  });

  it("a prune with nothing stale costs no write", async () => {
    const vault = path.join(tmpRoot, "prune-clean");
    await fs.mkdir(vault, { recursive: true });
    await fs.writeFile(path.join(vault, CHUNK_FILE), JSON.stringify({ [`${current}keep`]: "kept" }), "utf8");
    const cache = createFileCache(vault);
    writes.mockClear();
    const dropped = await needPruneStale(cache)(current);
    expect(dropped).toBe(0);
    expect(writes).not.toHaveBeenCalled();
  });
});

describe("cache namespace isolation", () => {
  it("keeps identical chunk keys separate by conversation and model namespace", async () => {
    const vault = path.join(tmpRoot, "namespace-isolation");
    await fs.mkdir(vault, { recursive: true });
    const key = `${SUMMARIZER_TRANSCRIPT_VERSION}:25:shared-chunk`;
    const modelA = createCache(vault, "conversation-a\\0model-a");
    const modelB = createCache(vault, "conversation-a\\0model-b");
    await modelA.set(key, "MODEL_A");
    await modelB.set(key, "MODEL_B");

    expect(await modelA.get(key)).toBe("MODEL_A");
    expect(await modelB.get(key)).toBe("MODEL_B");
    expect(await createCache(vault, "conversation-a\\0model-a").get(key)).toBe("MODEL_A");
    expect(await createCache(vault, "conversation-b\\0model-a").get(key)).toBeUndefined();
  });
});

describe("memory cache batch (P5)", () => {
  it("setMany applies every pair", async () => {
    const cache = createMemoryCache();
    await needSetMany(cache)([["a", "1"], ["b", "2"]]);
    expect(await cache.get("a")).toBe("1");
    expect(await cache.get("b")).toBe("2");
  });
});