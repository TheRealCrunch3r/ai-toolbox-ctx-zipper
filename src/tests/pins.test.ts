import { describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { PIN_MARKER, extractPins, harvestPins, ingestPins, renderPinnedSection } from "../pins";

/** Minimal engine-message shape the pin harvester consumes (getRole/getText contract only). */
function fakeMessage(role: string, text: string): { getRole(): string; getText(): string } {
  return { getRole: () => role, getText: () => text };
}

async function tempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "ctx-zipper-pins-"));
}

describe("extractPins", () => {
  it("takes the text after each marker to end of line, trimmed", () => {
    const text = `noise\n${PIN_MARKER} run_powershell works on this box — verified live\nmore noise`;
    expect(extractPins(text)).toEqual(["run_powershell works on this box — verified live"]);
  });

  it("supports several pins in one message and ignores marker-only lines", () => {
    const text = `${PIN_MARKER} DELTA_TOKEN_FLOOR = 512\nplain line\n${PIN_MARKER}\n${PIN_MARKER} isSafeCut guards tool pairing`;
    expect(extractPins(text)).toEqual(["DELTA_TOKEN_FLOOR = 512", "isSafeCut guards tool pairing"]);
  });

  it("finds the marker mid-line (bullet-prefixed nominations still count)", () => {
    expect(extractPins(`- ${PIN_MARKER} keep the false positive? NO — resolved: it works`)).toEqual([
      "keep the false positive? NO — resolved: it works",
    ]);
  });

  it("returns nothing for messages without the marker", () => {
    expect(extractPins("nothing to see here")).toEqual([]);
  });
});

describe("harvestPins", () => {
  it("skips system and tool turns — only user/assistant nominations count", () => {
    const entries = harvestPins([
      fakeMessage("system", `${PIN_MARKER} injected rule`),
      fakeMessage("tool", `${PIN_MARKER} machine text`),
      fakeMessage("user", `${PIN_MARKER} owner rule: no autonomous installs`),
    ]);
    expect(entries.map(entry => entry.text)).toEqual(["owner rule: no autonomous installs"]);
  });

  it("dedupes identical texts by content hash within one harvest", () => {
    const entries = harvestPins([
      fakeMessage("user", `${PIN_MARKER} same fact`),
      fakeMessage("assistant", `${PIN_MARKER} same fact`),
    ]);
    expect(entries).toHaveLength(1);
  });
});

describe("ingestPins (persistence + budget)", () => {
  it("persists across a reload and does not duplicate re-reads of unchanged history", async () => {
    const dir = await tempDir();
    const key = "persist-key";
    const messages = [fakeMessage("user", `${PIN_MARKER} first pin`), fakeMessage("assistant", `reply text`)];

    await ingestPins(dir, key, messages, 4000);
    // Simulate a process restart: fresh module state would re-read from disk only. Harvesting the
    // SAME history again must not accumulate the same pin twice (hash dedup against the store).
    const afterReload = await ingestPins(dir, key, messages, 4000);
    expect(afterReload).toEqual(["first pin"]);

    const raw = JSON.parse(await fs.readFile(path.join(dir, "ai-toolbox-ctx-zipper-pins.json"), "utf8")) as Record<string, { entries: unknown[] }>;
    expect(raw[key].entries).toHaveLength(1);
  });

  it("evicts oldest-first over budget and keeps at least one entry", async () => {
    const dir = await tempDir();
    const key = "budget-key";
    // Budget 30 chars: pins of 23/24/20 cannot all stand (total 67); the two oldest are evicted,
    // the newest (20 ≤ 30) survives. Lengths built with repeat() so no hand-counting can drift.
    const messages = [
      fakeMessage("user", `${PIN_MARKER} ${"a".repeat(23)}`),
      fakeMessage("assistant", `ok ${PIN_MARKER} ${"b".repeat(24)}`),
      fakeMessage("user", `${PIN_MARKER} ${"c".repeat(20)}`),
    ];
    const pins = await ingestPins(dir, key, messages, 30);
    expect(pins).toEqual(["c".repeat(20)]);
  });

  it("never evicts the only standing pin even when over budget", async () => {
    const dir = await tempDir();
    const pins = await ingestPins(dir, "lone-key", [fakeMessage("user", `${PIN_MARKER} ${"x".repeat(500)}`)], 10);
    expect(pins).toHaveLength(1);
  });

  it("returns [] for a chat that never nominated anything (fast path preserved)", async () => {
    const dir = await tempDir();
    const pins = await ingestPins(dir, "clean-key", [fakeMessage("user", "plain question")], 4000);
    expect(pins).toEqual([]);
  });
});

describe("renderPinnedSection", () => {
  it("renders each fact byte-exact with the outranking rule line", () => {
    const lines = renderPinnedSection(["run_powershell works on this box — verified live"]);
    expect(lines).toContain("# Pinned facts (verbatim)");
    expect(lines.some(line => line.includes("these win"))).toBe(true);
    // Byte-exact: the fact appears character-for-character in its bullet line.
    expect(lines).toContain("- run_powershell works on this box — verified live");
  });

  it("renders nothing at all when there are no pins", () => {
    expect(renderPinnedSection([])).toEqual([]);
  });
});