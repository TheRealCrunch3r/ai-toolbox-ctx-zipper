/**
 * Phase 4 — the plugin's own port types for the slice of the LM Studio SDK surface that
 * predictionLoopHandler.ts consumes.
 *
 * Why this file exists: the handler used to name seven SDK types directly. Every one of them is
 * re-expressed here as a structural type that describes only what the handler actually uses.
 * The host still hands us real SDK objects at runtime — they satisfy these interfaces
 * structurally, because TypeScript interfaces are matched by shape, not by name. The payoff:
 *
 *   1. predictionLoopHandler.ts imports nothing from "@lmstudio/sdk" — this module is the
 *      single contact point for the handler's SDK surface.
 *   2. The boundary tests can pass plain fakes that implement the ports, with no SDK involved.
 *   3. An SDK version bump that reshuffles internal types cannot break the handler; it can
 *      only break (or not break) this one file.
 *
 * Deliberate limits (documented so they stay deliberate):
 *   - `Chat` and `TokenSource` are NOT redefined here. Chat instances and token sources are
 *     handed straight to the compaction engine (buildChat/measure/summarize), whose public
 *     signatures are part of the engine's contract; re-typing them here would fork that
 *     contract without removing any SDK coupling, because compaction.ts still speaks the
 *     engine's language. Porting those signatures is a later phase.
 *   - The port types describe the members the handler uses, not the full SDK surface. Where
 *     the SDK has richer variants (e.g. eight tool-status states), the port carries the ones
 *     this plugin emits. Widening a port is a one-line change here; nothing else moves.
 */

import {
  type Chat,
  type ChatMessage,
  type LLM,
  type LLMGeneratorHandle,
} from "@lmstudio/sdk";

// ---------------------------------------------------------------------------
// Data shapes crossing the boundary
// ---------------------------------------------------------------------------

/**
 * The chat the host hands to the loop handler. The handler only ever asks for the message
 * array; everything richer (history mutation, templating) belongs to the compaction engine.
 *
 * WHY THIS IS AN ALIAS, NOT A STRUCTURAL INTERFACE: chat values flow onward into the
 * compaction engine's public signatures (buildChat/measure), and the SDK's Chat class has
 * private members — TS assignability to a class with privates is origin-based, so no
 * structural interface can ever satisfy it. The engine's Chat contract is therefore the
 * boundary type here too; sdkPort centralizes the knowledge that it comes from the SDK.
 */
export type ChatPort = Chat;
/** Pass-through aliases that confine SDK types to this port module. */
export type EngineMessage = ChatMessage;
export type EngineLLM = LLM;
export type EngineGenerator = LLMGeneratorHandle;
export type TokenSourcePort = LLM | LLMGeneratorHandle;

/** Structural message shape used by text consumers that also need tool payloads. */
export interface MessageTextPort {
  getText(): string;
  getToolCallResults?(): ReadonlyArray<{ content: unknown; toolCallId?: string }>;
  getToolCallRequests?(): ReadonlyArray<unknown>;
  hasFiles?(): boolean;
  /** Runtime SDK exposes this compatibility probe; the 2.1.0 public d.ts does not declare it (verified 27.12.2026). */
  getRaw?(): unknown;
}

/**
 * `ChatMessage.getText()` returns only text parts; tool results are separate parts.
 * Include both so retention, telemetry, and verbatim archives do not silently lose tool payloads.
 * The optional getters keep lightweight structural test doubles and older adapters compatible.
 */
export function fullMessageText(message: MessageTextPort): string {
  const text = message.getText();
  const results = message.getToolCallResults?.() ?? [];
  if (results.length === 0) return text;
  return [text, ...results.map(result => String(result.content))].filter(part => part.length > 0).join("\n");
}

export interface MessageSnapshotPort extends MessageTextPort {
  getRole(): string;
}

export interface MessageSnapshot {
  role: string;
  /** Canonical JSON-compatible representation of every SDK content part. */
  content: unknown;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

class CircularMessageError extends Error {}

function canonicalScalar(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  // SDK message data is JSON-like. These tags keep non-JSON values explicit instead of
  // allowing JSON.stringify to silently turn them into null or throw during archiving.
  if (typeof value === "undefined") return { $type: "undefined", value: "undefined" };
  if (typeof value === "bigint") return { $type: "bigint", value: value.toString() };
  if (typeof value === "symbol") return { $type: "symbol", value: value.toString() };
  if (typeof value === "function") return { $type: "function", value: value.toString() };
  return { $type: typeof value, value: "<unsupported>" };
}

function canonicalAcyclic(value: unknown, seen: Set<object>): unknown {
  if (value === null || typeof value !== "object") return canonicalScalar(value);
  if (seen.has(value)) throw new CircularMessageError();
  seen.add(value);
  let result: unknown;
  if (Array.isArray(value)) {
    result = value.map(item => canonicalAcyclic(item, seen));
  } else {
    const source = value as Record<string, unknown>;
    const target: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      const canonical = canonicalAcyclic(source[key], seen);
      if (key === "__proto__") {
        // Own-property write: a plain assignment would run the inherited setter and replace the
        // snapshot's prototype with tool-chosen data, corrupting archived message snapshots.
        Object.defineProperty(target, key, {
          value: canonical,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        target[key] = canonical;
      }
    }
    result = target;
  }
  seen.delete(value);
  return result;
}

/** A graph form is used only for cyclic/non-JSON data; ordinary SDK messages stay readable JSON. */
function canonicalGraph(value: unknown): unknown {
  const ids = new Map<object, number>();
  let nextId = 0;
  const visit = (input: unknown): unknown => {
    if (input === null || typeof input !== "object") return canonicalScalar(input);
    if (ids.has(input)) return { $ref: ids.get(input) as number };
    const id = nextId;
    nextId += 1;
    ids.set(input, id);
    if (Array.isArray(input)) return { $array: id, items: input.map(item => visit(item)) };
    const source = input as Record<string, unknown>;
    return {
      $object: id,
      entries: Object.keys(source).sort().map(key => [key, visit(source[key])]),
    };
  };
  return visit(value);
}

function canonicalize(value: unknown): unknown {
  try {
    return canonicalAcyclic(value, new Set<object>());
  } catch (error) {
    if (error instanceof CircularMessageError) return canonicalGraph(value);
    throw error;
  }
}

/**
 * Capture the complete SDK message, not just getText(). The installed SDK's runtime raw content
 * contains ordered text, tool requests (including arguments), tool results, and file metadata.
 * The structural fallback keeps older adapters and lightweight test doubles usable; it is explicit
 * about file content being unavailable rather than inventing bytes.
 */
export function messageSnapshot(message: MessageSnapshotPort): MessageSnapshot {
  let raw: unknown;
  try {
    raw = message.getRaw?.();
  } catch {
    raw = undefined;
  }
  if (isObject(raw) && typeof raw.role === "string" && Array.isArray(raw.content)) {
    return { role: raw.role, content: canonicalize(raw.content) };
  }

  const parts: unknown[] = [];
  const text = message.getText();
  if (text !== "") parts.push({ type: "text", text });
  for (const request of message.getToolCallRequests?.() ?? []) {
    parts.push({ type: "toolCallRequest", toolCallRequest: request });
  }
  for (const result of message.getToolCallResults?.() ?? []) {
    parts.push({ type: "toolCallResult", toolCallResult: result });
  }
  if (message.hasFiles?.() === true) {
    parts.push({ type: "file", file: { identifier: "unavailable", content: "requires-sdk-client" } });
  }
  return { role: message.getRole(), content: canonicalize(parts) };
}

/** One conversation message. Structural mirror of the fields the handler reads. */
export interface ChatMessagePort {
  role: string;
  content: string;
}

/** A streamed prediction fragment. Mirrors the SDK's LLMPredictionFragment (subset). */
export interface PredictionFragmentPort {
  content: string;
  tokensCount: number;
  containsDrafted: boolean;
  /** True for SDK-internal separator fragments; the stats tracker excludes them. */
  isStructural?: boolean;
  reasoningType: "none" | "reasoning" | "reasoningStartTag" | "reasoningEndTag";
}

/** Where a tool call's result went, for the status card the UI renders. */
export type ToolStatusStatePort =
  | { type: "callingTool" }
  | { type: "toolCallSucceeded"; timeMs: number }
  | { type: "toolCallFailed"; error: string };

/** The lifecycle states the status step accepts (SDK: StatusStepStatus). */
export type StatusStatePort = "waiting" | "loading" | "done" | "error" | "canceled";

export interface StatusStepStatePort {
  status: StatusStatePort;
  text: string;
}

/** Visual style for a content block. Mirrors the SDK's ContentBlockStyle variants used here. */
export type ContentBlockStylePort =
  | { type: "default" }
  | { type: "customLabel"; label: string; color?: string }
  | { type: "thinking"; ended?: boolean };

/** Options for createContentBlock (SDK: CreateContentBlockOpts). */
export interface CreateContentBlockOptsPort {
  roleOverride?: "user" | "assistant" | "system" | "tool";
  includeInContext?: boolean;
  style?: ContentBlockStylePort;
  prefix?: string;
  suffix?: string;
}

// ---------------------------------------------------------------------------
// Controller surfaces
// ---------------------------------------------------------------------------

/**
 * Options accepted by the prediction loop's act() call. The SDK splits these across
 * LLMActionOpts & LLMGeneratorActOpts; the handler needs one object that satisfies both,
 * so the port states the union once. Callback signatures match the SDK's exactly — the
 * SDK object the host builds is assignable to this shape.
 */
export interface ActOptsPort {
  signal?: AbortSignal;
  onFirstToken?: (roundIndex: number) => void;
  onRoundStart?: (roundIndex: number) => void;
  onRoundEnd?: (roundIndex: number) => void;
  onPredictionFragment?: (fragment: PredictionFragmentPort) => void;
  onMessage?: (message: ChatMessage) => void;
}

/** A live status step in the LM Studio UI (SDK: PredictionProcessStatusController). */
export interface StatusControllerPort {
  setText(text: string): void;
  setState(state: StatusStepStatePort): void;
  remove(): void;
}

/** A live tool-status card (SDK: PredictionProcessToolStatusController). */
export interface ToolStatusControllerPort {
  setCustomStatusText(status: string): void;
  addWarning(warning: string): void;
  setStatus(status: ToolStatusStatePort): void;
  appendArgumentFragment(content: string): void;
}

/** A live content block in the reply (SDK: PredictionProcessContentBlockController). */
export interface ContentBlockControllerPort {
  appendText(text: string): void;
  appendToolRequest(opts: {
    callId?: number;
    toolCallRequestId?: string;
    name?: string;
    parameters?: unknown;
    pluginIdentifier?: string;
  }): void;
  appendToolResult(opts: {
    callId?: number;
    toolCallRequestId?: string;
    content?: string;
  }): void;
  replaceText(text: string): void;
  setStyle(style: ContentBlockStylePort): void;
  // Deliberately no pipeFrom(): the handler routes fragments itself in runPrediction. Piping
  // appends every fragment's content as plain text and ignores reasoningType, which is exactly
  // the leak the routing exists to prevent.
}

/**
 * One tool offered by the tool-use session (SDK: RemoteTool). Deliberately NO index signature:
 * TS only allows an index-signature-free type to stand in for a keyed one in one direction, and
 * the SDK's RemoteTool must remain assignable to this port (the host hands us real sessions).
 */
export interface ToolPort {
  name?: string;
  /**
   * The description the session advertises for this tool — present on every real remote tool
   * (SDK: RemoteTool inherits ToolBase#description). Declared so schema-aware accounting can
   * reconstruct what the engine will render into a prompt without naming an SDK type here.
   */
  description?: string;
  /**
   * The parameter JSON Schema exactly as the host serves it (SDK: RemoteTool#parametersJsonSchema) —
   * the same document that gets templated into the request further downstream. Unknown-by-shape on
   * purpose: the port forwards whatever schema arrives; filtering or re-typing it here would make our
   * measured figure drift from what is actually sent.
   */
  parametersJsonSchema?: unknown;
  /**
   * Present on every real tool (SDK RemoteTool/FunctionTool). Declared here so the
   * structural shape satisfies capTools' constraint `T extends { implementation: ... }`
   * without the handler or toolCap ever naming an SDK type.
   */
  implementation: (...args: never[]) => unknown;
}

/** The tool-use session itself; disposable so the handler can always release it. */
export interface ToolSessionPort {
  tools: ToolPort[];
  [Symbol.dispose](): void;
}

/**
 * Read-only view of the plugin config (SDK: KVConfig). The handler reads eight keys; the
 * port keeps them untyped-by-name on purpose — config.ts owns the key list and defaults.
 *
 * `get` is deliberately loose: the SDK's KVConfig.get is generic over the value type and
 * infers from the key, which a name-indexed port cannot reproduce. Callers annotate the
 * expected type at the call site (config.get<number>("chunkTokens")) — same discipline the
 * handler already uses for every other config read.
 */
export interface ConfigReaderPort {
  get<T = unknown>(key: string): T;
}

/**
 * The prediction loop handler controller (SDK: PredictionLoopHandlerController). This is the
 * whole SDK surface the handler touches — eight members, all structural.
 */
export interface LoopHandlerControllerPort {
  readonly abortSignal: AbortSignal;
  pullHistory(): Promise<ChatPort>;
  tokenSource(): Promise<ChatTokenSource>;
  startToolUseSession(): Promise<ToolSessionPort>;
  debug(...messages: unknown[]): void;
  createStatus(initialState: StatusStepStatePort): StatusControllerPort;
  createToolStatus(callId: number, initialStatus: ToolStatusStatePort): ToolStatusControllerPort;
  createContentBlock(opts?: CreateContentBlockOptsPort): ContentBlockControllerPort;
  /**
   * The SDK's getPluginConfig takes a specifier and returns a configured KVConfig; the
   * handler passes configSchematics and reads plain keys. The port keeps the argument
   * optional-but-presentable so the real controller stays assignable (a method with fewer
   * parameters is assignable where one with more is expected).
   */
  getPluginConfig(specifier?: unknown): ConfigReaderPort;
  /**
   * Global-scope twin of getPluginConfig (SDK: BaseController#getGlobalPluginConfig, inherited by
   * ProcessingController → PredictionLoopHandlerController). Since the 11.12 scope switch the handler
   * reads ALL keys through this getter — settings are registered app-wide via
   * context.withGlobalConfigSchematics, so one value serves every chat and survives restarts.
   */
  getGlobalPluginConfig(specifier?: unknown): ConfigReaderPort;
}

/**
 * The token source the host provides: a real LLM handle or a generator plugin's handle.
 * Typed here as the union the SDK's tokenSource() resolves to, so the handler can pass it
 * onward to the compaction engine unchanged.
 */
export type ChatTokenSource = LLM | LLMGeneratorHandle;