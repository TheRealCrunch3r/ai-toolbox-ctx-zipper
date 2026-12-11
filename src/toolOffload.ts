import { type ChatMessage, ChatMessage as SdkChatMessage } from "@lmstudio/sdk";
import * as fs from "fs/promises";
import * as path from "path";
import { stateDir } from "./archive";
import { hashOf } from "./compaction";

/**
 * Tool-output offloading (Redis context-compaction reference, phase 2): a tool result that dwarfs the
 * question it answers does not belong in the prompt. Above the threshold below its verbatim text moves to
 * <offloadRoot>/<hash>.txt and the model sees a pointer plus a short preview — enough to decide whether it
 * needs the file, without paying for every byte of hex on every following request.
 *
 * Design points that keep this safe:
 *  - The file name is the content hash (same bytes → same file): re-offloading is free and two chats that
 *    ran the same tool converge on one copy instead of hoarding duplicates.
 *  - Tool pairing survives: a result message is rebuilt through ChatMessage.from with its original
 *    toolCallId intact, so no backend ever sees an orphaned result (isSafeCut's invariant, preserved).
 *  - Best-effort like the rest of this plugin: any failure returns the ORIGINAL messages untouched and
 *    sets degraded — offloading may save tokens, it must never cost a reply.
 */

/** Results at or below this size in UTF-8 bytes stay inline; above it they are candidates for offload. */
export const OFFLOAD_THRESHOLD_BYTES = 8000;

/** How much of an offloaded result's head the pointer quotes, so the model can recognise the output. */
const PREVIEW_CHARS = 400;

/** The literal head of every offload pointer — exported so the rehydrator parses exactly what this file writes. */
export const POINTER_MARKER = "[tool output offloaded";

function offloadRoot(vaultPath: string): string {
  // Same rulebook as the state/archive stores: vault when configured, else this plugin's data area.
  return path.join(stateDir(vaultPath), ".context-zipper-offload");
}

/**
 * Ceiling for the whole offload store (UTF-8 bytes summed across `.txt` files). Past it, the oldest
 * files lose their way to the landfill first — same order a cursor would evict in. One knob on
 * purpose: zero-config means the number lives here, and anyone who needs another value can set
 * `vaultPath` aside and edit this constant once.
 */
const RETENTION_CAP_BYTES = 50 * 1024 * 1024; // 50 MiB

/** What a retention pass actually did — shaped for the log line, not for algorithmics. */
export interface RetentionReport {
  deleted: number;
  freedBytes: number;
}

interface TrackedFile {
  name: string;
  path: string;
  bytes: number;
  mtimeMs: number;
}

/**
 * Keeps the offload store bounded. Returns undefined when there is nothing to report (no directory
 * yet, empty, or within cap) so the common round costs one readdir and a few stats — the same
 * measure() call this runs alongside already dwarfs it, which is also why it only ever needs a log line.
 */
async function enforceRetention(root: string): Promise<RetentionReport | undefined> {
  let entries: Array<{ name: string }>;
  try {
    const listing = await fs.readdir(root, { withFileTypes: true });
    // Names only — a vanished or renamed entry between calls can never turn into a deleted directory.
    entries = listing.filter(e => e.isFile()).map(e => ({ name: e.name }));
  } catch {
    return undefined; // No directory (or unreadable) — nothing this pass has written to protect.
  }

  const files: Array<TrackedFile> = [];
  let totalBytes = 0;
  for (const entry of entries) {
    if (!entry.name.endsWith(".txt")) continue;
    const full = path.join(root, entry.name);
    try {
      const stat = await fs.stat(full);
      files.push({ name: entry.name, path: full, bytes: Number(stat.size), mtimeMs: Number(stat.mtimeMs) });
      totalBytes += stat.size;
    } catch {
      // Vanished between readdir and now — the answer to "is it there" is no either way.
    }
  }

  if (files.length === 0 || totalBytes <= RETENTION_CAP_BYTES) {
    return undefined;
  }

  // Oldest first: the files most likely to be untouched by current pointers just moved on anyway.
  files.sort((a, b) => a.mtimeMs - b.mtimeMs);

  let freedBytes = 0;
  const deletedNames: string[] = [];
  for (const file of files) {
    if (totalBytes - freedBytes <= RETENTION_CAP_BYTES) break;
    try {
      await fs.unlink(file.path);
      freedBytes += file.bytes;
      totalBytes -= file.bytes; // keep the running total honest for the log line only
      deletedNames.push(file.name);
    } catch (error) {
      console.log("[CtxZipper][diag] Retention: could not delete " + file.path + " — " + String(error));
    }
  }

  if (deletedNames.length === 0) {
    return undefined;
  }

  const removedNote = deletedNames.length <= 3 ? ` [${deletedNames.join(", ")}]` : "";
  console.log(
    `[CtxZipper][diag] Retention: offload store over the ${(RETENTION_CAP_BYTES / (1024 * 1024)).toFixed(0)} MiB cap — ` +
      `removed ${deletedNames.length} file(s)${removedNote}, freed ~${Math.round(freedBytes / 1024)} KiB`,
  );
  return { deleted: deletedNames.length, freedBytes };
}

export interface OffloadStats {
  /** How many result payloads were replaced by a pointer this pass. */
  offloaded: number;
  /** UTF-8 bytes that left the prompt (approximately what the window gained back). */
  savedBytes: number;
  /** true when writing failed — messages then stay verbatim, reported rather than thrown. */
  degraded: boolean;
  /** Set when the retention pass deleted old offload files this round (undefined = nothing done). */
  pruned?: RetentionReport;
}

export interface OffloadResult {
  messages: Array<ChatMessage>;
  stats: OffloadStats;
}

/** One pointer body: what left, where it lives, and enough of its head to recognise it. */
function pointerText(relativeFile: string, bytes: number, hash: string, fullText: string): string {
  const preview = fullText.slice(0, PREVIEW_CHARS);
  return [
    // hashOf yields a 16-hex-char slice of SHA-256 — labelled plainly so nobody mistakes it for the full digest.
    `[tool output offloaded — ${bytes} bytes, content-hash ${hash}]`,
    `Full text saved to: ${relativeFile}`,
    "Read that file if this result is needed; do not guess its contents.",
    "--- first " + PREVIEW_CHARS + " characters ---",
    preview,
  ].join("\n");
}

/**
 * Walks the messages from `fromIndex` on and replaces oversized tool results with pointers. Returns a new
 * array (the caller's is untouched); messages without an oversized result are passed through by reference,
 * so unchanged history keeps its object identity — which matters because buildChat's KV-cache-friendly
 * prefix reuse compares what the window looks like between turns.
 */
export async function offloadLargeToolResults(
  vaultPath: string,
  messages: Array<ChatMessage>,
  fromIndex: number,
): Promise<OffloadResult> {
  const stats: OffloadStats = { offloaded: 0, savedBytes: 0, degraded: false };
  const out = messages.slice();
  try {
    const root = offloadRoot(vaultPath);
    let dirReady = false;

    for (let i = Math.max(0, fromIndex); i < out.length; i++) {
      const message = out[i];
      if (message.getRole() !== "tool") continue;
      const results = message.getToolCallResults();
      if (results.length === 0) continue;

      let touched = false;
      const parts: Array<{ type: "toolCallResult"; toolCallId?: string; content: string }> = [];
      for (const result of results) {
        const bytes = Buffer.byteLength(result.content, "utf8");
        if (bytes <= OFFLOAD_THRESHOLD_BYTES) {
          parts.push({ ...(result.toolCallId !== undefined ? { toolCallId: result.toolCallId } : {}), type: "toolCallResult", content: result.content });
          continue;
        }
        const hash = hashOf(result.content);
        const fileName = `${hash}.txt`;
        if (!dirReady) {
          await fs.mkdir(root, { recursive: true });
          dirReady = true;
        }
        const file = path.join(root, fileName);
        // Same content → same file: an existing copy is already exactly this text, so skip the write.
        try {
          await fs.access(file);
        } catch {
          await fs.writeFile(
            file,
            `# Offloaded tool output (content-hash ${hash}, ${bytes} bytes)\n# Written by ai-toolbox-ctx-zipper — verbatim, do not edit.\n\n${result.content}`,
            "utf8",
          );
        }
        parts.push({
          ...(result.toolCallId !== undefined ? { toolCallId: result.toolCallId } : {}),
          type: "toolCallResult",
          content: pointerText(`.context-zipper-offload\\${fileName}`, bytes, hash, result.content),
        });
        stats.offloaded += 1;
        stats.savedBytes += Math.max(0, bytes - PREVIEW_CHARS);
        touched = true;
      }

      if (touched) {
        // Rebuilt through the SDK so role/parts stay a legal tool message — pairing by toolCallId intact.
        out[i] = SdkChatMessage.from({ role: "tool", content: parts });
      }
    }
  } catch (error) {
    // Degraded, not fatal: hand back the original messages so the reply still goes out verbatim.
    stats.degraded = true;
    console.log("[CtxZipper][diag] Tool offload DEGRADED:", error instanceof Error ? (error.stack || String(error)) : String(error));
    return { messages, stats };
  }

  // Retention runs last: a round that wrote nothing new still finds the store unchanged and returns
  // undefined; a round that overfills it evicts oldest-first and says so on the log. Never fatal —
  // if this throws (it should not), the catch above has long since handled the write path, so a
  // retention failure is logged, never propagated into the user's turn.
  try {
    stats.pruned = await enforceRetention(offloadRoot(vaultPath));
  } catch (error) {
    console.log("[CtxZipper][diag] Retention pass failed:", error instanceof Error ? (error.stack || String(error)) : String(error));
  }

  return { messages: out, stats };
}

/**
 * Selective page-in (item 1 of the LLM-improvement arc): offloading was one-way — once a giant tool
 * result became a pointer, the model could never see its bytes again even when the current question is
 * exactly about them. This scans the window's pointers for lexical overlap with the most recent user
 * turn (filenames, identifiers, distinctive words — no embeddings) and swaps the head of a matching
 * offload file back into its pointer slot under a hard character budget.
 *
 * Safety rules mirror the offloader itself: best-effort (any failure returns the messages untouched),
 * tool pairing survives (messages are rebuilt through ChatMessage.from with toolCallId intact, so
 * isSafeCut's invariant holds), and only the window copy changes — durable stores never see this.
 */
/** Hard cap on re-injected characters per turn: page-in may not re-create what offload just saved. */
export const REHYDRATION_BUDGET_CHARS = 8000;

/** Head window read from an offload file for matching and injection (the whole store is never loaded). */
const MATCH_HEAD_CHARS = 4096;

export interface RehydrationStats {
  rehydrated: number;
  injectedChars: number;
  degraded: boolean;
}

/** Latin/digit words of 4+ chars, lowercased — filenames and identifiers dominate real matches. */
function wordTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const match of text.matchAll(/[A-Za-z0-9_-]{4,}/g)) tokens.add(match[0].toLowerCase());
  return tokens;
}

/** Recovers the verbatim body from an offload file: strips its leading #-comment header lines. */
function stripOffloadHeader(fileText: string): string {
  const lines = fileText.split("\n");
  let start = 0;
  while (start < lines.length && (lines[start].startsWith("#") || lines[start] === "")) start += 1;
  return lines.slice(start).join("\n");
}

export async function injectRelevantOffloads(
  vaultPath: string,
  messages: Array<ChatMessage>,
  fromIndex: number,
): Promise<{ messages: Array<ChatMessage>; stats: RehydrationStats }> {
  const stats: RehydrationStats = { rehydrated: 0, injectedChars: 0, degraded: false };
  try {
    let queryIndex = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].getRole() === "user") { queryIndex = i; break; }
    }
    if (queryIndex < 0) return { messages, stats };
    const wanted = wordTokens(messages[queryIndex].getText());
    if (wanted.size === 0) return { messages, stats };

    const root = offloadRoot(vaultPath);
    const out = messages.slice();
    let budget = REHYDRATION_BUDGET_CHARS;

    for (let i = Math.max(0, fromIndex); i < out.length; i += 1) {
      if (budget <= 0 || out[i].getRole() !== "tool") continue;
      const results = out[i].getToolCallResults();
      if (results.length === 0) continue;

      let touched = false;
      const parts: Array<{ type: "toolCallResult"; toolCallId?: string; content: string }> = [];
      for (const result of results) {
        if (!result.content.includes(POINTER_MARKER)) {
          parts.push({ ...(result.toolCallId !== undefined ? { toolCallId: result.toolCallId } : {}), type: "toolCallResult", content: result.content });
          continue;
        }
        const hashArr = result.content.match(/content-hash ([0-9a-f]{16})/);
        if (!hashArr) {
          parts.push({ ...(result.toolCallId !== undefined ? { toolCallId: result.toolCallId } : {}), type: "toolCallResult", content: result.content });
          continue;
        }
        const hash = hashArr[1];
        let body: string | undefined;
        try {
          body = stripOffloadHeader(await fs.readFile(path.join(root, `${hash}.txt`), "utf8"));
        } catch {
          // Evicted or never written — the pointer stays exactly as it was.
        }
        const overlap = body !== undefined ? [...wordTokens(body.slice(0, MATCH_HEAD_CHARS))].filter(word => wanted.has(word)).length : 0;
        if (body === undefined || overlap < 1) {
          parts.push({ ...(result.toolCallId !== undefined ? { toolCallId: result.toolCallId } : {}), type: "toolCallResult", content: result.content });
          continue;
        }
        const slice = body.slice(0, budget);
        parts.push({
          ...(result.toolCallId !== undefined ? { toolCallId: result.toolCallId } : {}),
          type: "toolCallResult",
          content: `[rehydrated from offload ${hash} — first ${slice.length} of ${body.length} chars, matched the current request]\n` + slice,
        });
        budget -= slice.length;
        stats.rehydrated += 1;
        stats.injectedChars += slice.length;
        touched = true;
      }
      if (touched) out[i] = SdkChatMessage.from({ role: "tool", content: parts });
    }

    if (stats.rehydrated > 0) {
      console.log(
        `[CtxZipper][diag] Rehydration: ${stats.rehydrated} offload(s), ~${stats.injectedChars} chars page-in matched the current request`,
      );
    }
    return { messages: out, stats };
  } catch (error) {
    // Degraded like everything else here: the pointer window still works verbatim.
    stats.degraded = true;
    console.log("[CtxZipper][diag] Rehydration DEGRADED:", error instanceof Error ? (error.stack || String(error)) : String(error));
    return { messages, stats };
  }
}