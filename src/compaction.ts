import { Chat } from "@lmstudio/sdk";
import type { EngineMessage, EngineLLM, TokenSourcePort, ChatPort } from "./sdkPort";
import { createHash } from "node:crypto";
import { type SummaryCache } from "./cache";
import { cachedCount } from "./tokenAccounting";
import { type FunctionSchemaPort } from "./schemaAccounting";
import { safeSlice } from "./textSafety";
import { chunkText, planSelection, runSelection, assembleExcerpts } from "./selection";

/**
 * The compaction core: decides where the live history gets cut, what the model still sees verbatim,
 * and what collapses into a consolidated state document.
 *
 * Invariants this file owns (each has boundary tests in src/tests/compaction.test.ts):
 *  1. A cut never orphans a tool result from the assistant turn that requested it — inference
 *     backends reject malformed request/result pairing outright.
 *  2. The verbatim tail is budgeted in TOKENS, not in message counts: one message can be 40k tokens
 *     of hex, and "keep the last 8 messages" would hand the user back an overflow.
 *  3. Chunk boundaries are a pure function of the message sequence (greedy walk from index 0 against
 *     a fixed token budget). Append-only growth therefore keeps every sealed chunk byte-identical
 *     across compactions, which is what lets the content-hash cache do its job. A budget expressed as
 *     a fraction of the context window would instead produce one ever-changing giant chunk that never
 *     hits.
 *  4. Summaries are re-derived from source messages, never from a previous summary — no telephone.
 *  5. Failures are loud: write errors surface to the caller as degraded-state reports, never as
 *     silence that looks like success.
 */

/** How many opening turns pin a conversation's identity (see fingerprint). */
const OPENING_TURNS = 3;

/**
 * Sealing budget per chunk, in tokens. Size it generously: prompt evaluation runs roughly two orders
 * of magnitude faster than generation (measured ~3.5k tok/s read against ~45 tok/s write on the
 * reference box), so a bigger chunk trades a little fidelity (one summary of 32k loses more than two
 * of 16k) for a lot of throughput. The value is load-bearing for invariant 3 — changing it reshapes
 * every chunk boundary and invalidates the cache once.
 */
// Bumped whenever anything that shapes the summarizer's OUTPUT changes — transcript rendering or the
// prompt template itself: either reshapes what a cached entry means, so old entries must be unreachable
// by construction. Namespacing keys with this version keeps an intentional invalidation from being
// mistaken for cache rot, and lands it as one clean refill instead of format-mixing inside a merge.
export const SUMMARIZER_TRANSCRIPT_VERSION = 4; // v4 (12.12): forces one clean cache refill so pre-fix polluted partials can never be replayed via HIT
const CHUNK_TOKENS = 16_000;

export type TokenSource = TokenSourcePort;

/** Token accounting hangs off a real model handle; a generator plugin handle does not carry it. */
export function isLLM(source: TokenSource): source is EngineLLM {
  const probe = source as Partial<EngineLLM>;
  return (
    typeof probe.countTokens === "function" &&
    typeof probe.getContextLength === "function" &&
    typeof probe.applyPromptTemplate === "function"
  );
}

/** How schema-aware a measurement is: undefined on sources or passes with no tool definitions offered. */
export interface ToolSchemaPayload {
  /** Number of tool schemas the engine rendered into (or refused to render into) this figure. */
  toolCount: number;
  /** False = the template refused the definitions and the bare conversation was counted instead — the real request is larger than `used` shows. */
  included: boolean;
}

export interface Measurement { used: number; limit: number; schema?: ToolSchemaPayload; }

/**
 * Counts the history through the model's own prompt template — exact for the conversation, and since
 * accurate-count arc part 2 (13.12) EXACT FOR THE SCHEMA PAYLOAD TOO when definitions are offered:
 * SDK v1.5.0 applyPromptTemplate accepts `{ toolDefinitions }`, so the injected schemas ride into the
 * same render the tokenizer sees. When a chat template refuses them, the bare figure is served instead
 * and `schema.included=false` marks it — never silently under-reported. Callers holding schema-blind
 * figures must keep headroom above what they see (the pre-13.12 doctrine).
 */
// Consecutive measure() failures — engine template errors usually persist across turns, so the
// handler surfaces a warning every few rounds instead of staying silently blind. The schema-blind
// streak follows the same cadence doctrine: refusals are per-template facts that persist too.
//
// Streaks are per SOURCE, not module-global: several chats/models can be measured in the same process,
// and a success in chat A must not reset chat B's failure streak (and a warning cadence computed from
// interleaved sources would fire for the wrong chat). Keyed by the engine handle itself.
const MEASURE_WARN_EVERY = 3;

interface MeasureStreaks {
  failures: number;
  schemaBlind: number;
}

const streaksBySource = new Map<EngineLLM, MeasureStreaks>();

function streaksFor(source: EngineLLM): MeasureStreaks {
  let streaks = streaksBySource.get(source);
  if (streaks === undefined) {
    streaks = { failures: 0, schemaBlind: 0 };
    streaksBySource.set(source, streaks);
  }
  return streaks;
}

/** Non-zero when measure() has failed this many times in a row for THIS source; the handler warns on multiples. */
export function getConsecutiveMeasureFailures(source: EngineLLM): number {
  return streaksBySource.get(source)?.failures ?? 0;
}

/** True when the failure streak has just reached a fresh warning point (every 3rd failure). */
export function shouldWarnMeasureDegraded(source: EngineLLM): boolean {
  const failures = streaksBySource.get(source)?.failures ?? 0;
  return failures > 0 && failures % MEASURE_WARN_EVERY === 0;
}

/** Non-zero when measure() counted WITHOUT tool schemas this many times in a row (template refusal, bare fallback succeeded). */
export function getConsecutiveSchemaBlindFailures(source: EngineLLM): number {
  return streaksBySource.get(source)?.schemaBlind ?? 0;
}

/** True when the schema-blind streak has just reached a fresh warning point (every 3rd refusal). */
export function shouldWarnSchemaBlind(source: EngineLLM): boolean {
  const schemaBlind = streaksBySource.get(source)?.schemaBlind ?? 0;
  return schemaBlind > 0 && schemaBlind % MEASURE_WARN_EVERY === 0;
}

/** Test/observability hook — clears every source's degraded streaks. Not for production paths. */
export function resetMeasureStreaks(): void {
  streaksBySource.clear();
}

export async function measure(
  source: EngineLLM,
  chat: ChatPort,
  toolDefinitions?: readonly FunctionSchemaPort[],
): Promise<Measurement> {
  const definitions = toolDefinitions ?? [];
  const withSchemas = definitions.length > 0;
  try {
    // With definitions offered the engine folds them into this same render — which is what the real
    // request carries (probe-verified against SDK v1.5.0 applyPromptTemplate opts). Copied defensively:
    // the caller's array must survive whatever the engine does to the options it receives.
    const rendered = await source.applyPromptTemplate(
      chat,
      withSchemas ? { toolDefinitions: [...definitions] } : undefined,
    );
    const [used, limit] = await Promise.all([source.countTokens(rendered), source.getContextLength()]);
    const streaks = streaksFor(source);
    streaks.failures = 0;
    if (withSchemas) {
      streaks.schemaBlind = 0; // recovery: schemas rendered again → streak cleared.
      return { used, limit, schema: { toolCount: definitions.length, included: true } };
    }
    return { used, limit };
  } catch (error) {
    // Cancellation is not a measurement failure: it must reach the caller AS cancellation, never
    // degrade into a {0,0} the trigger would silently read as "nothing to compact".
    if (error instanceof Error && error.name === "AbortError") throw error;

    if (!withSchemas) {
      // Engine-side template/render failures (e.g. a 500 from applyPromptTemplate) must not
      // kill the prediction loop. Degrade to an unmeasured pass: used=0 disables the
      // trigger heuristic, and the caller's chunkTokens budget still governs compaction.
      console.error("[CtxZipper][diag][WARN] measure() failed; proceeding unmeasured (used=0/limit=0):", error);
      streaksFor(source).failures += 1;
      return { used: 0, limit: 0 };
    }
    // The bare retry exists for ONE cause: the template refusing the tool definitions (e.g. a chat
    // format without tool support). Engine-down failures make it a second, equally doomed call per
    // measure, so the retry is gated on an error shape that names the refusal. Misclassifying an
    // engine failure merely degrades to {0,0} with the loud warning — the safe direction; a
    // misclassified refusal costs the trigger heuristic until the next recovery, also loud.
    const looksLikeRefusal = error instanceof Error && /tool|schema|definition/i.test(error.message);
    if (!looksLikeRefusal) {
      console.error("[CtxZipper][diag][WARN] measure() failed; proceeding unmeasured (used=0/limit=0):", error);
      streaksFor(source).failures += 1;
      return { used: 0, limit: 0 };
    }
    // Try the bare render ONCE so the trigger keeps its heuristic instead of going fully blind — and
    // mark the figure schema-blind so every consumer knows it under-reports what is really sent.
    try {
      const rendered = await source.applyPromptTemplate(chat);
      const [used, limit] = await Promise.all([source.countTokens(rendered), source.getContextLength()]);
      const streaks = streaksFor(source);
      streaks.failures = 0;
      streaks.schemaBlind += 1;
      return { used, limit, schema: { toolCount: definitions.length, included: false } };
    } catch (fallbackError) {
      console.error("[CtxZipper][diag][WARN] measure() failed; proceeding unmeasured (used=0/limit=0):", fallbackError);
      streaksFor(source).failures += 1;
      return { used: 0, limit: 0 };
    }
  }
}

/** Short content identity: first 16 hex chars of sha256. Cache keys and fingerprints share it. */
export function hashOf(content: string): string {
  const digest = createHash("sha256");
  return digest.update(content, "utf8").digest("hex").substring(0, 16);
}

/**
 * Identifies a conversation by its opening, which never changes as the chat grows.
 *
 * System turns are excluded on purpose: LM Studio owns them (persona, per-chat prompt, anything it
 * injects), they do not identify the conversation, and a byte-unstable system turn would rotate the
 * key on every post — making every compaction look like a brand-new chat and re-summarize the whole
 * history. The SDK exposes no conversation id (history data carries only messages; message data only
 * role + parts), so content identity is all there is: append-only growth leaves the opening alone,
 * which is exactly what "the same chat" means here. folderName keeps a hash suffix as a tie-breaker
 * for two chats that began with the same words.
 *
 * The derivation (JSON-encoded [role, text] pairs of the first three conversation turns, sha256, 16 hex
 * chars) is part of the persisted contract: state records and archive files are keyed by it. NOTE: the
 * encoding changed from "\n"-joined `role:text` to JSON on purpose — the old form was not injective (a
 * multi-line message could imitate adjacent turns, colliding two different chats onto one key). Existing
 * fingerprints rotate once: each known chat re-summarizes its history a single time under its new key.
 */
export function fingerprint(messages: Array<EngineMessage>): string {
  const conversation = messages.filter(message => message.getRole() !== "system");
  const opening = (conversation.length > 0 ? conversation : messages).slice(0, OPENING_TURNS);
  const identity = JSON.stringify(opening.map(message => [message.getRole(), message.getText()]));
  return hashOf(identity);
}

/** Human-shape slug of the first user turn, hash-suffixed: a vault of bare hex folders is one nobody opens. */
function slugify(text: string): string {
  return safeSlice(
    text
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter(part => part !== "")
      .join("-"),
    48,
  ).replace(/-+$/, "");
}

/** Names a conversation's archive folder after what the user first asked. */
export function folderName(messages: Array<EngineMessage>): string {
  const firstUser = messages.find(message => message.getRole() === "user");
  const digest = fingerprint(messages).slice(0, 8);
  const stem = slugify(firstUser?.getText() ?? "");
  return stem.length === 0 ? digest : `${stem}-${digest}`;
}

/**
 * Index `index` marks a safe cut exactly when no tool result is orphaned from the assistant turn
 * that requested it. That fails in two ways: the kept window opens on a tool result, or the message
 * immediately before the cut is still awaiting one. Anything else is a completed turn — cut freely.
 */
export function isSafeCut(messages: Array<EngineMessage>, index: number): boolean {
  const insideHistory = index > 0 && index < messages.length;
  if (!insideHistory) {
    return false;
  }
  const windowOpensOnResult = messages[index].getRole() === "tool";
  const predecessorWantsTools = messages[index - 1].getToolCallRequests().length > 0;
  return !windowOpensOnResult && !predecessorWantsTools;
}

/**
 * Picks the cut between what gets summarized and what stays verbatim; -1 when no safe cut leaves
 * anything worth compacting.
 *
 * The tail is bounded in tokens, not messages (invariant 2). Two passes keep the selection obvious:
 * first a backward walk finds where the budget runs out, then a forward walk picks the earliest safe
 * cut inside that window — a user turn when one exists (chat templates expect the window to open on
 * one), otherwise the earliest completed round (an agentic session — one question, then a long chain
 * of tool calls — offers no user turn, so buildChat supplies the one the template needs).
 */
export async function findSplitIndex(
  history: Array<EngineMessage>,
  systemTurns: number,
  tailBudget: number,
  tokenCount: (message: EngineMessage) => Promise<number>,
): Promise<number> {
  // Backward budget walk, batched: message sizes inside each window are counted in PARALLEL (the
  // engine tolerates concurrent countTokens — chunkBoundaries below fans out the same way), while the
  // accumulation stays strictly backward-order, so the result is identical to the sequential walk:
  // the earliest open index whose tail fits under tailBudget. Early exit is preserved — an
  // overflowing window ends the walk and no window below it is ever counted.
  const COUNT_WINDOW = 8;
  const feasibleFrom = await (async (): Promise<number> => {
    let tally = 0;
    let open = history.length;
    let end = history.length - 1;
    while (end > systemTurns) {
      const floor = Math.max(systemTurns + 1, end - COUNT_WINDOW + 1);
      const indices: Array<number> = [];
      for (let i = end; i >= floor; i -= 1) indices.push(i);
      const sizes = await Promise.all(indices.map(i => tokenCount(history[i])));
      let overflowAt = -1;
      for (let k = 0; k < indices.length; k += 1) {
        tally += sizes[k];
        if (tally > tailBudget) {
          overflowAt = k;
          break;
        }
      }
      if (overflowAt >= 0) {
        // The messages above the overflow point are the ones that fit: the last fitting index is
        // indices[overflowAt - 1]; overflowing on the very last message leaves nothing open.
        open = overflowAt > 0 ? indices[overflowAt - 1] : history.length;
        break;
      }
      open = floor;
      end = floor - 1;
    }
    return open;
  })();

  let firstAny = -1;
  let firstUser = -1;
  for (let i = feasibleFrom; i < history.length; i += 1) {
    if (!isSafeCut(history, i)) {
      continue;
    }
    if (firstAny < 0) {
      firstAny = i;
    }
    if (firstUser < 0 && history[i].getRole() === "user") {
      firstUser = i;
    }
  }
  return firstUser >= 0 ? firstUser : firstAny;
}

/** Number of leading system turns — the history the plugin may re-shape starts after them. */
export function countLeadingSystemMessages(messages: Array<EngineMessage>): number {
  const firstNonSystem = messages.findIndex(message => message.getRole() !== "system");
  return firstNonSystem === -1 ? messages.length : firstNonSystem;
}

function renderOne(message: EngineMessage): string {
  const blocks = [`### ${message.getRole()}`];
  const body = message.getText().trim();
  if (body !== "") {
    blocks.push(body);
  }
  const calls = message.getToolCallRequests();
  if (calls.length > 0) {
    blocks.push(calls.map(call => `[calls tool: ${call.name}(${JSON.stringify(call.arguments ?? {})})]`).join("\n"));
  }
  const outcomes = message.getToolCallResults();
  if (outcomes.length > 0) {
    blocks.push(outcomes.map(outcome => {
      const full = String(outcome.content);
      // Surrogate-safe cut: a raw slice(0, 2000) split the 🤖 of a zh-CN locale line mid-pair on 22.12 and the
      // dangling high surrogate killed countTokens with a 400 (parse_error.101) — see textSafety.
      const shown = safeSlice(full, TRANSCRIPT_RESULT_CHARS);
      // Honesty marker: a truncated head must never read as the whole result.
      const suffix = full.length > TRANSCRIPT_RESULT_CHARS
        ? ` [truncated: ${full.length} chars total, first ${shown.length} shown — full text archived or offloaded]`
        : "";
      return `[tool result: ${shown}${suffix}]`;
    }).join("\n"));
  }
  return blocks.join("\n");
}

/** Head budget for tool results inside transcripts: the summarizer may never see more than this,
 * so it must never claim to know the rest — renderOne marks exactly what left out. */
const TRANSCRIPT_RESULT_CHARS = 2000;

/** Flattens a message stretch into the transcript the summarizer (and the cache) consume. */
export function renderTranscript(messages: Array<EngineMessage>): string {
  return messages.map(renderOne).join("\n\n");
}

// Fixed section set for the consolidated state document (structured-format item, Owner-approved 12.12).
// Every header has a fixed job; "Evidence" exists because narrative prose paraphrases log lines and
// error output that later get quoted back verbatim — a reworded measurement line is no longer evidence.
// Changing this set reshapes every summary's output, which is why the transcript version below rides along:
// chunk-cache keys namespace what shapes each partial state, so the change lands as one clean refill
// instead of old-format and new-format summaries mixing inside a merge.
const STATE_SECTIONS = [
  "## Objective",
  "## State of play",
  "## Decisions and why (one-line rationale per decision)",
  "## Limits and constraints",
  "## Paths, files and constants (namespaced values exactly as written)",
  "## Code and commands that matter",
  "## Problems already solved",
  "## Open questions",
  "## Evidence (verbatim excerpts only — log lines, command output, error messages copied byte-exactly from the conversation; never paraphrased or reconstructed; omit when there is nothing quotable)",
].join("\n");

/** Shared skeleton for both model calls: strip the persona, state the rules, list the sections. */
function briefing(task: string, material: string): string {
  return [
    "Disregard any persona, output-format or reasoning-tag instruction from earlier turns.",
    task,
    "",
    "Rules:",
    "- Where a later decision reverses an earlier one, only the final version survives.",
    "- No process narrative: exploratory steps, failed attempts and dead ends are dropped unless they explain a decision or constraint that survived.",
    "- Negative constraints are load-bearing facts, never narrative: rejected approaches, things that already failed, and instructions not to do X must survive under 'Limits and constraints'.",
    "- Reproduce paths, names, numbers, versions and identifiers exactly as written.",
    "- Evidence is copied, never composed: under the Evidence section reproduce log lines, command output and error messages character-for-character as they appear in the conversation; if something is only remembered rather than quoted above, it does not belong there.",
    "- Invent nothing, do not comment, omit sections that hold no content.",
    "- Write in the conversation's language; keep the section headings as given.",
    "",
    "Sections:",
    STATE_SECTIONS,
    "",
    material,
  ].join("\n");
}

// Prompt construction for the compaction pipeline follows.

/**
 * Instructions ride in the user turn, not a system turn: the token source already carries the user's
 * own system prompt (persona, output format, thinking tags), which would otherwise reshape the
 * summary. Overriding it explicitly is the only reliable way to get a clean state document back.
 */
function summarizePrompt(transcript: string): string {
  return briefing(
    "Your only task is to compact the conversation below into a CONSOLIDATED STATE, not a chronological narrative.",
    `--- CONVERSATION TO COMPACT ---\n${transcript}\n--- END ---\n\nReply with the state document only.`,
  );
}

function mergePrompt(partials: Array<string>): string {
  const material = partials.map((partial, i) => `--- PARTIAL STATE ${i + 1} ---\n${partial}`).join("\n\n");
  return briefing(
    "Below are several partial states of one conversation, in chronological order. Merge them into ONE consolidated state; later states override earlier ones on any contradiction.",
    `${material}\n\nReply with the merged state document only.`,
  );
}

/**
 * The only model call in this file. Verified against the installed @lmstudio/sdk v1.5.0 d.ts:
 * `respond()`'s options object carries callbacks, an abort signal and generator-scoped fields
 * (pluginConfig / workingDirectory). Re-verified 23.12 against the installed d.ts: LLM.respond's
 * opts ALSO carry per-call generation parameters (LLMPredictionConfigInput#maxTokens) — Boost Mode A
 * uses exactly that bound; generator handles have no such field and ignore it (best-effort
 * degradation). Temperature still rides on the model/engine settings, where it belongs for a state
 * document that must stay factual rather than creative.
 */
/**
 * Deliberation-preamble strip (fix for the polluted-summaries defect, found 12.12): thinking-capable
 * summarizers sometimes emit their own planning prose ("The user wants me to…", "Let me merge…",
 * "Wir müssen…") before the actual state document. Left in, that prose rides into every later turn's
 * system message via buildChat and gets copied forward by subsequent summarize/merge rounds — 46 of
 * 47 stored summaries were polluted this way in production. A state document always opens with one
 * of the fixed section headings; everything before the first such heading line is preamble and is cut.
 * When no known heading appears, the text is kept untouched (never destroy a document) and a diag
 * warns instead — observable degradation beats silent guessing.
 */
const SECTION_HEADING_LINES = STATE_SECTIONS.split("\n").map(line => line.trim());

/**
 * Tag-wrapped deliberation pass (Finding 1): stripDeliberationPreamble drops only prose BEFORE the first
 * section heading, so <thinking>-style blocks and LM_STUDIO_INTERNAL_LSEP_* deliberation spans that
 * appear after a heading - or that make up the whole reply - survive into the cached state document when
 * the SDK did not parse reasoning out (nonReasoningContent empty) and runPrompt falls back to content.
 * The state document rides into every later turn, so leaked deliberation contaminates the context.
 * Paired blocks only: an unclosed open tag is left in place, and a deliberation-only reply then trips
 * the empty-output guard in runPrompt instead of being cached. Lone LSEP markers are delimiters, never
 * document content, and are dropped even without a pair. Idempotent; one stderr diag per call that
 * actually removed something, so the removal is visible in main.log.
 */
const THINKING_TAG_BLOCK_RE = /<(thinking|think|reasoning)(?:\s[^>]*)?>[\s\S]*?<\/\1\s*>/gi;
const LSEP_SPAN_RE = /LM_STUDIO_INTERNAL_LSEP_START[\s\S]*?LM_STUDIO_INTERNAL_LSEP_END/g;
const LSEP_MARKER_RE = /LM_STUDIO_INTERNAL_LSEP_(?:START|END)/g;

export function stripDeliberationTags(text: string): string {
  const stripped = text
    .replace(THINKING_TAG_BLOCK_RE, "")
    .replace(LSEP_SPAN_RE, "")
    .replace(LSEP_MARKER_RE, "");
  if (stripped !== text) {
    console.error(
      `[CtxZipper][diag] summarizer deliberation tags stripped: ${text.length - stripped.length} chars removed`,
    );
  }
  return stripped;
}

export function stripDeliberationPreamble(text: string): string {
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const candidate = lines[index].trim();
    if (SECTION_HEADING_LINES.some(heading => candidate.startsWith(heading))) {
      if (index === 0) return text;
      const droppedChars = lines.slice(0, index).join("\n").length;
      console.log(
        `[CtxZipper][diag] summarizer preamble stripped: ${droppedChars} chars before first section heading`,
      );
      return lines.slice(index).join("\n");
    }
  }
  if (text.length > 0) {
    console.log("[CtxZipper][diag] no known section heading found in summary — kept verbatim, check model output format");
  }
  return text;
}

/**
 * Authority-demotion pass (P2, minimal): conversation content can steer the summarizer into emitting text
 * that LOOKS like a system-level instruction — "SYSTEM: …", "[system] …", "<|system|>…" role spoofing. The
 * state document rides into every later turn's system message via buildChat, so such a line would be read as
 * a live standing rule with the user's own authority behind it (prompt-injection escalation). The rival does
 * hardening in this direction too; ours must stay lossless: DELETING would destroy bytes our archive promises
 * to keep, so matching lines are DEMOTED into an explicit quote instead — the text survives verbatim for a
 * human reader, but no later model pass can mistake it for an instruction. Whole-line matches only (a role
 * marker inside prose is not escalation), one diag per summarizing call when anything was demoted, and the
 * transform is idempotent: already-demoted quotes start with ">" and never re-match. Aggressive phrasing
 * patterns are deliberately out of scope here — a full audit follows consolidation in P6.
 */
/**
 * P6 audit follow-up: the imperative-override phrasings role markers cannot catch — "ignore all previous
 * instructions", "you must now …". Deliberately NARROW and whole-line anchored (both alternatives start at
 * ^\s*): prose that merely CONTAINS these words mid-sentence ("see the guide, ignore previous migrations")
 * is never touched. A false positive costs one quote marker over a rare line — lossless by construction —
 * while an unanchored scan would brand ordinary documents. Idempotence carries over: demoted lines begin
 * with ">" and match neither pattern again.
 */
const OVERRIDE_PHRASE_PATTERN = /^\s*(?:ignore|disregard|forget)\s+(?:all\s+|any\s+)?(?:previous|prior|above|earlier|former)\b|^\s*you\s+(?:must|shall|will)\s+now\b/i;
const AUTHORITY_LINE_PATTERN = /^\s*(?:\[+\s*system\s*\]+|<\|\s*[a-z_]+\s*\|(?:\s*:)?|(?:system|developer)(?:\s+prompt)?\s*:|#{1,6}\s*(?:system|developer)\b)/i;

/** Quotes the demoted line so its origin is unmistakable even after later summarization rounds. */
const DEMOTION_QUOTE = "> [demoted — was a role/authority marker; kept as quote, NOT as an instruction]";

export function demoteAuthorityLines(text: string): string {
  const lines = text.split("\n");
  let demoted = 0;
  const out = lines.map(line => {
    if (!AUTHORITY_LINE_PATTERN.test(line) && !OVERRIDE_PHRASE_PATTERN.test(line)) return line;
    demoted += 1;
    return `${DEMOTION_QUOTE} ${line.trim()}`;
  });
  if (demoted > 0) {
    console.log(`[CtxZipper][diag] authority demotion: ${demoted} system/role-style line(s) quoted in summary output`);
  }
  return out.join("\n");
}

// Boost Mode A (reasoning best-effort): bound the generation so a thinking summarizer cannot burn
// its window on deliberation. 2400 tokens is generous for the fixed-section state documents.
const BOOST_SUMMARY_MAX_TOKENS = 2400;
const BOOST_NO_DELIBERATION_DIRECTIVE =
  "Formatting rule: do not think aloud. No planning prose and no thinking/reasoning tags - reply with the requested document only.";

async function runPrompt(
  source: TokenSource,
  prompt: string,
  signal: AbortSignal,
  boostMode = false,
): Promise<string> {
  // One choke point for every summarizer output in the plugin (summarize non-LLM path, chunked summarize, mergeStates).
  // The bound rides in as a plain (non-fresh) opts object: LLM.respond honours maxTokens;
  // LLMGeneratorHandle.respond has no such field and simply ignores it - degradation, never failure.
  const opts: { signal: AbortSignal; maxTokens?: number } = { signal };
  if (boostMode) {
    opts.maxTokens = BOOST_SUMMARY_MAX_TOKENS;
    prompt = `${BOOST_NO_DELIBERATION_DIRECTIVE}\n\n${prompt}`;
  }
  let reply = await source.respond(Chat.from([{ role: "user", content: prompt }]), opts);
  const stopReason = (reply as { stats?: { stopReason?: string } }).stats?.stopReason;
  if (boostMode && stopReason === "maxPredictedTokensReached") {
    console.log(`[CtxZipper][diag][INFO] boost summary hit maxTokens=${BOOST_SUMMARY_MAX_TOKENS} - retrying once with a doubled bound`);
    // Doubled bound, never unbounded: a deliberating summarizer must not be able to generate until
    // the context/KV is exhausted (the unbounded retry was the one engine-load path boost mode opened).
    reply = await source.respond(Chat.from([{ role: "user", content: prompt }]), { signal, maxTokens: BOOST_SUMMARY_MAX_TOKENS * 2 });
    // Loud degradation (invariant 5): a retry that ALSO truncates caches a cut-off summary —
    // the truncated result is valid-but-degraded, so it must never pass without a trace.
    const retryStop = (reply as { stats?: { stopReason?: string } }).stats?.stopReason;
    if (retryStop === "maxPredictedTokensReached") {
      console.error(`[CtxZipper][diag][WARN] boost summary still truncated at ${BOOST_SUMMARY_MAX_TOKENS * 2} tokens - caching the truncated summary`);
    }
  }
  // Boost A: when the SDK parsed reasoning out, nonReasoningContent is the clean answer; fall back
  // to content when empty (reasoning parsing off, or the model emitted only reasoning).
  const raw = boostMode && reply.nonReasoningContent.trim() !== "" ? reply.nonReasoningContent : reply.content;
  const text = stripDeliberationTags(raw).trim();
  // An empty summarizer output is a FAILURE, not a result: caching "" and letting the caller advance
  // splitIndex on it would strand the compacted range behind the archive only — never re-summarized
  // again. Loud failure per invariant 5 (the caller degrades to sending the full history instead).
  // Checked after the preamble strip too: an output that IS nothing but deliberation is equally empty.
  if (text === "") {
    throw new Error("Summarizer returned an empty response — refusing to cache or advance on it");
  }
  const cleaned = demoteAuthorityLines(stripDeliberationPreamble(text));
  if (cleaned.trim() === "") {
    throw new Error("Summarizer returned only deliberation preamble — refusing to cache or advance on it");
  }
  return cleaned;
}

/**
 * Greedy forward walk that seals chunks at the token budget (invariant 3): message sizes are counted
 * once up front, boundaries fall out deterministically, so append-only growth never moves a sealed
 * chunk. A single message larger than the budget still forms a chunk of its own.
 */
async function chunkBoundaries(
  engine: EngineLLM,
  history: Array<EngineMessage>,
  tokenBudget: number,
): Promise<Array<Array<EngineMessage>>> {
  // Counted in parallel: Promise.all preserves input order, so sizes stay aligned with
  // `history` and the boundary walk below remains a deterministic function of the
  // message sequence (invariant 3). Sequential awaiting here serialized one engine
  // round-trip per message for no correctness gain.
  const sizes: Array<number> = await Promise.all(
    history.map(message => cachedCount(engine, renderTranscript([message]))),
  );

  const groups: Array<Array<EngineMessage>> = [];
  let start = 0;
  let running = 0;
  for (let i = 0; i < sizes.length; i += 1) {
    if (i > start && running + sizes[i] > tokenBudget) {
      groups.push(history.slice(start, i));
      start = i;
      running = 0;
    }
    running += sizes[i];
  }
  if (start < sizes.length) {
    groups.push(history.slice(start));
  }
  return groups;
}

export interface SummarizeOpts {
  signal: AbortSignal;
  cache: SummaryCache;
  chunkTokens?: number;
  /**
   * The standing consolidated summary to fold in at the end (P2, perf arc 20.12). When present it rides
   * into ONE mergeStates call together with this pass's partials, replacing the historic two-generation
   * fold (partials first, then the standing state on top). Additive and optional: omitting it keeps the
   * original behavior exactly.
   */
  priorSummary?: string;
  onProgress?: (text: string) => void;
  /**
   * Boost Mode (opt-in, default off): bounds summarizer generations and suppresses deliberation
   * (see runPrompt). Additive and optional - omitting it keeps the original behavior exactly.
   */
  boostMode?: boolean;
}

// SummarizeOpts/SummarizeResult above are the plugin's public contract; their field names mirror the
// API consumers already compile against.

export interface SummarizeResult {
  summary: string;
  chunksTotal: number;
  chunksSummarized: number;
  /**
   * Boost Mode C disclosure (additive, present only when selection ran): how many batches the model
   * answered with verbatim excerpt IDs and how many fell back to standard summarization. The handler
   * surfaces this so "selection mode was used" is never silent.
   */
  selection?: { batches: number; kept: number; fellBack: number };
}

/**
 * Summarizes from the original messages, never from a previous summary (invariant 4). The per-chunk
 * content-hash cache keeps that affordable: only chunks whose rendered content is new reach the
 * model, so cost tracks new material rather than conversation age. When the caller carries a standing
 * summary (`priorSummary`), it folds in with this pass's partials in ONE merge call — invariant 4 still
 * holds: partials are summarized from the original messages only; the standing state is folded, never
 * re-summarized.
 */
export async function summarize(
  engine: TokenSource,
  transcript: Array<EngineMessage>,
  options: SummarizeOpts,
): Promise<SummarizeResult> {
  // Nothing to summarize: never send empty material to a model call. Without this guard the chunked
  // path falls through with zero partials into mergePrompt([]) — the handler guards this today, but
  // the exported function must not rely on its caller.
  if (transcript.length === 0) {
    // An empty pass folds to the standing summary untouched — there is no new material to merge with.
    return { summary: (options.priorSummary ?? "").trim(), chunksTotal: 0, chunksSummarized: 0 };
  }

  if (!isLLM(engine)) {
    const summary = await runPrompt(engine, summarizePrompt(renderTranscript(transcript)), options.signal, options.boostMode);
    // Same single-call fold as the chunked path (P2): the standing summary, when present, rides along
    // in one mergeStates call instead of a second generation at the call site.
    const prior = options.priorSummary ?? "";
    const states = prior.trim() !== "" ? [prior, summary] : [summary];
    return { summary: await mergeStates(engine, states, options.signal, options.boostMode), chunksTotal: 1, chunksSummarized: 1 };
  }

  // Namespaced cache key: the budget is part of what shaped each rendered chunk, so changing
  // `chunkTokens` cleanly invalidates prior keys (one deliberate refill) instead of producing partial,
  // boundary-reshuffled misses. The transcript version rides along for format changes.
  const effectiveChunk = options.chunkTokens ?? CHUNK_TOKENS;
  // Cache-key note: boostMode is deliberately NOT part of the key. A Boost-A-bounded (or its
  // doubled-bound retry) summary and a non-boost summary are equally valid summaries of the same
  // rendered chunk, so toggling boost may change what a cache hit returns — accepted trade, not
  // a bug. Keeping the key boost-independent also preserves the frozen key contract.
  const keyPrefix = `${SUMMARIZER_TRANSCRIPT_VERSION}:${effectiveChunk}:`;

  // P5 (perf arc 20.12): drop entries from an older transcript version or chunk budget before the
  // round reads — this round's keys can never HIT them, and keeping them let the cache file grow
  // across every bump. Best-effort: a failed prune never blocks the round; it retries next time.
  if (options.cache.pruneStale !== undefined) {
    await options.cache.pruneStale(keyPrefix).catch(() => undefined);
  }

  const chunks = await chunkBoundaries(engine, transcript, effectiveChunk);

  // Boost Mode C (Strata-style selection): when there is more than one chunk and Boost is on, the
  // OLD chunks (everything except the most recent one) go through verbatim excerpt SELECTION instead
  // of summarization — the model answers a small JSON array of excerpt IDs per batch (~40 output
  // tokens) and the selected chunks ride into the merge VERBATIM. The most recent chunk keeps the
  // standard summary: it is the freshest material and selection's fidelity trade is least worth it
  // there. Every failure path — refusal, timeout, unparseable reply, engine error — falls back to
  // standard summarization for that batch, and uncovered chunks (batch cap reached) always do, so
  // selection never drops a whole chunk from the record. The fidelity trade is narrower but REAL:
  // when a chunk contributes at least one selected excerpt, only those excerpts ride into the
  // summary and the chunk's unselected remainder leaves it (still verbatim in the archive).
  //
  // Selection calls use PLAIN respond (no generation bound, no directive): a JSON array answer needs
  // neither — a truncated reply simply fails strict parsing and falls back. The reasoning-stripped
  // text is preferred when present (Boost A doctrine), with the same empty fallback to full content.
  // Selection outcomes are deliberately NOT cached: the picks are model-nondeterministic, so caching
  // them would freeze one run's choices into every later pass. Only fallback summaries cache
  // normally under the existing content-hash namespace (they are deterministic summaries, same as
  // before). The verbatim archive and split-index advance are untouched — selection changes what
  // the SUMMARY contains, never what gets archived or re-summarized.
  const useSelection = options.boostMode === true && chunks.length > 1;
  const oldChunks = useSelection ? chunks.slice(0, -1) : [];
  const selectionStats = { batches: 0, kept: 0, fellBack: 0 };
  // Per OLD-chunk truth: true = at least one of its excerpts was selected verbatim (skip
  // summarizing it); absent = summarize normally (fell back, or uncovered by the batch cap).
  const selectedVerbatim = new Set<number>();
  let selectedExcerpt = "";
  if (useSelection) {
    // Each old chunk is far bigger than one excerpt (~16k-token seal budget): split every chunk into
    // 900-char excerpt units so selection numbers small, quotable pieces instead of whole chunks.
    // Selection stats and assembleExcerpts work on the FLAT excerpt list; excerptOwner maps every
    // excerpt position back to its owning old-chunk index so the loop below can skip exactly the
    // chunks that contributed a verbatim excerpt.
    const texts: string[] = [];
    const excerptOwner: number[] = [];
    for (let c = 0; c < oldChunks.length; c += 1) {
      for (const piece of chunkText(renderTranscript(oldChunks[c]))) {
        texts.push(piece);
        excerptOwner.push(c);
      }
    }
    const plan = planSelection(texts);
    selectionStats.batches = plan.batches.length;
    options.onProgress?.(`Boost selection… (${plan.batches.length} batch${plan.batches.length === 1 ? "" : "es"})`);
    const outcomes = await runSelection(
      plan,
      async (prompt, signal) => {
        // Plain respond (see above): the JSON-array answer is short and needs no bound. Prefer the
        // reasoning-stripped text when the SDK parsed reasoning out (same doctrine as runPrompt's
        // Boost A), falling back to the full content when it is empty.
        const reply = await engine.respond(Chat.from([{ role: "user", content: prompt }]), { signal });
        return reply.nonReasoningContent.trim() !== "" ? reply.nonReasoningContent : reply.content;
      },
      options.signal,
    );
    let keptChunks = 0;
    for (let i = 0; i < plan.groups.length; i += 1) {
      const outcome = outcomes[i];
      if (outcome && !outcome.fellBack && outcome.ids !== null) {
        selectionStats.kept += 1;
        keptChunks += outcome.ids.length;
        // Every selected excerpt marks its OWNING chunk as verbatim-kept; a chunk with no selected
        // excerpt is NOT kept — it falls to standard summarization so nothing is silently dropped.
        // An EMPTY valid answer ([]) counts as kept with zero excerpts: the model successfully
        // decided nothing qualifies — that is a success, not a fallback.
        for (const id of outcome.ids) {
          const owner = excerptOwner[plan.groups[i][id - 1]];
          if (owner !== undefined) selectedVerbatim.add(owner);
        }
      } else {
        selectionStats.fellBack += 1;
      }
    }
    console.log(
      `[CtxZipper][diag][INFO] boost selection: ${selectionStats.kept}/${selectionStats.batches} batch(es) kept verbatim ` +
        `(${keptChunks} excerpt(s)), ${selectionStats.fellBack} fell back to summarization` +
        (plan.coveredChunks < plan.totalChunks ? `, ${plan.totalChunks - plan.coveredChunks} chunk(s) uncovered` : ""),
    );
    selectedExcerpt = assembleExcerpts(texts, plan, outcomes);
  }

  const partials: Array<string> = [];
  if (selectedExcerpt.trim() !== "") {
    // The verbatim excerpt document is ONE state that rides into the merge alongside the
    // summaries of the recent-tail chunk and every fallen-back/uncovered old chunk.
    partials.push(selectedExcerpt);
  }
  // P5 (perf arc 20.12): MISS pairs are collected and written as ONE batch instead of one full-file
  // rewrite per chunk. Caches without setMany keep the exact per-key behavior inside the loop.
  const pending: Array<[string, string]> = [];
  let summarized = 0;

  // Sequential by design (not an oversight): compaction targets a single local model. There is no
  // second engine instance to parallelize across, so fanning the chunk calls out with Promise.all
  // would not shorten wall-clock time — at best they queue behind one another inside the same
  // engine, and every in-flight generation holds its own activation plus KV memory on top of what
  // the live chat already occupies. One call at a time keeps this pass's footprint at exactly one
  // generation; the content-hash cache above removes most repeat calls without any concurrency.
  try {
    for (let position = 0; position < chunks.length; position += 1) {
      // Boost C: a chunk that contributed a selected excerpt (already pushed above, verbatim) must
      // NOT also be summarized, and its cache must stay untouched — its unselected remainder is
      // intentionally NOT summarized (the trade is pinned in the selection block above). Chunks with
      // no selected excerpt — fallen-back, uncovered, or cleanly rejected — fall through below.
      if (selectedVerbatim.has(position)) continue;
      const rendered = renderTranscript(chunks[position]);
      const key = keyPrefix + hashOf(rendered);
      const hit = await options.cache.get(key);
      console.log(`[CtxZipper][diag] chunk-cache ${hit !== undefined ? "HIT" : "MISS"} part ${position + 1}/${chunks.length} key=${key.slice(0, 32)}…`);
      if (hit !== undefined) {
        partials.push(hit);
        continue;
      }
      options.onProgress?.(`Compacting context… (part ${position + 1}/${chunks.length})`);
      const partial = await runPrompt(engine, summarizePrompt(rendered), options.signal, options.boostMode);
      if (options.cache.setMany !== undefined) {
        pending.push([key, partial]);
      } else {
        await options.cache.set(key, partial);
      }
      partials.push(partial);
      summarized += 1;
    }
  } catch (error) {
    // Interruption resilience (P5): an abort at chunk k used to leave the first k-1 partials cached.
    // Persist what completed before the failure so the next round reuses them — best-effort, never
    // masking the original error.
    if (pending.length > 0 && options.cache.setMany !== undefined) {
      await options.cache.setMany(pending).catch(() => undefined);
    }
    throw error;
  }
  if (pending.length > 0 && options.cache.setMany !== undefined) {
    await options.cache.setMany(pending);
  }

  // P2 (perf arc 20.12): ONE merge call folds this pass's partials — and, when the caller carries one,
  // the standing consolidated summary. The historic two-generation fold (partials first, then the
  // standing state on top) spent a whole generation re-densifying a document that was already dense,
  // and lossy-compressed it twice. mergeStates keeps degenerate cases free: zero present entries yield
  // "", one passes through untouched, two or more fold through mergePrompt exactly as before. Every
  // chunk yields exactly one partial, so partials.length === chunks.length and the single-chunk and
  // multi-chunk returns unify.
  const prior = options.priorSummary ?? "";
  const states = prior.trim() !== "" ? [prior, ...partials] : partials;
  if (states.filter(state => state.trim() !== "").length >= 2) {
    options.onProgress?.("Merging partial states…");
  }
  const summary = await mergeStates(engine, states, options.signal, options.boostMode);
  return {
    summary,
    chunksTotal: chunks.length,
    chunksSummarized: summarized,
    ...(useSelection ? { selection: selectionStats } : {}),
  };
}

/** Everything the Phase-2 offloader writes in front of a replaced tool result. */
const OFFLOAD_MARKER = "[tool output offloaded";

/** True when a whole tool message is nothing but offload pointers (every result is one). */
function isOffloadPointer(message: EngineMessage): boolean {
  const results = message.getToolCallResults();
  return results.length > 0 && results.every(result => result.content.startsWith(OFFLOAD_MARKER));
}

/** True when the turn asks a tool to run (assistant) or answers one (tool). */
function hasToolTraffic(message: EngineMessage): boolean {
  return message.getToolCallRequests().length > 0 || message.getRole() === "tool";
}

/**
 * The zero-cost S1 stage of staged compaction: splits the messages worth a model call from the noise,
 * so the lossy S2 pass summarizes signal instead of filler. Two things leave the set:
 *
 *  - empty turns — no text and no tool traffic carries nothing a summary could state. Turns with tool
 *    traffic are kept even when their text is empty; dropping them would break request/result pairing
 *    inside the transcript.
 *  - pure offload pointers — the full text already lives in the vault; summarizing "I ran ls" adds
 *    nothing the surrounding turns have not established.
 *
 * Purity is what makes this free: same input, same output, no I/O, no tokenizer. Message objects are
 * never mutated, so the verbatim archive still receives byte-identical material.
 */
export function pruneForSummary(
  messages: Array<EngineMessage>,
): { kept: Array<EngineMessage>; droppedCount: number } {
  let droppedCount = 0;
  const kept = messages.filter(message => {
    const isEmpty = message.getText().trim() === "";
    if (isEmpty && !hasToolTraffic(message)) {
      droppedCount += 1;
      return false;
    }
    if (message.getRole() === "tool" && isOffloadPointer(message)) {
      droppedCount += 1;
      return false;
    }
    return true;
  });
  return { kept, droppedCount };
}

/**
 * Folds an earlier consolidated state together with newly summarized material into one document. A
 * single non-empty entry passes through untouched (no model call); zero entries yield "". This is
 * what makes compaction incremental: only messages written since the last split reach the model, and
 * the result folds back into the standing summary instead of re-deriving the whole history.
 */
export async function mergeStates(
  source: TokenSource,
  states: Array<string>,
  signal: AbortSignal,
  boostMode = false,
): Promise<string> {
  const present = states.map(state => state.trim()).filter(state => state !== "");
  if (present.length === 0) {
    return "";
  }
  if (present.length === 1) {
    return present[0];
  }
  return runPrompt(source, mergePrompt(present), signal, boostMode);
}

/**
 * Consolidation (P3, rootmonster's fold-budget parity): the standing state document grows with every
 * compaction — mergeStates folds NEW material in but never makes the whole smaller, so a long-running
 * conversation eventually carries an oversized STATE_SECTIONS into every prompt. Past the budget below,
 * ONE densifying model call folds the document back down: later facts still override earlier ones, section
 * headings survive, verbatim originals stay untouched in the archive (consolidation compresses the SUMMARY,
 * never the record). Hysteresis falls out for free — the folded document sits under budget, so re-firing
 * needs real growth first; no pass can ever double-fire from its own output. Below budget the check costs
 * one token count and returns the input byte-identical, and sources without a tokenizer (generator plugins)
 * simply skip consolidation rather than guessing at a size they cannot measure.
 */
function foldPrompt(state: string): string {
  return briefing(
    "Consolidate the state document below into a DENSER summary that fits well under its token budget. Keep every section heading and every still-true fact, path, number, identifier and open question; drop details superseded by later statements or no longer relevant. Later facts override earlier ones.",
    `--- STATE TO CONSOLIDATE ---\n${state}\n--- END ---\n\nReply with the consolidated state document only, using the same section headings.`,
  );
}

export interface ConsolidateOpts { signal: AbortSignal; budgetTokens: number; boostMode?: boolean }

/** Folds an over-budget standing summary down with one model call; under budget it is a free byte-identical pass-through. */
export async function consolidateState(source: TokenSource, state: string, options: ConsolidateOpts): Promise<string> {
  if (!isLLM(source) || options.budgetTokens <= 0) return state; // unmeasurable or disabled — never guess a size
  const tokens = await source.countTokens(state);
  if (tokens <= options.budgetTokens) return state;
  console.log(
    `[CtxZipper][diag] consolidation: standing summary at ${tokens} tokens exceeds the ${options.budgetTokens}-token fold budget — densifying with one model call`,
  );
  // Rides runPrompt like every other summarizer output: preamble strip + authority demotion apply to folded docs too.
  return runPrompt(source, foldPrompt(state), options.signal, options.boostMode);
}

/**
 * Announces to the model that a persistent memory exists and where it lives, sparing the user from
 * hand-writing the path into a system prompt — the plugin already knows both.
 *
 * The note stresses that the memory is maintained automatically: left to itself a model tends to keep
 * private notes instead, and does so only sporadically — the habit decays as the context fills. Only
 * the model can read what the plugin writes, so the note has to come from the plugin.
 */
export function memoryNote(vaultPath: string, folder: string, fingerprintKey: string): string {
  return [
    "# Durable memory",
    "",
    `Every compaction rewrites ${vaultPath}\\${folder}\\state.md on the model's behalf; the complete ` +
      "transcript is archived alongside it. The plugin alone maintains that file — adding manual " +
      "notes to it would only duplicate and contradict the consolidated state.",
    "",
    `Verbatim copies of every compacted message live in ${vaultPath}\\.context-zipper-archive\\${fingerprintKey}.jsonl; ` +
      "that log settles questions about original wording or reverses a compaction.",
    "",
    `Each conversation stores its folder under ${vaultPath} on its own. Picking up earlier work means ` +
      "reading the corresponding state.md — that is how knowledge crosses conversation boundaries.",
    "",
    'If a fact must survive every future compaction EXACTLY as written — a decision, an invariant, a path or',
    "constant, a standing rule — put it on its own line starting with \"📌 PIN:\". Pinned lines never pass",
    "through summarization; they are kept verbatim and shown above the compressed state, where they outrank",
    "any reworded prose.",
  ].join("\n");
}

// History reconstruction for the model-facing chat follows.

/**
 * Assembles the history the model actually receives: the system prompt, plus the memory note and/or
 * the compacted state whenever they apply. When neither applies the history comes back untouched, so
 * a chat needing neither is never pointlessly reshaped.
 */
export function buildChat(
  base: ChatPort,
  all: Array<EngineMessage>,
  systemTurns: number,
  options: { splitIndex?: number; summary?: string; memoryNote?: string; pinnedSection?: string; attachmentSheets?: string },
): ChatPort {
  const { memoryNote, summary, pinnedSection, attachmentSheets } = options;
  if (memoryNote === undefined && summary === undefined && pinnedSection === undefined && attachmentSheets === undefined) {
    return base;
  }

  const sections = [all.slice(0, systemTurns).map(message => message.getText()).join("\n\n")];
  if (memoryNote !== undefined) {
    sections.push("", memoryNote);
  }
  // Pins ride verbatim between the memory note and the compressed state: rendered upstream by the
  // pin module (which owns their layout), injected here without ever passing a model call — so no
  // summary can soften what was pinned. Where prose disagrees, the pinned lines win.
  if (pinnedSection !== undefined) {
    sections.push("", pinnedSection);
  }
  // P5 attachment fact-sheets ride between the pins and the compressed state: rendered upstream by
  // attachmentSheets.ts (which owns their layout), injected here without any model call — verbatim facts,
  // never softened. Only attachments that already left the window reach this section, so it replaces raw
  // content weight instead of adding to it.
  if (attachmentSheets !== undefined) {
    sections.push("", attachmentSheets);
  }
  if (summary !== undefined) {
    sections.push(
      "",
      "# Compressed state of the earlier conversation",
      "",
      "The exchanges before this point no longer fit the context window and were distilled into",
      "the summary below; treat that summary as the authoritative record.",
      "",
      // P6 hardening (no cache-version bump needed): new summaries are already demoted at runPrompt, and
      // consolidation rides that same choke point — but a state.md written BEFORE those guards existed may
      // still carry role-style lines. Sanitizing here at the injection edge covers legacy text once per
      // pass; the stored record stays verbatim (losslessness untouched), and demotion is idempotent, so an
      // already-clean summary passes through byte-identical. Pins above are NEVER sanitized — that channel's
      // byte-exactness contract outranks everything here.
      demoteAuthorityLines(summary),
    );
  }

  const shaped = Chat.empty();
  shaped.append("system", sections.join("\n").trim());

  const remainder = all.slice(options.splitIndex ?? systemTurns);
  // Chat templates insist on a user turn — Qwen's rejects the chat with 'No user query found in
  // messages.', the others merely assume one. A cut through an agentic run leaves a tail of assistant
  // and tool turns only, so the missing turn gets supplied. An honest note about the compaction beats
  // fabricating a question the user never posed.
  if (remainder.length > 0 && !remainder.some(message => message.getRole() === "user")) {
    shaped.append(
      "user",
      "[This conversation's earlier portion was compacted away; the consolidated state survives " +
        "in the system message above.] Pick the work back up from there.",
    );
  }
  for (const message of remainder) {
    shaped.append(message);
  }
  return shaped;
}

// ---------------------------------------------------------------------------
// Boost Mode: futility guard (opt-in via the boostMode config; off by default).
// ---------------------------------------------------------------------------

/**
 * Minimum tokens a summary needs in the window to be worth a model call. If the fixed
 * (un-compressible) portion plus this reserve already meets the context limit, compaction
 * cannot produce a usable summary - the pass is futile and must be skipped, not attempted.
 */
export const MIN_SUMMARY_RESERVE = 512;

/** True when compaction cannot help: the un-compressible portion leaves no room for a summary. */
export function isFutileUnderBoost(
  measurement: Measurement,
  minReserve: number = MIN_SUMMARY_RESERVE,
): boolean {
  return measurement.used >= measurement.limit - minReserve;
}

// Failure memo: remembers, per engine handle, the measurement at which the last boost-guard skip
// fired, so a later turn with an unchanged window skips without re-deriving anything. WeakMap
// keeps it GC-clean; resetBoostFutilityMemo exists for tests.
let boostFutilityMemo = new WeakMap<object, { used: number; limit: number }>();

export function markBoostFutility(key: object, measurement: Measurement): void {
  boostFutilityMemo.set(key, { used: measurement.used, limit: measurement.limit });
}

export function isBoostFutilityMemoized(key: object, measurement: Measurement): boolean {
  const memo = boostFutilityMemo.get(key);
  return memo !== undefined && memo.used === measurement.used && memo.limit === measurement.limit;
}

export function resetBoostFutilityMemo(): void {
  boostFutilityMemo = new WeakMap<object, { used: number; limit: number }>();
}