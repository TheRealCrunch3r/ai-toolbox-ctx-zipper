/**
 * Published-.VERSION update check — ported from ai_toolbox's updateChecker (19.10/20.10 arc),
 * adapted to ctx-zipper's surfaces on 22.12 (owner GO).
 *
 * What ai_toolbox has that ctx-zipper cannot reach: this SDK's PluginContext is a pure
 * registration surface (withConfigSchematics / withPredictionLoopHandler / withPromptPreprocessor /
 * withToolsProvider / withGenerator) — NO client/system namespace, so the desktop-toast channel
 * does not exist here (verified against the installed @lmstudio/sdk d.ts, 22.12). The one honest
 * channel is the prediction loop's own status surface — the same "done" status the stats footer
 * rides — so the notice is a single status line, once per published version per install.
 *
 * Quiet by construction (house rule, ported unchanged): at most ONE outbound request per machine
 * per day (24h TTL stamped on EVERY attempt incl. failures), nothing may ever throw into the
 * prediction loop — every failure degrades to diag (stdout) + null.
 *
 * State file: <stateDir>/update-check.json — the plugin's persistent data area (archive.ts's
 * stateDir rulebook), so the announcement latch survives `lms dev --install` code wipes and
 * plugin updates. No config surface changed, no dismiss tool: once-per-version construction makes
 * dismissal unnecessary (ai_toolbox needed it only because its toast re-fired per turn).
 */

import * as fs from "fs";
import * as path from "path";

import { stateDir } from "./archive";
import { diag } from "./diag";
import { withFileLock, writeJsonAtomic } from "./fileStore";

/**
 * Single source for the installed plugin version INSIDE THE CODE: member of the 4-file
 * version-stamp contract — package.json + manifest.json + .VERSION (repo root) + this constant,
 * ALL identical v-prefixed value on every bump. Mechanically guarded by
 * src/tests/updateChecker.test.ts (drift pin), which fails loud on any divergence.
 */
export const LOCAL_VERSION = "v0.2.4";

/** The published .VERSION file on the LM Studio hub — the single line of text IS the current published version. Verified live 22.12: HTTP 200, HTML SSR route carrying exactly one v-prefixed token (v0.1.5). */
const PUBLISHED_VERSION_URL = "https://lmstudio.ai/crunch3r/ai-toolbox-ctx-zipper/files/.VERSION";

/** Hub marketplace landing page — the deep link surfaced in the update notice (users install/update from here; the repo is private with no public tags). */
const HUB_ARTIFACT_PAGE = "https://lmstudio.ai/crunch3r/ai-toolbox-ctx-zipper";

/** ≥24h between outbound attempts — stamped on EVERY attempt (success or failure) so offline hosts still cap at one try/day. */
export const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

/** Hard wall-clock fetch cap (same pattern as ai_toolbox's lmStudioApi.ts). */
const FETCH_TIMEOUT_MS = 4000;

const STATE_FILE_NAME = "update-check.json";

interface UpdateState {
  /** Latest known published version (bare x.y.z); undefined until the first successful fetch. */
  latestVersion?: string;
  /** Epoch ms of the last ATTEMPT (success or failure) — drives the TTL. */
  checkedAt?: number;
  /** Version the one-shot notice already fired for (across processes/installs). */
  notifiedVersion?: string;
}

/** Strip a leading 'v' so both published and local versions compare as bare x.y.z. */
function normalizeVersion(v: string): string {
  return v.trim().replace(/^v/i, "");
}

/** Semver-ish numeric comparison of bare x.y.z strings (extra segments tolerated). Returns -1 | 0 | 1. Non-numeric segments count as 0. */
export function compareVersions(a: string, b: string): number {
  // Explicit (s) => Number.parseInt(s, 10) — NEVER pass Number.parseInt bare to .map(): map passes
  // (element, INDEX) and the index would become parseInt's RADIX arg. Ported guard from ai_toolbox.
  const pa = normalizeVersion(a).split(".").map((s) => Number.parseInt(s, 10));
  const pb = normalizeVersion(b).split(".").map((s) => Number.parseInt(s, 10));
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    // `|| 0`: missing segment OR non-numeric segment (NaN) → 0.
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

function stateFilePath(vaultPath: string): string {
  // stateDir() is the single rulebook for "where no-vault means": vault path when set, plugin data
  // dir otherwise (dev-mode guard falls back to plain home — archive.ts owns this, see there).
  return path.join(stateDir(vaultPath), STATE_FILE_NAME);
}

/** Read cached state; ANY I/O or parse failure degrades to a fresh empty state (never throws). Every field is type-validated on read — the file is hand-editable and can be corrupted by a torn write. */
function loadState(vaultPath: string): UpdateState {
  try {
    const raw = fs.readFileSync(stateFilePath(vaultPath), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const o = parsed as Record<string, unknown>;
    return {
      latestVersion: typeof o.latestVersion === "string" ? o.latestVersion : undefined,
      checkedAt: typeof o.checkedAt === "number" && Number.isFinite(o.checkedAt) ? o.checkedAt : undefined,
      notifiedVersion: typeof o.notifiedVersion === "string" ? o.notifiedVersion : undefined,
    };
  } catch {
    return {}; // missing/corrupt state file is the normal fresh-install case — not even worth a warn
  }
}

/** Persist a state patch best-effort under the same lock used by announcement claims. */
async function saveState(vaultPath: string, state: UpdateState): Promise<boolean> {
  const file = stateFilePath(vaultPath);
  try {
    await withFileLock(file, async () => {
      // Merge with the latest persisted state so a concurrent announcement/check cannot be overwritten.
      await writeJsonAtomic(file, { ...loadState(vaultPath), ...state });
    });
    return true;
  } catch (err) {
    diag("[CtxZipper][UPDATE-CHECK] State write failed (non-fatal, next attempt re-checks):", err);
    return false;
  }
}

export interface UpdateStatus {
  /** Bare x.y.z of the newer release. */
  version: string;
  /** Hub marketplace page of the artifact — the deep link rendered in the notice. */
  url: string;
}

/**
 * Extract the published version from a fetched body (exported for tests — both response shapes live here).
 * Shape 1 — raw plain text: trimmed body must be exactly v?x.y.z (the house publish format; strict by
 * design — a non-conforming body degrades to null rather than risk persisting a corrupted version).
 * Shape 2 — HTML page: the hub's /files/<name> route serves a Next.js document with the file content
 * embedded in the SSR flight payload (verified live 22.12 for this artifact). The version is recovered
 * by scanning for dotted x.y.z tokens: v-prefixed candidates win first (house format); a single
 * DISTINCT bare candidate also wins; anything ambiguous (page noise such as CDN dates) → null → quiet.
 * Returns the bare x.y.z, or null when nothing unambiguous is there.
 */
export function parsePublishedVersionBody(body: string): string | null {
  const text = body.trim();
  // Shape 1 — raw plain-text file content (exact match on the trimmed body; whitespace tolerance via trim only).
  if (/^v?\d+\.\d+\.\d+$/i.test(text)) return normalizeVersion(text);
  // Shape 2 — hub serves an HTML page with the embedded file content.
  if (!/<\s*(?:!doctype\s+)?html/i.test(text)) return null; // neither raw text nor a document → malformed, quiet
  const distinct = (re: RegExp): string[] => Array.from(new Set((body.match(re) ?? []).map(normalizeVersion))).filter(Boolean);
  const vPrefixed = distinct(/v\d+\.\d+\.\d+/gi);
  if (vPrefixed.length === 1) return vPrefixed[0];
  const bare = distinct(/\b\d+\.\d+\.\d+(?!\.)/g);
  if (bare.length === 1 && vPrefixed.length === 0) return bare[0];
  return null; // ambiguous or missing → quiet by house rule
}

export interface UpdateCheckDeps {
  /** Injectable fetch (hermetic-test seam) — structural shape, global fetch satisfies it. */
  fetchImpl?: (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;
  /** Injectable clock (test seam) — defaults to Date.now. */
  now?: () => number;
  /** Bypass the 24h TTL for a one-shot manual re-check. */
  force?: boolean;
}

/**
 * Check the published .VERSION for a strictly-newer version and report it — or null (quiet) in
 * every other case: fresh-cached without an update, network/timeout/malformed failure, same or
 * older version. Never throws.
 */
export async function getUpdateStatus(vaultPath: string, deps: UpdateCheckDeps = {}): Promise<UpdateStatus | null> {
  const fetchImpl = deps.fetchImpl ?? ((url, init) => fetch(url, init));
  const now = deps.now ?? Date.now;

  let state: UpdateState;
  try {
    state = loadState(vaultPath);
  } catch (err) {
    diag("[CtxZipper][UPDATE-CHECK] State read failed (non-fatal, skipping this check):", err);
    return null;
  }

  const nowMs = now();
  const fresh = !deps.force && typeof state.checkedAt === "number" && nowMs - state.checkedAt < CACHE_TTL_MS;

  let latest: string | null = null;
  if (fresh) {
    // Cache hit — reuse the last known good version, no network I/O this turn.
    latest = typeof state.latestVersion === "string" ? normalizeVersion(state.latestVersion) : null;
  } else {
    try {
      const res = await fetchImpl(PUBLISHED_VERSION_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (res.ok) {
        const parsed = parsePublishedVersionBody(await res.text());
        if (parsed === null) {
          // 200 but no extractable version (hub layout change / page noise) — degrades quietly like any other miss.
          diag("[CtxZipper][UPDATE-CHECK] Published .VERSION body unparseable — skipping (non-fatal)");
        } else {
          latest = parsed;
        }
      } else {
        // Non-2xx from the hub file route is benign, quiet-skip.
        diag(`[CtxZipper][UPDATE-CHECK] Hub version endpoint responded ${res.status} — skipping (non-fatal)`);
      }
    } catch (err) {
      // Timeout / DNS / offline → degrade to the last known good version; checkedAt below still stamps the TTL.
      diag(`[CtxZipper][UPDATE-CHECK] Fetch failed (non-fatal, using cached state): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Stamp ONLY on an actual fetch attempt: a cache hit must not re-stamp checkedAt,
  // otherwise the 24h TTL never expires and updates are never re-discovered.
  if (!fresh) {
    const patch: UpdateState = { checkedAt: nowMs };
    if (latest !== null) patch.latestVersion = latest;
    await saveState(vaultPath, patch);
  }

  if (latest === null) return null;
  if (compareVersions(latest, LOCAL_VERSION) > 0) {
    return { version: latest, url: HUB_ARTIFACT_PAGE };
  }
  return null; // same or older release — nothing to say
}

// Per-process announcement latch — the notice fires at most once per version per process; the
// state file's notifiedVersion latches it across processes and reinstalls. Dual latch = exactly
// one line per version per install, never per turn (the handler re-runs on every model step).
let announcedVersion: string | undefined;

/** Test-only reset of the announcement latch (house one-shot test-hook convention). */
export function __resetUpdateAnnouncementForTests(): void {
  announcedVersion = undefined;
}

/**
 * Claim the one-shot announcement for a version. Returns true exactly once per version per
 * install: false when the state file already carries notifiedVersion === v, or when this process
 * already announced v. Sets both latches on success. Never throws.
 */
export async function claimAnnouncement(vaultPath: string, version: string): Promise<boolean> {
  try {
    const v = normalizeVersion(version);
    if (announcedVersion === v) return false;
    const file = stateFilePath(vaultPath);
    return await withFileLock(file, async () => {
      if (announcedVersion === v) return false;
      const state = loadState(vaultPath);
      if (state.notifiedVersion !== undefined && normalizeVersion(state.notifiedVersion) === v) return false;
      await writeJsonAtomic(file, { ...state, notifiedVersion: v });
      // Latch only after the durable write succeeds; a failed claim can be retried.
      announcedVersion = v;
      return true;
    });
  } catch {
    return false; // a failed claim stays quiet — the next day's check simply retries
  }
}