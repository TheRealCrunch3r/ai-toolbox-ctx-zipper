/**
 * Slash-command contracts (arc 20.12): #compact #compress #usage answered LOCALLY — the report block
 * is the answer, no model call ever happens, and every figure is measured or an explicit refusal.
 *
 * What this file pins down (behaviours the plugin promises, not implementation details):
 *   1. Detection: first word of the MOST RECENT user message, case-insensitive, exact-match table.
 *      Prose mentioning a command never fires; an older command never re-fires behind a newer one.
 *   2. #usage: the report carries this round's measured fill plus the no-compaction note; an
 *      unmeasured handle is told honestly; the model is never called.
 *   3. #compact: forced pass — below the trigger it still runs; with nothing safe to cut it says so
 *      plainly; the model is never called. The alias and casing ride the same path.
 *   4. Report builders: every outcome line is a measured figure or an explicit refusal (unit level).
 *   5. Non-command messages ride the normal reply path untouched (act() runs, no command block).
 *
 * The fakes deliberately implement ONLY the port shapes from ../sdkPort, mirroring the boundary
 * suite's discipline: if the handler ever touches an SDK surface the ports do not carry, these
 * tests fail at the boundary — which is the point of having the boundary.
 */
import { describe, expect, it } from "vitest";
import * as fsSync from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { stateDir } from "../archive";
import { MAX_STORE_BYTES, storePath } from "../archiveStore";
import { folderName } from "../compaction";
import { resolveConversationKey } from "../conversationIdentity";
import { buildCompactReport, detectCommand, type CommandMessage, type CompactionOutcome } from "../commands";
import { handlePredictionLoop } from "../predictionLoopHandler";
import type {
  ActOptsPort,
  ChatMessagePort,
  LoopHandlerControllerPort,
  PredictionFragmentPort,
  StatusStepStatePort,
  ToolPort,
  ToolStatusStatePort,
} from "../sdkPort";

// ---------------------------------------------------------------------------
// Fakes — plain objects shaped like the ports (mirrors of sdkPort.boundary.test.ts)
// ---------------------------------------------------------------------------

interface FakeMessageSpec {
  role: string;
  text?: string;
}

function fakeMessage(spec: FakeMessageSpec): ChatMessagePort {
  // The handler reads messages through the SDK's method surface (getRole/getText/...) — the fake
  // must answer those calls, not just carry mirror properties. Cast at the boundary.
  const message = {
    role: spec.role,
    content: spec.text ?? "",
    getRole: () => spec.role,
    getText: () => spec.text ?? "",
    getToolCallRequests: () => [],
    getToolCallResults: () => [],
  };
  return message;
}

function fakeChat(messages: Array<ChatMessagePort>): { getMessagesArray(): Array<ChatMessagePort> } {
  return { getMessagesArray: () => messages };
}

function fragment(text: string, tokens = 10): PredictionFragmentPort {
  return { content: text, tokensCount: tokens, containsDrafted: false, reasoningType: "none" };
}

async function* asyncFragments(fragments: Array<PredictionFragmentPort>) {
  for (const f of fragments) {
    yield f;
  }
}

interface RecordedBlock {
  texts: Array<string>;
  styles: Array<unknown>;
  /** Style passed at creation — undefined for plain blocks. */
  initial?: unknown;
  /** Full options object (includeInContext etc.) — pinned so command notes stay out of context. */
  opts?: Record<string, unknown>;
}

interface FakeWorld {
  ctl: LoopHandlerControllerPort;
  blocks: Array<RecordedBlock>;
  debugLines: Array<Array<unknown>>;
  disposeCalls: number;
  actCalls: number;
  respondCalls: number;
}

interface WorldOpts {
  messages?: Array<ChatMessagePort>;
  tools?: Array<ToolPort>;
  /** What the token source's act() does. */
  act?: (opts: ActOptsPort) => Promise<unknown>;
  /** What the token source's respond() yields (tool-less path). */
  fragments?: Array<PredictionFragmentPort>;
  /** Make the source LLM-shaped (countTokens/getContextLength/applyPromptTemplate probes). */
  llmShape?: {
    countTokens?: (text: string) => number;
    contextLength?: number;
    applyPromptTemplate?: (chat: unknown) => Promise<string>;
  };
  config?: Record<string, unknown>;
}

const DEFAULT_CONFIG: Record<string, unknown> = {
  triggerPercent: 0.6,
  keepRecentTokens: 6000,
  vaultPath: "",
  showStatus: true,
  showStats: false,
  maxToolResultTokens: 4000,
  stagedCompaction: false,
};

async function makeCompactionWorld(
  vaultPath: string,
  latestText: string,
  storeProblem?: "failure" | "pause",
): Promise<{ world: FakeWorld; stateFile: string; recordFile: string }> {
  const messages = [
    fakeMessage({ role: "user", text: "" }),
    fakeMessage({ role: "assistant", text: "" }),
    fakeMessage({ role: "user", text: latestText }),
  ];
  const engineMessages = messages as unknown as Parameters<typeof folderName>[0];
  // Seed the preceding prefix so the handler's later full-history call extends this same session.
  const key = await resolveConversationKey(stateDir(vaultPath), engineMessages.slice(0, -1));
  const folder = folderName(engineMessages, stateDir(vaultPath), key);
  const storeFile = storePath(vaultPath, key);
  if (storeProblem === "failure") {
    // A directory where appendMessages expects a JSONL file makes the append fail deterministically.
    fsSync.mkdirSync(storeFile, { recursive: true });
  } else if (storeProblem === "pause") {
    // A sparse capped file triggers the intentional retention pause without writing 50 MiB.
    fsSync.mkdirSync(path.dirname(storeFile), { recursive: true });
    const fd = fsSync.openSync(storeFile, "w");
    try {
      fsSync.ftruncateSync(fd, MAX_STORE_BYTES);
    } finally {
      fsSync.closeSync(fd);
    }
  }
  const world = makeWorld({
    messages,
    tools: [fakeTool("probe")],
    config: {
      vaultPath,
      keepRecentTokens: 500,
      stagedCompaction: true,
      triggerPercent: 0.6,
      showStatus: true,
    },
    llmShape: {
      // The template probe measures a full window. The two empty older turns count as 1000 each;
      // the latest turn counts as 100, producing a safe cut with no messages left to summarize.
      countTokens: (text: string) =>
        text === "measurement" || !text.includes("hello") && !text.includes("#compact") ? 1000 : 100,
      contextLength: 1000,
      applyPromptTemplate: async () => "measurement",
    },
  });
  return {
    world,
    stateFile: path.join(vaultPath, folder, "state.md"),
    recordFile: path.join(stateDir(vaultPath), "ai-toolbox-ctx-zipper.json"),
  };
}

function makeWorld(opts: WorldOpts = {}): FakeWorld {
  const messages = opts.messages ?? [fakeMessage({ role: "user", text: "hello" })];
  const blocks: Array<RecordedBlock> = [];
  const debugLines: Array<Array<unknown>> = [];
  const counter = { disposeCalls: 0, actCalls: 0, respondCalls: 0 };
  const world: FakeWorld = {
    ctl: undefined as unknown as LoopHandlerControllerPort,
    blocks,
    debugLines,
    get disposeCalls() {
      return counter.disposeCalls;
    },
    get actCalls() {
      return counter.actCalls;
    },
    get respondCalls() {
      return counter.respondCalls;
    },
  };

  const ac = new AbortController();
  const configValues = { ...DEFAULT_CONFIG, ...(opts.config ?? {}) };
  const configReader = {
    get: <T = unknown,>(key: string): T => configValues[key] as T,
  };

  // Token source: non-LLM by default (prepareChat skips every measured step). LLM-shaped on demand.
  const source: Record<string, unknown> = {
    respond: (_chat: unknown, _actOpts?: unknown) => {
      counter.respondCalls += 1;
      return asyncFragments(opts.fragments ?? [fragment("hi")]);
    },
    act: async (_chat: unknown, _tools: unknown, actOpts: ActOptsPort) => {
      counter.actCalls += 1;
      if (opts.act) {
        return opts.act(actOpts);
      }
      return { content: "done" };
    },
  };
  if (opts.llmShape) {
    source["countTokens"] = opts.llmShape.countTokens ?? (() => 10);
    source["getContextLength"] = async () => opts.llmShape?.contextLength ?? 100_000;
    source["applyPromptTemplate"] = opts.llmShape.applyPromptTemplate ?? (async () => "rendered");
  }

  const tools = opts.tools ?? [];

  const ctl = {
    abortSignal: ac.signal,
    pullHistory: async () => fakeChat(messages),
    tokenSource: async () => source,
    startToolUseSession: async () => ({
      tools,
      [Symbol.dispose]: () => {
        counter.disposeCalls += 1;
      },
    }),
    debug: (...args: Array<unknown>) => {
      debugLines.push(args);
    },
    createStatus: (_initialState: StatusStepStatePort) => ({
      setText: () => undefined,
      setState: () => undefined,
      remove: () => undefined,
    }),
    createToolStatus: (_callId: number, _initialStatus: ToolStatusStatePort) => ({
      setCustomStatusText: () => undefined,
      addWarning: () => undefined,
      appendArgumentFragment: () => undefined,
      setStatus: () => undefined,
    }),
    createContentBlock: (opts?: Record<string, unknown>) => {
      const block: RecordedBlock = { texts: [], styles: [] };
      if (opts !== undefined) {
        block.opts = opts;
        if (opts["style"] !== undefined) block.initial = opts["style"];
      }
      blocks.push(block);
      return {
        appendText: (text: string) => {
          block.texts.push(text);
        },
        appendToolRequest: () => undefined,
        appendToolResult: () => undefined,
        replaceText: () => undefined,
        setStyle: (style: unknown) => {
          block.styles.push(style);
        },
      };
    },
    getPluginConfig: () => configReader,
    getGlobalPluginConfig: () => configReader,
  };

  world.ctl = ctl as unknown as LoopHandlerControllerPort;
  return world;
}

function fakeTool(name: string): ToolPort {
  return { name, implementation: async () => "tool-result" };
}

function sys(text = "sys"): ChatMessagePort {
  return fakeMessage({ role: "system", text });
}

function user(text: string): ChatMessagePort {
  return fakeMessage({ role: "user", text });
}

/** LLM-shaped world with a small measured fill — below any trigger, tools offered. */
function smallLlmWorld(messages: Array<ChatMessagePort>): FakeWorld {
  return makeWorld({
    messages,
    llmShape: { countTokens: () => 10, contextLength: 100_000 },
    tools: [fakeTool("probe")],
  });
}

// ---------------------------------------------------------------------------
// 1. detectCommand — pure detection contracts
// ---------------------------------------------------------------------------

function msg(role: string, text: string): CommandMessage {
  return { getRole: () => role, getText: () => text };
}

describe("detectCommand", () => {
  it("recognizes the three commands case-insensitively on the first word", () => {
    expect(detectCommand([msg("user", "#compact")])).toBe("compact");
    expect(detectCommand([msg("user", "#COMPACT now")])).toBe("compact");
    expect(detectCommand([msg("user", "#compress")])).toBe("compact");
    expect(detectCommand([msg("user", "  #usage  ")])).toBe("usage");
  });

  it("never fires on prose that merely mentions a command", () => {
    expect(detectCommand([msg("user", "let's #compact later")])).toBeUndefined();
    expect(detectCommand([msg("user", "#compaction plan")])).toBeUndefined();
    expect(detectCommand([msg("user", "what does #usage mean?")])).toBeUndefined();
  });

  it("reads only the most recent user message — older commands never re-fire", () => {
    expect(detectCommand([msg("user", "#usage"), msg("user", "hello")])).toBeUndefined();
    expect(detectCommand([msg("user", "#compact"), msg("assistant", "ok"), msg("user", "#usage")])).toBe("usage");
  });

  it("skips non-user roles to find the last user message", () => {
    expect(
      detectCommand([msg("system", "s"), msg("user", "#usage"), msg("tool", "result"), msg("assistant", "thinking")]),
    ).toBe("usage");
  });

  it("treats an empty newest user message as no command", () => {
    expect(detectCommand([msg("user", "#usage"), msg("user", "   ")])).toBeUndefined();
  });

  it("returns undefined with no user message at all", () => {
    expect(detectCommand([msg("system", "s"), msg("assistant", "a")])).toBeUndefined();
    expect(detectCommand([])).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 2. buildCompactReport — every line is measured or an explicit refusal
// ---------------------------------------------------------------------------

describe("buildCompactReport", () => {
  it("says no-tokenizer when the handle cannot measure (undefined outcome)", () => {
    expect(buildCompactReport(undefined)).toContain("cannot measure context");
  });

  it("reports measured before/after figures on a successful forced pass", () => {
    const outcome: CompactionOutcome = { compacted: true, tokensBefore: 95000, tokensAfter: 41000 };
    const report = buildCompactReport(outcome);
    expect(report).toContain("forced compaction ran");
    expect(report).toContain("95000 → 41000 tokens");
  });

  it("names the verbatim tail when compaction ran but the window still exceeds", () => {
    const report = buildCompactReport({ compacted: true, stillTooBig: true, tokensBefore: 100000, tokensAfter: 99000 });
    expect(report).toContain("still exceeds its limit");
    expect(report).toContain("Recent context kept verbatim");
  });

  it("explains each honest skip: nothing new, no safe cut, failure", () => {
    expect(buildCompactReport({ compacted: false, skipped: "empty-delta" })).toContain("nothing new to compress");
    expect(buildCompactReport({ compacted: false, skipped: "no-split" })).toContain("no safe cut point");
    expect(buildCompactReport({ compacted: false, skipped: "failed" })).toContain("failed");
  });

  it("reports unavailable measurements and archive degradation without claiming compaction", () => {
    expect(buildCompactReport({ compacted: false, skipped: "measurement-unavailable" })).toMatch(/measurement unavailable/i);
    expect(buildCompactReport({ compacted: false, skipped: "archive-failed" })).toMatch(/archive append failed/i);
    expect(buildCompactReport({ compacted: false, skipped: "archive-paused" })).toMatch(/archive.*paused/i);
  });
});

// ---------------------------------------------------------------------------
// 3. Handler integration — commands answered locally, model never called
// ---------------------------------------------------------------------------

describe("#usage through the handler", () => {
  it("answers locally with the measured fill and never calls the model", async () => {
    const world = makeWorld({
      messages: [sys(), user("#usage")],
      llmShape: { countTokens: () => 12340, contextLength: 32768 },
      tools: [fakeTool("probe")],
    });
    await handlePredictionLoop(world.ctl);

    // The whole point: no prediction, no fragments, no act round — a local report only.
    expect(world.actCalls).toBe(0);
    expect(world.respondCalls).toBe(0);

    const report = world.blocks[world.blocks.length - 1];
    expect(report).toBeDefined();
    expect(report.texts[0]).toContain("#usage");
    expect(report.texts[0]).toContain("12340 / 32768 tokens");
    expect(report.texts[0]).toMatch(/\(37\.7% of the window\)/); // (12340/32768*100).toFixed(1)
    expect(report.texts[0]).toContain("measured now — this command applies no compaction");
    // A note to the user, never to the model — same discipline as every other announce block.
    expect(report.opts?.["includeInContext"]).toBe(false);
    expect(report.initial).toEqual({ type: "customLabel", label: "Context", color: "blue" });
  });

  it("says unmeasured honestly on a generator handle that carries no tokenizer", async () => {
    const world = makeWorld({
      messages: [sys(), user("#usage")],
      tools: [fakeTool("probe")],
    });
    await handlePredictionLoop(world.ctl);

    expect(world.actCalls).toBe(0);
    expect(world.respondCalls).toBe(0);
    const report = world.blocks[world.blocks.length - 1];
    expect(report.texts[0]).toContain("#usage");
    expect(report.texts[0]).toContain("not measured this round");
    expect(report.texts[0]).toContain("none will be invented");
  });
});

describe("#compact through the handler", () => {
  it("forces below the trigger and reports the honest skip when nothing can be cut", async () => {
    // Tiny chat: below any trigger (a normal round would skip), but force runs the pipeline — and a
    // two-message chat offers no safe cut, so the report must say exactly that, not pretend.
    const world = smallLlmWorld([sys(), user("#compact")]);
    await handlePredictionLoop(world.ctl);

    expect(world.actCalls).toBe(0);
    expect(world.respondCalls).toBe(0);
    const report = world.blocks[world.blocks.length - 1];
    expect(report.texts[0]).toContain("#compact");
    expect(report.texts[0]).toContain("no safe cut point");
    expect(report.opts?.["includeInContext"]).toBe(false);
  });

  it("rides the alias and casing through the same forced path", async () => {
    const upper = smallLlmWorld([sys(), user("#COMPACT")]);
    await handlePredictionLoop(upper.ctl);
    expect(upper.actCalls).toBe(0);
    expect(upper.blocks[upper.blocks.length - 1].texts[0]).toContain("#compact —");

    const alias = smallLlmWorld([sys(), user("#compress")]);
    await handlePredictionLoop(alias.ctl);
    expect(alias.actCalls).toBe(0);
    expect(alias.blocks[alias.blocks.length - 1].texts[0]).toContain("#compact —");
  });

  it("disposes the tool-use session on the command path (no leak)", async () => {
    // The command path returns before the main try/finally, so it must dispose its own session.
    // Regression: a leaked session makes the host reject the NEXT startToolUseSession with
    // "Processing stage ended. Did you forget to dispose the tool use session?".
    const world = smallLlmWorld([sys(), user("#compact")]);
    await handlePredictionLoop(world.ctl);
    expect(world.disposeCalls).toBe(1);
  });
});

describe("measurement and archive fail-closed boundaries", () => {
  it("treats an unavailable forced measurement as an explicit skip", async () => {
    const world = makeWorld({
      messages: [user("#compact")],
      tools: [fakeTool("probe")],
      llmShape: {
        countTokens: () => 0,
        contextLength: 0,
        applyPromptTemplate: async () => { throw new Error("template unavailable"); },
      },
    });
    await handlePredictionLoop(world.ctl);

    expect(world.actCalls).toBe(0);
    expect(world.respondCalls).toBe(0);
    expect(world.blocks[world.blocks.length - 1].texts[0]).toMatch(/measurement unavailable/i);
  });

  it("announces an unavailable normal measurement and does not compact", async () => {
    const world = makeWorld({
      messages: [user("hello")],
      tools: [fakeTool("probe")],
      llmShape: {
        countTokens: () => 0,
        contextLength: 0,
        applyPromptTemplate: async () => { throw new Error("template unavailable"); },
      },
    });
    await handlePredictionLoop(world.ctl);

    expect(world.actCalls).toBe(1);
    expect(world.blocks.some(block => block.texts.some(text => /measurement unavailable/i.test(text)))).toBe(true);
  });

  it("does not archive or save state when the store append fails", async () => {
    const vaultPath = fsSync.mkdtempSync(path.join(os.tmpdir(), "ctx-zipper-append-"));
    try {
      const { world, stateFile, recordFile } = await makeCompactionWorld(vaultPath, "#compact", "failure");
      await handlePredictionLoop(world.ctl);

      expect(world.blocks[world.blocks.length - 1].texts[0]).toMatch(/archive append failed/i);
      expect(fsSync.existsSync(stateFile)).toBe(false);
      expect(fsSync.existsSync(recordFile)).toBe(false);
    } finally {
      fsSync.rmSync(vaultPath, { recursive: true, force: true });
    }
  });

  it("does not archive or save state when the store append pauses", async () => {
    const vaultPath = fsSync.mkdtempSync(path.join(os.tmpdir(), "ctx-zipper-pause-"));
    try {
      const { world, stateFile, recordFile } = await makeCompactionWorld(vaultPath, "#compact", "pause");
      await handlePredictionLoop(world.ctl);

      expect(world.blocks[world.blocks.length - 1].texts[0]).toMatch(/archive.*paused/i);
      expect(fsSync.existsSync(stateFile)).toBe(false);
      expect(fsSync.existsSync(recordFile)).toBe(false);
    } finally {
      fsSync.rmSync(vaultPath, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Non-command messages ride the normal path untouched
// ---------------------------------------------------------------------------

describe("normal replies are unaffected", () => {
  it("a plain message runs the prediction and emits no command block", async () => {
    const world = smallLlmWorld([sys(), user("hello")]);
    await handlePredictionLoop(world.ctl);
    expect(world.actCalls).toBe(1);
    expect(world.blocks.some(b => b.texts[0]?.startsWith("#"))).toBe(false);
  });

  it("an older command never re-fires behind a newer message", async () => {
    const world = makeWorld({
      messages: [user("#usage"), user("hello")],
      llmShape: { countTokens: () => 10, contextLength: 100_000 },
      tools: [fakeTool("probe")],
    });
    await handlePredictionLoop(world.ctl);
    // The newest user message decides: a normal reply ran, and the stale command stayed silent.
    expect(world.actCalls).toBe(1);
    expect(world.blocks.some(b => b.texts[0]?.startsWith("#usage"))).toBe(false);
  });
});describe("hash-prefix aliases (#compact #compress #usage)", () => {
  function cm(role: string, text: string): CommandMessage {
    return { getRole: () => role, getText: () => text };
  }

  it("recognizes the # prefixes case-insensitively on the first word", () => {
    expect(detectCommand([cm("user", "#compact")])).toBe("compact");
    expect(detectCommand([cm("user", "#COMPRESS")])).toBe("compact");
    expect(detectCommand([cm("user", "#usage")])).toBe("usage");
  });

  it("treats # commands exactly like / commands — first word only, most recent user message", () => {
    expect(detectCommand([cm("user", "let's #compact later")])).toBeUndefined();
    expect(detectCommand([cm("user", "#compaction plan")])).toBeUndefined();
    expect(detectCommand([cm("user", "#compact"), cm("user", "hello")])).toBeUndefined();
  });
});