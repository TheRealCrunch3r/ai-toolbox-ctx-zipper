import { describe, expect, it } from "vitest";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { buildContextUsageTool, CONTEXT_USAGE_TOOL_NAME } from "../usage";
import { logCompactionOutcome } from "../compactionLog";
import { hashOf } from "../compaction";

/** get_context_usage rides rawFunctionTool like zipper_recall; the implementation is what we pin here. */
type Impl = (p: Record<string, unknown>) => Promise<string>;
function implOf(vaultPath: string, ctx?: { used: number; limit: number }): Impl {
  const tool = buildContextUsageTool(vaultPath, ctx) as unknown as { implementation: Impl };
  return tool.implementation;
}

async function makeVault(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "ctx-zipper-usage-"));
}

async function writeOffload(vaultPath: string, body: string): Promise<void> {
  const root = path.join(vaultPath, ".context-zipper-offload");
  const hash = hashOf(body);
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(
    path.join(root, `${hash}.txt`),
    `# Offloaded tool output (content-hash ${hash}, ${Buffer.byteLength(body, "utf8")} bytes)\n# Written by ai-toolbox-ctx-zipper — verbatim, do not edit.\n\n${body}`,
    "utf8",
  );
}

function outcome(at: string, before: number, after: number): Parameters<typeof logCompactionOutcome>[1] {
  return {
    at,
    key: "bench-key",
    model: "test-model",
    contextLimit: 32768,
    tokensBefore: before,
    tokensAfter: after,
    triggerPercent: 0.75,
    messagesToCompact: 40,
    keptForSummary: 12,
    chunksSummarized: 2,
    chunksTotal: 3,
  };
}

describe("get_context_usage tool shape", () => {
  it("is named get_context_usage with a callable implementation usable as a session-shaped tool", async () => {
    const vaultPath = await makeVault();
    const tool = buildContextUsageTool(vaultPath) as unknown as { name?: string; implementation: Impl };
    expect(tool.name).toBe(CONTEXT_USAGE_TOOL_NAME);
    expect(typeof tool.implementation).toBe("function");

    // Parameterless by design — an empty-params call still produces the full report, never a crash.
    const out = await implOf(vaultPath)({});
    expect(out.startsWith("[get_context_usage]")).toBe(true);
  });
});

describe("get_context_usage figures", () => {
  it("reports the measured prompt fill exactly as passed in — no rounding away from truth, no invented limit", async () => {
    const vaultPath = await makeVault();
    const out = await implOf(vaultPath, { used: 12340, limit: 32768 })({});
    expect(out).toContain("12340 / 32768 tokens");
    expect(out).toMatch(/\(37\.7% of the window\)/); // (12340/32768*100).toFixed(1) — pinned against drift
  });

  it("says unmeasured honestly when no measurement traveled, and never guesses a fill figure", async () => {
    const vaultPath = await makeVault();
    const out = await implOf(vaultPath)({}); // ctx undefined: compaction declined or measurement failed
    expect(out).toContain("not measured this round");
    expect(out).not.toMatch(/\d+ \/ \d+ tokens/); // no fabricated prompt line anywhere in the report
  });

  it("counts archived offloads and says when recall has nothing to search", async () => {
    const vaultPath = await makeVault();
    const empty = await implOf(vaultPath)({});
    expect(empty).toContain("zipper_recall has nothing to search");

    // Only complete, hash-valid bodies are searchable; a corrupt .txt file must not be advertised.
    await writeOffload(vaultPath, "body one about compiler errors and linker flags");
    await writeOffload(vaultPath, "body two about quarterly revenue figures");
    const root = path.join(vaultPath, ".context-zipper-offload");
    await fs.writeFile(path.join(root, "cccc000000000003.txt"), "not a canonical offload body", "utf8");

    const filled = await implOf(vaultPath)({});
    expect(filled).toContain("2 offloaded result(s)");
    expect(filled).toContain("zipper_recall can search them");
  });

  it("reports the compaction history from the outcome log and its zero case", async () => {
    const vaultPath = await makeVault();
    const before = await implOf(vaultPath)({});
    expect(before).toContain("no compression has fired for this vault yet");

    await logCompactionOutcome(vaultPath, outcome("2026-12-13T08:00:00.000Z", 95000, 41000));
    await logCompactionOutcome(vaultPath, outcome("2026-12-13T09:30:00.000Z", 98000, 39000));

    const after = await implOf(vaultPath)({});
    expect(after).toContain("2 compression(s) logged");
    expect(after).toContain("2026-12-13T09:30:00.000Z"); // the LATEST fire, not an arbitrary one
    expect(after).toContain("98000 → 39000");
  });

  it("degrades to honest strings on a missing vault — never throws into the prediction loop", async () => {
    const impl = implOf(path.join(os.tmpdir(), "does-not-exist-zz-usage"));
    const out = await impl({}); // no dir, no log, no archive: every read misses quietly
    expect(out.startsWith("[get_context_usage]")).toBe(true);
    expect(out).toContain("not measured this round");
    expect(out).toContain("zipper_recall has nothing to search");
    expect(out).toContain("no compression has fired for this vault yet");
  });
});