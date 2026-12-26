/**
 * Integration tests for the append-only verbatim store (src/archiveStore.ts).
 *
 * Focus: the paused-archive branch — the retention cap (MAX_STORE_BYTES) that pauses archiving for a
 * conversation instead of silently thinning the only verbatim copy of "what was actually said". The
 * handler turns `stored.paused === true && stored.ok` into the in-chat status suffix
 * (" · archive paused at the 50-MiB cap"), so the result contract asserted here is exactly what the
 * status line keys off.
 *
 * Cap testing without a 50 MiB write: `fs/promises` is mocked with a wrapper around the real module
 * whose `stat` reports a fake size for one designated file (capControl). Everything else — mkdir,
 * writeFile, appendFile, readFile — runs against the real filesystem in a temp dir, so the rest of
 * appendMessages (dedup, header, seq ordering) executes for real.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { type ChatMessage } from "@lmstudio/sdk";
import { appendMessages, readStore, resetWatermarksForTest, MAX_STORE_BYTES } from "../archiveStore";

/** Mutable switch read by the mocked stat: while cappedFile is set, stat(cappedFile) reports cappedSize. */
const capControl = vi.hoisted(() => ({ cappedFile: null as string | null, cappedSize: 0 }));

vi.mock("fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return {
    ...actual,
    stat: async (target: Parameters<typeof actual.stat>[0], ...rest: Array<unknown>) => {
      if (capControl.cappedFile !== null && typeof target === "string" && target === capControl.cappedFile) {
        return { size: capControl.cappedSize } as Awaited<ReturnType<typeof actual.stat>>;
      }
      return (actual.stat as (...args: Array<unknown>) => Promise<unknown>)(target, ...rest);
    },
  };
});

/** archiveStore only ever calls getRole/getText/getToolCallRequests on a message — a typed stand-in is
 * enough and keeps the test independent of SDK constructor semantics. */
function msg(
  role: "user" | "assistant" | "system" | "tool",
  text: string,
  calls?: Array<{ id?: string; name: string }>,
): ChatMessage {
  const standIn = {
    getRole: () => role,
    getText: () => text,
    getToolCallRequests: () => (calls ?? []).map(call => ({ ...call })),
  };
  return standIn as unknown as ChatMessage;
}

describe("archiveStore paused-archive branch", () => {
  let dir: string;
  let file: string;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "ctx-zipper-archive-"));
    file = path.join(dir, "fp-test.jsonl");
  });

  afterAll(async () => {
    capControl.cappedFile = null;
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("baseline: appends a fresh store that reads back verbatim (also proves the fs mock delegates)", async () => {
    const result = await appendMessages(
      file,
      "fp-test",
      [msg("user", "hello", [{ id: "c1", name: "web_search" }]), msg("assistant", "hi there")],
      0,
    );
    expect(result.ok).toBe(true);
    expect(result.paused).toBeUndefined();
    expect(result.appended).toBe(2);
    expect(result.skipped).toBe(0);

    const back = await readStore(file);
    expect(back.truncatedTail).toBe(false);
    expect(back.header?.fingerprint).toBe("fp-test");
    expect(back.records).toHaveLength(2);
    expect(back.records.map(record => record.seq)).toEqual([1, 2]);
    expect(back.records.map(record => record.index)).toEqual([0, 1]);
    expect(back.records[0]?.text).toBe("hello");
    expect(back.records[0]?.calls).toEqual([{ id: "c1", name: "web_search" }]);
  });

  it("pauses instead of appending once the store sits at the cap, leaving the file untouched", async () => {
    capControl.cappedFile = file;
    capControl.cappedSize = MAX_STORE_BYTES;
    try {
      const before = await fs.readFile(file, "utf8");

      const result = await appendMessages(file, "fp-test", [msg("user", "over the cap")], 2);
      expect(result.ok).toBe(true); // paused is a state, not an error
      expect(result.paused).toBe(true);
      expect(result.appended).toBe(0);
      expect(result.skipped).toBe(0);

      const after = await fs.readFile(file, "utf8");
      expect(after).toBe(before); // nothing written while paused
    } finally {
      capControl.cappedFile = null;
    }
  });

  it("does not pause an empty pass even against a capped store (nothing to archive)", async () => {
    capControl.cappedFile = file;
    capControl.cappedSize = MAX_STORE_BYTES + 1;
    try {
      const result = await appendMessages(file, "fp-test", [], 2);
      expect(result.ok).toBe(true);
      expect(result.paused).toBeUndefined();
      expect(result.appended).toBe(0);
    } finally {
      capControl.cappedFile = null;
    }
  });

  it("resumes appending once the store ages back below the cap", async () => {
    // capControl is off: the real stat sees the small file → below the cap
    const result = await appendMessages(file, "fp-test", [msg("user", "back under the cap")], 2);
    expect(result.ok).toBe(true);
    expect(result.paused).toBeUndefined();
    expect(result.appended).toBe(1);

    const back = await readStore(file);
    expect(back.records).toHaveLength(3);
    expect(back.records[2]?.index).toBe(2);
    expect(back.records[2]?.seq).toBe(3);
  });

  it("watermark fast path: a strictly higher baseIndex appends directly, seq/index stay continuous", async () => {
    // The previous test stored indices 0-2 in this process, so baseIndex 3 is strictly above the
    // watermark → the scan-free append path must produce the exact same record shape as the full path.
    const result = await appendMessages(file, "fp-test", [msg("assistant", "more work", [{ name: "read_file" }])], 3);
    expect(result.ok).toBe(true);
    expect(result.appended).toBe(1);
    expect(result.skipped).toBe(0);

    const back = await readStore(file);
    expect(back.records).toHaveLength(4);
    expect(back.records[3]?.index).toBe(3);
    expect(back.records[3]?.seq).toBe(4);
    expect(back.records[3]?.calls).toEqual([{ name: "read_file" }]);
  });

  it("watermark never defeats dedup: an overlapping range still converges through the full path", async () => {
    // baseIndex 2 sits AT the watermark → full path; identical records at indices 2 and 3 are already
    // stored, so only the genuinely new one is appended and the file stays free of duplicates.
    const result = await appendMessages(
      file,
      "fp-test",
      [msg("user", "back under the cap"), msg("assistant", "more work", [{ name: "read_file" }]), msg("user", "genuinely new")],
      2,
    );
    expect(result.ok).toBe(true);
    expect(result.appended).toBe(1);
    expect(result.skipped).toBe(2);

    const back = await readStore(file);
    expect(back.records).toHaveLength(5);
    expect(back.records.map(record => record.index)).toEqual([0, 1, 2, 3, 4]);
    expect(back.records.map(record => record.seq)).toEqual([1, 2, 3, 4, 5]);
  });
});

describe("archiveStore watermark seq regression", () => {
  let dir: string;
  let file: string;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "ctx-zipper-archive-regress-"));
    file = path.join(dir, "fp-regress.jsonl");
  });

  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("a fully dedup-skipped re-append does not regress the watermark: the next fast-path append keeps seq unique and monotonic", async () => {
    // The saveRecord-retry shape the dedup exists for: the same range is appended twice.
    const range = [msg("user", "a"), msg("assistant", "b"), msg("user", "c")];

    const first = await appendMessages(file, "fp-regress", range, 0);
    expect(first.ok).toBe(true);
    expect(first.appended).toBe(3);
    expect(first.skipped).toBe(0);

    // Replay of the identical range: baseIndex sits at the watermark → full path → every message skips.
    // The watermark write below this pass must keep lastSeq at the file's actual max (3), not regress it.
    const replay = await appendMessages(file, "fp-regress", range, 0);
    expect(replay.ok).toBe(true);
    expect(replay.appended).toBe(0);
    expect(replay.skipped).toBe(3);

    // A strictly higher range now takes the fast path off the watermark. With a regressed lastSeq (0) this
    // append would compute seq 1 again — duplicating the seqs already stored — instead of seq 4.
    const next = await appendMessages(file, "fp-regress", [msg("assistant", "d")], 3);
    expect(next.ok).toBe(true);
    expect(next.appended).toBe(1);
    expect(next.skipped).toBe(0);

    const back = await readStore(file);
    const seqs = back.records.map(record => record.seq);
    expect(seqs).toEqual([1, 2, 3, 4]);
    expect(new Set(seqs).size).toBe(seqs.length); // unique — no duplicated seq anywhere
    expect(back.records.map(record => record.index)).toEqual([0, 1, 2, 3]);
  });
});

describe("watermark sidecar (P7)", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "ctx-zipper-wm-sidecar-"));
  });

  afterAll(async () => {
    resetWatermarksForTest(); // don't leak memo entries into later files in this worker
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("writes a sidecar after a completed append, recording the store's exact stat", async () => {
    const file = path.join(dir, "fp-wm-fields.jsonl");
    const result = await appendMessages(file, "fp-wm-fields", [msg("user", "q1"), msg("assistant", "a1"), msg("user", "q2")], 0);
    expect(result.ok).toBe(true);

    // The sidecar path is part of the observable contract: it sits beside the store file and is never
    // read back as a store (storePath only ever produces `.jsonl`).
    const sidecar = JSON.parse(await fs.readFile(`${file}.watermark.json`, "utf8")) as {
      fingerprint: string;
      version: number;
      lastAppendedIndex: number;
      lastSeq: number;
      storeSize: number;
      storeMtimeMs: number;
    };
    expect(sidecar.fingerprint).toBe("fp-wm-fields");
    expect(sidecar.version).toBe(1); // STORE_VERSION — a bump must invalidate old sidecars
    expect(sidecar.lastAppendedIndex).toBe(2);
    expect(sidecar.lastSeq).toBe(3);
    const stat = await fs.stat(file);
    expect(sidecar.storeSize).toBe(stat.size);
    expect(sidecar.storeMtimeMs).toBe(stat.mtimeMs);
  });

  it("rejects a divergent sidecar watermark and falls back to the store maxima", async () => {
    const file = path.join(dir, "fp-wm-mech.jsonl");
    await appendMessages(file, "fp-wm-mech", [msg("user", "q1"), msg("assistant", "a1")], 0);
    // The stat matches, but the claimed watermark diverges from the file's real seqs. Validation must
    // reject it; the full read computes seq 3 from the store instead of trusting seq 101.
    const stat = await fs.stat(file);
    await fs.writeFile(
      `${file}.watermark.json`,
      JSON.stringify({
        fingerprint: "fp-wm-mech",
        version: 1,
        lastAppendedIndex: 1,
        lastSeq: 100,
        storeSize: stat.size,
        storeMtimeMs: stat.mtimeMs,
      }),
      "utf8",
    );
    resetWatermarksForTest(); // simulate the restart: the memo is gone, the sidecar is all that remains

    const result = await appendMessages(file, "fp-wm-mech", [msg("user", "q2")], 2);
    expect(result.ok).toBe(true);
    expect(result.appended).toBe(1);

    const back = await readStore(file);
    expect(back.records.map(record => record.seq)).toEqual([1, 2, 3]);
    expect(back.records.map(record => record.index)).toEqual([0, 1, 2]);
  });

  it("rejects negative sidecar watermarks instead of using them for fast-path sequence numbers", async () => {
    const file = path.join(dir, "fp-wm-negative.jsonl");
    await appendMessages(file, "fp-wm-negative", [msg("user", "q1"), msg("assistant", "a1")], 0);
    const stat = await fs.stat(file);
    await fs.writeFile(
      `${file}.watermark.json`,
      JSON.stringify({
        fingerprint: "fp-wm-negative",
        version: 1,
        lastAppendedIndex: -1,
        lastSeq: 0,
        storeSize: stat.size,
        storeMtimeMs: stat.mtimeMs,
      }),
      "utf8",
    );
    resetWatermarksForTest();

    const result = await appendMessages(file, "fp-wm-negative", [msg("user", "q2")], 2);
    expect(result.ok).toBe(true);
    const back = await readStore(file);
    expect(back.records.map(record => record.seq)).toEqual([1, 2, 3]);
    expect(back.records.map(record => record.index)).toEqual([0, 1, 2]);
  });

  it("a fresh process adopts the sidecar and continues seq/index correctly across the restart", async () => {
    const file = path.join(dir, "fp-wm-restart.jsonl");
    await appendMessages(file, "fp-wm-restart", [msg("user", "q1"), msg("assistant", "a1")], 0);
    resetWatermarksForTest(); // the memo dies with the "old process"

    const result = await appendMessages(file, "fp-wm-restart", [msg("user", "q2"), msg("assistant", "a2")], 2);
    expect(result.ok).toBe(true);
    expect(result.appended).toBe(2);

    const back = await readStore(file);
    expect(back.truncatedTail).toBe(false);
    expect(back.records.map(record => record.seq)).toEqual([1, 2, 3, 4]);
    expect(back.records.map(record => record.index)).toEqual([0, 1, 2, 3]);

    // The sidecar moved with the append — the next restart adopts the higher watermark.
    const sidecar = JSON.parse(await fs.readFile(`${file}.watermark.json`, "utf8")) as { lastAppendedIndex: number; lastSeq: number };
    expect(sidecar.lastAppendedIndex).toBe(3);
    expect(sidecar.lastSeq).toBe(4);
  });

  it("never adopts a sidecar whose stat no longer matches the store file", async () => {
    const file = path.join(dir, "fp-wm-tamper.jsonl");
    await appendMessages(file, "fp-wm-tamper", [msg("user", "q1"), msg("assistant", "a1")], 0);
    // Something touched the store behind the sidecar's back: a corrupt tail, new size + mtime.
    await fs.appendFile(file, "half-written remnant\n", "utf8");
    const before = await fs.readFile(file, "utf8");
    resetWatermarksForTest();

    const result = await appendMessages(file, "fp-wm-tamper", [msg("user", "q2")], 2);
    expect(result.ok).toBe(false);
    expect(result.appended).toBe(0);
    expect(result.reason).toContain("original file preserved");

    // A stat mismatch must never turn into a destructive repair. The corrupt original remains available
    // for manual recovery, and the new message is reported as not archived rather than hidden behind it.
    expect(await fs.readFile(file, "utf8")).toBe(before);
    const back = await readStore(file);
    expect(back.truncatedTail).toBe(true);
    expect(back.records.map(record => record.text)).toEqual(["q1", "a1"]);
  });

  it("ignores a sidecar from another fingerprint or a foreign format version", async () => {
    // Foreign fingerprint: the sidecar describes a different conversation's store. Its divergent
    // lastSeq (100) makes adoption observable — a wrongly-adopted fast path would stamp seq 101.
    const fileA = path.join(dir, "fp-wm-foreignfp.jsonl");
    await appendMessages(fileA, "fp-wm-foreignfp", [msg("user", "q1")], 0);
    const statA = await fs.stat(fileA);
    await fs.writeFile(
      `${fileA}.watermark.json`,
      JSON.stringify({
        fingerprint: "someone-else",
        version: 1,
        lastAppendedIndex: 0,
        lastSeq: 100,
        storeSize: statA.size,
        storeMtimeMs: statA.mtimeMs,
      }),
      "utf8",
    );
    resetWatermarksForTest();
    await appendMessages(fileA, "fp-wm-foreignfp", [msg("assistant", "a1")], 1);
    const backA = await readStore(fileA);
    expect(backA.records.map(record => record.seq)).toEqual([1, 2]); // full path: seq continues from the file
    expect(backA.records.map(record => record.index)).toEqual([0, 1]);

    // Foreign version: a sidecar from a future format must not vouch for this store.
    const fileB = path.join(dir, "fp-wm-foreignver.jsonl");
    await appendMessages(fileB, "fp-wm-foreignver", [msg("user", "q1")], 0);
    const statB = await fs.stat(fileB);
    await fs.writeFile(
      `${fileB}.watermark.json`,
      JSON.stringify({
        fingerprint: "fp-wm-foreignver",
        version: 999,
        lastAppendedIndex: 0,
        lastSeq: 100,
        storeSize: statB.size,
        storeMtimeMs: statB.mtimeMs,
      }),
      "utf8",
    );
    resetWatermarksForTest();
    await appendMessages(fileB, "fp-wm-foreignver", [msg("assistant", "a1")], 1);
    const backB = await readStore(fileB);
    expect(backB.records.map(record => record.seq)).toEqual([1, 2]);
    expect(backB.records.map(record => record.index)).toEqual([0, 1]);
  });
});

describe("archiveStore persisted-record regressions", () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "ctx-zipper-archive-validation-"));
    file = path.join(dir, "conversation.jsonl");
    resetWatermarksForTest();
  });

  afterEach(async () => {
    capControl.cappedFile = null;
    resetWatermarksForTest();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("keeps both versions when a replayed index has different content", async () => {
    const first = await appendMessages(file, "fp-dedup-content", [msg("user", "original")], 0);
    expect(first.ok).toBe(true);

    const changed = await appendMessages(file, "fp-dedup-content", [msg("user", "changed")], 0);
    expect(changed.ok).toBe(true);
    expect(changed.appended).toBe(1);
    expect(changed.skipped).toBe(0);

    const replay = await appendMessages(file, "fp-dedup-content", [msg("user", "changed")], 0);
    expect(replay.ok).toBe(true);
    expect(replay.appended).toBe(0);
    expect(replay.skipped).toBe(1);

    const back = await readStore(file);
    expect(back.records.map(record => record.index)).toEqual([0, 0]);
    expect(back.records.map(record => record.seq)).toEqual([1, 2]);
    expect(back.records.map(record => record.text)).toEqual(["original", "changed"]);
  });

  it("pauses when the projected post-write size crosses the cap", async () => {
    const initial = await appendMessages(file, "fp-projected-cap", [msg("user", "seed")], 0);
    expect(initial.ok).toBe(true);
    const before = await fs.readFile(file, "utf8");

    capControl.cappedFile = file;
    capControl.cappedSize = MAX_STORE_BYTES - 1;
    try {
      const result = await appendMessages(file, "fp-projected-cap", [msg("assistant", "overflow")], 1);
      expect(result.ok).toBe(true);
      expect(result.paused).toBe(true);
      expect(result.appended).toBe(0);
      expect(result.skipped).toBe(0);
      expect(await fs.readFile(file, "utf8")).toBe(before);
    } finally {
      capControl.cappedFile = null;
    }
  });

  it("rejects malformed archives without discarding any original bytes", async () => {
    const header = { type: "header", version: 1, fingerprint: "fp-malformed", createdAt: "2026-01-01T00:00:00.000Z" };
    const valid = { type: "record", seq: 1, index: 0, role: "user", text: "kept" };
    const malformed = { type: "record", seq: 2, index: 1, role: "user" };
    const afterMalformed = { type: "record", seq: 3, index: 2, role: "user", text: "not reachable" };
    const lines = [header, valid, malformed, afterMalformed].map(line => JSON.stringify(line));
    await fs.writeFile(file, `${lines.join("\n")}\n`, "utf8");

    const back = await readStore(file);
    expect(back.truncatedTail).toBe(true);
    expect(back.records).toEqual([valid]);

    const before = await fs.readFile(file, "utf8");
    const result = await appendMessages(file, "fp-malformed", [msg("assistant", "new")], 1);
    expect(result.ok).toBe(false);
    expect(result.appended).toBe(0);
    expect(result.reason).toContain("original file preserved");

    expect(await fs.readFile(file, "utf8")).toBe(before);
    const unchanged = await readStore(file);
    expect(unchanged.truncatedTail).toBe(true);
    expect(unchanged.records.map(record => record.text)).toEqual(["kept"]);
  });
});