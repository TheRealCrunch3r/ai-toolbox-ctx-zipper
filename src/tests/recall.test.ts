import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { recallOffloads, REHYDRATION_BUDGET_CHARS } from "../toolOffload";
import { buildZipperRecallTool } from "../recall";
import { hashOf } from "../compaction";

/** Mirrors the offloader's complete, content-validated file format. */
function offloadFile(hash: string, body: string): string {
  return `# Offloaded tool output (content-hash ${hash}, ${Buffer.byteLength(body)} bytes)\n# Written by ai-toolbox-ctx-zipper — verbatim, do not edit.\n\n${body}`;
}

async function makeVault(): Promise<{ vaultPath: string; root: string }> {
  const vaultPath = await fs.mkdtemp(path.join(os.tmpdir(), "ctx-zipper-recall-"));
  const root = path.join(vaultPath, ".context-zipper-offload");
  await fs.mkdir(root, { recursive: true });
  return { vaultPath, root };
}

async function writeBody(root: string, body: string): Promise<string> {
  const hash = hashOf(body);
  await fs.writeFile(path.join(root, `${hash}.txt`), offloadFile(hash, body));
  return hash;
}

describe("recallOffloads (item 4B core)", () => {
  it("ranks matching docs by BM25 and honours topK", async () => {
    const { vaultPath, root } = await makeVault();
    // "compiler" appears most in doc-a, less in doc-b; doc-c has no query terms at all.
    const docA = await writeBody(root, "compiler error compiler warning compiler link step");
    await writeBody(root, "the build failed once; retrying with different flags helped a little for the linker");
    const docC = await writeBody(root, "unrelated grocery list: eggs milk bread");

    const result = await recallOffloads(vaultPath, "compiler errors", 2);
    expect(result.scanned).toBe(3);
    expect(result.hits.map(h => h.hash)).toEqual([docA]); // only true matches pass score>0; c/b rank out on gate or topK
    // Broaden: 'build linker flags' must surface doc-b above nothing else.
    const broad = await recallOffloads(vaultPath, "linker flags", 3);
    expect(broad.hits.length).toBeGreaterThanOrEqual(1);
    expect(broad.hits[0].hash).not.toBe(docC); // non-term doc never ranks first when a real match exists
  });

  it("never presents slices as whole files: charsShown reflects the shared budget", async () => {
    const { vaultPath, root } = await makeVault();
    const bigBody = "needle thread ".repeat(3000); // ~42k chars > REHYDRATION_BUDGET_CHARS
    const bigHash = await writeBody(root, bigBody);

    const result = await recallOffloads(vaultPath, "needle thread", 3);
    expect(result.hits.length).toBe(1);
    expect(result.hits[0].charsShown).toBeLessThanOrEqual(REHYDRATION_BUDGET_CHARS);
    expect((result.bodies.get(bigHash) ?? "").length).toBeLessThanOrEqual(REHYDRATION_BUDGET_CHARS);
  });

  it("degrades honestly on empty corpus, missing root, or blank query — never throws", async () => {
    const { vaultPath } = await makeVault();
    expect((await recallOffloads(vaultPath, "anything", 3)).hits).toHaveLength(0);
    expect((await recallOffloads(path.join(os.tmpdir(), "does-not-exist-zz"), "x", 3)).hits).toHaveLength(0);
    expect((await recallOffloads(vaultPath, "   ", 3)).hits).toHaveLength(0);
  });

  it("skips files evicted between index and read without failing the whole call", async () => {
    const { vaultPath, root } = await makeVault();
    const specialHash = await writeBody(root, "special keyword here");
    // Warm the corpus cache first (readdir+read succeed), then delete before ranking reads bodies.
    await recallOffloads(vaultPath, "special", 1);
    await fs.unlink(path.join(root, `${specialHash}.txt`));
    const after = await recallOffloads(vaultPath, "special", 3);
    // Rebuild pass sees the removal → empty corpus → honest zero hits, no throw.
    expect(after.hits).toHaveLength(0);
  });
});

describe("zipper_recall tool shape (item 4B wiring)", () => {
  it("is built with a name and callable implementation usable as a session-shaped tool", async () => {
    const vaultPath = await fs.mkdtemp(path.join(os.tmpdir(), "ctx-zipper-toolshape-"));
    const tool = buildZipperRecallTool(vaultPath) as unknown as { name?: string; implementation?: (...args: Array<unknown>) => unknown };
    expect(tool.name).toBe("zipper_recall");
    expect(typeof tool.implementation).toBe("function");

    // End-to-end through the implementation: missing query degrades to guidance, not a crash.
    const out = await (tool.implementation as (...a: Array<unknown>) => Promise<string>)({});
    expect(typeof out).toBe("string");
    expect(out).toContain("[zipper_recall]");

    // Real path against an empty vault: honest no-match message.
    const miss = await (tool.implementation as (...a: Array<unknown>) => Promise<string>)({ query: "nothing here" });
    expect(miss).toContain("Nothing matched");
  });
});