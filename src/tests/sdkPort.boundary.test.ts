/**
 * Phase 4 boundary tests: the handler's contract across the sdkPort layer, verified with plain
 * fakes and no SDK objects in play beyond the type casts the boundary itself requires.
 *
 * What this file pins down (each is a behaviour the plugin promises, not an implementation detail):
 *   1. An abort — before anything live opens — surfaces as an error named exactly "AbortError",
 *      the one name the SDK wrapper treats as a clean stop instead of "Generation failed."
 *   2. A refused tool session degrades to a tool-less reply, loudly (status step), never silently.
 *   3. A session that opens but offers zero tools is flagged as the look-alike-of-success it is.
 *   4. A transport failure before anything reached the screen is retried exactly once.
 *   5. A second transport failure becomes user-facing phrasing, not a propagated crash.
 *   6. An overflow error is phrased for the user and swallowed — the reply is not killed by it.
 *   7. A malformed tool call (emitted output + ToolCallRequestError) is phrased and swallowed.
 *   8. measure()'s engine-failure fallback keeps the whole loop alive on a 500 from the template.
 *   9. The tool-status lifecycle opens on the request (callingTool) and closes on the result
 *      (toolCallSucceeded) — the pairing the chat UI keys its card state off.
 *
 * The fakes deliberately implement ONLY the port shapes from ../sdkPort. If someone widens the
 * handler to touch an SDK surface the ports do not carry, these tests fail at the boundary —
 * which is the point of having the boundary.
 */
import { describe, expect, it } from "vitest";
import * as os from "node:os";
import * as path from "node:path";
import * as fsSync from "node:fs";
import type { ChatMessage } from "@lmstudio/sdk";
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
// Fakes — plain objects shaped like the ports, cast only where the boundary demands it
// ---------------------------------------------------------------------------

interface FakeMessageSpec {
  role: string;
  text?: string;
  toolCallRequests?: Array<{ id?: string; name: string; arguments?: unknown }>;
  toolCallResults?: Array<{ toolCallId?: string; content?: unknown }>;
}

function fakeMessage(spec: FakeMessageSpec): ChatMessagePort {
  // The handler reads messages through the SDK's method surface (getRole/getText/
  // getToolCallRequests/getToolCallResults) — the fake must answer those calls, not just
  // carry mirror properties. Cast at the boundary; the shape is the port's, not the SDK's.
  const message = {
    role: spec.role,
    content: spec.text ?? "",
    getRole: () => spec.role,
    getText: () => spec.text ?? "",
    getToolCallRequests: () => spec.toolCallRequests ?? [],
    getToolCallResults: () => spec.toolCallResults ?? [],
  };
  return message;
}

/** The chat the host hands the loop: the handler only ever asks for the message array. */
function fakeChat(messages: Array<ChatMessagePort>): { getMessagesArray(): Array<ChatMessagePort> } {
  return { getMessagesArray: () => messages };
}

interface RecordedStatus {
  initial: StatusStepStatePort;
  final?: StatusStepStatePort;
}

interface RecordedToolStatus {
  callId: number;
  initial: ToolStatusStatePort;
  updates: Array<ToolStatusStatePort>;
}

interface RecordedBlock {
  texts: Array<string>;
  toolRequests: Array<Record<string, unknown>>;
  toolResults: Array<Record<string, unknown>>;
  styles: Array<unknown>;
}

interface FakeWorld {
  ctl: LoopHandlerControllerPort;
  statuses: Array<RecordedStatus>;
  toolStatuses: Array<RecordedToolStatus>;
  blocks: Array<RecordedBlock>;
  debugLines: Array<Array<unknown>>;
  disposeCalls: number;
  actCalls: number;
  /** Set by the active act implementation; lets a test drive onMessage/onPredictionFragment. */
  lastActOptions?: ActOptsPort;
}

interface WorldOpts {
  messages?: Array<ChatMessagePort>;
  /** What startToolUseSession does: "ok" (tools offered), "empty" (no tools), "refused" (throws). */
  session?: "ok" | "empty" | "refused";
  tools?: Array<ToolPort>;
  /** What the token source's act() does. */
  act?: (opts: ActOptsPort, callIndex: number) => Promise<unknown>;
  /** What the token source's respond() yields (tool-less path). */
  fragments?: Array<PredictionFragmentPort>;
  /** Make the source LLM-shaped (countTokens/getContextLength/applyPromptTemplate probes). */
  llmShape?: {
    countTokens?: (text: string) => number;
    contextLength?: number;
    applyPromptTemplate?: (chat: unknown) => Promise<string>;
  };
  config?: Record<string, unknown>;
  aborted?: boolean;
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

function fragment(text: string, tokens = 10): PredictionFragmentPort {
  return { content: text, tokensCount: tokens, containsDrafted: false, reasoningType: "none" };
}

async function* asyncFragments(fragments: Array<PredictionFragmentPort>) {
  for (const f of fragments) {
    yield f;
  }
}

function makeWorld(opts: WorldOpts = {}): FakeWorld {
  const messages = opts.messages ?? [fakeMessage({ role: "user", text: "hello" })];
  const statuses: Array<RecordedStatus> = [];
  const toolStatuses: Array<RecordedToolStatus> = [];
  const blocks: Array<RecordedBlock> = [];
  const debugLines: Array<Array<unknown>> = [];
  const counter = { disposeCalls: 0, actCalls: 0 };
  const world: FakeWorld = {
    ctl: undefined as unknown as LoopHandlerControllerPort,
    statuses,
    toolStatuses,
    blocks,
    debugLines,
    get disposeCalls() {
      return counter.disposeCalls;
    },
    get actCalls() {
      return counter.actCalls;
    },
    lastActOptions: undefined,
  };

  const ac = new AbortController();
  if (opts.aborted) {
    ac.abort();
  }

  const configValues = { ...DEFAULT_CONFIG, ...(opts.config ?? {}) };
  const configReader = {
    get: <T = unknown,>(key: string): T => configValues[key] as T,
  };

  // Token source: non-LLM by default (prepareChat then skips every measured step — the cheap
  // path most of these tests want). LLM-shaped on demand for the measure()-fallback test.
  const source: Record<string, unknown> = {
    respond: (_chat: unknown, _actOpts?: unknown) => asyncFragments(opts.fragments ?? [fragment("hi")]),
    act: async (_chat: unknown, _tools: unknown, actOpts: ActOptsPort) => {
      counter.actCalls += 1;
      world.lastActOptions = actOpts;
      if (opts.act) {
        return opts.act(actOpts, counter.actCalls);
      }
      return { content: "done" };
    },
  };
  if (opts.llmShape) {
    source["countTokens"] = opts.llmShape.countTokens ?? (() => 10);
    source["getContextLength"] = async () => opts.llmShape?.contextLength ?? 100_000;
    source["applyPromptTemplate"] =
      opts.llmShape.applyPromptTemplate ?? (async () => "rendered");
  }

  const tools = opts.tools ?? [];
  const sessionKind = opts.session ?? "ok";

  const ctl = {
    abortSignal: ac.signal,
    pullHistory: async () => fakeChat(messages),
    tokenSource: async () => source,
    startToolUseSession: async () => {
      if (sessionKind === "refused") {
        throw new Error("tool session refused by host");
      }
      const offered = sessionKind === "empty" ? [] : tools;
      return {
        tools: offered,
        [Symbol.dispose]: () => {
          counter.disposeCalls += 1;
        },
      };
    },
    debug: (...args: Array<unknown>) => {
      debugLines.push(args);
    },
    createStatus: (initialState: StatusStepStatePort) => {
      const record: RecordedStatus = { initial: initialState };
      statuses.push(record);
      return {
        setText: () => undefined,
        setState: (state: StatusStepStatePort) => {
          record.final = state;
        },
        remove: () => undefined,
      };
    },
    createToolStatus: (callId: number, initialStatus: ToolStatusStatePort) => {
      const record: RecordedToolStatus = { callId, initial: initialStatus, updates: [] };
      toolStatuses.push(record);
      return {
        setCustomStatusText: () => undefined,
        addWarning: () => undefined,
        appendArgumentFragment: () => undefined,
        setStatus: (status: ToolStatusStatePort) => {
          record.updates.push(status);
        },
      };
    },
    createContentBlock: () => {
      const block: RecordedBlock = { texts: [], toolRequests: [], toolResults: [], styles: [] };
      blocks.push(block);
      return {
        appendText: (text: string) => {
          block.texts.push(text);
        },
        appendToolRequest: (opts: Record<string, unknown>) => {
          block.toolRequests.push(opts);
        },
        appendToolResult: (opts: Record<string, unknown>) => {
          block.toolResults.push(opts);
        },
        replaceText: () => undefined,
        setStyle: (style: unknown) => {
          block.styles.push(style);
        },
        pipeFrom: async () => undefined,
      };
    },
    // Scope switch (11.12): the handler reads ALL keys through the GLOBAL getter now; both members
    // stay on the fake so it satisfies the widened port and either read path resolves to the same values.
    getPluginConfig: () => configReader,
    getGlobalPluginConfig: () => configReader,
  };

  world.ctl = ctl as unknown as LoopHandlerControllerPort;
  return world;
}

function fakeTool(name: string): ToolPort {
  return { name, implementation: async () => "tool-result" };
}

function errorNamed(name: string, message: string): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

/** Isolated vault per test: nothing this suite asserts may touch a real profile directory. */
function tempVault(tag: string): string {
  const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), `ctxzipper-boundary-${tag}-`));
  return dir;
}

// ---------------------------------------------------------------------------
// 1. Abort normalisation
// ---------------------------------------------------------------------------

describe("abort handling", () => {
  it("rejects with an error named exactly AbortError when cancelled up front", async () => {
    const world = makeWorld({ aborted: true });
    const error = await handlePredictionLoop(world.ctl).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe("AbortError");
  });
});

// ---------------------------------------------------------------------------
// 2/3. Tool-session degradation
// ---------------------------------------------------------------------------

describe("tool-session degradation", () => {
  it("a refused session degrades to a tool-less reply, with a loud status step", async () => {
    const world = makeWorld({ session: "refused" });
    await expect(handlePredictionLoop(world.ctl)).resolves.toBeUndefined();
    const errorStatuses = world.statuses.filter(s => s.initial.status === "error");
    expect(errorStatuses).toHaveLength(1);
    expect(errorStatuses[0]?.initial.text).toMatch(/Tools are unavailable/i);
    // The reply still happened: the tool-less path streamed through a content block.
    expect(world.blocks.length).toBeGreaterThanOrEqual(1);
  });

  it("a session that opens but offers no tools is flagged, not passed off as success", async () => {
    const world = makeWorld({ session: "empty" });
    await expect(handlePredictionLoop(world.ctl)).resolves.toBeUndefined();
    const errorStatuses = world.statuses.filter(s => s.initial.status === "error");
    expect(errorStatuses).toHaveLength(1);
    expect(errorStatuses[0]?.initial.text).toMatch(/No tools were offered/i);
  });
});

// ---------------------------------------------------------------------------
// 4/5/6/7. act() failure taxonomy
// ---------------------------------------------------------------------------

describe("act() failure handling", () => {
  it("retries exactly once when the connection dies before anything was shown", async () => {
    const world = makeWorld({
      tools: [fakeTool("alpha")],
      act: async (_opts, callIndex) => {
        if (callIndex === 1) {
          throw new Error("Generation failed: socket closed while generating tool call");
        }
        return { content: "done" };
      },
    });
    await expect(handlePredictionLoop(world.ctl)).resolves.toBeUndefined();
    expect(world.actCalls).toBe(2);
    // No error status: the retry recovered, and the footer is off (showStats false).
    expect(world.statuses.filter(s => s.initial.status === "error")).toHaveLength(0);
  });

  it("a second transport failure becomes user-facing phrasing, not a propagated crash", async () => {
    const world = makeWorld({
      tools: [fakeTool("alpha")],
      act: async () => {
        throw new Error("Generation failed: socket closed");
      },
    });
    await expect(handlePredictionLoop(world.ctl)).resolves.toBeUndefined();
    expect(world.actCalls).toBe(2); // first attempt + the one guarded retry, no more
    const errorStatuses = world.statuses.filter(s => s.initial.status === "error");
    expect(errorStatuses).toHaveLength(1);
    expect(errorStatuses[0]?.initial.text).toMatch(/dropped twice/i);
  });

  it("an overflow error is phrased for the user and swallowed", async () => {
    const world = makeWorld({
      tools: [fakeTool("alpha")],
      act: async () => {
        throw new Error("exceed_context_size: the prompt is too large");
      },
    });
    await expect(handlePredictionLoop(world.ctl)).resolves.toBeUndefined();
    // Overflow rethrows straight from runPrediction — no retry (it would overflow again).
    expect(world.actCalls).toBe(1);
    const errorStatuses = world.statuses.filter(s => s.initial.status === "error");
    expect(errorStatuses).toHaveLength(1);
    expect(errorStatuses[0]?.initial.text).toMatch(/context overflowed/i);
  });

  it("a malformed tool call after visible output is phrased and swallowed", async () => {
    const world = makeWorld({
      tools: [fakeTool("alpha")],
      act: async opts => {
        // Visible output first: emitted=true makes runPrediction rethrow instead of retrying,
        // which is the path handlePredictionLoop's malformed-call phrasing lives on.
        opts.onPredictionFragment?.(fragment("partial answer"));
        throw errorNamed("ToolCallRequestError", "ToolCallRequest: malformed JSON in tool call");
      },
    });
    await expect(handlePredictionLoop(world.ctl)).resolves.toBeUndefined();
    expect(world.actCalls).toBe(1);
    const errorStatuses = world.statuses.filter(s => s.initial.status === "error");
    expect(errorStatuses).toHaveLength(1);
    expect(errorStatuses[0]?.initial.text).toMatch(/malformed tool call/i);
  });
});

// ---------------------------------------------------------------------------
// 8. measure() engine-failure fallback (Phase 4 hardening, end to end)
// ---------------------------------------------------------------------------

describe("measure() engine-failure fallback", () => {
  it("an engine 500 from applyPromptTemplate degrades to an unmeasured pass, loop survives", async () => {
    const world = makeWorld({
      tools: [fakeTool("alpha")],
      llmShape: {
        applyPromptTemplate: async () => {
          throw new Error("500 Internal Server Error: Jinja Conflicting thinking settings");
        },
      },
      config: { vaultPath: tempVault("measure") },
    });
    // The whole point of the fallback: the loop completes despite the engine-side failure.
    await expect(handlePredictionLoop(world.ctl)).resolves.toBeUndefined();
    expect(world.actCalls).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 9. Tool-status lifecycle + happy path
// ---------------------------------------------------------------------------

describe("tool-status lifecycle", () => {
  it("opens a status on the request and closes it on the result", async () => {
    const world = makeWorld({
      tools: [fakeTool("alpha")],
      act: async opts => {
        // Round 1: the model requests a tool — the UI card must open.
        opts.onMessage?.(
          fakeMessage({
            role: "assistant",
            toolCallRequests: [{ id: "call_1", name: "alpha", arguments: {} }],
          }) as unknown as ChatMessage,
        );
        // Round 2: the result lands — the card must close as succeeded.
        opts.onMessage?.(
          fakeMessage({
            role: "tool",
            toolCallResults: [{ toolCallId: "call_1", content: "ok" }],
          }) as unknown as ChatMessage,
        );
        return { content: "done" };
      },
    });
    await expect(handlePredictionLoop(world.ctl)).resolves.toBeUndefined();

    expect(world.toolStatuses).toHaveLength(1);
    const opened = world.toolStatuses[0];
    expect(opened?.initial).toEqual({ type: "callingTool" });
    expect(opened?.updates).toHaveLength(1);
    const closed = opened?.updates[0];
    expect(closed?.type).toBe("toolCallSucceeded");
    // The request was rendered onto a content block, and the result onto a tool-role block.
    const allRequests = world.blocks.flatMap(b => b.toolRequests);
    const allResults = world.blocks.flatMap(b => b.toolResults);
    expect(allRequests).toHaveLength(1);
    expect(allRequests[0]?.["name"]).toBe("alpha");
    expect(allResults).toHaveLength(1);
    expect(allResults[0]?.["toolCallRequestId"]).toBe("call_1");
  });

  it("the happy path disposes the tool session exactly once", async () => {
    const world = makeWorld({ tools: [fakeTool("alpha")] });
    await expect(handlePredictionLoop(world.ctl)).resolves.toBeUndefined();
    expect(world.disposeCalls).toBe(1);
    expect(world.actCalls).toBe(1);
  });
});
describe("stats footer (showStats)", () => {
  it("emits a done footer status when showStats is true", async () => {
    const world = makeWorld({ config: { showStats: true } });
    await expect(handlePredictionLoop(world.ctl)).resolves.toBeUndefined();
    const footers = world.statuses.filter(
      s => s.final !== undefined && s.final.status === "done"
    );
    expect(footers).toHaveLength(1);
    const text = footers[0]?.final?.text;
    expect(typeof text).toBe("string");
    expect((text as string).length).toBeGreaterThan(0);
    expect(text).not.toContain("gathering stats");
  });

  it("emits no footer status when showStats is false", async () => {
    const world = makeWorld();
    await expect(handlePredictionLoop(world.ctl)).resolves.toBeUndefined();
    const footers = world.statuses.filter(
      s => s.final !== undefined && s.final.status === "done"
    );
    expect(footers).toHaveLength(0);
  });
});