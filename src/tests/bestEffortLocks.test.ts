import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { PIN_MARKER, ingestPins } from "../pins";
import { recordTelemetry } from "../telemetry";

describe("best-effort standing stores degrade when their lock cannot be acquired", () => {
  let dir: string;
  let blocker: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "ctx-zipper-best-effort-lock-"));
    blocker = path.join(dir, "not-a-directory");
    await fs.writeFile(blocker, "file blocks mkdir", "utf8");
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("keeps pins in memory and does not throw when the lock path is unusable", async () => {
    const messages = [{ getRole: () => "user", getText: () => `${PIN_MARKER} keep this fact` }];
    await expect(ingestPins(blocker, "pins-key", messages, 4000)).resolves.toEqual(["keep this fact"]);
    await expect(ingestPins(blocker, "pins-key", [], 4000)).resolves.toEqual(["keep this fact"]);
  });

  it("keeps telemetry in memory and preserves event counts when the lock path is unusable", async () => {
    await expect(recordTelemetry(blocker, "telemetry-key", ["left"], ["left"])).resolves.toEqual({
      added: 1,
      refetchedNow: 1,
      neverRefetched: 0,
      totalLeft: 1,
    });
    await expect(recordTelemetry(blocker, "telemetry-key", [], [])).resolves.toEqual({
      added: 0,
      refetchedNow: 0,
      neverRefetched: 0,
      totalLeft: 1,
    });
  });
});
