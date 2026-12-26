import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { withFileLock } from "../fileStore";

describe("cross-process file lock stale handling", () => {
  it("does not steal an old lock owned by a live process", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ctx-zipper-lock-"));
    const file = path.join(dir, "store.json");
    const lockFile = `${path.resolve(file)}.lock`;
    const owner = `${process.pid}:live-owner`;
    let pending: Promise<void> | undefined;
    try {
      await fs.writeFile(lockFile, owner, "utf8");
      const old = new Date(Date.now() - 31_000);
      await fs.utimes(lockFile, old, old);

      let ran = false;
      pending = withFileLock(file, async () => {
        ran = true;
      });
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(ran).toBe(false);
      expect(await fs.readFile(lockFile, "utf8")).toBe(owner);
    } finally {
      // Release the wait after the assertion so a correct implementation cannot leave a timer or
      // lock behind. This also makes the pre-fix failure clean up its already-completed operation.
      await fs.rm(lockFile, { force: true }).catch(() => undefined);
      if (pending !== undefined) await pending.catch(() => undefined);
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
