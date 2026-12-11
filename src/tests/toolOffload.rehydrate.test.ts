import { afterAll, describe, expect, it } from "vitest";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import type { ChatMessage } from "@lmstudio/sdk";
import { hashOf } from "../compaction";
import { injectRelevantOffloads, POINTER_MARKER } from "../toolOffload";

// Real temp-dir fixtures — no fs mocks: the rehydrator only reads one file per pointer, and real IO
// keeps the header-stripping path honest. Cleanup removes everything this suite created.

type Turn = {
  role: "user" | "assistant" | "system" | "tool";
  text: string;
  results?: Array<{ content: string; toolCallId?: string }>;
};

/** Same stand-in shape compaction.test.ts uses — the rehydrator only reads through these getters. */
function msg(turn: Turn): ChatMessage {
  const standIn = {
    getRole: () => turn.role,
    getText: () => turn.text,
    getToolCallRequests: () => [],
    getToolCallResults: () => (turn.results ?? []).map(result => ({ ...result })),
  };
  return standIn as unknown as ChatMessage;
}

function pointerContent(hash: string, bytes: number): string {
  return [
    `[tool output offloaded — ${bytes} bytes, content-hash ${hash}]`,
    "Full text saved to: .context-zipper-offload\\" + hash + ".txt",
    "Read that file if this result is needed; do not guess its contents.",
    "--- first 400 characters ---",
    "preview head...",
  ].join("\n");
}

// PID-scoped deterministic dir: this project's tsconfig does not allow top-level await.
const tmpRoot = path.join(os.tmpdir(), `ctxzipper-rehydrate-${process.pid}`);

afterAll(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

async function writeOffloadFile(hash: string, body: string): Promise<void> {
  const dir = path.join(tmpRoot, ".context-zipper-offload");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, `${hash}.txt`),
    `# Offloaded tool output (content-hash ${hash}, ${Buffer.byteLength(body, "utf8")} bytes)\n# Written by ai-toolbox-ctx-zipper — verbatim, do not edit.\n\n${body}`,
    "utf8",
  );
}

describe("injectRelevantOffloads (selective page-in)", () => {
  it("pages a matching offload back into its pointer slot, header stripped and id intact", async () => {
    const hash = hashOf("report file contents about quarterly numbers");
    await writeOffloadFile(hash, "quarterly numbers report: revenue rose 12 percent in Q3.");
    const history = [
      msg({ role: "user", text: "summarize the previous stuff" }),
      msg({ role: "assistant", text: "", results: [] }),
      msg({ role: "tool", text: "", results: [{ content: pointerContent(hash, 12345), toolCallId: "call-9" }] }),
      msg({ role: "user", text: "now show me the quarterly numbers again" }),
    ];

    const { messages, stats } = await injectRelevantOffloads(tmpRoot, history, 0);

    expect(stats.rehydrated).toBe(1);
    expect(stats.degraded).toBe(false);
    const rebuilt = messages[2] as unknown as { getToolCallResults: () => Array<{ content: string; toolCallId?: string }> };
    const result = rebuilt.getToolCallResults()[0];
    expect(result?.toolCallId).toBe("call-9"); // pairing survives the rebuild
    expect(result?.content.startsWith("[rehydrated from offload " + hash)).toBe(true);
    expect(result?.content).toContain("quarterly numbers report: revenue rose 12 percent in Q3.");
    expect(result?.content).not.toContain("# Offloaded tool output"); // header stripped
  });

  it("leaves pointers untouched when nothing in the current request matches", async () => {
    const hash = hashOf("database connection strings and secrets");
    await writeOffloadFile(hash, "postgres://user:hunter2@db.internal:5432/appdb");
    const history = [
      msg({ role: "tool", text: "", results: [{ content: pointerContent(hash, 999) }] }),
      msg({ role: "user", text: "what is the weather like today" }),
    ];

    const { messages, stats } = await injectRelevantOffloads(tmpRoot, history, 0);

    expect(stats.rehydrated).toBe(0);
    expect(messages[0]).toBe(history[0]); // same object identity — untouched window stays KV-friendly
  });

  it("survives an evicted offload file: the pointer simply stays a pointer", async () => {
    const missing = "a".repeat(16);
    const history = [
      msg({ role: "tool", text: "", results: [{ content: pointerContent(missing, 42) }] }),
      msg({ role: "user", text: "read that file please" }),
    ];

    const { messages, stats } = await injectRelevantOffloads(tmpRoot, history, 0);

    expect(stats.rehydrated).toBe(0);
    expect(stats.degraded).toBe(false);
    expect(messages[0]).toBe(history[0]);
  });

  it("does nothing without a user turn to match against", async () => {
    const hash = hashOf("anything at all here");
    await writeOffloadFile(hash, "some content that would match tokens like numbers report");
    const history = [msg({ role: "tool", text: "", results: [{ content: pointerContent(hash, 7) }] })];

    const { messages, stats } = await injectRelevantOffloads(tmpRoot, history, 0);

    expect(stats.rehydrated).toBe(0);
    expect(messages).toHaveLength(history.length);
  });
});

// POINTER_MARKER stays exported so writer and parser can never drift — pin it against the shape
// pointerContent() above builds, which mirrors toolOffload.pointerText().
describe("POINTER_MARKER contract", () => {
  it("matches the head of every generated pointer", () => {
    expect(pointerContent("b".repeat(16), 10).startsWith(POINTER_MARKER)).toBe(true);
  });
});