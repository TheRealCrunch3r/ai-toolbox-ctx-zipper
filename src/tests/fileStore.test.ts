import { describe, expect, it } from "vitest";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { readJsonMemo, writeJsonAtomic } from "../fileStore";

/**
 * Stat-validated read memo (fileStore.readJsonMemo, perf arc 20.12 P3). The cache may never serve
 * stale content, may never zombie-cache a deleted file, and must stay out of the way of a repaired
 * write. Each test gets a fresh temp file, so the process-local memo never crosses test boundaries.
 */
async function makeTempFile(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ctx-zipper-filestore-"));
  return path.join(dir, "store.json");
}

describe("readJsonMemo (stat-validated read memo)", () => {
  it("serves an unchanged file from the memo — identical object, nothing re-read", async () => {
    const file = await makeTempFile();
    await writeJsonAtomic(file, { a: 1, b: "standing" });
    const first = await readJsonMemo(file);
    const second = await readJsonMemo(file);
    expect(first).toEqual({ a: 1, b: "standing" });
    // Same reference = the memo served the hit; no second read+parse happened.
    expect(second).toBe(first);
  });

  it("never serves stale content: a same-size rewrite is caught by the timestamp check", async () => {
    const file = await makeTempFile();
    await writeJsonAtomic(file, { a: 1 });
    expect(await readJsonMemo(file)).toEqual({ a: 1 });
    // Byte-identical length — size alone cannot tell the versions apart, only mtimeMs can.
    await writeJsonAtomic(file, { a: 2 });
    expect(await readJsonMemo(file)).toEqual({ a: 2 });
  });

  it("drops the memo when the file disappears — no zombie cache after a delete", async () => {
    const file = await makeTempFile();
    await writeJsonAtomic(file, { a: 1 });
    expect(await readJsonMemo(file)).toEqual({ a: 1 });
    await fs.rm(file);
    expect(await readJsonMemo(file)).toBeUndefined();
    // A fresh file at the same path is read, not served from the dropped entry.
    await writeJsonAtomic(file, { a: 3 });
    expect(await readJsonMemo(file)).toEqual({ a: 3 });
  });

  it("does not cache corrupt content — the disk is retried after a repair", async () => {
    const file = await makeTempFile();
    await fs.writeFile(file, "not json", "utf8");
    expect(await readJsonMemo(file)).toBeUndefined();
    await writeJsonAtomic(file, { a: 1 });
    expect(await readJsonMemo(file)).toEqual({ a: 1 });
  });

  it("yields undefined for a missing file without throwing", async () => {
    const file = await makeTempFile();
    expect(await readJsonMemo(file)).toBeUndefined();
  });
});