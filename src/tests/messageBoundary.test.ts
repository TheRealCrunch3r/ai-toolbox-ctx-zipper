import { afterAll, describe, expect, it } from "vitest";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { ChatMessage } from "@lmstudio/sdk";
import { appendMessages, readStore } from "../archiveStore";

const tmpRoot = path.join(os.tmpdir(), `ctxzipper-message-boundary-${process.pid}`);

afterAll(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

describe("SDK tool-result message boundary", () => {
  it("keeps the full tool payload in the verbatim archive", async () => {
    const dir = path.join(tmpRoot, "archive");
    const file = path.join(dir, "tool.jsonl");
    const message = ChatMessage.from({
      role: "tool",
      content: [{ type: "toolCallResult", toolCallId: "call-1", content: "verbatim tool payload" }],
    });

    const result = await appendMessages(file, "tool-payload", [message], 0);
    expect(result.ok).toBe(true);
    const stored = await readStore(file);
    expect(stored.records[0]?.text).toContain("verbatim tool payload");
  });
});
