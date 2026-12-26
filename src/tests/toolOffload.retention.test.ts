import { afterAll, describe, expect, it } from "vitest";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import type { ChatMessage } from "@lmstudio/sdk";
import { hashOf } from "../compaction";
import { OFFLOAD_THRESHOLD_BYTES, offloadLargeToolResults } from "../toolOffload";

/**
 * Retention gate (perf arc 20.12, P4): enforceRetention only runs on rounds that actually offloaded —
 * the store can only cross its cap while files are being added, and the last round that added any
 * already ran the pass. A quiet round must not pay the readdir+stats, nor evict files it did not
 * contribute to. Real temp dirs and real 1 MiB files: the cap is a module constant (50 MiB), so an
 * over-cap store has to be grown for real. Each test gets its own vault, so none depends on another's
 * fixture and any single test can run alone.
 */

type Turn = {
  role: "user" | "assistant" | "tool";
  text: string;
  results?: Array<{ content: string; toolCallId?: string }>;
};

/** Same stand-in shape the rehydrate suite uses — the offloader only reads through these getters. */
function msg(turn: Turn): ChatMessage {
  const standIn = {
    getRole: () => turn.role,
    getText: () => turn.text,
    getToolCallRequests: () => [],
    getToolCallResults: () => (turn.results ?? []).map(result => ({ ...result })),
  };
  return standIn as unknown as ChatMessage;
}

// PID-scoped deterministic dir: this project's tsconfig does not allow top-level await.
const tmpRoot = path.join(os.tmpdir(), `ctxzipper-retention-${process.pid}`);

afterAll(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

const ONE_MIB = 1024 * 1024;

/** Grows one vault's offload store past the 50 MiB cap with `count` files of exactly 1 MiB. */
async function growOverCap(vault: string, count: number): Promise<void> {
  const dir = path.join(vault, ".context-zipper-offload");
  await fs.mkdir(dir, { recursive: true });
  const body = "a".repeat(ONE_MIB);
  for (let i = 0; i < count; i++) {
    await fs.writeFile(path.join(dir, `${i.toString(16).padStart(16, "0")}.txt`), body, "utf8");
  }
}

async function countFiles(vault: string): Promise<number> {
  try {
    return (await fs.readdir(path.join(vault, ".context-zipper-offload"))).filter(name => name.endsWith(".txt")).length;
  } catch {
    return 0;
  }
}

const CAP_BYTES = 50 * 1024 * 1024;

/** Sum of the store's .txt sizes — the contract retention must actually enforce, not just count files. */
async function storeBytes(vault: string): Promise<number> {
  const dir = path.join(vault, ".context-zipper-offload");
  let total = 0;
  for (const name of await fs.readdir(dir)) {
    if (!name.endsWith(".txt")) continue;
    total += Number((await fs.stat(path.join(dir, name))).size);
  }
  return total;
}

describe("offload retention gate (stats.offloaded > 0)", () => {
  it("a round that offloads nothing leaves an over-cap store untouched — no eviction on a quiet round", async () => {
    const vault = path.join(tmpRoot, "gate-quiet");
    await growOverCap(vault, 51); // 51 MiB > the 50 MiB cap
    const history = [msg({ role: "user", text: "hello" })];
    const { stats } = await offloadLargeToolResults(vault, history, 0);
    expect(stats.offloaded).toBe(0);
    expect(stats.pruned).toBeUndefined();
    // Without the gate this round would evict oldest-first; with it, the store stays exactly as it was.
    expect(await countFiles(vault)).toBe(51);
  });

  it("a round that offloads something runs retention and evicts back under the cap", async () => {
    const vault = path.join(tmpRoot, "gate-offloads");
    await growOverCap(vault, 51);
    const big = "b".repeat(OFFLOAD_THRESHOLD_BYTES + 100); // > 8000 bytes → offload candidate
    const history = [msg({ role: "tool", text: "", results: [{ content: big, toolCallId: "call_1" }] })];
    const { messages, stats } = await offloadLargeToolResults(vault, history, 0);
    expect(stats.offloaded).toBe(1);
    expect(stats.pruned).toBeDefined();
    expect(stats.pruned?.deleted ?? 0).toBeGreaterThan(0);
    // The contract is bytes under the cap — the double-counting bug left the store just over it.
    expect(await storeBytes(vault)).toBeLessThanOrEqual(CAP_BYTES);
    // The tool pairing survives the eviction path: the result is a pointer, intact toolCallId.
    const result = (messages as Array<{ getToolCallResults(): Array<{ toolCallId?: string }> }>)[0].getToolCallResults()[0];
    expect(result.toolCallId).toBe("call_1");
  });

  it("runs retention even when the offload file already existed — the gate keys on offloaded, not on bytes written", async () => {
    const vault = path.join(tmpRoot, "gate-dedup");
    await growOverCap(vault, 51);
    // Pre-create the file the offloader would write (hash-named): the write is skipped by the dedup
    // check, yet the round still counts as an offload — so retention still runs.
    const body = "c".repeat(OFFLOAD_THRESHOLD_BYTES + 100);
    const dir = path.join(vault, ".context-zipper-offload");
    await fs.writeFile(path.join(dir, `${hashOf(body)}.txt`), "existing copy", "utf8");
    const history = [msg({ role: "tool", text: "", results: [{ content: body, toolCallId: "call_2" }] })];
    const { stats } = await offloadLargeToolResults(vault, history, 0);
    expect(stats.offloaded).toBe(1);
    expect(stats.pruned).toBeDefined();
    expect(stats.pruned?.deleted ?? 0).toBeGreaterThan(0);
    expect(await storeBytes(vault)).toBeLessThanOrEqual(CAP_BYTES);
  });

  it("protects a live pointer carried by a tool result, not just getText()", async () => {
    const vault = path.join(tmpRoot, "live-tool-pointer");
    await growOverCap(vault, 51);
    const referencedHash = "0000000000000000";
    const referencedFile = path.join(vault, ".context-zipper-offload", `${referencedHash}.txt`);
    // Make the referenced body the oldest candidate so the old implementation deletes it first.
    await fs.utimes(referencedFile, new Date(0), new Date(0));
    const pointer = `[tool output offloaded — 10 bytes, content-hash ${referencedHash}]`;
    const history = [
      msg({ role: "tool", text: "", results: [{ content: pointer, toolCallId: "old-call" }] }),
      msg({ role: "tool", text: "", results: [{ content: "z".repeat(OFFLOAD_THRESHOLD_BYTES + 100), toolCallId: "new-call" }] }),
    ];

    const { stats } = await offloadLargeToolResults(vault, history, 0);
    expect(stats.offloaded).toBe(1);
    expect(await fs.stat(referencedFile)).toBeDefined();
  });
});