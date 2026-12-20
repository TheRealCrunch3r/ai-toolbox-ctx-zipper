import { type ChatMessage } from "@lmstudio/sdk";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { readJsonMemo, withFileLock, writeJsonAtomic } from "./fileStore";
import { renderTranscript } from "./compaction";

/**
 * Resolves the per-plugin data area LM Studio reserves under its extensions tree:
 * <home>/.lmstudio/extensions/data/<author>/<plugin>. Author and plugin name are derived at runtime from
 * where this bundle is installed (the CJS __dirname), so no user- or machine-specific path ever ends up
 * hardcoded — only os.homedir() contributes a root. LM Studio keeps per-extension data as a sibling of
 * the plugins/ tree, which is what makes the location stable across updates and reinstalls.
 */
function pluginDataDir(): string {
  // Installed layout: <home>/.lmstudio/extensions/plugins/<author>/<plugin>/(bundle)
  const author = path.basename(path.resolve(__dirname, "..", ".."));
  const pluginName = path.basename(path.resolve(__dirname, ".."));
  return path.join(os.homedir(), ".lmstudio", "extensions", "data", author, pluginName);
}

/**
 * Which directory the compaction records live in when no archive folder is configured: this plugin's own
 * data area (see pluginDataDir). That is what lets a conversation be "remembered" across restarts —
 * without it every reload or toggle would force a full re-summarization of its history, because the
 * in-process map alone dies with the process.
 *
 * Exported so archiveStore.ts resolves its fallback location from exactly one rulebook: two stores that
 * disagree about where "no vault configured" means would split one conversation's memory across two places.
 */
export function stateDir(vaultPath: string): string {
  if (vaultPath !== "") return vaultPath;
  // Dev-mode guard: run via `lms dev` straight from the source tree, __dirname is not under
  // .../extensions/plugins and deriving a path here would produce nonsense — fall back to plain home.
  const pluginsDir = path.basename(path.resolve(__dirname, "..", "..", ".."));
  if (pluginsDir !== "plugins") return path.join(os.homedir(), ".lmstudio");
  return pluginDataDir();
}

const STATE_FILE_NAME = "ai-toolbox-ctx-zipper.json";

function stateFile(dir: string): string {
  return path.join(dir, STATE_FILE_NAME);
}

export interface CompactionRecord {
  splitIndex: number;
  summary: string;
  compactedAt: string;
}

/** One record per conversation key. Persisting it is what stops a restart from re-summarizing the next message's history. */
type StateFile = Record<string, CompactionRecord>;

export async function loadState(dir: string): Promise<StateFile> {
  const file = stateFile(dir);
  // Stat-validated memo (fileStore.readJsonMemo): an unchanged state file skips read+parse entirely —
  // every post consults this file, and it only changes when a compaction saves. The per-record shape
  // guard still runs below, and the fresh map keeps saveState's `state[key] = record` away from the
  // cached parse. A corrupt file (e.g. content `null`) still degrades to {} instead of handing back a
  // value whose `[key]` access throws outside any try/catch downstream.
  const parsed = await readJsonMemo(file);
  const state: StateFile = {};
  if (parsed !== undefined) {
    for (const [key, value] of Object.entries(parsed)) {
      if (value !== null && typeof value === "object") state[key] = value as CompactionRecord;
    }
  }
  return state;
}

export async function saveState(dir: string, key: string, record: CompactionRecord): Promise<void> {
  // Serialized per file + atomic: two concurrent saves (different keys) would otherwise both read the
  // same old state and the second write would lose the first record; a crash mid-write would leave a
  // truncated file that every load swallows as empty.
  await withFileLock(stateFile(dir), async () => {
    const state = await loadState(dir);
    state[key] = record;
    await writeJsonAtomic(stateFile(dir), state);
  });
}

// Module-level fallback map for the same reason as the summary cache exists: without it a chat that has
// no archive folder configured would forget every compaction and re-summarize its entire history on each message.
const memoryState = new Map<string, CompactionRecord>();

/** Returns the last compaction of one conversation. Disk is always consulted — disk is the copy that survived whatever reload happened in between; within a single live run the map wins ties (its write may not have flushed yet). */
export async function loadRecord(vaultPath: string, key: string): Promise<CompactionRecord | undefined> {
  const dir = stateDir(vaultPath);
  const fromDisk = (await loadState(dir))[key];
  const fromMemory = memoryState.get(key);
  if (fromMemory !== undefined && (fromDisk === undefined || fromMemory.compactedAt >= fromDisk.compactedAt)) {
    return fromMemory;
  }
  return fromDisk;
}

export async function saveRecord(vaultPath: string, key: string, record: CompactionRecord): Promise<void> {
  memoryState.set(key, record);
  const dir = stateDir(vaultPath);
  // Intentionally best-effort: a failing write (read-only profile, full disk) must never cost the user their message — in that case this run simply degrades to plain in-memory behavior.
  await saveState(dir, key, record).catch(() => {});
}

/** Local timestamp in the YYYY-MM-DD-HHMMSS shape used for transcript file names. */
function stamp(date: Date): string {
  const p = (n: number) => `${n}`.padStart(2, "0");
  return [date.getFullYear(), p(date.getMonth() + 1), p(date.getDate())].join("-") +
    `-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

export interface ArchiveResult {
  transcriptFile: string;
  stateFile: string;
  /** Bytes written for both artifacts — observability only, so the status line can name the archive size. */
  bytesWritten: number;
}

/**
 * Writes out the two halves of a conversation's memory: the verbatim transcript of everything that is about to leave context, and the consolidated state note. The transcript is what makes compaction non-destructive — nothing gets lost, it simply stops being part of the prompt.
 *
 * Each conversation gets its own folder: starting a fresh chat is not a continuation of an old one, so its memory does not belong in a shared pile. Mixing several projects into flat Logs/ or Projects/ directories makes the vault unreadable and risks picking up the wrong state file. Resuming an earlier chat remains a deliberate act — the user points the model at that folder.
 */
export async function archive(
  vaultPath: string,
  folder: string,
  summary: string,
  compactedMessages: Array<ChatMessage>,
): Promise<ArchiveResult> {
  const at = new Date();
  const chatFolder = path.join(vaultPath, folder);
  await fs.mkdir(chatFolder, { recursive: true });

  const transcriptName = `transcript-${stamp(at)}`;
  const transcriptFile = path.join(chatFolder, `${transcriptName}.md`);
  const stateNoteFile = path.join(chatFolder, "state.md");

  const count = compactedMessages.length;
  const transcriptText = [
    "---",
    `created: ${at.toISOString()}`,
    `conversation: ${folder}`,
    `messages: ${count}`,
    "tags: [lmstudio, ctx-zipper-transcript]",
    "---",
    "",
    `# Compacted conversation — ${at.toLocaleString()}`,
    "",
    `The ${count} messages below left the model's context and were replaced by the consolidated`,
    "state in [[state]]. Nothing was deleted — everything is preserved further down.",
    "",
    renderTranscript(compactedMessages),
  ].join("\n");

  const stateText = [
    "---",
    `updated: ${at.toISOString()}`,
    `conversation: ${folder}`,
    "tags: [lmstudio, ctx-zipper-state]",
    "---",
    "",
    "# Consolidated conversation state",
    "",
    `Last compaction: ${at.toLocaleString()}`,
    `Most recent transcript: [[${transcriptName}]]`,
    "",
    "To pick this work up in a fresh chat, have the model read this note first.",
    "",
    "---",
    "",
    summary,
  ].join("\n");

  await fs.writeFile(transcriptFile, transcriptText, "utf8");
  await fs.writeFile(stateNoteFile, stateText, "utf8");

  const bytesWritten = Buffer.byteLength(transcriptText, "utf8") + Buffer.byteLength(stateText, "utf8");
  return { transcriptFile, stateFile: stateNoteFile, bytesWritten };
}
