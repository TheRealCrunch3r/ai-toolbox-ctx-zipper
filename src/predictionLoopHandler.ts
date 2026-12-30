// Phase 4: the handler's entire SDK surface goes through ./sdkPort — this file names no SDK
// type directly. The host's real controller objects satisfy the port interfaces structurally.
import type { Chat } from "@lmstudio/sdk"; // engine-contract type: compaction.ts owns this signature
import {
  type ActOptsPort,
  type ContentBlockControllerPort,
  type LoopHandlerControllerPort,
  type PredictionFragmentPort,
  type ToolPort,
  type ToolSessionPort,
  type ToolStatusControllerPort,
} from "./sdkPort";
import { fullMessageText } from "./sdkPort";
import { archive, loadRecord, saveRecord, stateDir } from "./archive";
import { appendMessages, MAX_STORE_BYTES, storePath } from "./archiveStore";
import { collectAttachmentSheets } from "./attachmentSheets";
import { createCache, createMemoryCache } from "./cache";
import { resolveConversationKey } from "./conversationIdentity";
import { buildCompactReport, detectCommand, type CompactionOutcome, type SlashCommand } from "./commands";
import { ingestPins, renderPinnedSection } from "./pins";
import { buildZipperRecallTool } from "./recall";
import { relayProcessingScope, writeMeasurementRelay } from "./measurementRelay";
import { buildContextUsageTool, buildUsageReport } from "./usage";
import { logCompactionOutcome, modelLabel } from "./compactionLog";
import { extractOffloadHashes, recordTelemetry } from "./telemetry";
import { injectRelevantOffloads, offloadLargeToolResults } from "./toolOffload";
import { cachedCount } from "./tokenAccounting";
import { diag, diagWarn } from "./diag";
import { runPredictExclusive, runPredictExclusiveStream } from "./predictLock";
import {
  buildChat,
  cleanPersistedSummary,
  consolidateState,
  countLeadingSystemMessages,
  findSplitIndex,
  folderName,
  getConsecutiveSchemaBlindFailures,
  isBoostFutilityMemoized,
  isFutileUnderBoost,
  isLLM,
  isMeasurementAvailable,
  markBoostFutility,
  measure,
  fingerprint,
  memoryNote,
  MIN_SUMMARY_RESERVE,
  pruneForSummary,
  renderTranscriptForAccounting,
  shouldWarnSchemaBlind,
  summarize,
  type Measurement,
  type SummarizeResult,
  type TokenSource,
} from "./compaction";
import { configBoolean, configNumber, configSchematics, configString } from "./config";
import { buildToolDefinitions, type FunctionSchemaPort } from "./schemaAccounting";
import { capTools } from "./toolCap";
import { claimAnnouncement, getUpdateStatus, LOCAL_VERSION } from "./updateChecker";

/**
 * Arc B (29.12 audit): in-flight guard for the compaction pipeline. When a pass fails, the
 * window still sits above the trigger, so the NEXT turn re-fires the whole pipeline —
 * minutes of doomed model calls per message, no progress. One pass runs per engine handle at
 * a time; after a FAILURE the handle is quarantined for COOLDOWN_MS so the user's message
 * still goes through (the degraded path above) while the window cools down. Success, skips,
 * and forced (#compact/#compress) passes are never quarantined: the user explicitly asked,
 * and a succeeded pass moves the window under the trigger anyway.
 */
const COMPACTION_FAILURE_COOLDOWN_MS = 60_000;
const compactionInFlight = new WeakMap<object, Promise<void>>();
const compactionFailedAt = new WeakMap<object, number>();

/** True while a compaction pass is running for this engine handle, or one failed within the
 *  cooldown window. Only consulted for automatic passes; forced passes bypass it. */
export function isCompactionQuarantined(source: object): boolean {
  if (compactionInFlight.has(source)) return true;
  const failedAt = compactionFailedAt.get(source);
  if (failedAt === undefined) return false;
  if (Date.now() - failedAt >= COMPACTION_FAILURE_COOLDOWN_MS) {
    compactionFailedAt.delete(source);
    return false;
  }
  return true;
}

/** Marks a failure for the cooldown window and records the live pass promise so concurrent
 *  turns for the same handle do not stack a second pipeline behind it. */
export function markCompactionQuarantine(
  source: object,
  pass: Promise<void> | undefined,
): void {
  compactionFailedAt.set(source, Date.now());
  if (pass !== undefined) compactionInFlight.set(source, pass);
}

/** Clears the quarantine bookkeeping for this handle: called when a pass SUCCEEDS (the
 *  window moved under the trigger) and when a forced pass starts (explicit user intent). */
export function clearCompactionQuarantine(source: object): void {
  compactionFailedAt.delete(source);
  compactionInFlight.delete(source);
}

// Phase 4: these came from deriving the SDK's unexported controller types; the ports in
// ./sdkPort name them directly, so no Awaited<ReturnType<...>> gymnastics are needed.
type ToolUseSession = ToolSessionPort;
type SessionTool = ToolPort;

// Hysteresis floor (item 4): new material below this many tokens between baseIndex and the cut is not
// worth a summarization round — at ~45 tok/s write speed a model call costs real seconds, and a delta
// this small adds nothing a reader could notice. The empty-delta guard above still covers the zero case;
// this floor covers the "barely anything new" cases that would otherwise re-trigger every few turns.
const DELTA_TOKEN_FLOOR = 512;

// P4 mitigation (owner decision b, 13.12): true mid-turn compaction is architecturally blocked on the SDK's
// act() surface — it owns the multi-round transcript internally and exposes observation-only hooks, so a round
// cannot be rewritten inside one reply without owning the loop. What IS possible here: making marathon turns
// observable. Past this round count in a single reply, window growth is compacted only at the next message
// boundary — one diag per reply keeps an overflow within such a turn diagnosable from logs instead of mystery.
const MARATHON_ROUND_WARN_AT = 10;

// Braille dial frames for the compaction announcement (banner catalog option #5): rotated on a
// timer while summarize() works, so the block reads as "still working" without any scripted
// sequence. Ambient motion only — the final resting line is unchanged by this feature.
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧"];

// Last emitted ToolUseSession signature (module-level, per plugin instance): the diag line only
// fires when opened-flag or tool set actually changes between rounds — stable sessions stay silent.
let lastSessionSignature = "";

export async function handlePredictionLoop(ctl: LoopHandlerControllerPort) {
  const signal = ctl.abortSignal;
  // Per-reply correlation tag (20.12 review): the host's task id — the "Request (fT1Y1t)" the SDK's
  // own log line carries — lives on the control-plane message and never reaches the handler
  // controller, so the plugin mints its own short tag instead: one line at start (right under the
  // SDK's request line) and the same tag on the fragment histogram at the end. Interleaved replies
  // then stay tieable from the log without proximity guessing.
  const replyTag = makeReplyTag();
  console.log(`[CtxZipper][diag] reply (${replyTag}): prediction loop started`);
  const history = await ctl.pullHistory();
  if (signal.aborted) throw toAbortError(signal);

  // Compaction is the slow part of this handler — several model calls, minutes on a large vault.
  // It must finish before act() and any round exist, because those are live connections: anything
  // that aborts while they are open dies mid-round as "Generation failed" in LM Studio's log with no
  // chance to recover. The tool session opens FIRST now (a cheap host call — it starts no rounds), so
  // the offered tools' schema payload can ride into every measurement: accurate-count arc part 2 made
  // measure() count what the real request carries, not just the conversation history. The checks below
  // keep abort-safety that way if anyone ever reorders this function again.
  const source = await ctl.tokenSource();

  let session: ToolUseSession | undefined;
  let tools: Array<SessionTool> = [];
  let sessionOpened = false;
  // An abort before anything else is over: opening a tool session or a model round on an
  // already-cancelled task would only burn work the host has stopped wanting.
  if (signal.aborted) throw toAbortError(signal);

  // Outer cleanup owns the session from acquisition through preparation and prediction. The
  // preparation path is fallible too; without this outer try/finally it can leak a live session.
  try {
  try {
    session = await ctl.startToolUseSession();
    tools = session.tools;
    sessionOpened = true;
  } catch (error) {
    // The tool session API is still experimental. Degrading to a text-only reply is survivable;
    // doing it silently is not, because tools vanishing would look like the model getting dumber.
    ctl.debug("Tool use session unavailable:", error);
    console.log("[CtxZipper][diag] ToolUseSession UNAVAILABLE:", error instanceof Error ? (error.stack || String(error)) : String(error));
    ctl.createStatus({
      status: "error",
      text: "Tools are unavailable for this reply (the tool session was refused).",
    });
  }

  // The diag below reports what is ACTUALLY offered, so the offer rule is resolved here: zipper_recall
  // rides only when the session has tools at all (gate further down) — a refused or zero-tool session
  // stays genuinely tool-less, which boundary contracts #2/#3 promise and flag loudly.
  const globalConfig = ctl.getGlobalPluginConfig(configSchematics);
  // Update check (ported from ai_toolbox's updateChecker, adapted 22.12): fire-and-forget — at most
  // one hub fetch per machine per day (24h TTL inside getUpdateStatus, stamped on every attempt),
  // and exactly ONE status line per published version per install (dual latch: state file + process).
  // Nothing here may throw into the prediction loop; announceUpdateOnce swallows everything.
  void announceUpdateOnce(ctl, configString(globalConfig.get<unknown>("vaultPath")).trim());
  const recallAttached = tools.length > 0;

  ctl.debug(`Tool use session: opened=${sessionOpened}, tools=${tools.length}`);
  // Log the diag line only on state transitions, not every round boundary — a stable tool set
  // would otherwise re-emit ~40 identical lines per day into the very window we compress.
  const sessionSig = `${sessionOpened}:${recallAttached}:${tools.map(t => ((t && t.name) || "?")).join(",")}`;
  if (sessionSig !== lastSessionSignature) {
    lastSessionSignature = sessionSig;
    console.log("[CtxZipper][diag] ToolUseSession opened=" + sessionOpened + " tools=" + tools.length + " offered=" + (recallAttached ? tools.length + 1 : 0) + (recallAttached ? " (+zipper_recall)" : "") + (tools.length ? " first=[" + tools.slice(0, 3).map(t => ((t && t.name) || "?")).join(",") + "]" : ""));
  }

  // A session that opens but hands back nothing is the failure that looks like success: the model
  // gets no tools, cannot say so, and narrates tool calls it never made. Only worth flagging when
  // the session itself worked — a refused session already reported above.
  if (sessionOpened && tools.length === 0) {
    ctl.createStatus({
      status: "error",
      text:
        "No tools were offered for this reply, so the model has none — anything it says about " +
        "calling one is invented. Check that your tool plugins are enabled for this chat.",
    });
  }

  // Build the FINAL offer before any measurement. get_context_usage needs prepared.ctx, which is
  // produced by prepareChat below, so its implementation reads a live measurement view instead of
  // capturing an undefined/stale snapshot. The tool schemas themselves are already final here.
  let contextForUsage: Measurement | undefined;
  const usageContext: Measurement = {
    get used() { return contextForUsage?.used ?? 0; },
    get limit() { return contextForUsage?.limit ?? 0; },
    get schema() { return contextForUsage?.schema; },
    get available() { return contextForUsage?.available; },
  };
  const vaultPathForTools = configString(globalConfig.get<unknown>("vaultPath")).trim();
  // Keep the existing gate: a refused/zero-tool session must remain genuinely tool-less.
  const offeredTools = recallAttached
    ? [...tools, buildZipperRecallTool(vaultPathForTools), buildContextUsageTool(vaultPathForTools, usageContext)]
    : tools;
  // Measure exactly the offer that will reach the SDK, including zipper_recall and get_context_usage.
  const toolDefinitions = buildToolDefinitions(offeredTools);

  // Commands (#compact #compress #usage): answered LOCALLY — the report block is the answer,
  // no model call, no measurement relay, no stats footer. Detection runs here, after the session is
  // open, so command-mode prep still measures schema-aware (the session already exists — no extra
  // cost); only the most recent USER message can carry a command, so prose never fires it.
  const command = detectCommand(history.getMessagesArray());
  if (command === undefined) {
    // Diagnostic: leave evidence in the log for command-like first words that did NOT match —
    // a typo, an unknown prefix, or a surface mangling the message all show up here instead of silence.
    const probe = history.getMessagesArray();
    for (let i = probe.length - 1; i >= 0; i -= 1) {
      const probeMessage = probe[i];
      if (probeMessage.getRole() !== "user") continue;
      const firstWord = probeMessage.getText().trim().split(/\s+/)[0] ?? "";
      if (firstWord.startsWith("#")) {
        console.log("[CtxZipper][diag][INFO] command-like first word not recognized: " + firstWord);
      }
      break;
    }
  }

  // What actually goes to the window this round, decided and measured HERE (after the session is open)
  // so every measurement below can include the real schema payload where definitions exist.
  const prepared = await prepareChat(ctl, source, history, toolDefinitions, modeForCommand(command));
  contextForUsage = prepared.ctx;
  if (command !== undefined) {
    await emitCommandReply(ctl, command, prepared, replyTag);
    return;
  }

  // Measurement-relay bridge (13.12 owner GO): publish this round's existing measurement so companion
  // plugin ai_toolbox can consume EXACT counts instead of char-density estimates. No new measurement is
  // paid for. The scope is the processing context when available, otherwise the history at the start of
  // THIS turn; a failed write or mismatched scope degrades ai_toolbox to its estimation routine.
  if (prepared.ctx !== undefined) {
    try {
      const relayScope = relayProcessingScope(ctl) ?? fingerprint(history.getMessagesArray());
      // Publish before the first tool round: ai_toolbox reads this file synchronously when it builds
      // the first ctx_footer. A fire-and-forget write could let that footer race the atomic rename.
      await writeMeasurementRelay(prepared.ctx, relayScope);
    } catch (error) {
      // Scoping is best-effort too: a malformed history must not abort the prediction loop.
      console.warn(`[CtxZipper][diag] measurement-relay scope failed:`, error);
    }
  }

  const maxToolResultTokens = configNumber(globalConfig.get<unknown>("maxToolResultTokens"), 4000, 500, 32000, true);
  const reservePercent = configNumber(globalConfig.get<unknown>("toolReservePercent"), 25, 5, 50, true);
  const budget = await toolBudget(source, prepared.chat, toolDefinitions, prepared.ctx, reservePercent);

  // The final offer was built above so measurement, budgeting, and act() use the same tools.

  // P4 mitigation: round counter shared with runPrediction's onRoundStart — the catch below reads it to
  // tie an overflow status back to how marathon-shaped this reply actually was. Plain object, one owner.
  const loopTracker = { rounds: 0 };

  // And once more right before the live window opens: aborting is cheap here, mid-round it costs a
  // logged "Generation failed".
  if (signal.aborted) throw toAbortError(signal);

  try {
    await runPrediction(
      ctl,
      source,
      prepared.chat,
      // The host signal is threaded into the wrappers: when the user aborts, a hung tool call is
      // abandoned (allowance refunded) instead of stalling the reply until the MCP server wakes up.
      capTools(offeredTools, { maxPerResult: maxToolResultTokens, budget, signal: ctl.abortSignal }),
      replyTag,
      prepared.ctx,
      loopTracker,
    );
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    const message = error instanceof Error ? error.message : String(error);

    // Cancellation is not a failure. The SDK wrapper logs "Generation failed" for every rejection
    // whose name is not exactly "AbortError", so an abort that surfaces as the SDK's plain
    // Error("Operation aborted") would be reported as a crash. Normalizing it keeps the log clean
    // and lets LM Studio mark the reply as stopped instead of errored.
    if (signal.aborted) throw toAbortError(signal);
    // An attempt-local abort is still a cancellation, not a transient retry candidate. Normalize the
    // SDK's plain "Operation aborted" shape so the host sees an AbortError rather than a crash.
    if (name === "AbortError" || message === "Operation aborted") {
      if (error instanceof Error && name === "AbortError") throw error;
      const abortError = new Error(message || "The prediction was aborted.");
      abortError.name = "AbortError";
      throw abortError;
    }

    // A malformed tool call is not a plugin failure — it is the model, usually one running out of
    // room to finish the call and truncating it mid-JSON. LM Studio's own loop absorbs this and lets
    // the model try again; if it propagates here, it kills a reply that was otherwise fine. Report it
    // and swallow it. The wider reserve below makes the underlying truncation rarer.
    //
    // One trap: when the connection dies mid-round while a tool call is being generated, the SDK
    // wraps the transport error in this very class ("Generation failed: <ws error>"), so a dead
    // socket can masquerade as a sloppy model. The prefix is what tells them apart — and it should
    // only be reachable after runPrediction's one retry has already been spent, which means the
    // connection is still not coming back on its own.
    if (/Generation failed:/.test(message)) {
      ctl.createStatus({
        status: "error",
        text:
          "The model connection dropped mid-reply while a tool call was being generated — this reply " +
          "was stopped. Send the message again; LM Studio reconnects between sends.",
      });
      return;
    }

    // A terminated predict fetch has no "Generation failed:" prefix to catch it on: the SDK
    // surfaces undici's Fetch.terminate as a bare Error("terminated") (observed live 20.12
    // 09:30, name=Error, emitted=true — the engine had already died with a CUDA fault, so
    // runPrediction correctly refused to retry over visible output). Without this branch it
    // fell through to `throw error` and the host showed the raw stack trace as
    // "Failed to send message". The abort guard above already owns user stops, so reaching
    // here means the transport died underneath us, not that the user cancelled.
    if (isTerminatedError(error)) {
      ctl.debug("Predict fetch terminated mid-reply:", message);
      console.log("[CtxZipper][diag] Terminated: " + String(message).slice(0, 300));
      ctl.createStatus({
        status: "error",
        text:
          "The model connection terminated mid-reply — the engine stopped the generation " +
          "(for example a GPU/engine fault on LM Studio's side, not a context overflow). " +
          "The partial reply above is kept; send the message again to continue.",
      });
      return;
    }

    if (name === "ToolCallRequestError" || /ToolCallRequest/.test(message)) {
      ctl.debug("Malformed tool call from the model:", message);
      console.log("[CtxZipper][diag] MalformedToolCall: " + String(message).slice(0, 300));
      ctl.createStatus({
        status: "error",
        text:
          "The model produced a malformed tool call — often a sign it ran out of room to finish it. " +
          "This reply was stopped; send another message to continue.",
      });
      return;
    }

    // The SDK parses streamed tool-call arguments as JSON; when the model is cut off mid-call
    // (output limit reached, or the stream severed underneath the parser) this surfaces as a
    // SyntaxError — "Unterminated string in JSON at position N" (live 23.12 10:34, frags=28131) —
    // or, after a re-wrap, as a plain Error carrying only the parser message and rawContent
    // (live 26.12 01:22:45). isJsonParseError covers both shapes plus a cause chain; see it.
    // Same family as the malformed-call case:
    // the model ran out of room, not a plugin or transport failure. Phrase it and swallow —
    // falling through to `throw error` would hand the raw stack trace to the host as "Failed to
    // send message" for what is a routine truncation.
    if (isJsonParseError(error)) {
      ctl.debug("Tool-call JSON truncated mid-stream:", message);
      console.log("[CtxZipper][diag] TruncatedToolCallJSON: " + String(message).slice(0, 300));
      ctl.createStatus({
        status: "error",
        text:
          "The model's tool call was cut off mid-JSON — usually a sign it ran out of room to " +
          "finish the call. This reply was stopped; send another message to continue.",
      });
      return;
    }

    // Single source of truth: isOverflowError below owns every overflow phrasing, so this branch and
    // runPrediction's retry gate can never drift apart again (the 13.12 bug was exactly such a drift).
    if (isOverflowError(error)) {
      ctl.createStatus({
        status: "error",
        text:
          "The context overflowed during this reply. Tool results accumulate while the model works, " +
          "after compaction has already run — so several large ones in a single turn can still " +
          `fill the window. Lower "Maximum size of a tool result" (currently ${maxToolResultTokens} ` +
          "tokens) or ask for less at a time." +
          // P4 mitigation: when the doomed reply had already run rounds, say how many — the diagnostic link
          // between marathon shape and overflow that logs alone would otherwise require cross-referencing.
          (loopTracker.rounds > 0 ? ` This reply had already run ${loopTracker.rounds} round(s).` : ""),
      });
      return;
    }

    // Live regression (28.12 12:38): the peg-native grammar rejected the model's tool-call output and the host cancelled predicting on the channel (EngineProtocolStreamError, 500 "does not match the expected peg-native format"). Placed after the overflow check: overflows arrive in the same engine-protocol envelope. Phrase and swallow — partial output stays on screen.
    if (isPegNativeError(error)) {
      ctl.debug("Peg-native predict-stream failure:", message);
      console.log("[CtxZipper][diag] PegNativeError: " + String(message).slice(0, 300));
      ctl.createStatus({ status: "error", text: "The model produced output the engine could not parse as a tool call — often a sign it ran out of room to finish it. This reply was stopped; send another message to continue." });
      return;
    }

    // Anything else is unexpected: surface it rather than swallow it.
    throw error;
  }
  } finally {
    // Disposal is cleanup only: if this experimental surface throws, the throw would REPLACE a
    // successful reply with a crash. Log it and move on.
    try {
      session?.[Symbol.dispose]();
    } catch (disposeError) {
      console.log("[CtxZipper][diag] session dispose failed:", disposeError instanceof Error ? disposeError.message : String(disposeError));
    }
  }
}

/**
 * How many tokens of tool output this reply can afford: whatever the window has left once the prompt
 * is in it, minus room for the model's own answer and agentic tool output.
 *
 * The final offered schemas ride in `measure()` through `toolDefinitions`. The reserve below remains
 * a deliberate, generous allowance for the model's reply and agentic tool output; overestimating
 * costs a little verbatim tool output, underestimating costs the reply.
 */
// Floor for the tool budget reserve: even a tiny window needs room for an entire agentic reply
// (many rounds of thinking plus tool calls), so the percentage alone can never drop it below this.
const RESERVE_FLOOR_TOKENS = 8000;

/** Tool budget for sources whose window cannot be measured (non-LLM handles, degraded measurement). */
// Fallback budget for degraded paths (non-LLM source, or measurement unavailable). 4000 equaled
// the per-result ceiling, so ONE oversized tool result exhausted the whole reply budget and every
// later call in the reply was replaced with the spent-budget marker (the 30.12 result-drop bug).
// 12,000 leaves room for three full-size results before the marker kicks in. Trade-off: on a
// genuinely small window this can overshoot — acceptable because the degraded path only runs when
// the window is UNKNOWN, and the alternative (4000) made multi-call agentic replies useless.
const UNMEASURED_TOOL_BUDGET_TOKENS = 12_000;

/**
 * The model-aware part is deliberate and modest: the reserve scales with the model's OWN window (limit)
 * and its share is user-configurable via `toolReservePercent`, because models differ measurably in how
 * much context they burn per round — a hard-coded quarter is one guess for all of them. A static
 * per-model table was rejected as speculative: no runtime evidence here says WHICH models truncate, and
 * the rolling compaction log (compactionLog.ts) now records model + window figures on every fire so the
 * knob can be calibrated from real outcomes later instead of from a hunch. Overestimating the reserve
 * only costs some verbatim tool output; underestimating it costs the reply (ToolCallRequestError).
 */
async function toolBudget(
  source: TokenSource,
  chat: Chat,
  toolDefinitions: readonly FunctionSchemaPort[],
  pre?: Measurement,
  reservePercent = 25,
): Promise<number> {
  if (!isLLM(source)) {
    // DEGRADED path: no measurement exists, so this fallback is the reply's only ceiling. Name it
    // in the log — an unattributable fallback budget is what made the 30.12 result drops
    // impossible to trace after the fact.
    console.log(
      `[CtxZipper][diag] toolBudget: DEGRADED source=non-LLM budget=${UNMEASURED_TOOL_BUDGET_TOKENS}`,
    );
    return UNMEASURED_TOOL_BUDGET_TOKENS;
  }
  // The reserve has to cover the model's whole reply, and an agentic reply is many rounds of thinking
  // plus tool calls, not one paragraph. Too thin and the model runs out of room mid-tool-call, truncating
  // it into a ToolCallRequestError.
  // `pre` is the measurement prepareChat already took of this exact chat object (its `before` on
  // the no-compaction paths, its `after` once compaction ran); re-measuring here would be a second
  // full applyPromptTemplate + countTokens pass for identical numbers. Only the degraded path
  // (compaction threw, no ctx travels) pays for a fresh measurement.
  const measured = pre ?? (await measure(source, chat, toolDefinitions));
  // A degraded measurement (including legacy/raw {0,0}) is not "an empty window": limit-used-reserve
  // would be 0 and capTools would replace EVERY tool result over one transient engine wobble.
  // Unmeasurable means "unknown", so fall back to the same default a non-LLM source gets.
  if (!isMeasurementAvailable(measured)) {
    // DEGRADED path: measurement failed (engine wobble, legacy {0,0}, corrupt relay). Same reason
    // as the non-LLM branch above — the fallback must be attributable in the log.
    console.log(
      `[CtxZipper][diag] toolBudget: DEGRADED source=measurement-unavailable budget=${UNMEASURED_TOOL_BUDGET_TOKENS}`,
    );
    return UNMEASURED_TOOL_BUDGET_TOKENS;
  }
  const { used, limit } = measured;
  const share = Math.min(Math.max(reservePercent, 5), 50) / 100;
  const reserve = Math.max(RESERVE_FLOOR_TOKENS, Math.floor(limit * share));
  const budget = Math.max(0, limit - used - reserve);
  // Diagnostic for the 22%-window marker bug (BUGREPORT-toolcap-marker-at-22pct-window): name every
  // component of the budget so the next occurrence is attributable without re-deriving it. Pure
  // logging — no behavior change on any path.
  console.log(
    `[CtxZipper][diag] toolBudget: used=${used}/${limit} reserve=${reserve} budget=${budget}` +
      (measured.schema
        ? ` schema: ${measured.schema.toolCount} tool(s), included=${measured.schema.included}`
        : " schema: not counted"),
  );
  return budget;
}

/**
 * Decides what the model actually sees. The chat displayed to the user is never touched: pullHistory
 * hands back a copy, so shrinking it here shortens the prompt while leaving every message on screen.
 */
/** Human-readable bytes for the status line — P4a observability lines name archive sizes in KiB/MiB. */
function formatKiB(bytes: number): string {
  const kib = Math.max(1, Math.round(bytes / 1024));
  return kib >= 1024 ? `${(kib / 1024).toFixed(1)} MiB` : `${kib} KiB`;
}

/** What actually goes to the window this round — plus its measurement when one is available (a real
 * model handle), because that is what the stats footer reports: the state AFTER compaction decided,
 * not the pre-compaction prompt. */
interface PreparedChat {
  chat: Chat;
  ctx?: Measurement;
  /** Forced-pass result, present ONLY when prepareChat ran in "force" mode — the #compact report is
   *  built from it, never guessed. Reply and usage passes leave it undefined. */
  outcome?: CompactionOutcome;
}

/** How prepareChat treats this round: a normal reply, a read-only #usage report, or a forced
 *  #compact pass that runs the pipeline even below the trigger. */
type PreparedMode = "reply" | "usage" | "force";

/** `toolDefinitions` carries the final offered tools' schema payload (accurate-count part 2) into every
 *  measurement in this pass; undefined/[] counts the bare conversation as before. */
async function prepareChat(
  ctl: LoopHandlerControllerPort,
  source: TokenSource,
  history: Chat,
  toolDefinitions?: readonly FunctionSchemaPort[],
  mode: PreparedMode = "reply",
): Promise<PreparedChat> {
  const config = ctl.getGlobalPluginConfig(configSchematics);
  const triggerPercent = configNumber(config.get<unknown>("triggerPercent"), 0.6, 0.05, 0.95);
  const keepRecentTokens = configNumber(config.get<unknown>("keepRecentTokens"), 6000, 500, 32000, true);
  const vaultPath = configString(config.get<unknown>("vaultPath")).trim();
  const showStatus = configBoolean(config.get<unknown>("showStatus"), true);
  const maxPinChars = configNumber(config.get<unknown>("maxPinChars"), 4000, 500, 16000, true);
  const boostMode = configBoolean(config.get<unknown>("boostMode"), false);
  const archiving = vaultPath !== "";
  // The outcome object exists ONLY for forced passes (#compact #compress): the command report is built
  // from it, never guessed. Reply and usage passes leave it undefined, so no normal round pays for it.
  const forced = (outcome: CompactionOutcome): CompactionOutcome | undefined =>
    mode === "force" ? outcome : undefined;

  if (!isLLM(source)) {
    // A generator plugin carries no tokenizer or context length, so there is nothing to measure —
    // the footer will show its generation numbers only. A forced pass says so plainly instead of
    // pretending compaction happened.
    return { chat: history, outcome: forced({ compacted: false, skipped: "no-tokenizer" }) };
  }

  const messages = history.getMessagesArray();
  const systemCount = countLeadingSystemMessages(messages);
  const identityNamespace = stateDir(vaultPath);
  const key = await resolveConversationKey(identityNamespace, messages);
  const folder = folderName(messages, identityNamespace, key);

  // Announced on every turn, not just after a compaction: the model has to know its memory exists
  // before it has one, or it will never think to read anyone else's. The fingerprint rides along so the
  // note can also point at this conversation's verbatim log (see archiveStore.ts). The key is a
  // persisted random session id when the registry is available, not an opening-only fingerprint.
  const note = archiving ? memoryNote(vaultPath, folder, key) : undefined;
  const saved = await loadRecord(vaultPath, key);

  // Pin channel: harvested EVERY post (Owner decision 12.12), so a nomination is durable the moment
  // it is written — independent of whether compaction fires this turn. ingestPins is best-effort and
  // announces evictions in diag logs; nothing here can throw into the prediction loop.
  const pins = await ingestPins(stateDir(vaultPath), key, messages, maxPinChars);
  const pinnedSection = pins.length > 0 ? renderPinnedSection(pins).join("\n") : undefined;

  // Phase-2 offload runs BEFORE anything measures or decides: a tool dump of tens of thousands of tokens
  // inside the verbatim window is exactly what pushes chats over the trigger, so shedding it first can
  // save an entire compaction round. Two rules keep this honest: (1) every decision downstream — split
  // index, summaries, archive, store — still works off the ORIGINAL `messages`, so nothing durable ever
  // sees a pointer; only the window that reaches the model gets the slimmed `windowMessages` copy.
  // (2) Failure degrades to verbatim messages and is logged, never thrown.
  const offloaded = await offloadLargeToolResults(vaultPath, messages, systemCount);
  if (offloaded.stats.offloaded > 0 || offloaded.stats.degraded) {
    console.log(
      `[CtxZipper][diag] Tool offload: ${offloaded.stats.offloaded} result(s), ~${offloaded.stats.savedBytes} bytes left the window` +
        (offloaded.stats.degraded ? " — DEGRADED, verbatim fallback" : ""),
    );
  }
  const windowMessages = offloaded.messages;

  // Page-in (item 1): offloading was one-way — a pointer could never give its bytes back when the
  // current question is exactly about them. A lexical match against the most recent user turn swaps
  // matching file heads back into their slots under a hard budget, window copy only.
  const rehydrated = await injectRelevantOffloads(vaultPath, windowMessages, systemCount);
  const preparedWindow = rehydrated.messages;

  // Never-refetched telemetry (improvement item 3): hashes seen leaving the window as pointers vs.
  // hashes paged back this post. Pointer-bearing text exists in BOTH arrays — history keeps earlier
  // posts' pointers, offloaded.messages carries today's — and hash dedup makes the merge idempotent.
  // Pure accounting: best-effort inside recordTelemetry, never throws into the loop.
  const leftHashes = [...messages, ...offloaded.messages].flatMap(message => extractOffloadHashes(fullMessageText(message)));
  await recordTelemetry(stateDir(vaultPath), key, leftHashes, rehydrated.stats.refetchedHashes);

  // P5 attachment fact-sheets: every file part in context gets its first-encounter sheet cached
  // hash-addressed beside the archive stores (best-effort inside the module — never throws here). The
  // injection section covers ONLY attachments already below a known compaction cut: while they are still
  // in view their raw content is the record, and duplicating it would tax the window for nothing. With no
  // saved record there is no cut to speak of, so extraction warms the cache silently and injects nothing.
  const sheets = await collectAttachmentSheets(
    vaultPath,
    messages,
    saved !== undefined && saved.splitIndex < messages.length ? saved.splitIndex : undefined,
    key,
  );
  if (sheets.stats.extracted > 0 || sheets.stats.degraded) {
    console.log(
      `[CtxZipper][diag] Fact-sheets: ${sheets.stats.extracted} extracted, ${sheets.stats.cached} cached, ` +
        `${sheets.stats.unextractable} unextractable` +
        (sheets.stats.degraded ? " — DEGRADED, no sheets written" : ""),
    );
  }

  // Reuse the previous compaction while it still fits, with legacy deliberation removed at the
  // injection edge: an identical cleaned prefix is what lets the KV cache survive between messages.
  // Re-summarizing every turn would reprocess the whole prompt.
  let candidate = buildChat(history, preparedWindow, systemCount, {
    memoryNote: note,
    pinnedSection,
    ...(sheets.section !== undefined ? { attachmentSheets: sheets.section } : {}),
    ...(saved !== undefined && saved.splitIndex < messages.length
      ? { splitIndex: saved.splitIndex, summary: cleanPersistedSummary(saved.summary) }
      : {}),
  });

  // Definitions ride into this measurement too: with a toolbelt loaded, the schema payload is part of
  // what the model actually receives, and a trigger evaluated without it fires far too late (the
  // corrected 13.12 diagnosis: ~43k unseen tokens under ai_toolbox's full offer).
  const before = await measure(source, candidate, toolDefinitions);
  // A raw/legacy {0,0}, available:false, or any non-finite figure means UNKNOWN, never an empty
  // context. Fail closed for both automatic and forced passes instead of trusting raw used/limit gates.
  if (!isMeasurementAvailable(before)) {
    const text = "Compaction skipped — measurement unavailable or invalid; sending the original history without compaction.";
    ctl.debug(text, before);
    console.log("[CtxZipper][diag] " + text);
    if (mode === "reply" && showStatus) {
      const warn = ctl.createContentBlock({
        includeInContext: false,
        style: { type: "customLabel", label: "Context", color: "orange" },
      });
      warn.appendText(text);
    }
    return {
      chat: history,
      ctx: undefined,
      outcome: forced({ compacted: false, skipped: "measurement-unavailable" }),
    };
  }
  // Accurate-count part 2: schema-blind streak — the template refused the tool definitions and the
  // figure under-reports what is really sent. Same cadence doctrine as the failure warning above:
  // refusals are per-template facts that persist across turns, so warn every third one, never silent.
  if (shouldWarnSchemaBlind(source)) {
    const warn = showStatus
      ? ctl.createContentBlock({ includeInContext: false, style: { type: "customLabel", label: "Context", color: "orange" } })
      : undefined;
    warn?.appendText(
      "Context measured WITHOUT tool schemas — the chat template refused them, so these figures under-report what is really sent."
    );
    console.log(
      "[CtxZipper][diag] schema-blind measurement x" + getConsecutiveSchemaBlindFailures(source) +
        ": template refuses tool definitions; figures exclude the schema payload until rendering recovers.",
    );
  }

  // #usage reports the window exactly as prep leaves it — this command never compacts, so the trigger
  // gate below is never reached; a real reply would compact first when over the trigger.
  if (mode === "usage") {
    return { chat: candidate, ctx: before };
  }
  // A forced pass (#compact #compress) runs the pipeline even below the trigger: the user's typed
  // command IS the decision to compact now, so the economy gate yields to explicit intent. The
  // empty-delta guard below still holds (that one is a correctness invariant — re-summarizing nothing
  // is the self-merge bug); the delta floor does not, since the user explicitly asked for this pass.
  if (mode !== "force" && isMeasurementAvailable(before) && before.used <= before.limit * triggerPercent) {
    return { chat: candidate, ctx: before };
  }

  // Boost mode futility guard: when the fixed (un-compressible) portion plus a minimum summary
  // reserve already meets the context limit, this compaction pass cannot produce a usable summary -
  // skip it loudly instead of burning a model call. Pressure-triggered passes only: forced passes
  // (#compact #compress), overflow recovery and a breached window (used >= limit) are never blocked. The WeakMap memo
  // remembers a futile window per engine handle, so an unchanged window on a later turn skips
  // without re-deriving anything. Inert unless boostMode is on - with it off this code never runs.
  if (boostMode && mode !== "force" && isMeasurementAvailable(before) && before.used < before.limit) { // breach: run as recovery, never skip
    if (isBoostFutilityMemoized(source, before) || isFutileUnderBoost(before, MIN_SUMMARY_RESERVE)) {
      markBoostFutility(source, before);
      ctl.debug(
        `Compaction skipped: boost futility guard - fixed portion ${before.used}/${before.limit} leaves ` +
          `less than ${MIN_SUMMARY_RESERVE} tokens of room for a summary.`,
      );
      diagWarn(
        "[CtxZipper][diag][WARN] Compaction SKIPPED (boost futility guard): used=" +
          before.used + "/" + before.limit + " reserve=" + MIN_SUMMARY_RESERVE,
      );
      return { chat: candidate, ctx: before };
    }
  }

  // Arc B in-flight guard: a pass already running (or one that just failed within the
  // cooldown window) for this engine handle means this turn sends the full history instead
  // of stacking another doomed pipeline behind it. Forced passes bypass: explicit user intent.
  if (mode !== "force" && isCompactionQuarantined(source)) {
    ctl.debug(
      "Compaction skipped: a pass is in flight or failed within the cooldown window for this model.",
    );
    diagWarn(
      "[CtxZipper][diag][WARN] Compaction SKIPPED (in-flight/quarantine guard): pass running or recent failure on this handle.",
    );
    return { chat: candidate, ctx: before, outcome: forced({ compacted: false, skipped: "in-flight" }) };
  }

  const splitIndex = await findSplitIndex(messages, systemCount, keepRecentTokens, message =>
    cachedCount(source, renderTranscriptForAccounting([message])),
  );
  if (splitIndex < 0) {
    // Nothing can be cut without orphaning a tool exchange; let the backend deal with it.
    ctl.debug("Compaction skipped: no safe split point found.");
    console.log("[CtxZipper][diag] Compaction SKIPPED: no safe split point (tool-exchange boundary).");
    return { chat: candidate, ctx: before, outcome: forced({ compacted: false, skipped: "no-split", tokensBefore: before.used }) };
  }

  // How much is actually NEW since the last compaction. Zero means everything in this window already
  // lives inside saved.summary, and the gate above still fired because that summary itself counts
  // against the trigger threshold — re-running a pass would summarize nothing, "merge" one state with
  // itself, and print an announcement on top of work that changed no token. That self-perpetuating
  // per-post compaction is exactly the bug this plugin must not have; the honest answer to an empty
  // delta is to send the candidate as-is (its summary carries everything) and stay silent about it.
  const baseIndex = saved !== undefined ? Math.max(systemCount, saved.splitIndex) : systemCount;
  if (messages.slice(baseIndex, splitIndex).length === 0) {
    ctl.debug(
      `Compaction skipped: no new content since the last compaction (base=${baseIndex}, cut=${splitIndex}, ` +
        `used=${before.used}/${before.limit}).`,
    );
    console.log("[CtxZipper][diag] Compaction SKIPPED (empty delta): base=" + baseIndex + " cut=" + splitIndex + " used=" + before.used + "/" + before.limit);
    return { chat: candidate, ctx: before, outcome: forced({ compacted: false, skipped: "empty-delta", tokensBefore: before.used }) };
  }

  // Item 4: hysteresis floor — skip rounds whose new material is too small to justify a model call.
  // Counted in bounded parallel batches (same doctrine as chunkBoundaries in compaction.ts: the engine
  // tolerates concurrent countTokens and every count is memoized) — the sequential await was pure
  // wall-clock cost on a cold cache; the sum is order-independent, so the gate behaves identically.
  const deltaMessages = messages.slice(baseIndex, splitIndex);
  let deltaTokens = 0;
  for (let start = 0; start < deltaMessages.length; start += 8) {
    const batch = deltaMessages.slice(start, start + 8);
    const sizes = await Promise.all(batch.map(message => cachedCount(source, renderTranscriptForAccounting([message]))));
    for (const size of sizes) {
      deltaTokens += size;
    }
  }
  // A forced pass skips this economy floor: the floor exists to avoid spending a model call on trivial
  // deltas during AUTOMATIC rounds, not to refuse an explicit command. The empty-delta guard above
  // still holds — that one protects correctness, not budget.
  if (mode !== "force" && deltaTokens < DELTA_TOKEN_FLOOR) {
    ctl.debug(
      `Compaction skipped: delta too small (${deltaTokens} < ${DELTA_TOKEN_FLOOR} tokens, base=${baseIndex}, cut=${splitIndex}).`,
    );
    console.log("[CtxZipper][diag] Compaction SKIPPED (delta floor): " + deltaTokens + " < " + DELTA_TOKEN_FLOOR + " tokens.");
    return { chat: candidate, ctx: before };
  }

  // A content block rather than a status step: only these carry a colour, and compaction should read
  // as part of the conversation in the app's own blue, the way tool calls do. includeInContext keeps
  // it off the model's plate — it is a note to the user, not to the model.
  const announce = showStatus
    ? ctl.createContentBlock({
        includeInContext: false,
        style: { type: "customLabel", label: "Context", color: "blue" },
      })
    : undefined;
  announce?.appendText("Compacting context…");

  // Braille dial while compaction runs: a timer rotates SPINNER_FRAMES and re-renders the block as
  // "<glyph> <latest progress text>". summarize()'s onProgress keeps feeding the words; every exit
  // path stops the dial via finally below, so no stray tick can overwrite the final line. Gated by
  // showStatus like everything else here — with the toggle off, announce is undefined and this is inert.
  let spinnerFrame = 0;
  let progressText = "Compacting context…";
  // Dedupe: every replaceText is a host re-render of the block, so an unchanged string
  // (onProgress repeating the same progress text) must not re-fire it. The timer still
  // advances the glyph, which changes the string and re-renders as intended.
  let lastRendered: string | undefined;
  const renderAnnounce = () => {
    const next = `${SPINNER_FRAMES[spinnerFrame % SPINNER_FRAMES.length]} ${progressText}`;
    if (next === lastRendered) return;
    lastRendered = next;
    announce?.replaceText(next);
  };
  const spinnerTimer = announce ? setInterval(() => { spinnerFrame += 1; renderAnnounce(); }, 150) : undefined;
  const stopSpinner = () => { if (spinnerTimer !== undefined) clearInterval(spinnerTimer); };

  try {
    // Incremental by design: when a compaction is on record we only summarize what was written
    // since its split point and fold it into the standing summary. Re-deriving state from the whole
    // history every time would re-summarize material that is already consolidated — exactly the
    // "compacted 85k → 5k" announcement on every post this plugin must not produce. The chunk
    // cache makes even genuinely new chunks cheap on repeats, and advancing splitIndex to the
    // current cut keeps the "already summarized" half from ever going stale again.
    // baseIndex was computed before the gate above so the empty-delta check could use it.
    // P3b (S1) staged compaction: drop degenerate turns and already-offloaded tool-result
    // placeholders from the delta BEFORE any model call — pure filtering, zero LLM cost. Gated by
    // config.stagedCompaction so it can be A/B'd; when on, only noise-free material reaches S2,
    // which both shortens the prompt and shrinks what the lossy pass has to carry. The kept
    // original stays untouched for the verbatim archive below (reversibility first); dropped
    // messages are empty or offload pointers whose content already lives in the vault.
    const toCompact = messages.slice(baseIndex, splitIndex);
    let summaryInput = toCompact;
    if (configBoolean(config.get<unknown>("stagedCompaction"), true) && toCompact.length > 0) {
      const pruned = pruneForSummary(toCompact);
      console.log(
        `[CtxZipper][P3b] S1 prune: kept=${pruned.kept.length}/${toCompact.length}, dropped=${pruned.droppedCount}`,
      );
      summaryInput = pruned.kept;
    }

    // P3c per-stage logging. Token figures reuse the measurements already taken around this block
    // (before/after) instead of adding a measure() call — token counting exists only on real LLM
    // handles and one more prompt-template render is exactly the cost S1 promised not to add.
    console.log(
      `[CtxZipper][P3b] stage input: ${summaryInput.length}/${toCompact.length} messages reach S2` +
        (summaryInput.length === 0 ? " (nothing left to summarize after S1)" : ""),
    );

    // P2 (perf arc 20.12): the standing summary is handed to summarize and folded with this pass's
    // partials in ONE merge call — the old call-site fold spent a second generation re-densifying a
    // document that was already dense. When S1 leaves nothing to summarize, the standing summary
    // is cleaned and trimmed: legacy deliberation cannot bypass the fresh-output guards.
    const priorSummary = saved !== undefined ? cleanPersistedSummary(saved.summary).trim() : "";
    let result: SummarizeResult = { summary: priorSummary, chunksTotal: 0, chunksSummarized: 0 };
    if (summaryInput.length > 0) {
      progressText = "Compacting context…";
      renderAnnounce();
      result = await summarize(source, summaryInput, {
        signal: ctl.abortSignal,
        cache: modelLabel(source) === "unknown"
          ? createMemoryCache()
          : createCache(vaultPath, `${key}\0${modelLabel(source)}`),
        chunkTokens: configNumber(config.get<unknown>("chunkTokens"), 16000, 2000, 32000, true),
        priorSummary,
        boostMode,
        onProgress: text => { progressText = text; renderAnnounce(); },
      });
    }

    const mergedSummary = result.summary;
    // P3 consolidation (fold budget): the standing summary rides into every later prompt and only ever grows —
    // past the configured budget one densifying call folds it back down. Below budget an already-clean document is a
    // free pass-through costing one token count; unmeasurable sources skip it. The verbatim archive below still receives
    // the ORIGINAL compacted messages either way — consolidation compresses the summary, never the record.
    const summary = await consolidateState(source, mergedSummary, {
      signal: ctl.abortSignal,
      budgetTokens: configNumber(config.get<unknown>("foldSummaryTokens"), 12000, 4000, 32000, true),
      boostMode,
    });

    // Use the same window and attachment sections as the pre-compaction candidate. windowMessages
    // omitted page-in results and sheets.section omitted attachment facts, so the post-compaction
    // request could silently differ from the request that was measured and approved.
    candidate = buildChat(history, preparedWindow, systemCount, {
      memoryNote: note,
      pinnedSection,
      ...(sheets.section !== undefined ? { attachmentSheets: sheets.section } : {}),
      splitIndex,
      summary,
    });
    // Same schema payload as the `before` figure. Validate the marker as well as the numbers before
    // any durable split claim; an unavailable post-measurement returns the ORIGINAL history.
    const after = await measure(source, candidate, toolDefinitions);
    if (!isMeasurementAvailable(after)) {
      const text = "Compaction skipped — measurement unavailable or invalid; sending the original history without compaction.";
      ctl.debug(text, after);
      console.log("[CtxZipper][diag] " + text);
      announce?.setStyle({ type: "customLabel", label: "Context", color: "red" });
      announce?.replaceText(text);
      return {
        chat: history,
        ctx: undefined,
        outcome: forced({ compacted: false, skipped: "measurement-unavailable" }),
      };
    }
    const reused = result.chunksTotal - result.chunksSummarized;

    // INVARIANT — appendMessages must succeed and remain unpaused before archive(), the state note,
    // or saveRecord() claims the split. The fallback store is used even without a configured vault.
    const stored = await appendMessages(storePath(vaultPath, key), key, toCompact, baseIndex);
    const storePaused = stored.ok && stored.paused === true;
    if (!stored.ok || storePaused) {
      const skipped = storePaused ? "archive-paused" : "archive-failed";
      const text = storePaused
        ? "Compaction skipped — archive is paused at its size cap; sending the original history without compaction."
        : "Compaction skipped — archive append failed; sending the original history without compaction.";
      ctl.debug(text, stored);
      console.log(
        storePaused
          ? `[CtxZipper][diag] Retention: archive paused for ${key} at the ${Math.round(MAX_STORE_BYTES / (1024 * 1024))}-MiB cap`
          : "[CtxZipper][diag] Archive store DEGRADED: " + (stored.reason ?? "unknown"),
      );
      announce?.setStyle({ type: "customLabel", label: "Context", color: "red" });
      announce?.replaceText(text);
      return {
        chat: history,
        ctx: undefined,
        outcome: forced({ compacted: false, skipped, tokensBefore: before.used }),
      };
    }

    // Only after the durable append: preserve the archive-before-state ordering, then advance the
    // record's splitIndex so the next pass resumes from this cut.
    let archivedTo: string | undefined;
    let archivedBytes = 0;
    if (archiving) {
      const written = await archive(vaultPath, folder, summary, toCompact);
      archivedTo = written.stateFile;
      archivedBytes = written.bytesWritten;
    }
    await saveRecord(vaultPath, key, {
      splitIndex,
      summary,
      compactedAt: new Date().toISOString(),
    });

    // Rolling cost accounting - one durable JSONL line per actual fire. Best-effort by contract:
    // a failing disk never costs the user their reply.
    await logCompactionOutcome(vaultPath, {
      at: new Date().toISOString(),
      key,
      model: modelLabel(source),
      contextLimit: after.limit,
      tokensBefore: before.used,
      tokensAfter: after.used,
      triggerPercent,
      messagesToCompact: toCompact.length,
      keptForSummary: summaryInput.length,
      chunksSummarized: result.chunksSummarized,
      chunksTotal: result.chunksTotal,
    });

    // P3c [measured] — the one per-stage line that carries tokens, taken from measurements this
    // pass already paid for. Shows what each stage did end to end: S1 filtering, S2 chunk work,
    // and the window before/after.
    console.log(
      `[CtxZipper][P3b][measured] ${before.used} → ${after.used}/${after.limit} tokens; ` +
        `S1 kept ${summaryInput.length}/${toCompact.length}, ` +
        `S2 chunks ${result.chunksSummarized}/${result.chunksTotal}` +
        (reused > 0 ? ` (${reused} reused)` : ""),
    );

    // Compacting is pointless if the result still does not fit, and saying "compacted" while the
    // prediction is about to die of overflow is worse than pointless. The tail is the only thing
    // that can still be too big — everything before it is now a summary.
    if (isMeasurementAvailable(after) && after.used >= after.limit) {
      announce?.setStyle({ type: "customLabel", label: "Context", color: "red" });
      announce?.replaceText(
        `Compacted to ${after.used} tokens, which still exceeds the ${after.limit} the model ` +
          'holds. The recent messages kept verbatim are too large on their own — lower "Recent ' +
          'context kept verbatim", or ask the tools for less output.',
      );
      clearCompactionQuarantine(source);
    return { chat: candidate, ctx: after, outcome: forced({ compacted: true, stillTooBig: true, tokensBefore: before.used, tokensAfter: after.used }) };
    }

    // P3c announce: when S1 actually removed something, the line says so — "24 messages summarized"
    // hides the cheaper path that got there, and users A/B'ing stagedCompaction need to see it.
    announce?.replaceText(
      `Context compacted: ${before.used} → ${after.used} tokens ` +
        (summaryInput.length === toCompact.length
          ? `(${toCompact.length} messages summarized`
          : `(S1 pruned ${toCompact.length - summaryInput.length}/${toCompact.length}, S2 summarized ${summaryInput.length}`) +
        (reused > 0 ? `, ${reused}/${result.chunksTotal} parts reused from cache` : "") +
        // Boost C honesty: selection mode replaced summarization for some old chunks with verbatim
        // excerpt picks — the status line must say so, and name every batch that fell back.
        (result.selection !== undefined
          ? ` · boost: ${result.selection.kept}/${result.selection.batches} old-chunk batches kept as verbatim excerpts` +
            (result.selection.fellBack > 0 ? `, ${result.selection.fellBack} fell back to summary` : "") +
            ", unselected parts of kept chunks leave the summary (archive intact)"
          : "") +
        ")" +
        // P4a: size first — "how big was what left the window" is the question this line exists for.
        (archivedTo === undefined ? "" : ` · archived ${formatKiB(archivedBytes)} → ${archivedTo}`) +
        // Offload stats belong to the same story this line already tells ("how much left the
        // window before summarizing"), so they join it instead of becoming a second number to find.
        (offloaded.stats.offloaded > 0
          ? ` · offloaded ${offloaded.stats.offloaded} tool result${offloaded.stats.offloaded === 1 ? "" : "s"} (~${Math.round(offloaded.stats.savedBytes / 1024)} KiB)`
          : ""),
    );
    // The post-compaction measurement is what the model actually receives — that is the number the
    // footer should show, not the pre-compaction prompt.
    clearCompactionQuarantine(source);
    return { chat: candidate, ctx: after, outcome: forced({ compacted: true, tokensBefore: before.used, tokensAfter: after.used }) };
  } catch (error) {
    // A failed compaction must not cost the user their message. Sending the full history may
    // overflow, but that is the behaviour they had before this plugin existed.
    // Arc B: quarantine this handle so the next turns do not re-fire a pipeline that just
    // failed against an unchanged window. The user's message still goes through below.
    // Two exclusions: a user cancellation is not a pipeline failure (the next turn is a fresh
    // attempt against a window that did not fail), and forced passes are never quarantined —
    // the entry gate already bypasses quarantine for explicit user intent, and marking here
    // would contradict that documented contract. A summarizer TIMEOUT is still a genuine
    // failure and quarantines as before (its internal controller is separate from this signal).
    if (!ctl.abortSignal.aborted && mode !== "force") {
      markCompactionQuarantine(source, undefined);
    }
    ctl.debug("Compaction failed:", error);
    console.log("[CtxZipper][diag] Compaction FAILED:", error instanceof Error ? (error.stack || String(error)) : String(error));
    announce?.setStyle({ type: "customLabel", label: "Context", color: "red" });
    announce?.replaceText("Could not compact the context — sending the full history instead.");
    // Degraded path: no measurement travels along. Measuring the un-compacted history here would be
    // exactly the expensive call compaction failed to make, so the footer skips its ctx part.
    return { chat: history, outcome: forced({ compacted: false, skipped: "failed" }) };
  } finally {
    // Every exit path (success, still-too-big, failure) lands here: the dial stops for good so no
    // stray tick can overwrite the final line the block already rendered above.
    stopSpinner();
  }
}

/** Maps a detected command to the prep mode prepareChat runs in: forced compaction, read-only
 *  usage report, or the normal reply path. */
function modeForCommand(command: SlashCommand | undefined): PreparedMode {
  return command === "compact" ? "force" : command === "usage" ? "usage" : "reply";
}

/**
 * Answers a slash command locally: one Context-labelled block, includeInContext false (a note to the
 * user, never to the model), and nothing else — no prediction, no measurement relay, no stats footer.
 * Both reports are built from figures this pass already measured or from explicit refusals; neither
 * can invent a number, and neither reaches the model.
 */
async function emitCommandReply(
  ctl: LoopHandlerControllerPort,
  command: SlashCommand,
  prepared: PreparedChat,
  replyTag: string,
): Promise<void> {
  const config = ctl.getGlobalPluginConfig(configSchematics);
  const vaultPath = configString(config.get<unknown>("vaultPath")).trim();
  const block = ctl.createContentBlock({
    includeInContext: false,
    style: { type: "customLabel", label: "Context", color: "blue" },
  });
  if (command === "usage") {
    block.appendText(
      await buildUsageReport(
        vaultPath,
        prepared.ctx,
        "#usage — context usage, measured this round (no model call was made)",
        "measured now — this command applies no compaction; a real reply compacts first when over the trigger",
        "#usage Usage query failed — no fill figure was measured this round; nothing here can be trusted.",
      ),
    );
  } else {
    block.appendText(buildCompactReport(prepared.outcome));
  }
  console.log(`[CtxZipper][diag] reply (${replyTag}): #${command} answered locally — no model call, no stats footer`);
}

async function runPrediction(
  ctl: LoopHandlerControllerPort,
  source: TokenSource,
  chat: Chat,
  tools: Array<SessionTool>,
  replyTag: string,
  ctx?: Measurement,
  loopTracker?: { rounds: number },
): Promise<void> {
  if (tools.length === 0) {
    const gen = createGenStats();
    // Fragment routing mirroring the act() path below: reasoning text goes into a thinking-styled
    // block, delimiter fragments are dropped, everything else into the content block. This used to
    // be block.pipeFrom(), which appends every fragment's content as plain text and ignores
    // reasoningType — tagged deliberation rendered inline, and delimiter separators could leak
    // into the chat. pipeFrom also attached genInfo to the block; the act() path never did, and
    // the stats footer below carries the generation numbers, so dropping it keeps both paths
    // consistent. One loop now serves both token sources — an LLM handle and a generator plugin
    // both stream fragments through respond()'s iterator.
    // Same per-handle predict mutex as compaction's predict calls: the lock
    // must be held for the whole stream, not just the call that opens it.
    const prediction = runPredictExclusiveStream(source, () => source.respond(chat, { signal: ctl.abortSignal }));
    let contentBlock: ContentBlockControllerPort | undefined;
    let reasoningBlock: ContentBlockControllerPort | undefined;
    for await (const fragment of prediction) {
      gen.track(fragment);
      if (fragment.reasoningType === "reasoningStartTag") {
        // Delimiters, not content: their text is LM Studio's internal separator — never visible.
      } else if (fragment.reasoningType === "reasoningEndTag") {
        reasoningBlock?.setStyle({ type: "thinking", ended: true });
      } else if (fragment.reasoningType === "reasoning") {
        reasoningBlock ??= ctl.createContentBlock({ style: { type: "thinking" } });
        reasoningBlock.appendText(fragment.content);
      } else {
        (contentBlock ??= ctl.createContentBlock()).appendText(fragment.content);
      }
    }
    const stats = gen.finish();
    logFragmentTypes(stats, replyTag);
    void emitStatsFooter(ctl, ctx, stats);
    return;
  }

  let content: ContentBlockControllerPort | undefined;
  let reasoning: ContentBlockControllerPort | undefined;
  const contentBlock = () => (content ??= ctl.createContentBlock());
  // Whether act() has already put anything on screen. A retry is only possible while the content
  // blocks are still empty — once text or tool calls are visible, a second run would append a
  // duplicate reply to the same message, which reads as a glitch rather than a recovery.
  let emitted = false;
  let fragCount = 0;
  // Round/message/tool activity also forbids a retry: an empty-looking SDK round may still have
  // mutated tool cards or the SDK's internal message stream even when no text reached the screen.
  let attemptActivity = false;
  let nonTextFragSamples: string[] = [];
  // One tracker across all rounds of this reply: tool executions between rounds show up as gaps
  // larger than the active threshold and are excluded from the speed denominator, so "gen" is the
  // model's streaming throughput for this turn, not an average diluted by waiting on tools.
  const gen = createGenStats();
  // One open status per in-flight tool call, keyed by the numeric callId. LM Studio's own loop
  // persists a tool-status step for every call and the chat UI keys its card state off those steps —
  // a custom loop that never opens them renders requests but no live card (the "tools only show
  // with the plugin off" symptom). Opened on the request, closed when the result lands.
  // Opened at request arrival; the timestamp doubles as the start of the duration reported when the
  // result lands (toolCallSucceeded requires timeMs).
  const toolStatuses = new Map<number, { status: ToolStatusControllerPort; openedAt: number }>();

  // callId must be a number, while a tool call's id is a model-supplied string ("call_a1b2c3").
  // Coercing it with Number() yields NaN and the SDK rejects the whole update, which aborts the
  // tool loop mid-flight. Hand out our own numbers instead, keyed by the string so that a request
  // and its result land on the same id and the UI can pair them.
  const callIds = new Map<string, number>();
  const callIdFor = (id: string | undefined): number => {
    const key = id ?? `anonymous-${callIds.size}`;
    let assigned = callIds.get(key);
    if (assigned === undefined) {
      assigned = callIds.size;
      callIds.set(key, assigned);
    }
    return assigned;
  };

  // Typed against both token-source kinds so the shared callback object stays usable for either one;
  // inline in the act() call it would be contextually typed and this annotation was not needed.
  const actOptions: ActOptsPort = {
    signal: ctl.abortSignal,
    onRoundStart: () => {
      attemptActivity = true;
      console.log("[CtxZipper][diag] act.onRoundStart");
      // P4 mitigation one-shot: past the threshold this reply is marathon-shaped — window growth from here
      // rides to the next message boundary before compaction, so logs must be able to say so exactly once.
      if (loopTracker !== undefined) {
        loopTracker.rounds += 1;
        if (loopTracker.rounds === MARATHON_ROUND_WARN_AT) {
          console.log(
            `[CtxZipper][diag] marathon turn: ${MARATHON_ROUND_WARN_AT} rounds inside one reply — ` +
              "context from here is compacted only at the next message boundary",
          );
        }
      }
      content = undefined;
      reasoning = undefined;
    },
    onPredictionFragment: fragment => {
      fragCount++;
      gen.track(fragment);
      switch (fragment.reasoningType) {
        case "reasoningStartTag":
          // Delimiters, not content: their text is LM Studio's internal separator. Appending them
          // is what leaks LM_STUDIO_INTERNAL_LSEP_… into the chat — the default loop consumes them
          // to open and close a collapsible thinking block instead.
          return;
        case "reasoningEndTag":
          reasoning?.setStyle({ type: "thinking", ended: true });
          return;
        case "reasoning":
          reasoning ??= ctl.createContentBlock({ style: { type: "thinking" } });
          // Reasoning text is visible output too: without marking it, a drop before the first text
          // fragment would look "nothing shown" and the retry would duplicate the thinking block.
          if (fragment.content.length > 0) emitted = true;
          reasoning.appendText(fragment.content);
          return;
        default:
          const rtKey = String(fragment.reasoningType);
          if (!nonTextFragSamples.includes(rtKey)) {
            nonTextFragSamples.push(rtKey);
            console.log("[CtxZipper][diag] fragment type sample:", JSON.stringify({ rt: fragment.reasoningType, contentLen: (fragment.content || "").length }));
          }
          if (fragment.content.length > 0) {
            emitted = true;
          }
          contentBlock().appendText(fragment.content);
      }
    },
    onMessage: message => {
      attemptActivity = true;
      const diagTreqs = message.getToolCallRequests();
      const diagTres = message.getToolCallResults();
      console.log("[CtxZipper][diag] act.onMessage fired role=" + (message.getRole ? String(message.getRole()) : "?") + " toolReqs=" + diagTreqs.length + (diagTreqs.length ? " names=[" + diagTreqs.slice(0, 4).map(r => r.name).join(",") + "]" : "") + " toolResults=" + diagTres.length);
      // Text already arrived through fragments; only the tool traffic still needs rendering.
      for (const request of message.getToolCallRequests()) {
        const callId = callIdFor(request.id);
        contentBlock().appendToolRequest({
          callId,
          toolCallRequestId: request.id,
          name: request.name,
          parameters: request.arguments ?? {},
        });
        // A rendered tool request is visible output: a later drop must not retry into a duplicate card.
        emitted = true;
        // Defensive by design: the prediction-loop surface is still experimental in LM Studio, and
        // a throw inside this callback would kill the whole reply over a missing status step. The
        // card-less behaviour of before is the fallback; an error here must not become a crash.
        try {
          const status = ctl.createToolStatus(callId, { type: "callingTool" });
          toolStatuses.set(callId, { status, openedAt: Date.now() });
        } catch (statusError) {
          console.log("[CtxZipper][diag] createToolStatus unavailable:", statusError instanceof Error ? statusError.message : String(statusError));
          ctl.debug("Tool status step unavailable:", statusError);
        }
      }

      // Results belong to a tool-role block; the SDK refuses to take them on an assistant one.
      const results = message.getToolCallResults();
      if (results.length > 0) {
        const toolBlock = ctl.createContentBlock({ roleOverride: "tool" });
        for (const result of results) {
          const callId = callIdFor(result.toolCallId);
          toolBlock.appendToolResult({
            callId,
            toolCallRequestId: result.toolCallId,
            content: String(result.content),
          });
          // A rendered tool result is visible output too — same retry-duplication rule as above.
          emitted = true;
          // Close the status opened when this request was seen. A result proves the call ran; the
          // SDK's ToolCallResult carries no error flag on this surface, so "succeeded" marks
          // completion — a failed tool still reports its own error text in the content above.
          const pending = toolStatuses.get(callId);
          if (pending !== undefined) {
            toolStatuses.delete(callId);
            try {
              // timeMs is mandatory in this status shape; measured from request arrival to result,
              // i.e. queue + execution as seen by this loop — the duration the card displays.
              pending.status.setStatus({ type: "toolCallSucceeded", timeMs: Math.max(0, Date.now() - pending.openedAt) });
            } catch (statusError) {
              console.log("[CtxZipper][diag] setStatus unavailable:", statusError instanceof Error ? statusError.message : String(statusError));
              ctl.debug("Tool status update unavailable:", statusError);
            }
          }
        }
      }
    },
  };

  // The live window: everything above runs on open connections, which is exactly where an abort or a
  // dropped socket becomes the SDK's logged "Generation failed". One guarded retry covers the
  // transient case — first attempt died before anything reached the screen and nobody cancelled. A
  // second failure is no longer transient; visible output makes a retry a duplication (see emitted).
  // Each attempt gets its own signal linked to the host cancellation. The failed attempt is aborted
  // before retry, and every listener is disposed at the attempt boundary.
  const runActAttempt = async (): Promise<void> => {
    const attempt = linkedAttemptSignal(ctl.abortSignal);
    try {
      if (ctl.abortSignal.aborted) throw toAbortError(ctl.abortSignal);
      // Boundary cast: the SDK's act() demands its own Tool[] (a union that includes the
      // non-exported RemoteTool). The port shape is the structural minimum every real tool satisfies.
      // Same per-handle predict mutex as the respond() and compaction paths:
      // act() opens a channel too, so it must not overlap another predict.
      await runPredictExclusive(source, () =>
        source.act(chat, tools as unknown as Parameters<typeof source.act>[1], {
          ...actOptions,
          signal: attempt.signal,
        }),
      );
    } catch (error) {
      // Abort the failed attempt itself before the outer handler decides whether a retry is safe.
      attempt.abort();
      throw error;
    } finally {
      attempt.dispose();
    }
  };

  try {
    await runActAttempt();
  } catch (error) {
    if (ctl.abortSignal.aborted) throw toAbortError(ctl.abortSignal);

    const name = error instanceof Error ? error.name : "";
    const message = error instanceof Error ? error.message : String(error);
    console.log("[CtxZipper][diag] act FAILED: name=" + name + " msg=" + String(message).slice(0, 300) + " emitted=" + String(emitted) + " frags=" + fragCount + " activity=" + String(attemptActivity));

    if (
      attemptActivity ||
      fragCount > 0 ||
      emitted ||
      name === "AbortError" ||
      message === "Operation aborted" ||
      isOverflowError(error)
    ) {
      // Visible output, any round/message/tool activity, cancellation, and overflow all make a retry
      // unsafe or pointless. The outer handler owns cancellation and user-facing error phrasing.
      throw error;
    }

    ctl.debug("Connection dropped before anything was shown — retrying once:", message);
    console.log("[CtxZipper][diag] act RETRY (1/1) after: " + String(message).slice(0, 300));
    await waitForRetry(ctl.abortSignal, 750);
    // The first attempt may have opened tool-status cards before the drop. Close them out and forget
    // them so the retry starts from clean card state instead of leaving orphaned "callingTool" cards.
    for (const pending of toolStatuses.values()) {
      try {
        pending.status.addWarning("Connection dropped before the tool result arrived — retrying the reply.");
      } catch {
        // Card surface is experimental; a failing annotation must never block the retry.
      }
    }
    toolStatuses.clear();
    try {
      await runActAttempt();
    } catch (retryError) {
      if (ctl.abortSignal.aborted) throw toAbortError(ctl.abortSignal);
      console.log(
        "[CtxZipper][diag] act RETRY FAILED: " +
          String(retryError instanceof Error ? retryError.message : String(retryError)).slice(0, 300),
      );
      // Do not swallow a second failure here: the existing outer error handling phrases it and owns
      // session disposal. In particular, abnormal cancellation must remain an AbortError.
      throw retryError;
    }
  }

  // Reaching here means a complete reply (first attempt or its one guarded retry finished cleanly);
  // every failure path above either returned, rethrew to handlePredictionLoop's phrasing, or turned
  // an abort into an AbortError. The footer is the last thing this loop owns.
  const stats = gen.finish();
  logFragmentTypes(stats, replyTag);
  void emitStatsFooter(ctl, ctx, stats);
}

/**
 * One diag line per completed reply: which reasoningType fragments the host actually delivered.
 * A reply showing deliberation as plain text with NO "reasoning"/delimiters in this histogram
 * means the classification never happened upstream (model template / LM Studio parsing) — nothing
 * a loop handler can route into a thinking block. Added 12.12 to settle exactly that question from
 * the log instead of by inference; one line per reply, same noise class as act.onRoundStart.
 */
function logFragmentTypes(stats: GenStats, replyTag: string): void {
  console.log(`[CtxZipper][diag] fragment types this reply (${replyTag}): ${JSON.stringify(stats.byType)}`);
}

/**
 * Short per-reply correlation tag (4 base36 chars). The host's task id is internal to the SDK's
 * control plane (it only surfaces in the SDK's own log lines) and never reaches the handler
 * controller, so replies carry a plugin-side tag on their start line and their fragment histogram
 * instead — enough to tie one reply's lines together when replies interleave in the log.
 */
function makeReplyTag(): string {
  return Math.random().toString(36).slice(2, 6).padEnd(4, "0");
}

/**
 * The overflow errors LM Studio raises when even the (already compacted) prompt no longer fits.
 * "Context size has been exceeded." is the string this engine actually emits today (verified in the
 * 13.12 server log: a bare 500 wrapped inside the predict-stream error envelope), matched
 * case-insensitively because it arrives nested in JSON; the other two alternatives are older
 * llama.cpp/LMS phrasings kept for coverage. Both call sites (handlePredictionLoop's status branch
 * and runPrediction's retry gate) route through here — one predicate, no drifted copies.
 */
function isOverflowError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /exceed_context_size|exceeds the available context size|context size has been exceeded/i.test(message);
}

/**
 * A tool-call arguments string cut off mid-JSON by the SDK's streaming
 * parser. The previous taxonomy only recognised `SyntaxError` by class
 * or name, but the SDK also re-wraps this failure as a plain `Error`
 * (name=Error) carrying only the parser's message — live 26.12 01:22:45,
 * `Expected ',' or '}' after property value in JSON at position 50`, with
 * the truncated arguments on `rawContent`. That shape matched no branch
 * and fell through to `throw error`, so the host logged a raw
 * `Generation failed. ToolCallRequestError` for what is a routine
 * truncation. Match the parser's message shapes and an unparseable
 * `rawContent`, walking a bounded `cause` chain for re-wrapped errors.
 */
const JSON_PARSE_MESSAGE_RE =
  /in JSON at position|Unexpected end of JSON input|Unexpected token .* in JSON|Unterminated string in JSON|Expected ',' or '}' after property value|Expected ':' after property name|Expected property name enclosed in double quotes/i;

function isJsonParseError(error: unknown, depth = 0): boolean {
  if (depth > 5 || error === null || typeof error !== "object") return false;
  if (error instanceof SyntaxError) return true;
  const candidate = error as { name?: unknown; message?: unknown; rawContent?: unknown; cause?: unknown };
  if (candidate.name === "SyntaxError") return true;
  if (typeof candidate.message === "string" && JSON_PARSE_MESSAGE_RE.test(candidate.message)) return true;
  if (typeof candidate.rawContent === "string" && candidate.rawContent.trim() !== "") {
    try {
      JSON.parse(candidate.rawContent);
    } catch {
      return true;
    }
  }
  return isJsonParseError(candidate.cause, depth + 1);
}

/**
 * The undici Fetch.terminate surface: a predict request killed underneath the loop
 * (engine fault, channel error) comes back as a bare "terminated" — name Error or
 * TypeError depending on where the SDK re-wraps it, and sometimes inside a boxed,
 * multi-line message — with no "Generation failed:" prefix. Matching anywhere in the
 * message is deliberate: the observed live message was not a clean one-liner. The
 * word boundaries are NOT optional: "Unterminated string in JSON" (a SyntaxError from
 * truncated tool-call arguments, live 23.12 10:34) contains "terminated" as a plain
 * substring — without \b that JSON parse failure was misdiagnosed as an engine fault.
 * Only consulted after the abort guard, so a user stop never reaches here.
 */
function isTerminatedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\bterminated\b/i.test(message);
}

/** LM Studio's peg-native grammar rejected the model's output (live 28.12 12:38: EngineProtocolStreamError wrapping a 500, "The model produced output that does not match the expected peg-native format"). The host cancels predicting on the channel, so phrase and swallow like a terminated fetch. Only consulted after the abort and overflow guards. */
function isPegNativeError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const candidate = error as { name?: unknown; message?: unknown };
  if (typeof candidate.message !== "string") return false;
  if (/peg-native/i.test(candidate.message)) return true;
  return candidate.name === "EngineProtocolStreamError" && /Engine protocol predict stream/i.test(candidate.message);
}

/** Links one SDK attempt to the host signal without sharing an abort controller across attempts. */
function linkedAttemptSignal(parent: AbortSignal): {
  signal: AbortSignal;
  abort: () => void;
  dispose: () => void;
} {
  const controller = new AbortController();
  const forward = () => controller.abort(parent.reason);
  if (parent.aborted) forward();
  else parent.addEventListener("abort", forward, { once: true });
  return {
    signal: controller.signal,
    abort: () => controller.abort(),
    dispose: () => parent.removeEventListener("abort", forward),
  };
}

/** Retry delay that cannot outlive the host cancellation. */
async function waitForRetry(signal: AbortSignal, delayMs: number): Promise<void> {
  if (signal.aborted) throw toAbortError(signal);
  await new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(toAbortError(signal));
    };
    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, delayMs);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

/**
 * Normalizes a cancellation into an error the SDK's wrapper recognizes as a clean abort. It logs
 * "Generation failed" for any rejection whose name is not exactly "AbortError", and parts of the SDK
 * raise plain Error("Operation aborted") — so without this, a stop clicked mid-compaction would land
 * in the log looking like a crash.
 */
function toAbortError(signal: AbortSignal): Error {
  // Annotated unknown: the lib types AbortSignal["reason"] as any here, and an explicit unknown
  // is the sanctioned narrowing point (the instanceof check below does the real work).
  const reason: unknown = signal.reason;
  if (reason instanceof Error && reason.name === "AbortError") return reason;
  const error = new Error("The prediction was aborted.");
  error.name = "AbortError";
  return error;
}


/** The stats footer is a note to the user, never to the model — a status step that LM Studio renders as a
 * muted line under our plugin id after every successful reply — purely cosmetic (see below). */
function emitStatsFooter(
  ctl: LoopHandlerControllerPort,
  ctx: Measurement | undefined,
  gen: GenStats,
): void {
  try {
    if (!configBoolean(ctl.getGlobalPluginConfig(configSchematics).get<unknown>("showStats"), true)) return;

    const parts: Array<string> = [];
    let pct: number | undefined;
    if (ctx !== undefined && isMeasurementAvailable(ctx)) {
      pct = Math.min(1, ctx.used / ctx.limit);
      // Tight form "8.5k/32k (27%)": one part per metric, parentheses keep the derived value with
      // its source so a single separator style (" · ") can join everything evenly.
      parts.push(`ctx ${formatK(ctx.used)}/${formatK(ctx.limit)} (${Math.round(pct * 100)}%)`);
    }

    const spanSec = gen.spanMs / 1000;
    if (gen.tokens > 0 && spanSec >= 0.05) {
      // "48,2 t/s" instead of "tok/s", token count collapses to "(+512)": the footer is a glanceable
      // strip, not a log line — unit clarity comes from the key ("gen"), not from spelled-out units.
      parts.push(`gen ${formatSpeed(gen.tokens / spanSec)} t/s (+${gen.tokens})`);
    } else if (gen.tokens > 0) {
      parts.push(`+${gen.tokens} tok`);
    }

    // The first-token gap is only reported once it means something: under ~150 ms the number is
    // mostly timer noise, and a reply that produced nothing has no stats worth announcing at all.
    if (parts.length === 0) return;
    if (gen.firstTokenMs !== undefined && gen.firstTokenMs >= 150) {
      // Human units: sub-second stays ms, from one second up we switch to s — "11,2 s" reads far
      // better than "11222 ms".
      parts.push(
        `ttft ${gen.firstTokenMs >= 1000 ? (gen.firstTokenMs / 1000).toLocaleString("de-DE", { maximumFractionDigits: 1 }) + " s" : Math.round(gen.firstTokenMs) + " ms"}`,
      );
    }

    // Not a content block: content blocks render as full-size message text, and a tool role without
    // a real tool call renders as nothing. The ProcessingController status step (same mechanism the
    // Troglodyte uses for its status line) renders exactly the compact, muted look we want: one step
    // under the plugin id; status "done" carries the leading check mark from the reference design.
    // One thin separator for everything — " | " mixed with the inner "·" looked busy; a single
    // style reads as one strip, not a list. (No space-padding: proportional font makes alignment unreliable.)
    const line = `${statsMark(pct)} ${parts.join(" · ")}`.trim();
    // Single-state on purpose: a waiting -> done transition renders this step twice per reply, and
    // every extra host render of the footer is a chance for the chat pane to reflow. The line is
    // fully computed above, so there is no intermediate state worth showing.
    ctl.createStatus({ status: "done", text: line });
  } catch (error) {
    // The footer is strictly cosmetic. A content-block API surprise (this surface is experimental)
    // must degrade to no footer, never kill a reply that has already been delivered.
    console.log("[CtxZipper][diag] stats footer skipped:", error instanceof Error ? String(error.stack ?? error) : String(error));
  }
}

function formatK(tokens: number): string {
  return (Math.round((tokens / 1000) * 10) / 10).toLocaleString("de-DE") + "k";
}

function formatSpeed(tokensPerSec: number): string {
  return (Math.round(tokensPerSec * 10) / 10).toLocaleString("de-DE");
}

/** Plain text has no palette, so the threshold state rides on a leading symbol instead of a label
 * color — same thresholds as before ("fine / watch / you need to act now"). */
function statsMark(pct: number | undefined): string {
  if (pct !== undefined && pct >= 0.95) return "✗";
  if (pct !== undefined && pct >= 0.85) return "⚠";
  // No prefix in the ok state on purpose: LM Studio already renders the status step with its own
  // green "done" check mark, and a second ✓ from us would just be visual noise.
  return "";
}

export interface GenStats {
  /** Sum of fragment.tokensCount over all non-structural fragments — the model's own count, which
   * drifts slightly at individual fragment boundaries but is exact in total. */
  tokens: number;
  /** Fragment counts per reasoningType key across this whole reply ("none", "reasoning",
   * "reasoningStartTag", "reasoningEndTag") — structural fragments included, so a reply
   * can be told apart from one where the host never classified thinking at all (12.12 diag pass). */
  byType: Record<string, number>;
  /** Wall-clock span of the whole model output for this reply — first non-structural fragment to
   * last, prefill excluded; same token population and time base llama.cpp reports as "tg". */
  spanMs: number;
  /** Gap from generation start to the very first fragment — prefill + queue as seen by the loop. */
  firstTokenMs?: number;
}

export function createGenStats(): { track(fragment: PredictionFragmentPort): void; finish(): GenStats } {
  const startedAt = Date.now();
  let tokens = 0;
  // Fragment-type histogram (12.12 diag pass): counted BEFORE the structural gate so reasoning
  // delimiters count too — "did the host ever classify thinking?" is exactly what this answers.
  const byType: Record<string, number> = {};
  // Whole-generation span (llama.cpp tg semantics): first model fragment — reasoning included — to
  // the last one. The visibility distinction below only serves the ttft gate, not "gen" anymore.
  let lastFragmentAt: number | undefined;
  let firstTokenMs: number | undefined;

  return {
    track(fragment) {
      const typeKey = String(fragment.reasoningType);
      byType[typeKey] = (byType[typeKey] ?? 0) + 1;
      if (fragment.isStructural) return; // internal separators, not model output
      const now = Date.now();
      tokens += fragment.tokensCount;
      if (firstTokenMs === undefined) firstTokenMs = Math.max(0, now - startedAt);
      lastFragmentAt = now; // every model fragment, reasoning included — same population as llama.cpp's tg
    },
    finish() {
      return {
        tokens,
        byType,
        spanMs:
          lastFragmentAt !== undefined && firstTokenMs !== undefined
            ? Math.max(0, lastFragmentAt - (startedAt + firstTokenMs))
            : 0,
        firstTokenMs,
      };
    },
  };
}
/**
 * One-shot update notice (22.12 port from ai_toolbox): fetch the published .VERSION (24h-cached),
 * and when a strictly-newer version exists that this install has not announced yet, post a single
 * "done" status line — the same surface the stats footer rides. Fire-and-forget by construction;
 * never throws into the prediction loop.
 */
async function announceUpdateOnce(ctl: LoopHandlerControllerPort, vaultPath: string): Promise<void> {
  try {
    const status = await getUpdateStatus(vaultPath);
    if (status === null) return; // quiet: fresh cache, same/older, or any degradation
    if (!(await claimAnnouncement(vaultPath, status.version))) return; // already told this version
    ctl.createStatus({
      status: "done",
      text: `📦 ctx-zipper ${status.version} is available (installed ${LOCAL_VERSION}) — update via LM Studio → Extensions, or ${status.url}`,
    });
    console.log(`[CtxZipper][UPDATE-CHECK] Update notice posted: ${status.version} (installed ${LOCAL_VERSION})`);
  } catch (err) {
    diag("[CtxZipper][UPDATE-CHECK] Notice failed (non-fatal):", err instanceof Error ? err.message : String(err));
  }
}