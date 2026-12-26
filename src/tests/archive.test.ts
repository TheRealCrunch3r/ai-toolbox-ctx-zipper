import { describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ChatMessage } from "@lmstudio/sdk";
import { archive, loadState, stateDir } from "../archive";
import { storePath } from "../archiveStore";

async function tempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "ctx-zipper-archive-state-"));
}

describe("stateDir canonical identity", () => {
  it("resolves path aliases and applies case folding only on Windows", async () => {
    const root = await tempDir();
    try {
      const vault = path.join(root, "Vault");
      const alias = `${root}${path.sep}.${path.sep}vault${path.sep}..${path.sep}Vault`;
      const relative = path.relative(process.cwd(), vault);

      expect(stateDir(alias)).toBe(stateDir(vault));
      expect(stateDir(relative)).toBe(stateDir(vault));
      if (process.platform === "win32") {
        expect(stateDir(vault.toUpperCase())).toBe(stateDir(vault));
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe("archive store key confinement", () => {
  it("rejects traversal-like keys before constructing a store path", () => {
    const vault = path.join(os.tmpdir(), "ctx-zipper-store-key");
    for (const key of ["", ".", "..", "../escape", "..\\escape", "/absolute", "C:\\escape", "a/b"]) {
      expect(() => storePath(vault, key)).toThrow(/unsafe|safe filename/i);
    }
  });
});

describe("archive transcript fidelity", () => {
  it("rejects a folder that would escape the vault", async () => {
    const root = await tempDir();
    try {
      const escapeName = `${path.basename(root)}-escape`;
      await expect(archive(root, `../${escapeName}`, "summary", [])).rejects.toThrow(/escape|safe relative/i);
      await expect(fs.stat(path.join(root, "..", escapeName))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("writes complete structured SDK parts and discloses the file-byte boundary", async () => {
    const root = await tempDir();
    try {
      const payload = `verbatim tool payload ${"z".repeat(9000)}`;
      const request = ChatMessage.from({
        role: "assistant",
        content: [
          { type: "text", text: "same visible text" },
          {
            type: "toolCallRequest",
            toolCallRequest: { id: "call-1", type: "function", name: "search", arguments: { q: "first" } },
          },
          {
            type: "file",
            name: "a.txt",
            identifier: "file-1",
            sizeBytes: 3,
            fileType: "text/plain",
          },
        ],
      });
      const result = ChatMessage.from({
        role: "tool",
        content: [{ type: "toolCallResult", toolCallId: "call-1", content: payload }],
      });

      const written = await archive(root, "conversation", "summary", [request, result]);
      const transcript = await fs.readFile(written.transcriptFile, "utf8");
      expect(transcript).toContain('"type": "toolCallRequest"');
      expect(transcript).toContain('"q": "first"');
      expect(transcript).toContain('"identifier": "file-1"');
      expect(transcript).toContain(payload);
      expect(transcript).toContain("File bytes are not read without an SDK client");
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe("loadState persisted JSON validation", () => {
  it("keeps valid records and rejects malformed record shapes", async () => {
    const dir = await tempDir();
    try {
      const valid = { splitIndex: 2, summary: "kept summary", compactedAt: "2026-01-01T00:00:00.000Z" };
      const payload: Record<string, unknown> = { good: valid };
      const malformed: Array<unknown> = [
        [],
        { splitIndex: "2", summary: "bad", compactedAt: "2026-01-01T00:00:00.000Z" },
        { splitIndex: -1, summary: "bad", compactedAt: "2026-01-01T00:00:00.000Z" },
        { splitIndex: 1.5, summary: "bad", compactedAt: "2026-01-01T00:00:00.000Z" },
        { splitIndex: 2, summary: 42, compactedAt: "2026-01-01T00:00:00.000Z" },
        { splitIndex: 2, summary: "bad", compactedAt: null },
      ];
      malformed.forEach((value, index) => {
        payload[`bad${index}`] = value;
      });
      await fs.writeFile(path.join(dir, "ai-toolbox-ctx-zipper.json"), JSON.stringify(payload), "utf8");

      await expect(loadState(dir)).resolves.toEqual({ good: valid });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("returns an empty state for corrupt JSON without throwing", async () => {
    const dir = await tempDir();
    try {
      await fs.writeFile(path.join(dir, "ai-toolbox-ctx-zipper.json"), "{not valid json", "utf8");
      await expect(loadState(dir)).resolves.toEqual({});
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
