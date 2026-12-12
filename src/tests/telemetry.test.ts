import { describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { extractOffloadHashes, readTelemetry, recordTelemetry } from "../telemetry";

async function tempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "ctx-zipper-telemetry-"));
}

describe("extractOffloadHashes", () => {
  it("pulls the 16-hex hash out of a pointer body, and nothing from plain text", () => {
    const pointer = "[tool output offloaded — 9000 bytes, content-hash ab12cd34ef567890]\nFull text saved to: x/ab12cd34ef567890.txt";
    expect(extractOffloadHashes(pointer)).toEqual(["ab12cd34ef567890"]);
    expect(extractOffloadHashes("plain assistant reply")).toEqual([]);
  });

  it("finds every pointer in one message text", () => {
    const text = "content-hash aaaaaaaaaaaaaaaa and content-hash bbbbbbbbbbbbbbbb";
    expect(extractOffloadHashes(text)).toEqual(["aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"]);
  });
});

describe("recordTelemetry (merge + accounting)", () => {
  it("counts never-refetched facts as left-window minus refetched", async () => {
    const dir = await tempDir();
    const key = "acct-key";
    await recordTelemetry(dir, key, ["h1", "h2", "h3"], []);
    let event = await recordTelemetry(dir, key, ["h1", "h2", "h3"], ["h2"]);
    expect(event).toMatchObject({ added: 0, refetchedNow: 1, neverRefetched: 2, totalLeft: 3 });
  });

  it("ignores a refetch of a hash that never left the window (noise filter)", async () => {
    const dir = await tempDir();
    const key = "noise-key";
    const event = await recordTelemetry(dir, key, ["h1"], ["ghost"]);
    expect(event).toMatchObject({ added: 1, refetchedNow: 0, neverRefetched: 1 });
    const stored = await readTelemetry(dir, key);
    expect(stored?.refetched).toEqual([]);
  });

  it("a quiet post changes nothing — idempotent merge", async () => {
    const dir = await tempDir();
    const key = "quiet-key";
    await recordTelemetry(dir, key, ["h1"], []);
    const event = await recordTelemetry(dir, key, ["h1"], []);
    expect(event).toMatchObject({ added: 0, refetchedNow: 0, neverRefetched: 1 });
  });

  it("persists to disk keyed by conversation", async () => {
    const dir = await tempDir();
    const key = "persist-key";
    await recordTelemetry(dir, key, ["h9"], []);
    const raw = JSON.parse(await fs.readFile(path.join(dir, "ai-toolbox-ctx-zipper-telemetry.json"), "utf8")) as Record<string, { leftWindow: string[] }>;
    expect(raw[key].leftWindow).toEqual(["h9"]);
  });
});