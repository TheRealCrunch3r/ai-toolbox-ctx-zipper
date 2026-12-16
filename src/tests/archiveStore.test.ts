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
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { type ChatMessage } from "@lmstudio/sdk";
import { appendMessages, readStore, MAX_STORE_BYTES } from "../archiveStore";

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
    // baseIndex 2 sits AT the watermark → full path; indices 2 and 3 are already stored, so only the
    // genuinely new one is appended and the file stays free of duplicates.
    const result = await appendMessages(
      file,
      "fp-test",
      [msg("user", "under the cap"), msg("assistant", "again"), msg("user", "genuinely new")],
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