import * as fs from "fs/promises";
import * as path from "path";
import { stateDir } from "./archive";
import { demoteAuthorityLines, hashOf } from "./compaction";
import { safeSlice } from "./textSafety";

/**
 * Attachment fact-sheets (plan P5, owner-approved 13.12): the first time a file attachment appears in
 * context, extract what can be vouched for — verbatim numbers, code paths and identifiers out of readable
 * text; explicit metadata plus an honest "unextractable" marker otherwise — cache it hash-addressed beside
 * the archive stores, and inject a compact sheet for attachments that have already left the window so their
 * facts survive compaction instead of vanishing with the raw content.
 *
 * What the SDK surface actually allows (verified against @lmstudio/sdk 1.5 dist):
 *  - File parts live in a message's raw data as {type:"file", identifier, name, fileType, sizeBytes}. The
 *    metadata is readable structurally; `data` is TS-protected but present at runtime, and this module reads
 *    it through one narrow structural accessor (filePartsOf) rather than the SDK's client-bound getFiles().
 *  - An identifier is either "base64:<payload>" — content embedded directly, decodable offline — or a local
 *    reference whose absolute path only LM Studio's client connection can resolve (PluginsNamespace keeps
 *    `client` private). Local references therefore cannot have their bytes read from here: they get an
 *    explicitly-marked unextractable sheet saying exactly why, never a guess.
 *  - No vision-call path exists on the plugin surface in this SDK version, so image sheets carry metadata
 *    facts plus the explicit marker the plan's fallback demands ("unextractable attachments marked").
 *
 * Safety rules mirror toolOffload.ts: best-effort throughout (any failure degrades, never throws into the
 * prediction loop), messages are only ever READ (window object identity untouched), and the durable cache
 * is content-addressed so two identical attachments converge on one sheet and a stable hash is never
 * re-extracted. A process-local memo (perf arc 20.12, owner-approved) additionally lets a repeat encounter
 * skip the byte decode, the content hash and the disk read; the memo never leaves the process, so disk
 * remains the durable truth across restarts.
 */

/** Where fact-sheets live: same rulebook as offload/pins — vault when configured, else plugin data area. */
export function factSheetRoot(vaultPath: string): string {
  return path.join(stateDir(vaultPath), ".context-zipper-factsheets");
}

/** Marker on every sheet file's extraction status line; tests and future readers grep for exactly this. */
export const UNEXTRACTABLE_MARKER = "extraction: unextractable";

/** Per-sheet caps: a fact-sheet is a distilled record, not a second copy of the document. */
const MAX_FACTS_PER_KIND = 25;
const SHEET_MAX_CHARS = 4000;

/** How many sheets one injected section may carry before it starts truncating (window-cost bound). */
const SECTION_MAX_SHEETS = 12;

export interface AttachmentRef {
  name: string;
  identifier: string;
  fileType: string;
  sizeBytes: number;
}

export interface SheetStats {
  /** Sheets written this pass because their address was new. */
  extracted: number;
  /** Attachments whose sheet already existed — nothing re-extracted, nothing rewritten. */
  cached: number;
  /** Attachments recorded as explicitly unextractable (marker in the sheet, honest reason included). */
  unextractable: number;
  /** true when the store could not be written at all this pass — sheets are best-effort by design. */
  degraded: boolean;
}

export interface SheetEntry {
  ref: AttachmentRef;
  address: string;
  text: string;
  unextractable: boolean;
}

export interface CollectResult {
  stats: SheetStats;
  /** Compact section for the model, covering only attachments already BELOW the compaction cut —
   * undefined when nothing left the window (the raw attachment is still in view) or on degradation. */
  section?: string;
  entries: Array<SheetEntry>;
}

// ---------------------------------------------------------------------------
// Attachment detection (structural, one narrow accessor)
// ---------------------------------------------------------------------------

/** Raw file-part shape as it lives inside a message's data.content (SDK ChatMessagePartFileData subset). */
interface RawFilePart {
  type: "file";
  name?: unknown;
  identifier?: unknown;
  fileType?: unknown;
  sizeBytes?: unknown;
}

/**
 * The file parts of one message, read structurally. Accepts both shapes that occur in practice: the SDK's
 * ChatMessage (raw data behind the TS-protected `data` field — present at runtime) and any plain fake
 * carrying the same shape. A message with nothing recognizable simply yields no parts; detection never
 * throws, because an unreadable attachment must cost a missing sheet, not a reply.
 */
export function filePartsOf(message: unknown): Array<AttachmentRef> {
  const raw = message as { data?: { content?: unknown }; content?: unknown };
  const content = (raw.data !== undefined ? raw.data.content : raw.content) ?? [];
  if (!Array.isArray(content)) return [];

  const refs: Array<AttachmentRef> = [];
  for (const part of content) {
    if (typeof part !== "object" || part === null) continue;
    const candidate = part as RawFilePart;
    if (candidate.type !== "file") continue;
    const identifier = typeof candidate.identifier === "string" ? candidate.identifier : "";
    refs.push({
      name: typeof candidate.name === "string" ? candidate.name : "(unnamed)",
      identifier,
      fileType: typeof candidate.fileType === "string" ? candidate.fileType : "unknown",
      sizeBytes: typeof candidate.sizeBytes === "number" ? candidate.sizeBytes : 0,
    });
  }
  return refs;
}

// ---------------------------------------------------------------------------
// Byte access (the honest capability matrix)
// ---------------------------------------------------------------------------

interface AttachmentBytes {
  bytes?: Buffer;
  /** Why the bytes are not reachable — only set when `bytes` is undefined. Quoted into sheets verbatim. */
  reason?: string;
}

/**
 * Reads an attachment's content when this runtime legitimately can: "base64:" identifiers embed the file
 * directly and decode offline. Local references are opaque LM Studio tokens whose path only the client
 * connection resolves (SDK keeps it private to PluginsNamespace) — marked unreachable with that exact reason,
 * never resolved by guessing at temp-file locations.
 */
export function readAttachmentBytes(ref: AttachmentRef): AttachmentBytes {
  if (!ref.identifier.startsWith("base64:")) {
    return {
      reason: "attachment bytes need the LM Studio client connection, which this plugin's surface does not expose (local file reference)",
    };
  }
  try {
    const payload = ref.identifier.slice("base64:".length);
    // Node decodes invalid base64 LENIENTLY (it never throws and silently drops bad characters), so a
    // syntax check has to happen before decoding: without it a corrupt payload is decoded to garbage
    // bytes, extracted as "text" and cached under a wrong address forever. The try/catch stays only as
    // a belt-and-braces net — the regex is the real guard.
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(payload.replace(/\s+/g, ""))) {
      return { reason: "attachment's embedded base64 payload could not be decoded" };
    }
    const bytes = Buffer.from(payload, "base64");
    // An identifier that decodes to nothing usable is treated as unreachable rather than cached as empty.
    if (bytes.length === 0) {
      return { reason: "attachment carried an empty base64 payload" };
    }
    return { bytes };
  } catch {
    return { reason: "attachment's embedded base64 payload could not be decoded" };
  }
}

// ---------------------------------------------------------------------------
// Fact extraction (verbatim, deterministic, pure)
// ---------------------------------------------------------------------------

const TEXT_LIKE_TYPES = new Set(["text/plain", "text/other"]);

/** True when bytes decode cleanly to printable text — the gate for treating a payload as a document. */
function decodesAsText(bytes: Buffer): string | undefined {
  const decoded = bytes.toString("utf8");
  // Replacement characters mean binary data wearing a text label (PDFs, images, docx) — not text.
  if (decoded.includes("\uFFFD")) return undefined;
  return decoded;
}

/** Distinct matches in first-seen order, capped — the sheet stays verbatim AND bounded. */
function distinctMatches(text: string, pattern: RegExp, cap: number): Array<string> {
  const seen = new Set<string>();
  const out: Array<string> = [];
  for (const match of text.matchAll(pattern)) {
    const value = match[0];
    if (seen.has(value) || out.length >= cap) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

export interface FactSheetBuild {
  text: string;
  unextractable: boolean;
}

/**
 * Builds one sheet's durable text. Readable documents yield verbatim fact lists (numbers, code paths,
 * compound identifiers — the things a summary would paraphrase away); everything else yields metadata plus
 * the UNEXTRACTABLE_MARKER with its reason. Exported pure so tests pin extraction without touching disk.
 */
export function buildFactSheet(ref: AttachmentRef, access: AttachmentBytes): FactSheetBuild {
  const header = [
    "# Attachment fact-sheet (ai-toolbox-ctx-zipper — verbatim, do not edit)",
    `name: ${ref.name}`,
    `type: ${ref.fileType}`,
    `bytes: ${ref.sizeBytes}`,
  ];

  if (access.bytes === undefined) {
    return {
      text: [...header, UNEXTRACTABLE_MARKER, `reason: ${access.reason ?? "content not reachable"}`].join("\n"),
      unextractable: true,
    };
  }

  // Images: no vision path exists on the plugin surface in SDK 1.5 — metadata facts stand, description
  // is explicitly marked rather than invented (plan's fallback clause).
  if (ref.fileType === "image") {
    return {
      text: [
        ...header,
        UNEXTRACTABLE_MARKER,
        "reason: no vision path is available on this plugin's SDK surface; only metadata facts recorded",
      ].join("\n"),
      unextractable: true,
    };
  }

  const decoded = TEXT_LIKE_TYPES.has(ref.fileType) ? decodesAsText(access.bytes) : undefined;
  if (decoded === undefined) {
    // Untyped payloads still get one honest sniff attempt — a "text/plain" label on binary data would
    // otherwise produce garbage facts, and unlabelled text files deserve extraction.
    const sniffed = decodesAsText(access.bytes);
    if (sniffed === undefined) {
      return {
        text: [
          ...header,
          UNEXTRACTABLE_MARKER,
          `reason: content is not decodable text (${ref.fileType}), so no facts can be vouched for`,
        ].join("\n"),
        unextractable: true,
      };
    }
    return buildTextSheet(header, sniffed);
  }
  return buildTextSheet(header, decoded);
}

/** The fact lists a readable document yields — every item verbatim from the source, nothing reworded. */
function buildTextSheet(header: Array<string>, text: string): FactSheetBuild {
  // Hyphen included so dates/timestamps stay intact ("2026-12-13", "13:21:05") — splitting a date would
  // hand back fragments that no longer say what they meant.
  const numbers = distinctMatches(text, /\d[\d.,:\-]*/g, MAX_FACTS_PER_KIND);
  const paths = distinctMatches(
    text,
    /[A-Za-z0-9_.\-]+[\/\\][A-Za-z0-9_.\-\/\\]+|\b[A-Za-z0-9_-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|md|json|ya?ml|toml|rs|go|c|h|cpp|cs|java)\b/g,
    MAX_FACTS_PER_KIND,
  );
  const identifiers = distinctMatches(text, /\b[A-Za-z0-9]+[_\-][A-Za-z0-9_\-]+\b|\b[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*\b/g, MAX_FACTS_PER_KIND);

  const lines: Array<string> = [...header, "extraction: complete"];
  if (numbers.length > 0) lines.push("", "Numbers found (verbatim):", ...numbers.map(value => `- ${value}`));
  if (paths.length > 0) lines.push("", "Code paths / file names (verbatim):", ...paths.map(value => `- ${value}`));
  if (identifiers.length > 0) lines.push("", "Compound identifiers / camelCase names (verbatim):", ...identifiers.map(value => `- ${value}`));
  if (numbers.length === 0 && paths.length === 0 && identifiers.length === 0) {
    lines.push("", "No numeric, path or identifier facts detected — the sheet records metadata only.");
  }

  let joined = lines.join("\n");
  if (joined.length > SHEET_MAX_CHARS) {
    // Honest truncation: a clipped fact-sheet says so instead of pretending to be complete.
    joined = `${safeSlice(joined, SHEET_MAX_CHARS)}\n[sheet truncated at ${SHEET_MAX_CHARS} characters — the verbatim archive remains the full record]`;
  }
  return { text: joined, unextractable: false };
}

// ---------------------------------------------------------------------------
// Hash-addressed cache (survives restarts; stable hashes never re-extract)
// ---------------------------------------------------------------------------

/**
 * The sheet's address. When bytes are readable the content hash addresses them — identical content
 * converges on one sheet across chats and turns. Unreachable attachments are addressed by their metadata
 * tuple instead, so the SAME attachment is not retried-and-rewritten every turn while still getting its
 * honest marker cached exactly once.
 */
export function sheetAddress(ref: AttachmentRef, access: AttachmentBytes): string {
  // Hash the RAW bytes (base64-encoded so the digest is over the exact payload): hashing the utf8
  // decoding collapses every binary file onto the same \uFFFD replacement string — two different
  // attachments would collide onto one sheet and the wrong content gets injected.
  if (access.bytes !== undefined) return hashOf(access.bytes.toString("base64"));
  return hashOf(`${ref.identifier}|${ref.name}|${ref.fileType}|${ref.sizeBytes}`);
}

/** Renders the injected section — compact by contract: it replaces raw attachment weight, not adds to it. */
export function renderSheetSection(entries: Array<SheetEntry>): string {
  const lines: Array<string> = [
    "# Attachment fact-sheets",
    "",
    "The earlier conversation carried these file attachments; their content has left the context window.",
    "What was extracted verbatim at first encounter follows (cached under .context-zipper-factsheets).",
  ];

  const shown = entries.slice(0, SECTION_MAX_SHEETS);
  for (const entry of shown) {
    // P6 hardening: assemble first, demote after — the heading interpolates ref.name and the body carries
    // its metadata header, so a filename smuggling an embedded newline + role marker is caught wherever it
    // lands. A hostile document BODY never reaches here as prose at all (extraction copies facts only).
    // The cached sheet keeps every byte untouched (losslessness); quoting happens at injection only, with
    // the same idempotence as every summarizer path — ordinary sheets pass through byte-identical.
    const block = [
      `## ${entry.ref.name} (${entry.ref.fileType}, ${entry.ref.sizeBytes} bytes)`,
      entry.text.replace(/^# Attachment fact-sheet.*\n/, ""),
    ].join("\n");
    lines.push("", demoteAuthorityLines(block));
  }
  if (entries.length > shown.length) {
    lines.push("", `(${entries.length - shown.length} further attachment sheet(s) omitted to keep this section bounded.)`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Process-local memo (perf arc 20.12, owner-approved)
// ---------------------------------------------------------------------------

/**
 * A sheet's address and text are stable once resolved — the content-addressed file is never rewritten —
 * so a repeat encounter in a later message of the same process can skip the byte decode, the content hash
 * and the disk read entirely. Keyed per vault: a fresh vault (a new chat, a test isolation boundary) gets
 * a fresh memo, exactly like the disk cache it mirrors. The memo never leaves the process: disk remains
 * the durable truth across restarts, and a sheet deleted under a memo entry self-heals on the next
 * restart through the normal ENOENT path. Bounded FIFO per vault — evicting an entry only costs its next
 * encounter a re-read, never correctness.
 */
interface MemoEntry {
  address: string;
  text: string;
  unextractable: boolean;
}

const MAX_ATTACHMENT_MEMO = 256;
const sheetMemo = new Map<string, Map<string, MemoEntry>>();

function rememberSheet(vaultPath: string, dedupeKey: string, entry: MemoEntry): void {
  let memo = sheetMemo.get(vaultPath);
  if (memo === undefined) {
    memo = new Map();
    sheetMemo.set(vaultPath, memo);
  }
  if (memo.size >= MAX_ATTACHMENT_MEMO && !memo.has(dedupeKey)) {
    const oldest = memo.keys().next().value;
    if (oldest !== undefined) memo.delete(oldest);
  }
  memo.set(dedupeKey, entry);
}

/**
 * Walks the conversation's attachments: extract-and-cache every first encounter, and — when a compaction
 * cut is known — build the injection section from only those attachments BELOW the cut (messages still in
 * view keep their raw content; duplicating them would tax the window for nothing).
 */
export async function collectAttachmentSheets(
  vaultPath: string,
  messages: Array<unknown>,
  belowCutIndex?: number,
): Promise<CollectResult> {
  const stats: SheetStats = { extracted: 0, cached: 0, unextractable: 0, degraded: false };
  const entries: Array<SheetEntry> = [];

  // Identifier dedup within one pass: the same upload referenced twice is one attachment.
  const seenIdentifiers = new Set<string>();
  let rootReady = false;

  for (let index = 0; index < messages.length; index++) {
    if (stats.degraded) break; // A store that cannot be written once will not start cooperating later.
    for (const ref of filePartsOf(messages[index])) {
      const dedupeKey = `${ref.identifier}|${ref.name}`;
      if (seenIdentifiers.has(dedupeKey)) continue;
      seenIdentifiers.add(dedupeKey);

      // Memo hit (see the memo note above): the sheet's address and text are already resolved for this
      // vault, so the byte decode, the content hash and the disk read are all skipped. A hit counts as
      // cached — the sheet exists and nothing is re-extracted or rewritten, exactly what cached means.
      const memo = sheetMemo.get(vaultPath)?.get(dedupeKey);
      if (memo !== undefined) {
        stats.cached += 1;
        if (memo.unextractable) stats.unextractable += 1;
        if (belowCutIndex !== undefined && index < belowCutIndex) {
          entries.push({ ref, address: memo.address, text: memo.text, unextractable: memo.unextractable });
        }
        continue;
      }

      try {
        const access = readAttachmentBytes(ref);
        const address = sheetAddress(ref, access);
        const root = factSheetRoot(vaultPath);
        const file = path.join(root, `${address}.txt`);

        // Existing sheet IS the answer — content-addressed means it holds exactly this attachment's facts.
        let text: string;
        try {
          text = await fs.readFile(file, "utf8");
          stats.cached += 1;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          if (!rootReady) {
            await fs.mkdir(root, { recursive: true });
            rootReady = true;
          }
          const built = buildFactSheet(ref, access);
          await fs.writeFile(file, built.text, "utf8");
          text = built.text;
          stats.extracted += 1;
        }

        const unextractable = text.includes(UNEXTRACTABLE_MARKER);
        if (unextractable) stats.unextractable += 1;
        // Memoize the resolved sheet for this vault's later encounters (see the memo note above).
        rememberSheet(vaultPath, dedupeKey, { address, text, unextractable });
        // Injection covers only attachments that already left the window via compaction.
        if (belowCutIndex !== undefined && index < belowCutIndex) {
          entries.push({ ref, address, text, unextractable });
        }
      } catch {
        stats.degraded = true;
        break;
      }
    }
  }

  return { stats, entries, ...(entries.length > 0 ? { section: renderSheetSection(entries) } : {}) };
}