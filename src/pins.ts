import { readJsonMemo, withFileLock, writeJsonAtomic } from "./fileStore";
import { hashOf } from "./compaction";

/**
 * The verbatim pin channel: binding facts that survive compaction byte-exact.
 *
 * Why this module exists: the most painful failure mode of summarization is not lost volume but
 * softened wording — a decision proven in-session gets reworded into prose that leaves room for
 * doubt ("keep the false positive?"). Pins bypass every model call entirely: they are harvested
 * from message text by an explicit marker, persisted per conversation, and injected verbatim into
 * the assembled chat by buildChat. No summarizer ever sees them, so nothing downstream can blur
 * what was pinned.
 *
 * Nomination is a marker convention, not a tool: any user or assistant line containing
 * "📌 PIN:" contributes the text after the marker (to end of line). The plugin announces the
 * convention via memoryNote(), zero SDK surface touched. Harvesting walks strings only — no
 * tokenizer, no I/O on messages, S1-spirit purity (same input, same output, nothing mutated).
 */

/** The exact substring that nominates a pin; text after it (to end of line) is the pinned fact. */
export const PIN_MARKER = "📌 PIN:";

/** One persisted pin. `text` excludes the marker itself and surrounding whitespace — verbatim from there on. */
export interface PinEntry {
  text: string;
  pinnedAt: string;
}

interface PinRecord {
  entries: Array<PinEntry>;
}

type PinFile = Record<string, PinRecord>;

/** Pins live next to the compaction state file (archive.ts resolves the directory rulebook). */
const PINS_FILE_NAME = "ai-toolbox-ctx-zipper-pins.json";

function pinsFile(dir: string): string {
  return `${dir}/${PINS_FILE_NAME}`;
}

// Module-level fallback map, same rationale as archive.ts's memoryState: a chat without an
// archive folder must not forget its pins on every reload. Disk is consulted per key (it survived
// whatever restart happened); within one live run the map wins ties (its write may not have flushed).
const memoryPins = new Map<string, PinRecord>();

async function loadPinFile(dir: string): Promise<PinFile> {
  // Stat-validated memo (fileStore.readJsonMemo): an unchanged pins file skips read+parse entirely —
  // every post ingests, and the file only changes when pins are harvested or evicted. The fresh map
  // below keeps ingestPins' top-level `file[key] = record` away from the cached parse; a corrupt file
  // still degrades to {} instead of a value whose `file[key]` access throws downstream.
  const parsed = await readJsonMemo(pinsFile(dir));
  const file: PinFile = {};
  if (parsed !== undefined) {
    for (const [key, value] of Object.entries(parsed)) {
      if (value !== null && typeof value === "object" && Array.isArray((value as PinRecord).entries)) {
        file[key] = value as PinRecord;
      }
    }
  }
  return file;
}

/** Extracts the pinned texts of one message, in order. Marker lines contribute their tail verbatim. */
export function extractPins(text: string): Array<string> {
  const found: Array<string> = [];
  for (const line of text.split("\n")) {
    const at = line.indexOf(PIN_MARKER);
    if (at === -1) continue;
    const tail = line.slice(at + PIN_MARKER.length).trim();
    if (tail !== "") found.push(tail);
  }
  return found;
}

/**
 * Harvests pin nominations from a message array (user and assistant turns only — tool output is
 * machine text nobody meant as a durable record). Duplicate texts are dropped by content hash, so
 * re-reading an unchanged history never accumulates the same pin twice.
 */
export function harvestPins(messages: Array<{ getRole(): string; getText(): string }>): Array<PinEntry> {
  const seen = new Set<string>();
  const entries: Array<PinEntry> = [];
  for (const message of messages) {
    if (message.getRole() === "system" || message.getRole() === "tool") continue;
    for (const text of extractPins(message.getText())) {
      const digest = hashOf(text);
      if (seen.has(digest)) continue;
      seen.add(digest);
      entries.push({ text, pinnedAt: new Date().toISOString() });
    }
  }
  return entries;
}

/**
 * Reads one conversation's pins, merges anything harvested since the last read (deduped by hash),
 * then enforces the character budget oldest-first. Budget is in CHARACTERS on purpose: measuring it
 * through the model tokenizer would put an engine round-trip on every post for a cap that only needs
 * to be approximately right; ~4 chars/token makes 4000 chars ≈ 1000 tokens, the design's target band.
 * Eviction is announced, never silent (loud-failure discipline) — and best-effort like saveRecord:
 * a failing write degrades this run to memory-only pins instead of costing the user their message.
 */
export async function ingestPins(
  dir: string,
  key: string,
  messages: Array<{ getRole(): string; getText(): string }>,
  budgetChars: number,
): Promise<Array<string>> {
  // Serialized per file: the read-merge-write below spans an await boundary, so two parallel ingests
  // (two chats) would otherwise both load the same old file and the second write would lose the first.
  return withFileLock(pinsFile(dir), async () => {
    const file = await loadPinFile(dir);
    const fromMemory = memoryPins.get(key);
    // The disk record is copied before anything below pushes/splices into it: loadPinFile's parse may
    // be the stat-validated memo entry, and that cached object must stay exactly what the file said
    // when it was cached — mutating it in place would corrupt the memo for every later hit.
    const record = fromMemory ?? (file[key] !== undefined ? { ...file[key], entries: [...file[key].entries] } : { entries: [] });

    // Entries that reached disk outside this process's memory (another instance, a hand edit) must
    // survive the write-back below — merging by hash keeps the write idempotent.
    const onDisk = file[key];
    if (memoryPins.get(key) !== undefined && onDisk !== undefined && onDisk !== memoryPins.get(key)) {
      const present = new Set(record.entries.map(entry => hashOf(entry.text)));
      for (const entry of onDisk.entries) {
        if (!present.has(hashOf(entry.text))) {
          record.entries.push(entry);
          present.add(hashOf(entry.text));
        }
      }
    }

    const known = new Set(record.entries.map(entry => hashOf(entry.text)));
    let added = 0;
    for (const entry of harvestPins(messages)) {
      if (known.has(hashOf(entry.text))) continue;
      known.add(hashOf(entry.text));
      record.entries.push(entry);
      added += 1;
    }

    let chars = record.entries.reduce((carry, entry) => carry + entry.text.length, 0);
    while (chars > budgetChars && record.entries.length > 1) {
      const [evicted] = record.entries.splice(0, 1);
      chars -= evicted.text.length;
      // Never log the text itself: pins can carry secrets or decisive personal data. Hash + size are
      // enough to trace an eviction without putting the content into a log file.
      console.log(
        `[CtxZipper][diag] pin evicted (budget ${budgetChars} chars): hash ${hashOf(evicted.text).slice(0, 8)}, ` +
          `${evicted.text.length} chars dropped — text deliberately not logged`,
      );
    }

    memoryPins.set(key, record);
    file[key] = record;
    await writeJsonAtomic(pinsFile(dir), file).catch(() => {});

    if (added > 0) {
      console.log(`[CtxZipper][diag] pins harvested: ${added} new, ${record.entries.length} standing`);
    }
    return record.entries.map(entry => entry.text);
  });
}

/** Renders the pinned section for buildChat. Each fact appears byte-exact; only the list layout is fixed. */
export function renderPinnedSection(pins: Array<string>): Array<string> {
  if (pins.length === 0) return [];
  return [
    "",
    "# Pinned facts (verbatim)",
    "",
    "The lines below are exact records nominated during this conversation. They were kept",
    "byte-for-byte and never passed through summarization. Where the compressed state above",
    "disagrees with them, these win.",
    "",
    ...pins.map(pin => `- ${pin}`),
  ];
}