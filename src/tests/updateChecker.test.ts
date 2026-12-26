import { beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import {
  CACHE_TTL_MS,
  LOCAL_VERSION,
  __resetUpdateAnnouncementForTests,
  claimAnnouncement,
  compareVersions,
  getUpdateStatus,
  parsePublishedVersionBody,
} from "../updateChecker";

// Hermetic state dir: archive.ts's stateDir() returns vaultPath verbatim when it is non-empty,
// so a temp dir IS the plugin state dir for every test below — no live data area is touched.
function tmpVault(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ctxzipper-update-"));
}

function fakeFetch(body: string, onCall?: () => void) {
  return async (_url: string, _init?: { signal?: AbortSignal }) => {
    onCall?.();
    return { ok: true, status: 200, text: async () => body };
  };
}

function htmlPage(embedded: string): string {
  return `<!doctype html><html><body><script>window.__data=${JSON.stringify({ content: embedded })}</script></body></html>`;
}

describe("compareVersions", () => {
  it("orders strictly-newer / older / equal, v-prefix-insensitive", () => {
    expect(compareVersions("0.1.6", "0.1.5")).toBe(1);
    expect(compareVersions("0.1.4", "0.1.5")).toBe(-1);
    expect(compareVersions("v0.1.5", "0.1.5")).toBe(0);
  });
  it("tolerates missing and non-numeric segments as 0", () => {
    expect(compareVersions("0.1", "0.1.0")).toBe(0);
    expect(compareVersions("0.1.x", "0.1.0")).toBe(0);
  });
});

describe("parsePublishedVersionBody", () => {
  it("accepts the raw plain-text house format (trim-only tolerance)", () => {
    expect(parsePublishedVersionBody("v0.1.6")).toBe("0.1.6");
    expect(parsePublishedVersionBody(" 0.1.6\n")).toBe("0.1.6");
  });
  it("recovers the version from the hub's HTML SSR page (Shape 2, verified live 22.12)", () => {
    expect(parsePublishedVersionBody(htmlPage("v0.1.6"))).toBe("0.1.6");
  });
  it("prefers the unique v-prefixed candidate over bare page noise", () => {
    expect(parsePublishedVersionBody(htmlPage("v0.1.6 … 2024.11.0"))).toBe("0.1.6");
  });
  it("returns null on ambiguous or malformed bodies", () => {
    expect(parsePublishedVersionBody(htmlPage("v0.1.6 and v0.1.7"))).toBeNull();
    expect(parsePublishedVersionBody("not a version at all")).toBeNull();
    expect(parsePublishedVersionBody("")).toBeNull();
  });
});

describe("getUpdateStatus", () => {
  it("is quiet when the published version is same or older", async () => {
    const vault = tmpVault();
    const status = await getUpdateStatus(vault, { fetchImpl: fakeFetch(`v${LOCAL_VERSION}`) });
    expect(status).toBeNull();
  });

  it("reports a strictly-newer published version with the hub deep link", async () => {
    const vault = tmpVault();
    const status = await getUpdateStatus(vault, { fetchImpl: fakeFetch("v0.9.9") });
    expect(status).not.toBeNull();
    expect(status?.version).toBe("0.9.9");
    expect(status?.url).toContain("lmstudio.ai/crunch3r/ai-toolbox-ctx-zipper");
  });

  it("caps outbound attempts at one per 24h and never re-stamps on cache hits", async () => {
    const vault = tmpVault();
    let calls = 0;
    const fetchImpl = fakeFetch("v0.9.9", () => {
      calls += 1;
    });
    const t0 = 1_000_000;
    await getUpdateStatus(vault, { fetchImpl, now: () => t0 });
    expect(calls).toBe(1);
    // Within TTL: cache hit — no fetch, no re-stamp (a re-stamp would make the TTL never expire).
    await getUpdateStatus(vault, { fetchImpl, now: () => t0 + CACHE_TTL_MS - 1 });
    expect(calls).toBe(1);
    // After TTL: fetch again.
    await getUpdateStatus(vault, { fetchImpl, now: () => t0 + CACHE_TTL_MS });
    expect(calls).toBe(2);
  });

  it("degrades to null on fetch failure but still stamps the TTL (offline hosts cap at one try/day)", async () => {
    const vault = tmpVault();
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      throw new Error("offline");
    };
    expect(await getUpdateStatus(vault, { fetchImpl, now: () => 5 })).toBeNull();
    expect(calls).toBe(1);
    // The failure stamped the TTL → no second attempt within 24h.
    expect(await getUpdateStatus(vault, { fetchImpl, now: () => 100 })).toBeNull();
    expect(calls).toBe(1);
  });

  it("treats a corrupt state file as fresh and never throws", async () => {
    const vault = tmpVault();
    fs.writeFileSync(path.join(vault, "update-check.json"), "{ not json at all");
    const status = await getUpdateStatus(vault, { fetchImpl: fakeFetch("v0.9.9") });
    expect(status?.version).toBe("0.9.9");
  });
});

describe("claimAnnouncement (one line per version per install)", () => {
  beforeEach(() => __resetUpdateAnnouncementForTests());

  it("claims once per process, then stays quiet across processes via the state file", async () => {
    const vault = tmpVault();
    expect(await claimAnnouncement(vault, "0.9.9")).toBe(true);
    expect(await claimAnnouncement(vault, "0.9.9")).toBe(false); // per-process latch
    __resetUpdateAnnouncementForTests(); // simulate a fresh process (plugin reload / restart)
    expect(await claimAnnouncement(vault, "0.9.9")).toBe(false); // state latch survives
    expect(await claimAnnouncement(vault, "1.0.0")).toBe(true); // a genuinely newer release claims again
  });

  it("serializes concurrent claims so only one caller can announce a version", async () => {
    const vault = tmpVault();
    const results = await Promise.all([
      claimAnnouncement(vault, "0.9.9"),
      claimAnnouncement(vault, "0.9.9"),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await claimAnnouncement(vault, "0.9.9")).toBe(false);
  });
});

describe("version-stamp contract (drift guard)", () => {
  // 4-file bump contract: package.json + manifest.json + .VERSION + LOCAL_VERSION, all identical.
  // Fails loud on any divergence — same discipline ai_toolbox pins for its own constant.
  it("package.json, manifest.json and .VERSION all carry LOCAL_VERSION", () => {
    const root = process.cwd();
    const bare = (v: string) => v.trim().replace(/^v/i, "");
    const pkg = (JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { version: string }).version;
    const manifest = (JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8")) as { version: string }).version;
    const dotVersion = fs.readFileSync(path.join(root, ".VERSION"), "utf8");
    expect(bare(pkg)).toBe(bare(LOCAL_VERSION));
    expect(bare(manifest)).toBe(bare(LOCAL_VERSION));
    expect(bare(dotVersion)).toBe(bare(LOCAL_VERSION));
  });
});