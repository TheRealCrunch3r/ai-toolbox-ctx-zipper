import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { describe, expect, it, vi } from "vitest";
import { withFileLock } from "../fileStore";

const lockRead = vi.hoisted(() => ({ file: "", stale: false }));

vi.mock("fs/promises", async () => {
  const actual = await vi.importActual<typeof fs>("fs/promises");
  return {
    ...actual,
    readFile: async (target: unknown, options?: unknown) => {
      if (lockRead.stale && target === lockRead.file) return "legacy-stale";
      return actual.readFile(target as string, options as BufferEncoding);
    },
  };
});

describe("file lock replacement regression", () => {
  it("does not unlink a live replacement when a stale read is observed", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ctx-zipper-lock-replacement-"));
    const file = path.join(dir, "store.json");
    const lockFile = `${path.resolve(file)}.lock`;
    const liveOwner = `${process.pid}:replacement-live`;
    const actualFs = await vi.importActual<typeof fs>("fs/promises");
    let pending: Promise<void> | undefined;
    let ran = false;

    // Simulate a waiter that read the old stale lease while the path already contains a live
    // replacement. The real file remains live; only the waiter's read observes stale content.
    lockRead.file = lockFile;
    lockRead.stale = true;

    try {
      await fs.writeFile(lockFile, liveOwner, "utf8");
      const old = new Date(Date.now() - 31_000);
      await fs.utimes(lockFile, old, old);

      pending = withFileLock(file, async () => {
        ran = true;
      });
      await new Promise(resolve => setTimeout(resolve, 100));

      expect(ran).toBe(false);
      expect(await actualFs.readFile(lockFile, "utf8")).toBe(liveOwner);
    } finally {
      lockRead.stale = false;
      await fs.rm(lockFile, { force: true }).catch(() => undefined);
      if (pending !== undefined) await pending.catch(() => undefined);
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
