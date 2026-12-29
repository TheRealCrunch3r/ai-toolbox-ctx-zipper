/**
 * Commands — the manual surface (#compress #compact #usage) that the act() blocker rules out
 * for AUTO compaction mid-task. A typed command is different: the USER decides, not the engine, so it
 * is always available regardless of rounds or templates. Only the "#" prefix is a command; a leading
 * "/" is ordinary prose and never fires anything.
 *
 * Detection is deliberately strict — only the FIRST WORD of the most recent USER message counts,
 * case-insensitive, exact-match against the table below. "let's #compact later" is prose, not a
 * command; "#compaction plan" is a different word; a command buried in an older message was already
 * answered (or never reached the model) and must never re-fire behind a newer message.
 *
 * A command never reaches the model: the handler answers locally with a Context-labelled block
 * (includeInContext: false, like every other note here) and returns without a prediction — no tokens,
 * no stats footer, no measurement relay. Every figure in a report is measured or an explicit refusal.
 */

/** What the handler can answer locally: a forced compaction, or a usage report. */
export type SlashCommand = "compact" | "usage";

/**
 * Recognized first words (lowercased). "#compress" is the canonical compaction alias and "#compact"
 * the same action under its shorter name; "#usage" reports the window. Only "#" is a command prefix —
 * a leading "/" is prose and is never recognized.
 */
const COMMANDS: ReadonlyMap<string, SlashCommand> = new Map([
  ["#compact", "compact"],
  ["#compress", "compact"],
  ["#usage", "usage"],
]);

/** The message surface detection needs — the SDK's ChatMessage answers both, and the test fakes do too. */
export interface CommandMessage {
  getRole(): string;
  getText(): string;
}

/**
 * Finds the command carried by the most recent USER message, if any. Skips tool/assistant messages so
 * a tool result between the command and the end of history cannot hide it; stops at the first user
 * message found, so an older command can never re-fire behind a newer non-command message.
 */
export function detectCommand(messages: Array<CommandMessage>): SlashCommand | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.getRole() !== "user") continue;
    const text = message.getText().trim();
    // The newest user input is empty: nothing was asked, nothing to answer — never reach back for an
    // older command (it was already answered, or never reached the model, and re-firing would lie).
    if (text === "") return undefined;
    return COMMANDS.get(text.split(/\s+/)[0].toLowerCase());
  }
  return undefined;
}

/**
 * What a forced prep pass achieved. The #compact report is built from this, never from guesses:
 * `compacted` says whether the summarize pipeline actually ran; `skipped` names why it did not;
 * the token figures are the measurements this pass already paid for.
 */
export interface CompactionOutcome {
  /** True = the summarize pipeline ran and produced a new window this round. */
  compacted: boolean;
  /** Why a forced pass produced nothing: measurement/archive degradation, no cut, failure, or no tokenizer. */
  skipped?:
    | "empty-delta"
    | "no-split"
    | "measurement-unavailable"
    | "archive-failed"
    | "archive-paused"
    | "failed"
    | "no-tokenizer"
    | "in-flight";
  /** Measured window fill before/after — present whenever a measurement existed. */
  tokensBefore?: number;
  tokensAfter?: number;
  /** Compaction ran, but the verbatim tail still exceeds the window on its own. */
  stillTooBig?: boolean;
}

/** The #compact answer. Every line is a measured figure or an explicit refusal — never a guess. */
export function buildCompactReport(outcome: CompactionOutcome | undefined): string {
  if (outcome === undefined || outcome.skipped === "no-tokenizer") {
    return (
      "#compact — this model handle cannot measure context (generator plugin), so compaction is " +
      "unavailable for this chat: compaction needs a tokenizer the engine exposes."
    );
  }
  if (!outcome.compacted) {
    if (outcome.skipped === "empty-delta") {
      return (
        "#compact — nothing new to compress: no messages arrived since the last compaction, so the " +
        "window already carries the consolidated state. Forcing would re-summarize what is already summarized."
      );
    }
    if (outcome.skipped === "no-split") {
      return (
        "#compact — no safe cut point found: every candidate cut would orphan a tool result from its " +
        "request, so nothing could be compacted without breaking tool pairing."
      );
    }
    if (outcome.skipped === "measurement-unavailable") {
      return (
        "#compact — measurement unavailable or invalid; compaction was skipped and the original history " +
        "will be kept. No empty-window or zero-token assumption was made."
      );
    }
    if (outcome.skipped === "archive-failed") {
      return (
        "#compact — archive append failed; compaction was skipped and the original history will be kept. " +
        "No archive state or compaction record was saved."
      );
    }
    if (outcome.skipped === "archive-paused") {
      return (
        "#compact — archive is paused at its size cap; compaction was skipped and the original history " +
        "will be kept. No archive state or compaction record was saved."
      );
    }
    if (outcome.skipped === "failed") {
      return (
        "#compact — compaction failed this round; the next real reply will send the full history instead " +
        "(the error is in the dev console; the red status line above carries it when status is on)."
      );
    }
    return "#compact — nothing could be compacted this round.";
  }
  const figures =
    outcome.tokensBefore !== undefined && outcome.tokensAfter !== undefined
      ? ` ${outcome.tokensBefore} → ${outcome.tokensAfter} tokens.`
      : "";
  if (outcome.stillTooBig) {
    return (
      `#compact — forced compaction ran, but the window still exceeds its limit.${figures} The recent ` +
      'messages kept verbatim are too large on their own — lower "Recent context kept verbatim", or ask the tools for less output.'
    );
  }
  return (
    `#compact — forced compaction ran.${figures} The next reply carries the consolidated state instead ` +
    "of the summarized history."
  );
}