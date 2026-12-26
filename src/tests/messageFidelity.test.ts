import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { ChatMessage } from "@lmstudio/sdk";
import { appendMessages, readStore, resetWatermarksForTest } from "../archiveStore";
import { fingerprint } from "../compaction";

function requestMessage(query: string, fileIdentifier = "file-1"): ChatMessage {
  return ChatMessage.from({
    role: "assistant",
    content: [
      { type: "text", text: "same visible text" },
      {
        type: "toolCallRequest",
        toolCallRequest: { id: "call-1", type: "function", name: "search", arguments: { q: query } },
      },
      {
        type: "file",
        name: "a.txt",
        identifier: fileIdentifier,
        sizeBytes: 3,
        fileType: "text/plain",
      },
    ],
  });
}

describe("complete SDK message identity and archive fidelity", () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "ctx-zipper-message-fidelity-"));
    file = path.join(dir, "conversation.jsonl");
    resetWatermarksForTest();
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("distinguishes histories that differ only in request arguments or file parts", () => {
    const first = requestMessage("first");
    const differentArguments = requestMessage("second");
    const differentFile = requestMessage("first", "file-2");

    expect(fingerprint([first])).not.toBe(fingerprint([differentArguments]));
    expect(fingerprint([first])).not.toBe(fingerprint([differentFile]));
  });

  it("stores complete message parts and does not dedup changed requests at the same index", async () => {
    const first = requestMessage("first");
    const changed = requestMessage("changed");

    expect((await appendMessages(file, "fp-fidelity", [first], 0)).ok).toBe(true);
    const secondResult = await appendMessages(file, "fp-fidelity", [changed], 0);
    expect(secondResult.ok).toBe(true);
    expect(secondResult.appended).toBe(1);

    const back = await readStore(file);
    expect(back.records).toHaveLength(2);
    const serialized = JSON.stringify(back.records);
    expect(serialized).toContain('"q":"first"');
    expect(serialized).toContain('"q":"changed"');
    expect(serialized).toContain('"identifier":"file-1"');
  });
});
