import { describe, it, expect } from "vitest";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { logCompactionOutcome, modelLabel, readCompactionLog, type CompactionOutcome } from "../compactionLog";

/** Fresh temp dir per test — also serves as vaultPath (stateDir returns non-empty vaultPath verbatim). */
async function tempVault(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "ctx-zipper-complog-"));
}

function outcome(overrides: Partial<CompactionOutcome> = {}): CompactionOutcome {
  return {
    at: new Date().toISOString(),
    key: "abc123def4567890",
    model: "test-model",
    contextLimit: 100_000,
    tokensBefore: 62_000,
    tokensAfter: 30_000,
    triggerPercent: 0.6,
    messagesToCompact: 40,
    keptForSummary: 35,
    chunksSummarized: 2,
    chunksTotal: 3,
    ...overrides,
  };
}

describe("modelLabel (duck-typed identity probe)", () => {
  it("reads descriptor.modelKey when present", () => {
    expect(modelLabel({ descriptor: { modelKey: "llama-3.1-8b" } })).toBe("llama-3.1-8b");
  });

  it("reads the public SDK model and generator identifiers", () => {
    expect(modelLabel({ modelKey: "llama-3.1-8b" })).toBe("llama-3.1-8b");
    expect(modelLabel({ path: "publisher/model" })).toBe("publisher/model");
    expect(modelLabel({ identifier: "lmstudio/generator" })).toBe("lmstudio/generator");
  });

  it("falls back to id, then to 'unknown'", () => {
    expect(modelLabel({ id: "gen-handle-42" })).toBe("gen-handle-42");
    expect(modelLabel({ descriptor: {} })).toBe("unknown");
    expect(modelLabel({})).toBe("unknown");
    expect(modelLabel(null)).toBe("unknown");
    expect(modelLabel(undefined)).toBe("unknown");
  });

  it("ignores empty-string members instead of recording them", () => {
    expect(modelLabel({ descriptor: { modelKey: "" }, id: "" })).toBe("unknown");
  });
});

describe("logCompactionOutcome + readCompactionLog (round trip)", () => {
  it("persists one outcome and reads every field back intact", async () => {
    const vault = await tempVault();
    const record = outcome();
    await logCompactionOutcome(vault, record);
    const rows = await readCompactionLog(vault);
    expect(rows).toEqual([record]);
  });

  it("appends newest-last across repeated fires", async () => {
    const vault = await tempVault();
    await logCompactionOutcome(vault, outcome({ key: "first" }));
    await logCompactionOutcome(vault, outcome({ key: "second" }));
    const rows = await readCompactionLog(vault);
    expect(rows.map((r) => r.key)).toEqual(["first", "second"]);
  });

  it("skips malformed lines without failing the readable ones", async () => {
    const vault = await tempVault();
    await logCompactionOutcome(vault, outcome({ key: "good-one" }));
    const file = path.join(vault, "ai-toolbox-ctx-zipper-compactions.jsonl");
    await fs.appendFile(file, "{not json at all\n", "utf8");
    await logCompactionOutcome(vault, outcome({ key: "good-two" }));
    const rows = await readCompactionLog(vault);
    expect(rows.map((r) => r.key)).toEqual(["good-one", "good-two"]);
  });

  it("append path leaves earlier bytes untouched and adds exactly one newline-terminated line", async () => {
    // Pins the incremental fast path: the pre-existing file must survive byte-for-byte — proof we no longer
    // read-modify-write the whole log on every fire.
    const vault = await tempVault();
    await logCompactionOutcome(vault, outcome({ key: "seed-one" }));
    await logCompactionOutcome(vault, outcome({ key: "seed-two" }));
    const file = path.join(vault, "ai-toolbox-ctx-zipper-compactions.jsonl");
    const before = await fs.readFile(file);
    const third = outcome({ key: "fast-append" });
    await logCompactionOutcome(vault, third);
    const after = await fs.readFile(file, "utf8");
    expect(after.startsWith(before.toString("utf8"))).toBe(true);
    expect(after.slice(before.toString("utf8").length)).toBe(`${JSON.stringify(third)}\n`);
  });

  it("normalises a foreign tail lacking a newline instead of gluing lines", async () => {
    // Corruption guard: content not written by this module (no trailing break) must still read back as two intact lines.
    const vault = await tempVault();
    const file = path.join(vault, "ai-toolbox-ctx-zipper-compactions.jsonl");
    await fs.writeFile(file, JSON.stringify(outcome({ key: "legacy-tail" })), "utf8"); // no trailing newline
    await logCompactionOutcome(vault, outcome({ key: "after-normalise" }));
    const rows = await readCompactionLog(vault);
    expect(rows.map((r) => r.key)).toEqual(["legacy-tail", "after-normalise"]);
  });

  it("returns [] when no log exists yet (quiet chats stay silent)", async () => {
    const vault = await tempVault();
    expect(await readCompactionLog(vault)).toEqual([]);
  });

  it("trims oldest lines once past the cap and keeps the newest outcome", async () => {
    const vault = await tempVault();
    // Twenty ~30 KB lines cross the 512 KiB ceiling without a slow 3000-write timing test.
    const pad = "x".repeat(30_000);
    for (let i = 0; i < 20; i += 1) {
      await logCompactionOutcome(vault, outcome({ key: `k${i}`, model: pad }));
    }
    const file = path.join(vault, "ai-toolbox-ctx-zipper-compactions.jsonl");
    const stat = await fs.stat(file);
    expect(stat.size).toBeLessThanOrEqual(512 * 1024);
    const rows = await readCompactionLog(vault);
    expect(rows.length).toBeGreaterThan(1);
    expect(rows.length).toBeLessThan(20);
    // The newest fire always survives the trim.
    expect(rows[rows.length - 1]?.key).toBe("k19");
  }, 30_000);
});