import { afterAll, describe, expect, it } from "vitest";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import type { ChatMessage } from "@lmstudio/sdk";
import { hashOf } from "../compaction";
import {
  OFFLOAD_THRESHOLD_BYTES,
  REHYDRATION_BUDGET_CHARS,
  injectRelevantOffloads,
  offloadLargeToolResults,
  POINTER_MARKER,
  recallOffloads,
} from "../toolOffload";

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
    "p".repeat(400),
  ].join("\n");
}

// PID-scoped deterministic dir: this project's tsconfig does not allow top-level await.
const tmpRoot = path.join(os.tmpdir(), `ctxzipper-rehydrate-${process.pid}`);

afterAll(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

async function writeOffloadFile(hash: string, body: string, vault = tmpRoot): Promise<void> {
  const dir = path.join(vault, ".context-zipper-offload");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, `${hash}.txt`),
    `# Offloaded tool output (content-hash ${hash}, ${Buffer.byteLength(body, "utf8")} bytes)\n# Written by ai-toolbox-ctx-zipper — verbatim, do not edit.\n\n${body}`,
    "utf8",
  );
}

describe("injectRelevantOffloads (selective page-in)", () => {
  it("pages a matching offload back into its pointer slot, header stripped and id intact", async () => {
    const body = "quarterly numbers report: revenue rose 12 percent in Q3.";
    const hash = hashOf(body);
    await writeOffloadFile(hash, body);
    const history = [
      msg({ role: "user", text: "summarize the previous stuff" }),
      msg({ role: "assistant", text: "", results: [] }),
      msg({ role: "tool", text: "", results: [{ content: pointerContent(hash, Buffer.byteLength(body, "utf8")), toolCallId: "call-9" }] }),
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

  it("repairs a corrupt preexisting hash-named file instead of reusing it", async () => {
    const body = `expected needle ${"a".repeat(OFFLOAD_THRESHOLD_BYTES + 100)}`;
    const hash = hashOf(body);
    const dir = path.join(tmpRoot, ".context-zipper-offload");
    await fs.mkdir(dir, { recursive: true });
    const expectedHeader = `# Offloaded tool output (content-hash ${hash}, ${Buffer.byteLength(body, "utf8")} bytes)\n# Written by ai-toolbox-ctx-zipper — verbatim, do not edit.\n\n`;
    await fs.writeFile(path.join(dir, `${hash}.txt`), `${expectedHeader}corrupt needle ${"b".repeat(100)}`, "utf8");

    const offloaded = await offloadLargeToolResults(
      tmpRoot,
      [msg({ role: "tool", text: "", results: [{ content: body, toolCallId: "corrupt-call" }] })],
      0,
    );
    expect(offloaded.stats.degraded).toBe(false);
    expect(offloaded.stats.offloaded).toBe(1);
    expect(await fs.readFile(path.join(dir, `${hash}.txt`), "utf8")).toBe(`${expectedHeader}${body}`);

    const pointer = offloaded.messages[0]?.getToolCallResults()[0]?.content;
    expect(pointer).toBeDefined();
    const rehydrated = await injectRelevantOffloads(
      tmpRoot,
      [
        msg({ role: "tool", text: "", results: [{ content: pointer ?? "", toolCallId: "corrupt-call" }] }),
        msg({ role: "user", text: "expected needle" }),
      ],
      0,
    );
    expect(rehydrated.stats.rehydrated).toBe(1);
    const result = rehydrated.messages[0]?.getToolCallResults()[0];
    expect(result?.content).toContain("expected needle");
    expect(result?.content).not.toContain("corrupt needle");
  });

  it("refuses to rehydrate a corrupt body even when its filename hash matches the pointer", async () => {
    const expectedBody = "expected rehydration needle";
    const corruptBody = "corrupt rehydration needle";
    const hash = hashOf(expectedBody);
    await writeOffloadFile(hash, corruptBody);
    const history = [
      msg({ role: "tool", text: "", results: [{ content: pointerContent(hash, Buffer.byteLength(expectedBody, "utf8")) }] }),
      msg({ role: "user", text: "corrupt rehydration needle" }),
    ];

    const { messages, stats } = await injectRelevantOffloads(tmpRoot, history, 0);

    expect(stats.rehydrated).toBe(0);
    expect(stats.injectedChars).toBe(0);
    expect(messages[0]).toBe(history[0]);
  });

  it("does not rehydrate marker-like ordinary tool output", async () => {
    const body = "ordinary marker needle in the archived body";
    const hash = hashOf(body);
    await writeOffloadFile(hash, body);
    const ordinaryResults = [
      `ordinary output ${POINTER_MARKER} — 10 bytes, content-hash ${hash}]`,
      `${POINTER_MARKER} — 10 bytes, content-hash ${hash}]`,
    ];
    const history = [
      msg({ role: "tool", text: "", results: ordinaryResults.map(content => ({ content })) }),
      msg({ role: "user", text: "ordinary marker needle" }),
    ];

    const { messages, stats } = await injectRelevantOffloads(tmpRoot, history, 0);

    expect(stats.rehydrated).toBe(0);
    expect(messages[0]).toBe(history[0]);
  });

  it("does not recall a corrupt body that merely contains the query", async () => {
    const vault = await fs.mkdtemp(path.join(os.tmpdir(), `ctxzipper-rehydrate-corrupt-${process.pid}-`));
    try {
      const expectedBody = "expected needle in a valid offload body";
      const hash = hashOf(expectedBody);
      await writeOffloadFile(hash, "expected needle in a corrupt offload body", vault);

      const result = await recallOffloads(vault, "expected needle", 3);
      expect(result.hits).toHaveLength(0);
      expect(result.bodies.size).toBe(0);
    } finally {
      await fs.rm(vault, { recursive: true, force: true });
    }
  });

  it("rebuilds ranking after a corrupt file is repaired", async () => {
    const vault = await fs.mkdtemp(path.join(os.tmpdir(), `ctxzipper-rehydrate-repair-${process.pid}-`));
    try {
      const expectedBody = `expected needle ${"a".repeat(OFFLOAD_THRESHOLD_BYTES + 100)}`;
      const hash = hashOf(expectedBody);
      await writeOffloadFile(hash, "unrelated corrupt body without the query", vault);

      expect((await recallOffloads(vault, "expected needle", 3)).hits).toHaveLength(0);
      const repaired = await offloadLargeToolResults(
        vault,
        [msg({ role: "tool", text: "", results: [{ content: expectedBody, toolCallId: "repair-call" }] })],
        0,
      );
      expect(repaired.stats.degraded).toBe(false);

      const result = await recallOffloads(vault, "expected needle", 3);
      expect(result.hits.map(hit => hit.hash)).toContain(hash);
      expect(result.bodies.get(hash)).toContain("expected needle");
      expect(result.bodies.get(hash)).not.toContain("unrelated corrupt body");
    } finally {
      await fs.rm(vault, { recursive: true, force: true });
    }
  });

  it("charges the rehydration header as well as the body within the budget", async () => {
    const body = `budget needle ${"x".repeat(REHYDRATION_BUDGET_CHARS + 100)}`;
    const hash = hashOf(body);
    await writeOffloadFile(hash, body);
    const history = [
      msg({ role: "tool", text: "", results: [{ content: pointerContent(hash, Buffer.byteLength(body, "utf8")) }] }),
      msg({ role: "user", text: "budget needle" }),
    ];

    const { messages, stats } = await injectRelevantOffloads(tmpRoot, history, 0);

    expect(stats.rehydrated).toBe(1);
    const injected = messages[0]?.getToolCallResults()[0]?.content ?? "";
    expect(injected.length).toBeLessThanOrEqual(REHYDRATION_BUDGET_CHARS);
    expect(stats.injectedChars).toBe(injected.length);
    expect(stats.injectedChars).toBeLessThanOrEqual(REHYDRATION_BUDGET_CHARS);
  });
});

// POINTER_MARKER stays exported so writer and parser can never drift — pin it against the shape
// pointerContent() above builds, which mirrors toolOffload.pointerText().
describe("POINTER_MARKER contract", () => {
  it("matches the head of every generated pointer", () => {
    expect(pointerContent("b".repeat(16), 10).startsWith(POINTER_MARKER)).toBe(true);
  });
});