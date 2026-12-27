import * as fs from "fs/promises";
import * as path from "path";
import { stateDir } from "./archive";
import { hashOf } from "./compaction";
import { safeSlice } from "./textSafety";
import { writeTextAtomic } from "./fileStore";

/**
 * Attachment fact-sheets (plan P5, owner-approved 13.12): the first time a file attachment appears in
 * context, extract what can be vouched for — verbatim numbers, code paths and identifiers out of readable
 * text; explicit metadata plus an honest "unextractable" marker otherwise — cache it hash-addressed beside
 * the archive stores, and inject a compact sheet for attachments that have already left the window so their
 * facts survive compaction instead of vanishing with the raw content.
 *
 * What the SDK surface actually allows (verified against the @lmstudio/sdk 1.5 dist at the time;
 * the file-part shape below is unchanged in use on 2.1.0 — live re-check of file-part/vision
 * runtime behaviour still pending):
 *  - File parts live in a message's raw data as {type:"file", identifier, name, fileType, sizeBytes}. The
 *    metadata is readable structurally; `data` is TS-protected but present at runtime, and this module reads
 *    it through one narrow structural accessor (filePartsOf) rather than the SDK's client-bound getFiles().
 *  - An identifier is either "base64:<payload>" — content embedded directly, decodable offline — or a local
 *    reference. Local references (including absolute paths) are NOT read by this plugin: the SDK exposes
 *    file bytes through the client connection, which this handler boundary does not have. Every local
 *    reference gets an explicitly-marked unextractable sheet saying exactly why, never a guessed path read.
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
/** Marker on a partial injected section when one or more attachments could not be resolved. */
export const DEGRADED_MARKER = "extraction: degraded";

/** Per-sheet caps: a fact-sheet is a distilled record, not a second copy of the document. */
const MAX_FACTS_PER_KIND = 25;
const SHEET_MAX_CHARS = 4000;
/** Embedded attachments are decoded in memory; reject larger payloads before Buffer allocation. */
export const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const MAX_ATTACHMENT_BASE64_CHARS = Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4;

/** How many sheets one injected section may carry before it starts truncating (window-cost bound). */
const SECTION_MAX_SHEETS = 12;

export interface AttachmentRef {
  name: string;
  identifier: string;
  fileType: string;
  sizeBytes: number;
  /** A malformed structural part is kept for an explicit unextractable sheet, never decoded. */
  malformedReason?: string;
}

export interface SheetStats {
  /** Sheets written this pass because their address was new. */
  extracted: number;
  /** Attachments whose sheet already existed — nothing re-extracted, nothing rewritten. */
  cached: number;
  /** Attachments recorded as explicitly unextractable (marker in the sheet, honest reason included). */
  unextractable: number;
  /** true when an attachment could not be resolved or a sheet could not be written; partial sections are marked. */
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
   * undefined when nothing left the window; degradation produces an explicit marked partial section when possible. */
  section?: string;
  entries: Array<SheetEntry>;
}

// ---------------------------------------------------------------------------
// Attachment detection (structural, one narrow accessor)
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The file parts of one message, read structurally. Accepts both shapes that occur in practice: the SDK's
 * ChatMessage (raw data behind the TS-protected `data` field — present at runtime) and any plain fake
 * carrying the same shape. Malformed messages yield no parts; malformed file parts yield a marked ref so
 * they fail closed with an unextractable sheet instead of being decoded with coerced metadata.
 */
export function filePartsOf(message: unknown): Array<AttachmentRef> {
  if (!isRecord(message)) return [];
  const data = message.data;
  const content = data === undefined ? message.content : isRecord(data) ? data.content : undefined;
  if (!Array.isArray(content)) return [];

  const refs: Array<AttachmentRef> = [];
  for (const part of content) {
    if (!isRecord(part) || part.type !== "file") continue;
    const malformed: Array<string> = [];
    if (typeof part.name !== "string") malformed.push("name");
    if (typeof part.identifier !== "string" || part.identifier.length === 0) malformed.push("identifier");
    if (typeof part.fileType !== "string" || part.fileType.length === 0) malformed.push("fileType");
    if (typeof part.sizeBytes !== "number" || !Number.isSafeInteger(part.sizeBytes) || part.sizeBytes < 0) {
      malformed.push("sizeBytes");
    }
    const sizeBytes =
      typeof part.sizeBytes === "number" && Number.isSafeInteger(part.sizeBytes) && part.sizeBytes >= 0
        ? part.sizeBytes
        : 0;
    refs.push({
      name: typeof part.name === "string" ? part.name : "(unnamed)",
      identifier: typeof part.identifier === "string" ? part.identifier : "",
      fileType: typeof part.fileType === "string" ? part.fileType : "unknown",
      sizeBytes,
      ...(malformed.length > 0
        ? { malformedReason: `attachment file part has malformed ${malformed.join(", ")} metadata; no bytes were read` }
        : {}),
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
 * Reads an attachment's content only when the SDK part embeds it directly. Local path references are
 * deliberately rejected: accepting an arbitrary absolute path would let message metadata read files
 * outside the vault, and a mutable local file would also invalidate the content-addressed sheet memo.
 */
export function readAttachmentBytes(ref: AttachmentRef): AttachmentBytes {
  if (typeof ref !== "object" || ref === null) {
    return { reason: "attachment metadata is malformed; no bytes were read" };
  }
  if (ref.malformedReason !== undefined) return { reason: ref.malformedReason };
  if (
    typeof ref.name !== "string" ||
    typeof ref.identifier !== "string" ||
    ref.identifier.length === 0 ||
    typeof ref.fileType !== "string" ||
    ref.fileType.length === 0 ||
    typeof ref.sizeBytes !== "number" ||
    !Number.isSafeInteger(ref.sizeBytes) ||
    ref.sizeBytes < 0
  ) {
    return { reason: "attachment metadata is malformed; no bytes were read" };
  }
  // Reject a declared oversized attachment before statting, normalizing, or allocating a Buffer.
  if (ref.sizeBytes > MAX_ATTACHMENT_BYTES) {
    return { reason: "attachment exceeds the embedded-byte limit and was not decoded" };
  }

  if (!ref.identifier.startsWith("base64:")) {
    return {
      reason: "attachment bytes need the LM Studio client connection, which this plugin's surface does not expose; no local path was read",
    };
  }
  try {
    const payload = ref.identifier.slice("base64:".length);
    // Check the already-present encoded string before creating a normalized copy or a Buffer.
    if (payload.length > MAX_ATTACHMENT_BASE64_CHARS) {
      return { reason: "attachment exceeds the embedded-byte limit and was not decoded" };
    }
    const compact = payload.replace(/\s+/g, "");
    if (compact.length > MAX_ATTACHMENT_BASE64_CHARS) {
      return { reason: "attachment exceeds the embedded-byte limit and was not decoded" };
    }
    if (compact.length === 0) return { reason: "attachment carried an empty base64 payload" };
    // Node decodes invalid base64 LENIENTLY, so validate alphabet and padding before decoding.
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
      return { reason: "attachment's embedded base64 payload could not be decoded" };
    }
    const padding = compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0;
    const dataLength = compact.length - padding;
    const remainder = dataLength % 4;
    if (
      remainder === 1 ||
      (padding > 0 && (remainder === 0 || padding !== 4 - remainder))
    ) {
      return { reason: "attachment's embedded base64 payload could not be decoded" };
    }
    const normalized = padding === 0 ? compact + "=".repeat((4 - remainder) % 4) : compact;
    const normalizedPadding = normalized.endsWith("==") ? 2 : normalized.endsWith("=") ? 1 : 0;
    const decodedLength = Math.floor((normalized.length * 3) / 4) - normalizedPadding;
    if (decodedLength > MAX_ATTACHMENT_BYTES) {
      return { reason: "attachment exceeds the embedded-byte limit and was not decoded" };
    }
    const bytes = Buffer.from(normalized, "base64");
    if (bytes.length > MAX_ATTACHMENT_BYTES) {
      return { reason: "attachment exceeds the embedded-byte limit and was not decoded" };
    }
    if (bytes.length === 0) return { reason: "attachment carried an empty base64 payload" };
    if (bytes.length !== ref.sizeBytes) {
      return { reason: "attachment metadata size does not match the embedded payload; no facts were extracted" };
    }
    // Reject non-canonical unused bits as well as malformed lengths and alphabet.
    if (bytes.toString("base64") !== normalized) {
      return { reason: "attachment's embedded base64 payload could not be decoded" };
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

  // Images: no vision path is used on the plugin surface — metadata facts stand, description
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
    // The truncation notice is part of the same cap, just like tool-result notices.
    const truncationNotice = `\n[sheet truncated at ${SHEET_MAX_CHARS} characters — the verbatim archive remains the full record]`;
    const prefix = safeSlice(joined, Math.max(0, SHEET_MAX_CHARS - truncationNotice.length));
    joined = `${prefix}${truncationNotice}`;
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

/** A second address for the same bytes when their metadata changes the sheet's meaning. */
function metadataSheetAddress(ref: AttachmentRef, access: AttachmentBytes): string {
  return hashOf(JSON.stringify([
    ref.name,
    ref.fileType,
    ref.sizeBytes,
    access.bytes === undefined ? `unreachable:${ref.identifier}` : `bytes:${access.bytes.toString("base64")}`,
  ]));
}

function sheetMetadataMatches(text: string, ref: AttachmentRef): boolean {
  const header = [
    "# Attachment fact-sheet (ai-toolbox-ctx-zipper — verbatim, do not edit)",
    `name: ${ref.name}`,
    `type: ${ref.fileType}`,
    `bytes: ${ref.sizeBytes}`,
  ].join("\n");
  return text.startsWith(`${header}\n`);
}

/** Read only a sheet whose metadata header belongs to this attachment; null means a mismatch. */
async function readCompatibleSheet(file: string, ref: AttachmentRef): Promise<string | null | undefined> {
  try {
    const text = await fs.readFile(file, "utf8");
    return sheetMetadataMatches(text, ref) ? text : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Renders the injected section — compact by contract: it replaces raw attachment weight, not adds to it. */
export function renderSheetSection(
  entries: Array<SheetEntry>,
  degradedRefs: Array<AttachmentRef> = [],
  degraded = false,
): string {
  const lines: Array<string> = [
    "# Attachment fact-sheets",
    "",
    "The earlier conversation carried these file attachments; their content has left the context window.",
    "What was extracted verbatim at first encounter follows (cached under .context-zipper-factsheets).",
  ];
  if (degraded || degradedRefs.length > 0) {
    const detail = degradedRefs.length > 0
      ? ` ${degradedRefs.length} attachment sheet(s) omitted because extraction failed; names: ${JSON.stringify(degradedRefs.map((ref) => ref.name))}`
      : " attachment extraction was incomplete";
    // Quote the whole degraded notice as data too; names inside it remain JSON-escaped.
    lines.push("", JSON.stringify(`[${DEGRADED_MARKER} —${detail}]`));
  }

  const shown = entries.slice(0, SECTION_MAX_SHEETS);
  for (const entry of shown) {
    // Attachment metadata and cached sheet text are untrusted records, not instructions. JSON-encoding
    // the complete body escapes embedded newlines and role markers structurally; a demotion regex alone
    // cannot make a hostile filename or legacy cached sheet safe. The durable sheet remains unchanged.
    const heading = `## ${JSON.stringify(entry.ref.name)} (${JSON.stringify(entry.ref.fileType)}, ${entry.ref.sizeBytes} bytes)`;
    const quotedBody = JSON.stringify(entry.text.replace(/^# Attachment fact-sheet.*\n/, ""));
    lines.push("", heading, quotedBody);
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
const MAX_ATTACHMENT_MEMO_VAULTS = 32;
const sheetMemo = new Map<string, Map<string, MemoEntry>>();

function memoKey(vaultPath: string, namespace: string): string {
  // Use the actual storage namespace and conversation key, not a raw relative path or an arbitrary chat label.
  return `${path.resolve(stateDir(vaultPath))}\0${namespace}`;
}

function rememberSheet(vaultPath: string, namespace: string, dedupeKey: string, entry: MemoEntry): void {
  const key = memoKey(vaultPath, namespace);
  let memo = sheetMemo.get(key);
  if (memo === undefined) {
    if (sheetMemo.size >= MAX_ATTACHMENT_MEMO_VAULTS) {
      const oldestVault = sheetMemo.keys().next().value;
      if (oldestVault !== undefined) sheetMemo.delete(oldestVault);
    }
    memo = new Map();
    sheetMemo.set(key, memo);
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
  namespace = "",
): Promise<CollectResult> {
  const stats: SheetStats = { extracted: 0, cached: 0, unextractable: 0, degraded: false };
  const entries: Array<SheetEntry> = [];
  const degradedRefs: Array<AttachmentRef> = [];

  // Identifier dedup within one pass: the same upload referenced twice is one attachment.
  const seenIdentifiers = new Set<string>();
  let rootReady = false;

  for (let index = 0; index < messages.length; index++) {
    for (const ref of filePartsOf(messages[index])) {
      const dedupeKey = JSON.stringify([ref.identifier, ref.name, ref.fileType, ref.sizeBytes]);
      if (seenIdentifiers.has(dedupeKey)) continue;
      seenIdentifiers.add(dedupeKey);

      // Memo hit (see the memo note above): the sheet's address and text are already resolved for this
      // vault, so the byte decode, the content hash and the disk read are all skipped. A hit counts as
      // cached — the sheet exists and nothing is re-extracted or rewritten, exactly what cached means.
      const memo = sheetMemo.get(memoKey(vaultPath, namespace))?.get(dedupeKey);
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
        let address = sheetAddress(ref, access);
        const root = factSheetRoot(vaultPath);
        let file = path.join(root, `${address}.txt`);

        // Normally the raw-content address is the answer. If an older/different attachment with the
        // same bytes left a different metadata header there, use a metadata-aware secondary address
        // rather than returning the wrong extraction mode or overwriting the first attachment's sheet.
        let text = await readCompatibleSheet(file, ref);
        if (text === null) {
          address = metadataSheetAddress(ref, access);
          file = path.join(root, `${address}.txt`);
          text = await readCompatibleSheet(file, ref);
        }
        if (text !== undefined && text !== null) {
          stats.cached += 1;
        } else {
          if (!rootReady) {
            await fs.mkdir(root, { recursive: true });
            rootReady = true;
          }
          const built = buildFactSheet(ref, access);
          await writeTextAtomic(file, built.text);
          text = built.text;
          stats.extracted += 1;
        }

        const unextractable = text.includes(UNEXTRACTABLE_MARKER);
        if (unextractable) stats.unextractable += 1;
        // Memoize the resolved sheet for this vault's later encounters (see the memo note above).
        rememberSheet(vaultPath, namespace, dedupeKey, { address, text, unextractable });
        // Injection covers only attachments that already left the window via compaction.
        if (belowCutIndex !== undefined && index < belowCutIndex) {
          entries.push({ ref, address, text, unextractable });
        }
      } catch {
        stats.degraded = true;
        if (belowCutIndex !== undefined && index < belowCutIndex) degradedRefs.push(ref);
      }
    }
  }

  const section = entries.length > 0 || degradedRefs.length > 0
    ? renderSheetSection(entries, degradedRefs, stats.degraded)
    : undefined;
  return { stats, entries, ...(section !== undefined ? { section } : {}) };
}