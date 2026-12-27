import { describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ChatMessage } from "@lmstudio/sdk";
import { resolveConversationKey } from "../conversationIdentity";
import { fingerprint } from "../compaction";

function msg(role: "system" | "user" | "assistant", text: string): ChatMessage {
  return {
    getRole: () => role,
    getText: () => text,
    getToolCallRequests: () => [],
    getToolCallResults: () => [],
  } as unknown as ChatMessage;
}

describe("relay history fingerprint", () => {
  it("pins the snapshotVersion 2 SHA-256 prefix shared with ai_toolbox", () => {
    expect(fingerprint([msg("user", "hello")])).toBe("fd09d117b5bf9bc0");
  });

  it("matches ai_toolbox for raw SDK text, tool, and file content", () => {
    const content = [
      { type: "text", text: "working" },
      { type: "toolCallResult", toolCallResult: { toolCallId: "call-1", content: "first" } },
      { type: "file", file: { identifier: "file-1", content: "abc" } },
    ];
    const sdkMessage = { getRaw: () => ({ role: "assistant", content }) } as unknown as ChatMessage;
    expect(fingerprint([sdkMessage])).toBe("35cf8c90f892b41e");
  });
});

describe("persistent conversation identity", () => {
  it("keeps append-only chats stable and separates identical openings after divergence", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ctx-zipper-identity-"));
    try {
      const opening = [msg("system", "persona"), msg("user", "same opening"), msg("assistant", "same answer")];
      const chatA = [...opening, msg("user", "A later")];
      const chatB = [...opening, msg("user", "B later")];

      const keyA0 = await resolveConversationKey(dir, opening);
      const keyA1 = await resolveConversationKey(dir, chatA);
      expect(keyA1).toBe(keyA0);

      // B starts from the same opening after A has grown; it must not inherit A's key.
      const keyB0 = await resolveConversationKey(dir, opening);
      const keyB1 = await resolveConversationKey(dir, chatB);
      expect(keyB1).toBe(keyB0);
      expect(keyB1).not.toBe(keyA1);

      // The registry contains hashes, not the user's raw text.
      const registry = await fs.readFile(path.join(dir, ".ctx-zipper-conversations.json"), "utf8");
      expect(registry).not.toContain("same opening");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("never reuses a key for an exact duplicate history when another chat may be identical", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ctx-zipper-identity-"));
    try {
      const opening = [msg("user", "same opening")];
      const first = await resolveConversationKey(dir, opening);
      const second = await resolveConversationKey(dir, opening);
      expect(second).not.toBe(first);

      const keyA = await resolveConversationKey(dir, [...opening, msg("assistant", "A later")]);
      const keyB = await resolveConversationKey(dir, [...opening, msg("assistant", "B later")]);
      expect(keyA).not.toBe(keyB);
      expect(keyA).not.toBe(first);
      expect(keyB).not.toBe(second);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("separates histories that differ only in system prompts", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ctx-zipper-identity-system-"));
    try {
      const keyA = await resolveConversationKey(dir, [msg("system", "persona A"), msg("user", "same question")]);
      const keyB = await resolveConversationKey(dir, [msg("system", "persona B"), msg("user", "same question")]);
      expect(keyB).not.toBe(keyA);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("does not reuse an ambiguous session when the divergence order is reversed", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ctx-zipper-identity-"));
    try {
      const opening = [msg("user", "same opening")];
      const chatA = [...opening, msg("assistant", "A later")];
      const chatB = [...opening, msg("assistant", "B later")];

      await resolveConversationKey(dir, opening);
      const keyB = await resolveConversationKey(dir, chatB);
      const keyA = await resolveConversationKey(dir, chatA);
      expect(keyA).not.toBe(keyB);
      expect(await resolveConversationKey(dir, [...chatB, msg("user", "B next")])).toBe(keyB);
      expect(await resolveConversationKey(dir, [...chatA, msg("user", "A next")])).toBe(keyA);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
