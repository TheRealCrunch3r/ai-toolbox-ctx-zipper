import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { type ChatMessage } from "@lmstudio/sdk";
import { describe, expect, it } from "vitest";
import { appendMessages, readStore, resetWatermarksForTest } from "../archiveStore";

function msg(role: "user" | "assistant", text: string): ChatMessage {
  return {
    getRole: () => role,
    getText: () => text,
    getToolCallRequests: () => [],
  } as unknown as ChatMessage;
}

describe("archive watermark fast path", () => {
  it("fails closed after an external malformed store modification", async () => {
    resetWatermarksForTest();
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ctx-zipper-archive-fast-path-"));
    const file = path.join(dir, "conversation.jsonl");
    try {
      const first = await appendMessages(file, "fp-fast-path", [msg("user", "q1"), msg("assistant", "a1")], 0);
      expect(first.ok).toBe(true);

      // A non-cooperating writer changes the store after the process memo was populated. The new
      // record must not be appended behind an unreadable tail; manual recovery is required.
      const beforeExternalWrite = await fs.readFile(file, "utf8");
      await fs.appendFile(file, "half-written remnant\n", "utf8");
      const next = await appendMessages(file, "fp-fast-path", [msg("assistant", "q2")], 2);
      expect(next.ok).toBe(false);
      expect(next.appended).toBe(0);
      expect(await fs.readFile(file, "utf8")).toBe(`${beforeExternalWrite}half-written remnant\n`);

      const stored = await readStore(file);
      expect(stored.truncatedTail).toBe(true);
      expect(stored.records.map(record => record.text)).toEqual(["q1", "a1"]);
      expect(stored.records.map(record => record.seq)).toEqual([1, 2]);
    } finally {
      resetWatermarksForTest();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
