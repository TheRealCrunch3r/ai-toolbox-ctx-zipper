import { describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { readTelemetry, recordTelemetry } from "../telemetry";

const TELEMETRY_FILE = "ai-toolbox-ctx-zipper-telemetry.json";

async function tempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "ctx-zipper-telemetry-merge-"));
}

describe("telemetry merge regressions", () => {
  it("retains both arrays from the latest on-disk record when memory exists", async () => {
    const dir = await tempDir();
    const key = "shared-key";
    const file = path.join(dir, TELEMETRY_FILE);
    try {
      await recordTelemetry(dir, key, ["memory-left"], []);
      await recordTelemetry(dir, key, ["memory-left"], ["memory-left"]);

      // Simulate another process writing a newer record after this process populated its memory.
      const raw = JSON.parse(await fs.readFile(file, "utf8")) as Record<string, {
        leftWindow: string[];
        refetched: string[];
      }>;
      raw[key] = { leftWindow: ["disk-left", "memory-left"], refetched: ["disk-left"] };
      await fs.writeFile(file, JSON.stringify(raw, null, 2), "utf8");

      const event = await recordTelemetry(dir, key, ["new-left"], []);
      expect(event).toMatchObject({ added: 1, refetchedNow: 0, neverRefetched: 1, totalLeft: 3 });
      const expected = {
        leftWindow: ["memory-left", "disk-left", "new-left"],
        refetched: ["memory-left", "disk-left"],
      };
      expect(await readTelemetry(dir, key)).toEqual(expected);
      const persisted = JSON.parse(await fs.readFile(file, "utf8")) as Record<string, unknown>;
      expect(persisted[key]).toEqual(expected);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("ignores records whose arrays contain non-string values", async () => {
    const dir = await tempDir();
    const file = path.join(dir, TELEMETRY_FILE);
    try {
      await fs.writeFile(file, JSON.stringify({
        good: { leftWindow: ["left"], refetched: ["left"] },
        badRefetch: { leftWindow: ["left"], refetched: [42] },
        badLeft: { leftWindow: "left", refetched: [] },
      }), "utf8");

      const event = await recordTelemetry(dir, "good", [], []);
      expect(event).toMatchObject({ added: 0, refetchedNow: 0, neverRefetched: 0, totalLeft: 1 });
      const persisted = JSON.parse(await fs.readFile(file, "utf8")) as Record<string, unknown>;
      expect(persisted.good).toEqual({ leftWindow: ["left"], refetched: ["left"] });
      expect(persisted.badRefetch).toBeUndefined();
      expect(persisted.badLeft).toBeUndefined();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
