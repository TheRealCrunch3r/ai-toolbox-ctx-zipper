import * as fs from "fs/promises";
import * as path from "path";
import { createHash, randomUUID } from "node:crypto";
import { canonicalVaultPath, fingerprint, hashOf } from "./compaction";
import { parseJsonObject, withFileLock, writeJsonAtomic } from "./fileStore";
import { messageSnapshot, type EngineMessage } from "./sdkPort";

/**
 * Persistent conversation/session identity for an SDK surface with no stable chat id.
 *
 * The registry stores only a random id and a chain of SHA-256 hashes for each message prefix,
 * including system prompts so different personas cannot share state. A normal append-only chat
 * extends its previous prefix and keeps its id. If two chats have
 * identical openings but different later messages, a single unambiguous prefix match can extend
 * that session. An exact duplicate or multiple possible prefix matches creates a fresh id instead of
 * sharing state: with no SDK chat id, reusing an exact match cannot prove it is the same chat. If the
 * registry cannot be read or written safely, the full-history fingerprint is used and rotates on
 * growth rather than risking a cross-chat collision. Identical histories remain inherently
 * indistinguishable without an SDK id.
 */

const REGISTRY_FILE = ".ctx-zipper-conversations.json";
const MAX_REGISTRY_SESSIONS = 256;
const MAX_REGISTRY_PREFIX_HASHES = 20_000;

interface RegistryEntry {
  id: string;
  prefixHashes: string[];
  updatedAt: string;
}

interface RegistryDocument {
  version: 1;
  sessions: RegistryEntry[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function parseRegistry(value: Record<string, unknown> | undefined): RegistryDocument | undefined {
  if (value === undefined || value.version !== 1 || !Array.isArray(value.sessions)) return undefined;
  if (value.sessions.length > MAX_REGISTRY_SESSIONS) return undefined;
  const ids = new Set<string>();
  const sessions: RegistryEntry[] = [];
  for (const candidate of value.sessions) {
    if (!isRecord(candidate) || !isUuid(candidate.id) || ids.has(candidate.id)) return undefined;
    if (typeof candidate.updatedAt !== "string" || !Array.isArray(candidate.prefixHashes)) return undefined;
    if (candidate.prefixHashes.length > MAX_REGISTRY_PREFIX_HASHES || !candidate.prefixHashes.every(isSha256)) {
      return undefined;
    }
    ids.add(candidate.id);
    sessions.push({ id: candidate.id, prefixHashes: [...candidate.prefixHashes], updatedAt: candidate.updatedAt });
  }
  return { version: 1, sessions };
}

async function loadRegistry(file: string): Promise<RegistryDocument | undefined> {
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, sessions: [] };
    return undefined;
  }
  return parseRegistry(parseJsonObject(text));
}

function sameHashes(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((hash, index) => hash === right[index]);
}

function isPrefix(prefix: readonly string[], full: readonly string[]): boolean {
  return prefix.length <= full.length && prefix.every((hash, index) => hash === full[index]);
}

function conversationPrefixHashes(dir: string, messages: Array<EngineMessage>): string[] {
  let previous = createHash("sha256").update(canonicalVaultPath(dir), "utf8").digest("hex");
  const hashes: string[] = [];
  for (const message of messages) {
    const snapshot = messageSnapshot(message);
    const content = JSON.stringify(snapshot.content);
    const encoded = JSON.stringify([snapshot.role, content === undefined ? "<undefined>" : content]) ?? "null";
    previous = createHash("sha256")
      .update(previous, "utf8")
      .update("\0", "utf8")
      .update(encoded, "utf8")
      .digest("hex");
    hashes.push(previous);
  }
  return hashes;
}

function sessionKey(dir: string, id: string): string {
  return hashOf(`${canonicalVaultPath(dir)}\0${id}`);
}

/**
 * Resolves a stable, collision-resistant key for one conversation. The registry transaction includes
 * the read, prefix comparison, and write, so concurrent posts cannot choose different session ids.
 */
export async function resolveConversationKey(
  dir: string,
  messages: Array<EngineMessage>,
): Promise<string> {
  if (dir.trim() === "") return fingerprint(messages, dir);
  const fallbackKey = fingerprint(messages, dir);
  let current: string[];
  try {
    current = conversationPrefixHashes(dir, messages);
  } catch {
    return fallbackKey;
  }
  if (current.length > MAX_REGISTRY_PREFIX_HASHES) return fallbackKey;

  const target = path.join(dir, REGISTRY_FILE);
  try {
    return await withFileLock(target, async () => {
      const registry = await loadRegistry(target);
      // A malformed or foreign registry is left untouched. Reusing any entry from it could merge chats.
      if (registry === undefined) return fallbackKey;

      const exact = registry.sessions.filter(entry => sameHashes(entry.prefixHashes, current));
      const candidates = exact.length === 0
        ? registry.sessions.filter(entry => isPrefix(entry.prefixHashes, current))
        : [];
      let selected: RegistryEntry | undefined;
      let created = false;
      // Only one possible match is safe to extend. Exact duplicates and multiple candidates are
      // ambiguous without an SDK chat id, so mint a fresh id rather than merging their state.
      if (exact.length === 0 && candidates.length === 1) selected = candidates[0];

      if (selected === undefined) {
        // Exact duplicates and prefix ties are ambiguous; never reuse one of them.
        selected = { id: randomUUID(), prefixHashes: [], updatedAt: new Date().toISOString() };
        registry.sessions.push(selected);
        created = true;
      }
      const unchanged = !created && sameHashes(selected.prefixHashes, current);
      selected.prefixHashes = [...current];
      selected.updatedAt = new Date().toISOString();
      if (!unchanged) {
        if (registry.sessions.length > MAX_REGISTRY_SESSIONS) {
          registry.sessions.splice(0, registry.sessions.length - MAX_REGISTRY_SESSIONS);
        }
        await writeJsonAtomic(target, registry);
      }
      return sessionKey(dir, selected.id);
    });
  } catch {
    // Lock/write failure must not turn into a shared opening-only key.
    return fallbackKey;
  }
}
