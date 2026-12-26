import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { bm25CacheStats, recallOffloads, resetBm25Cache, setBm25DocBudgetForTest } from "../toolOffload";
import { hashOf } from "../compaction";

/** Mirrors the offloader's complete, content-validated file format. */
function offloadFile(hash: string, body: string): string {
  return `# Offloaded tool output (content-hash ${hash}, ${Buffer.byteLength(body)} bytes)\n# Written by ai-toolbox-ctx-zipper — verbatim, do not edit.\n\n${body}`;
}

async function makeVault(tag: string): Promise<{ vaultPath: string; root: string }> {
  const vaultPath = await fs.mkdtemp(path.join(os.tmpdir(), `ctx-zipper-bm25cache-${tag}-`));
  const root = path.join(vaultPath, ".context-zipper-offload");
  await fs.mkdir(root, { recursive: true });
  return { vaultPath, root };
}

/** Writes one valid offload file with a distinctive term and returns its content hash. */
async function writeDoc(root: string, term: string): Promise<string> {
  const body = `${term} keyword archive`;
  const hash = hashOf(body);
  await fs.writeFile(path.join(root, `${hash}.txt`), offloadFile(hash, body));
  return hash;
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
    const hashA = await writeDoc(a.root, "alpha");
    await writeDoc(b.root, "beta");
    await writeDoc(c.root, "gamma");

    await recallOffloads(a.vaultPath, "alpha", 1); // A cached — docs=1, inside budget
    await recallOffloads(b.vaultPath, "beta", 1); // docs=2 — exactly at budget, nothing leaves
    expect(bm25CacheStats()).toEqual({ roots: 2, docs: 2 });

    await recallOffloads(c.vaultPath, "gamma", 1); // docs=3 > 2 → the LRU root (A) leaves
    expect(bm25CacheStats()).toEqual({ roots: 2, docs: 2 });

    // Eviction is safe by contract: A's next query rebuilds from disk — same content, same hit.
    const rebuilt = await recallOffloads(a.vaultPath, "alpha", 1);
    expect(rebuilt.hits.map(h => h.hash)).toEqual([hashA]);
    expect(bm25CacheStats().docs).toBe(2); // the rebuild re-adds A and drops the next-oldest (B)
  });

  it("never evicts the root currently being loaded, even when it alone exceeds the budget", async () => {
    setBm25DocBudgetForTest(1);
    const v = await makeVault("big");
    const deltaHash = await writeDoc(v.root, "delta");
    await writeDoc(v.root, "echo");

    await recallOffloads(v.vaultPath, "delta", 1); // fresh build: docs=2 > budget=1, but this root is the keep
    expect(bm25CacheStats()).toEqual({ roots: 1, docs: 2 });

    const again = await recallOffloads(v.vaultPath, "delta", 1);
    expect(again.hits.map(h => h.hash)).toEqual([deltaHash]);
  });

  it("keeps the doc counter exact across incremental adds and retention-style removals", async () => {
    const v = await makeVault("inc");
    const foxtrotHash = await writeDoc(v.root, "foxtrot");
    await recallOffloads(v.vaultPath, "foxtrot", 1); // fresh build — 1 doc
    expect(bm25CacheStats()).toEqual({ roots: 1, docs: 1 });

    await writeDoc(v.root, "golf");
    await recallOffloads(v.vaultPath, "foxtrot", 1); // incremental add — 2 docs
    expect(bm25CacheStats()).toEqual({ roots: 1, docs: 2 });

    await fs.unlink(path.join(v.root, `${foxtrotHash}.txt`)); // retention evicts the file
    await recallOffloads(v.vaultPath, "golf", 1); // incremental removal — 1 doc
    expect(bm25CacheStats()).toEqual({ roots: 1, docs: 1 });
  });

  it("announces each eviction with one event-driven diag line", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    setBm25DocBudgetForTest(1);
    const a = await makeVault("diag-a");
    const b = await makeVault("diag-b");
    await writeDoc(a.root, "hotel");
    await writeDoc(b.root, "india");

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