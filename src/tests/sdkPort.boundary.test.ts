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
import { createGenStats, handlePredictionLoop } from "../predictionLoopHandler";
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
  /** Style passed at creation (e.g. { type: "thinking" }) — undefined for plain blocks. */
  initial?: unknown;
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
  abort: () => void;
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
    abort: () => ac.abort(),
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
    createContentBlock: (opts?: Record<string, unknown>) => {
      const block: RecordedBlock = { texts: [], toolRequests: [], toolResults: [], styles: [] };
      if (opts !== undefined && opts["style"] !== undefined) block.initial = opts["style"];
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

  it("routes a second transport failure through the existing outer phrasing", async () => {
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
    expect(errorStatuses[0]?.initial.text).toMatch(/connection dropped mid-reply/i);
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

  // Live regression (28.12 12:38): peg-native grammar rejected the model's
  // tool-call output -> EngineProtocolStreamError wrapping a 500. The host
  // cancelled predicting on the channel; without the peg-native branch this
  // fell through every taxonomy branch to `throw error` (raw stack trace).
  // Now it must be phrased and swallowed, with no retry over visible output.
  it("a peg-native predict-stream error after visible output is phrased and swallowed", async () => {
    const world = makeWorld({
      tools: [fakeTool("alpha")],
      act: async opts => {
        opts.onPredictionFragment?.(fragment("partial answer"));
        throw errorNamed(
          "EngineProtocolStreamError",
          'Engine protocol predict stream returned an error: {"code":500,"message":"The model produced output that does not match the expected peg-native format","type":"server_error"}',
        );
      },
    });
    await expect(handlePredictionLoop(world.ctl)).resolves.toBeUndefined();
    expect(world.actCalls).toBe(1);
    const errorStatuses = world.statuses.filter(s => s.initial.status === "error");
    expect(errorStatuses).toHaveLength(1);
    expect(errorStatuses[0]?.initial.text).toMatch(/could not parse as a tool call/i);
  });

  // Live regression (20.12 09:30): engine CUDA fault -> predict fetch "terminated"
  // (name=Error, no "Generation failed:" prefix) after 3856 fragments were emitted.
  // runPrediction correctly rethrows (retry would duplicate visible output); before the
  // isTerminatedError branch this fell through to `throw error` and the host showed a
  // raw stack trace. Now it must be phrased and swallowed, with no retry.
  it("a bare 'terminated' transport error after visible output is phrased and swallowed", async () => {
    const world = makeWorld({
      tools: [fakeTool("alpha")],
      act: async opts => {
        opts.onPredictionFragment?.(fragment("partial answer"));
        throw errorNamed("TypeError", "terminated");
      },
    });
    await expect(handlePredictionLoop(world.ctl)).resolves.toBeUndefined();
    expect(world.actCalls).toBe(1);
    const errorStatuses = world.statuses.filter(s => s.initial.status === "error");
    expect(errorStatuses).toHaveLength(1);
    expect(errorStatuses[0]?.initial.text).toMatch(/terminated mid-reply/i);
  });

  it("a 'terminated' error before anything was shown retries once and recovers", async () => {
    const world = makeWorld({
      tools: [fakeTool("alpha")],
      act: async (_opts, callIndex) => {
        if (callIndex === 1) {
          throw new Error("terminated");
        }
        return { content: "done" };
      },
    });
    await expect(handlePredictionLoop(world.ctl)).resolves.toBeUndefined();
    expect(world.actCalls).toBe(2);
    expect(world.statuses.filter(s => s.initial.status === "error")).toHaveLength(0);
  });

  // Live regression (23.12 10:34): the SDK's JSON parser hit end-of-stream inside a truncated
  // tool-call arguments string -> bare SyntaxError "Unterminated string in JSON at position 2363"
  // after 28131 emitted fragments. Two bugs fired on this shape: isTerminatedError's substring
  // match hit the "terminated" inside "Unterminated" (misdiagnosed as an engine fault), and with
  // the regex fixed the SyntaxError would otherwise fall through to `throw error` (raw stack trace).
  // Both are pinned here: the phrasing must be the truncated-tool-call one, never "terminated".
  it("a truncated tool-call JSON SyntaxError is phrased as truncation, never as a terminated connection", async () => {
    const world = makeWorld({
      tools: [fakeTool("alpha")],
      act: async opts => {
        // Visible output first: emitted=true makes runPrediction rethrow instead of retrying.
        opts.onPredictionFragment?.(fragment("partial answer"));
        throw errorNamed("SyntaxError", "Unterminated string in JSON at position 2363 (line 1 column 2364)");
      },
    });
    await expect(handlePredictionLoop(world.ctl)).resolves.toBeUndefined();
    expect(world.actCalls).toBe(1);
    const errorStatuses = world.statuses.filter(s => s.initial.status === "error");
    expect(errorStatuses).toHaveLength(1);
    expect(errorStatuses[0]?.initial.text).toMatch(/cut off mid-JSON/i);
    expect(errorStatuses[0]?.initial.text).not.toMatch(/terminated/i);
  });

  // Same shape, but a real SyntaxError instance — pins the instanceof arm of the branch
  // (the test above exercises the name=== arm the SDK re-wrap path takes). Both arms must match.
  it("a genuine SyntaxError instance takes the same truncation phrasing", async () => {
    const world = makeWorld({
      tools: [fakeTool("alpha")],
      act: async opts => {
        opts.onPredictionFragment?.(fragment("partial answer"));
        throw new SyntaxError("Unterminated string in JSON at position 2363");
      },
    });
    await expect(handlePredictionLoop(world.ctl)).resolves.toBeUndefined();
    expect(world.actCalls).toBe(1);
    const errorStatuses = world.statuses.filter(s => s.initial.status === "error");
    expect(errorStatuses).toHaveLength(1);
    expect(errorStatuses[0]?.initial.text).toMatch(/cut off mid-JSON/i);
  });

  // Live regression (26.12 01:22:45): the SDK re-wrapped the parser failure
  // as a plain Error (name=Error, no SyntaxError class/name) carrying only
  // the parser message and a truncated rawContent. It matched no branch
  // and fell through to `throw error` (raw Generation failed /
  // ToolCallRequestError at the host). The message-shape / rawContent
  // arms of isJsonParseError must catch it.
  it("a plain Error with a JSON-parser message and truncated rawContent is phrased as truncation", async () => {
    const world = makeWorld({
      tools: [fakeTool("alpha")],
      act: async opts => {
        opts.onPredictionFragment?.(fragment("partial answer"));
        const error = new Error(
          "Expected ',' or '}' after property value in JSON at position 50 (line 1 column 51)",
        );
        (error as Error & { rawContent?: string }).rawContent =
          '{"planId":"plan_1798244126543_zf79fas89","index":5';
        throw error;
      },
    });
    await expect(handlePredictionLoop(world.ctl)).resolves.toBeUndefined();
    expect(world.actCalls).toBe(1);
    const errorStatuses = world.statuses.filter(s => s.initial.status === "error");
    expect(errorStatuses).toHaveLength(1);
    expect(errorStatuses[0]?.initial.text).toMatch(/cut off mid-JSON/i);
  });

  it("a JSON-parser failure wrapped in an Error's cause takes the same phrasing", async () => {
    const world = makeWorld({
      tools: [fakeTool("alpha")],
      act: async opts => {
        opts.onPredictionFragment?.(fragment("partial answer"));
        const wrapped = new Error("tool call generation failed");
        (wrapped as Error & { cause?: unknown }).cause = new Error(
          "Expected ',' or '}' after property value in JSON at position 50",
        );
        throw wrapped;
      },
    });
    await expect(handlePredictionLoop(world.ctl)).resolves.toBeUndefined();
    expect(world.actCalls).toBe(1);
    const errorStatuses = world.statuses.filter(s => s.initial.status === "error");
    expect(errorStatuses).toHaveLength(1);
    expect(errorStatuses[0]?.initial.text).toMatch(/cut off mid-JSON/i);
  });

  it("a JSON truncation on the retry is phrased as cut-off, not as a dropped connection", async () => {
    const world = makeWorld({
      tools: [fakeTool("alpha")],
      act: async () => {
        throw new Error("Expected ',' or '}' after property value in JSON at position 50");
      },
    });
    await expect(handlePredictionLoop(world.ctl)).resolves.toBeUndefined();
    expect(world.actCalls).toBe(2);
    const errorStatuses = world.statuses.filter(s => s.initial.status === "error");
    expect(errorStatuses).toHaveLength(1);
    expect(errorStatuses[0]?.initial.text).toMatch(/cut off mid-JSON/i);
    expect(errorStatuses[0]?.initial.text).not.toMatch(/dropped twice/i);
  });
});

// ---------------------------------------------------------------------------
// act() retry cancellation and activity boundaries
// ---------------------------------------------------------------------------

describe("act() retry hardening", () => {
  it("uses fresh per-attempt signals and aborts the failed attempt before retry", async () => {
    const signals: Array<AbortSignal | undefined> = [];
    const world = makeWorld({
      tools: [fakeTool("alpha")],
      act: async (opts, callIndex) => {
        signals.push(opts.signal);
        if (callIndex === 1) {
          throw new Error("Generation failed: socket closed while generating tool call");
        }
        return { content: "done" };
      },
    });

    await expect(handlePredictionLoop(world.ctl)).resolves.toBeUndefined();
    expect(signals).toHaveLength(2);
    expect(signals[0]).not.toBe(world.ctl.abortSignal);
    expect(signals[1]).not.toBe(world.ctl.abortSignal);
    expect(signals[0]).not.toBe(signals[1]);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
  });

  it("does not retry after round or message activity without visible output", async () => {
    const world = makeWorld({
      tools: [fakeTool("alpha")],
      act: async opts => {
        opts.onRoundStart?.(0);
        opts.onMessage?.(
          fakeMessage({ role: "assistant", text: "" }) as unknown as Parameters<NonNullable<ActOptsPort["onMessage"]>>[0],
        );
        throw new Error("Generation failed: socket closed while generating tool call");
      },
    });

    await expect(handlePredictionLoop(world.ctl)).resolves.toBeUndefined();
    expect(world.actCalls).toBe(1);
  });

  it("routes a second-attempt failure through the existing outer error handling", async () => {
    const world = makeWorld({
      tools: [fakeTool("alpha")],
      act: async (_opts, callIndex) => {
        if (callIndex === 1) {
          throw new Error("Generation failed: socket closed while generating tool call");
        }
        throw new Error("second attempt exploded");
      },
    });

    await expect(handlePredictionLoop(world.ctl)).rejects.toThrow("second attempt exploded");
    expect(world.actCalls).toBe(2);
    expect(world.disposeCalls).toBe(1);
  });

  it.each(["AbortError", "Operation aborted"])(
    "does not retry an abnormal cancellation: %s",
    async cancellationShape => {
      const world = makeWorld({
        tools: [fakeTool("alpha")],
        act: async () => {
          const error = new Error(cancellationShape);
          if (cancellationShape === "AbortError") error.name = "AbortError";
          throw error;
        },
      });

      await expect(handlePredictionLoop(world.ctl)).rejects.toMatchObject({ name: "AbortError" });
      expect(world.actCalls).toBe(1);
      expect(world.disposeCalls).toBe(1);
    },
  );

  it("cancels during the retry delay without starting another attempt", async () => {
    const world = makeWorld({
      tools: [fakeTool("alpha")],
      act: async () => {
        setTimeout(() => world.abort(), 25);
        throw new Error("Generation failed: socket closed while generating tool call");
      },
    });

    await expect(handlePredictionLoop(world.ctl)).rejects.toMatchObject({ name: "AbortError" });
    expect(world.actCalls).toBe(1);
    expect(world.disposeCalls).toBe(1);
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

  it("disposes the tool session exactly once when preparation fails", async () => {
    const world = makeWorld({ tools: [fakeTool("alpha")] });
    const original = world.ctl.getGlobalPluginConfig.bind(world.ctl);
    let configCalls = 0;
    world.ctl.getGlobalPluginConfig = () => {
      configCalls += 1;
      if (configCalls === 2) throw new Error("preparation failed");
      return original();
    };
    await expect(handlePredictionLoop(world.ctl)).rejects.toThrow("preparation failed");
    expect(world.disposeCalls).toBe(1);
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
    // Single-state footer: created directly as "done" — no waiting -> done transition,
    // so the footer never renders twice per reply.
    const footers = world.statuses.filter(s => s.initial.status === "done");
    expect(footers).toHaveLength(1);
    const text = footers[0]?.initial?.text;
    expect(typeof text).toBe("string");
    expect(text.length).toBeGreaterThan(0);
    expect(text).not.toContain("gathering stats");
    expect(footers[0]?.final).toBeUndefined();
    expect(
      world.statuses.some(s => s.initial.status === "waiting" || s.initial.text.includes("gathering stats")),
    ).toBe(false);
  });

  it("emits no footer status when showStats is false", async () => {
    const world = makeWorld();
    await expect(handlePredictionLoop(world.ctl)).resolves.toBeUndefined();
    const footers = world.statuses.filter(
      s => s.initial.status === "done" || s.final?.status === "done",
    );
    expect(footers).toHaveLength(0);
  });
});describe("reasoning routing and fragment-type observability", () => {
  // The "thinking box never shows / deliberation renders inline" symptom (12.12 owner report):
  // these tests pin which side the plugin is responsible for. When fragments ARRIVE tagged, they
  // must land in a thinking-styled block and delimiters must never leak into visible text; when
  // nothing arrives tagged, the histogram diag proves it from the log instead of by inference.

  const typed = (
    reasoningType: PredictionFragmentPort["reasoningType"],
    text = "",
    isStructural?: boolean,
  ): PredictionFragmentPort => ({ ...fragment(text), reasoningType, isStructural });

  it("routes tagged reasoning into a thinking-styled block; delimiters never leak into content", async () => {
    const world = makeWorld({
      session: "ok",
      tools: [fakeTool("echo")],
      act: async opts => {
        opts.onRoundStart?.(0); // roundIndex is a required port argument; the handler ignores it
        // Realistic delimiter content: the host's internal separator text, exactly what must never
        // reach a visible block. Empty-content fakes would let a leak pass unnoticed.
        opts.onPredictionFragment?.(typed("reasoningStartTag", "LM_STUDIO_INTERNAL_LSEP_START", true));
        opts.onPredictionFragment?.(typed("reasoning", "inner thought"));
        opts.onPredictionFragment?.(typed("reasoningEndTag", "LM_STUDIO_INTERNAL_LSEP_END", true));
        opts.onPredictionFragment?.(fragment("visible answer"));
        return { content: "done" };
      },
    });
    await handlePredictionLoop(world.ctl);

    const thinking = world.blocks.find(
      b => JSON.stringify(b.initial) === JSON.stringify({ type: "thinking" }),
    );
    expect(thinking).toBeDefined();
    expect(thinking?.texts).toEqual(["inner thought"]);
    // The end tag closes the block (ended flag), without any text of its own.
    expect(thinking?.styles).toEqual([{ type: "thinking", ended: true }]);

    const contentBlock = world.blocks.find(b => b.initial === undefined);
    expect(contentBlock?.texts).toEqual(["visible answer"]);

    // Delimiter fragments carry LM Studio's internal separator text — never visible chat text.
    expect(world.blocks.flatMap(b => b.texts).join("")).not.toContain("LM_STUDIO_INTERNAL");
  });

  it("the tool-less path routes identically: thinking block for reasoning, delimiters never leak", async () => {
    // Degraded mode (tool session refused): the reply streams through respond()'s iterator with no
    // act() involved. It must apply the same fragment routing as the act() path — this is the path
    // pipeFrom() used to own, which ignored reasoningType and appended everything as plain text.
    const world = makeWorld({
      session: "refused",
      fragments: [
        typed("reasoningStartTag", "LM_STUDIO_INTERNAL_LSEP_START", true),
        typed("reasoning", "inner thought"),
        typed("reasoningEndTag", "LM_STUDIO_INTERNAL_LSEP_END", true),
        fragment("visible answer"),
      ],
    });
    await expect(handlePredictionLoop(world.ctl)).resolves.toBeUndefined();

    const thinking = world.blocks.find(
      b => JSON.stringify(b.initial) === JSON.stringify({ type: "thinking" }),
    );
    expect(thinking).toBeDefined();
    expect(thinking?.texts).toEqual(["inner thought"]);
    expect(thinking?.styles).toEqual([{ type: "thinking", ended: true }]);

    const contentBlock = world.blocks.find(b => b.initial === undefined);
    expect(contentBlock?.texts).toEqual(["visible answer"]);
    expect(world.blocks.flatMap(b => b.texts).join("")).not.toContain("LM_STUDIO_INTERNAL");
  });

  it("counts every reasoningType key — structural ones included — into the per-reply histogram", () => {
    const gen = createGenStats();
    gen.track(typed("reasoningStartTag", "", true));
    gen.track({ ...fragment("a", 3), reasoningType: "reasoning" });
    gen.track(typed("reasoningEndTag", "", true));

    const stats = gen.finish();
    expect(stats.byType).toEqual({ reasoningStartTag: 1, reasoning: 1, reasoningEndTag: 1 });
    // Token accounting unchanged by the histogram: structural fragments stay out of "gen".
    expect(stats.tokens).toBe(3);
  });

  it("emits one histogram diag line per completed reply, tagged to the reply's start line", async () => {
    const world = makeWorld(); // tool-less path; default respond() yields one rt:"none" fragment
    const logs: Array<string> = [];
    const realLog = console.log;
    console.log = (...args: Array<unknown>) => {
      logs.push(args.map(a => String(a)).join(" "));
    };
    try {
      await handlePredictionLoop(world.ctl);
    } finally {
      console.log = realLog;
    }
    const hist = logs.find(l => l.startsWith("[CtxZipper][diag] fragment types this reply"));
    expect(hist).toBeDefined();
    const line = String(hist);
    expect(JSON.parse(line.slice(line.indexOf("{")))).toEqual({ none: 1 });
    // The histogram carries the reply's correlation tag, minted at handler start — the host's task
    // id is unreachable from the handler controller, so this is the plugin-side equivalent that
    // keeps one reply's lines tieable when replies interleave in the log.
    const start = logs.find(l => l.startsWith("[CtxZipper][diag] reply ("));
    expect(start).toBeDefined();
    const tag = String(start).match(/\[diag\] reply \((\w+)\):/)?.[1];
    expect(tag).toBeDefined();
    expect(line).toContain(`(${tag})`);
  });
});// ---------------------------------------------------------------------------
// 10. P4 mitigation (owner decision b) — marathon-round observability. True mid-turn compaction is
// architecturally blocked on act()'s observation-only surface; these pins keep marathon turns and their
// overflow outcomes diagnosable from one log/status instead of cross-referencing two files by hand.
// ---------------------------------------------------------------------------

describe("marathon-round observability", () => {
  it("warns exactly once when one reply crosses the round threshold, never again", async () => {
    const world = makeWorld({
      tools: [fakeTool("alpha")],
      act: async opts => {
        for (let round = 0; round < 20; round += 1) opts.onRoundStart?.(round);
        return { content: "done" };
      },
    });
    const logs: Array<string> = [];
    const realLog = console.log;
    console.log = (...args: Array<unknown>) => {
      logs.push(args.map(a => String(a)).join(" "));
    };
    try {
      await handlePredictionLoop(world.ctl);
    } finally {
      console.log = realLog;
    }
    const warnings = logs.filter(l => l.includes("[CtxZipper][diag] marathon turn:"));
    expect(warnings).toHaveLength(1); // a 20-round reply still says it exactly once — one-shot at the threshold
    expect(String(warnings[0])).toContain("10 rounds");
  });

  it("stays silent below the threshold — ordinary tool turns are not noise", async () => {
    const world = makeWorld({
      tools: [fakeTool("alpha")],
      act: async opts => {
        for (let round = 0; round < 5; round += 1) opts.onRoundStart?.(round);
        return { content: "done" };
      },
    });
    const logs: Array<string> = [];
    const realLog = console.log;
    console.log = (...args: Array<unknown>) => {
      logs.push(args.map(a => String(a)).join(" "));
    };
    try {
      await handlePredictionLoop(world.ctl);
    } finally {
      console.log = realLog;
    }
    expect(logs.filter(l => l.includes("[CtxZipper][diag] marathon turn:"))).toHaveLength(0);
  });

  it("the overflow status carries how many rounds the doomed reply had run", async () => {
    const world = makeWorld({
      tools: [fakeTool("alpha")],
      act: async opts => {
        for (let round = 0; round < 3; round += 1) opts.onRoundStart?.(round);
        throw new Error("exceed_context_size: the prompt is too large");
      },
    });
    await expect(handlePredictionLoop(world.ctl)).resolves.toBeUndefined();
    const errorStatuses = world.statuses.filter(s => s.initial.status === "error");
    expect(errorStatuses).toHaveLength(1);
    expect(errorStatuses[0]?.initial.text).toMatch(/context overflowed/i); // existing phrasing untouched …
    expect(errorStatuses[0]?.initial.text).toContain("3 round(s)"); // … plus the diagnostic link to this reply's shape
  });

  it("overflow without any tool rounds keeps the plain phrasing — no empty round note", async () => {
    const world = makeWorld({
      tools: [fakeTool("alpha")],
      act: async () => {
        throw new Error("exceed_context_size: the prompt is too large");
      },
    });
    await expect(handlePredictionLoop(world.ctl)).resolves.toBeUndefined();
    const errorStatuses = world.statuses.filter(s => s.initial.status === "error");
    expect(errorStatuses[0]?.initial.text).not.toContain("round(s)"); // zero rounds → nothing appended, contract 6 intact
  });

  it("LM Studio's live overflow string yields the polite status — not a raw rethrow", async () => {
    // The exact envelope this engine emits on exhaustion (13.12 server-log evidence): a bare
    // "Context size has been exceeded." nested inside the predict-stream error JSON. Before the
    // regex widened, this fell through to "unexpected" and surfaced as raw "Generation failed".
    const world = makeWorld({
      tools: [fakeTool("alpha")],
      act: async () => {
        throw new Error(
          'Engine protocol predict stream returned an error: {"code":500,"message":"Context size has been exceeded.","type":"server_error"}',
        );
      },
    });
    await expect(handlePredictionLoop(world.ctl)).resolves.toBeUndefined();
    const errorStatuses = world.statuses.filter(s => s.initial.status === "error");
    expect(errorStatuses).toHaveLength(1);
    expect(errorStatuses[0]?.initial.text).toMatch(/context overflowed/i); // phrased for the user, not swallowed as unexpected
  });

  it("a deterministic overflow does not burn the blind retry — act runs exactly once", async () => {
    // Overflow is deterministic: re-sending the identical prompt into a still-full window can only
    // fail again (the handler's own comment says so). The retry gate must skip it via isOverflowError.
    let acts = 0;
    const world = makeWorld({
      tools: [fakeTool("alpha")],
      act: async () => {
        acts += 1;
        throw new Error(
          'Engine protocol predict stream returned an error: {"code":500,"message":"Context size has been exceeded.","type":"server_error"}',
        );
      },
    });
    await expect(handlePredictionLoop(world.ctl)).resolves.toBeUndefined();
    expect(acts).toBe(1); // no second attempt — the blind retry stays reserved for transient drops
  });
});