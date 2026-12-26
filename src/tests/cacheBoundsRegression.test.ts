import { describe, expect, it } from "vitest";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { createFileCache, type SummaryCache } from "../cache";

const CHUNK_FILE = ".ctx-zipper-chunks.json";
const MAX_FILE_CACHE_ENTRIES = 512;
const MAX_FILE_CACHE_BYTES = 1024 * 1024;

async function tempVault(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "ctx-zipper-cache-bounds-"));
}

async function setMany(cache: SummaryCache, pairs: ReadonlyArray<readonly [string, string]>): Promise<void> {
  if (cache.setMany === undefined) throw new Error("file cache must expose setMany");
  await cache.setMany(pairs);
}

describe("file cache hard bounds", () => {
  it("evicts the oldest entries when a shared prefix exceeds the entry cap", async () => {
    const vault = await tempVault();
    const prefix = "same-prefix:";
    try {
      const cache = createFileCache(vault);
      const pairs = Array.from({ length: 600 }, (_, index): readonly [string, string] => [
        `${prefix}${index}`,
        `value-${index}`,
      ]);
      await setMany(cache, pairs);

      const persisted = JSON.parse(
        await fs.readFile(path.join(vault, CHUNK_FILE), "utf8"),
      ) as Record<string, string>;
      expect(Object.keys(persisted)).toHaveLength(MAX_FILE_CACHE_ENTRIES);
      expect(persisted[`${prefix}0`]).toBeUndefined();
      expect(persisted[`${prefix}599`]).toBe("value-599");
      expect(await cache.get(`${prefix}599`)).toBe("value-599");
    } finally {
      await fs.rm(vault, { recursive: true, force: true });
    }
  });

  it("keeps the serialized file within the byte cap while retaining newest entries", async () => {
    const vault = await tempVault();
    const prefix = "byte-prefix:";
    const value = "x".repeat(3000);
    try {
      const cache = createFileCache(vault);
      const pairs = Array.from({ length: 600 }, (_, index): readonly [string, string] => [
        `${prefix}${index}`,
        value,
      ]);
      await setMany(cache, pairs);

      const text = await fs.readFile(path.join(vault, CHUNK_FILE), "utf8");
      const persisted = JSON.parse(text) as Record<string, string>;
      expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(MAX_FILE_CACHE_BYTES);
      expect(Object.keys(persisted).length).toBeLessThanOrEqual(MAX_FILE_CACHE_ENTRIES);
      expect(persisted[`${prefix}0`]).toBeUndefined();
      expect(persisted[`${prefix}599`]).toBe(value);
    } finally {
      await fs.rm(vault, { recursive: true, force: true });
    }
  });
});
