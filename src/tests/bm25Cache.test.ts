import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { bm25CacheStats, recallOffloads, resetBm25Cache, setBm25DocBudgetForTest } from "../toolOffload";

/** Mirrors the offloader's file format so stripOffloadHeader behaves identically in tests. */
function offloadFile(hash: string, body: string): string {
  return `# Offloaded tool output (content-hash ${hash}, ${Buffer.byteLength(body)} bytes)\n# Written by ai-toolbox-ctx-zipper — verbatim, do not edit.\n\n${body}`;
}

async function makeVault(tag: string): Promise<{ vaultPath: string; root: string }> {
  const vaultPath = await fs.mkdtemp(path.join(os.tmpdir(), `ctx-zipper-bm25cache-${tag}-`));
  const root = path.join(vaultPath, ".context-zipper-offload");
  await fs.mkdir(root, { recursive: true });
  return { vaultPath, root };
}

/** Writes one offload file with a distinctive term so recall queries find it by name. */
async function writeDoc(root: string, hash: string, term: string): Promise<void> {
  await fs.writeFile(path.join(root, `${hash}.txt`), offloadFile(hash, `${term} keyword archive`));
}

beforeEach(() => {
  resetBm25Cache();
  setBm25DocBudgetForTest(12000); // production ceiling — individual tests tighten it below
});

describe("BM25 corpus cache budget (P6)", () => {
  it("evicts the least-recently-used root over the doc budget and rebuilds it correctly", async () => {
    setBm25DocBudgetForTest(2);
    const a = await makeVault("a");
    const b = await makeVault("b");
    const c = await makeVault("c");
    await writeDoc(a.root, "aaaa000000000001", "alpha");
    await writeDoc(b.root, "bbbb000000000002", "beta");
    await writeDoc(c.root, "cccc000000000003", "gamma");

    await recallOffloads(a.vaultPath, "alpha", 1); // A cached — docs=1, inside budget
    await recallOffloads(b.vaultPath, "beta", 1); // docs=2 — exactly at budget, nothing leaves
    expect(bm25CacheStats()).toEqual({ roots: 2, docs: 2 });

    await recallOffloads(c.vaultPath, "gamma", 1); // docs=3 > 2 → the LRU root (A) leaves
    expect(bm25CacheStats()).toEqual({ roots: 2, docs: 2 });

    // Eviction is safe by contract: A's next query rebuilds from disk — same content, same hit.
    const rebuilt = await recallOffloads(a.vaultPath, "alpha", 1);
    expect(rebuilt.hits.map(h => h.hash)).toEqual(["aaaa000000000001"]);
    expect(bm25CacheStats().docs).toBe(2); // the rebuild re-adds A and drops the next-oldest (B)
  });

  it("never evicts the root currently being loaded, even when it alone exceeds the budget", async () => {
    setBm25DocBudgetForTest(1);
    const v = await makeVault("big");
    await writeDoc(v.root, "dddd000000000004", "delta");
    await writeDoc(v.root, "eeee000000000005", "echo");

    await recallOffloads(v.vaultPath, "delta", 1); // fresh build: docs=2 > budget=1, but this root is the keep
    expect(bm25CacheStats()).toEqual({ roots: 1, docs: 2 });

    const again = await recallOffloads(v.vaultPath, "delta", 1);
    expect(again.hits.map(h => h.hash)).toEqual(["dddd000000000004"]);
  });

  it("keeps the doc counter exact across incremental adds and retention-style removals", async () => {
    const v = await makeVault("inc");
    await writeDoc(v.root, "ffff000000000006", "foxtrot");
    await recallOffloads(v.vaultPath, "foxtrot", 1); // fresh build — 1 doc
    expect(bm25CacheStats()).toEqual({ roots: 1, docs: 1 });

    await writeDoc(v.root, "gggg000000000007", "golf");
    await recallOffloads(v.vaultPath, "foxtrot", 1); // incremental add — 2 docs
    expect(bm25CacheStats()).toEqual({ roots: 1, docs: 2 });

    await fs.unlink(path.join(v.root, "ffff000000000006.txt")); // retention evicts the file
    await recallOffloads(v.vaultPath, "golf", 1); // incremental removal — 1 doc
    expect(bm25CacheStats()).toEqual({ roots: 1, docs: 1 });
  });

  it("announces each eviction with one event-driven diag line", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    setBm25DocBudgetForTest(1);
    const a = await makeVault("diag-a");
    const b = await makeVault("diag-b");
    await writeDoc(a.root, "hhhh000000000008", "hotel");
    await writeDoc(b.root, "iiii000000000009", "india");

    await recallOffloads(a.vaultPath, "hotel", 1); // docs=1 — inside budget, silent
    expect(log.mock.calls.filter(c => String(c[0]).includes("[diag] BM25 corpus cache"))).toHaveLength(0);

    await recallOffloads(b.vaultPath, "india", 1); // docs=2 > 1 → A leaves, one line
    const evictions = log.mock.calls.filter(c => String(c[0]).includes("[diag] BM25 corpus cache"));
    expect(evictions).toHaveLength(1);
    expect(evictions[0][0]).toContain("evicted 1 root(s)");
    expect(evictions[0][0]).toContain("1-doc budget"); // the line names the budget it hit
    log.mockRestore();
  });
});