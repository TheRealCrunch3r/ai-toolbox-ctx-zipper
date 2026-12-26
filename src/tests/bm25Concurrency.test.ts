import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { bm25CacheStats, recallOffloads, resetBm25Cache, setBm25DocBudgetForTest } from "../toolOffload";
import { hashOf } from "../compaction";

function offloadFile(hash: string, body: string): string {
  return `# Offloaded tool output (content-hash ${hash}, ${Buffer.byteLength(body)} bytes)\n# Written by ai-toolbox-ctx-zipper — verbatim, do not edit.\n\n${body}`;
}

describe("BM25 concurrent first loads", () => {
  it("does not count the same root's documents twice", async () => {
    resetBm25Cache();
    setBm25DocBudgetForTest(12000);
    const vault = await fs.mkdtemp(path.join(os.tmpdir(), "ctx-zipper-bm25-concurrent-"));
    const root = path.join(vault, ".context-zipper-offload");
    try {
      await fs.mkdir(root, { recursive: true });
      const alphaBody = "alpha keyword archive";
      const betaBody = "beta keyword archive";
      for (const body of [alphaBody, betaBody]) {
        const hash = hashOf(body);
        await fs.writeFile(path.join(root, `${hash}.txt`), offloadFile(hash, body));
      }
      const alphaHash = hashOf(alphaBody);

      const [first, second] = await Promise.all([
        recallOffloads(vault, "alpha", 1),
        recallOffloads(vault, "alpha", 1),
      ]);
      expect(first.hits.map(hit => hit.hash)).toEqual([alphaHash]);
      expect(second.hits.map(hit => hit.hash)).toEqual([alphaHash]);
      expect(bm25CacheStats()).toEqual({ roots: 1, docs: 2 });
    } finally {
      resetBm25Cache();
      await fs.rm(vault, { recursive: true, force: true });
    }
  });
});
