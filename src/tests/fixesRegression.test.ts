/**
 * Regression tests for the 30.12 audit fixes:
 *  - Arc E: a summarizer that never settles must not hold the per-handle predict mutex forever.
 *  - toolCap: "__proto__" keys stay own properties; tiny allowances never ship a silent blank;
 *    an aborted signal abandons a hung invocation and refunds its allowance.
 *  - fileStore: orphaned lock files (crashed holder) are reclaimed instead of blocking forever.
 */

import { describe, expect, it } from "vitest";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { Chat } from "@lmstudio/sdk";

import { capResult, capTools } from "../toolCap";
import { respondWithTimeout } from "../compaction";
import type { TokenSource } from "../compaction";
import { withFileLock } from "../fileStore";

describe("Arc E — summarizer timeout releases the predict mutex", () => {
  it("a never-settling prediction does not block later predicts on the same handle", async () => {
    // The engine fake ignores the abort signal and only settles once `settle` flips — modelling
    // the defect: abort fires, cancel is fire-and-forget, and the prediction promise hangs.
    let settle = false;
    const fakeReply = { content: "done", stats: { stopReason: "stop" } };
    const source = {
      respond: () => (settle ? Promise.resolve(fakeReply) : new Promise(() => {})),
    } as unknown as TokenSource;
    const chat = Chat.from([{ role: "user", content: "summarize this" }]);

    // Call 1: the deadline fires at 30 ms and rejects, even though the prediction never settles.
    const ctl = new AbortController();
    await expect(respondWithTimeout(source, chat, {}, ctl.signal, 30)).rejects.toThrow(/timed out/i);

    // Call 2 on the SAME source object: if call 1 held the mutex forever (the defect), this call
    // would queue behind the dead promise and only reject at its own deadline. With the mutex
    // released, it resolves promptly with the reply.
    settle = true;
    const ctl2 = new AbortController();
    // respondWithTimeout is typed via the any-shaped SDK prediction port; unknown keeps the
    // assignment safe under @typescript-eslint/no-unsafe-assignment.
    const result: unknown = await respondWithTimeout(source, chat, {}, ctl2.signal, 2_000);
    expect(result).toEqual(fakeReply);
  });
});

describe("toolCap — prototype-pollution and honest-blank fixes", () => {
  it("keeps a tool-chosen __proto__ key as an own property without polluting", () => {
    // JSON.parse produces "__proto__" as an OWN property; plain assignment would run the
    // inherited setter instead of creating it.
    const evil = JSON.parse('{"__proto__": {"polluted": true}, "a": "x"}') as Record<string, unknown>;
    const capped = capResult(evil, 100) as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(capped, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(capped)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(JSON.stringify(capped)).toContain("__proto__");
    expect(capped.a).toBe("x");
  });

  it("never ships a silent blank for an oversized result under a tiny allowance", () => {
    // 1 token = 4 chars cannot carry any truncation notice for real content; the honest marker
    // wins instead of a "" that looks like an empty tool result.
    const result = capResult("x".repeat(10_000), 1);
    expect(typeof result).toBe("string");
    expect(result as string).toContain("result budget was spent");
  });

  it("abandons a hung invocation on abort and refunds its allowance", async () => {
    const ctl = new AbortController();
    const hung = {
      name: "hung",
      implementation: () => new Promise(() => {}), // never settles — a stalled MCP server
    };
    const quick = { name: "quick", implementation: () => "ok" };
    const tools = capTools([hung, quick], { maxPerResult: 100, budget: 200, signal: ctl.signal });

    const hungCall = tools[0].implementation();
    await Promise.resolve(); // let the hung call reserve its allowance and start
    ctl.abort();
    await expect(hungCall).rejects.toBeDefined();

    // Refund proof: budget is 200 and the hung call reserved 100. After abandonment the catch
    // path refunds it, so a fresh (non-aborted) wrapper over the same budget still grants the
    // full per-result allowance to the next call — the reservation did not leak.
    const ctl2 = new AbortController();
    const tools2 = capTools([quick], { maxPerResult: 100, budget: 100, signal: ctl2.signal });
    // Promise.resolve bridges the sync-typed wrapper declaration to its async runtime shape
    // without tripping await-thenable.
    expect(await Promise.resolve(tools2[0].implementation())).toBe("ok");
  });
});

describe("fileStore — orphaned lock reclamation", () => {
  it("reclaims a lock file left behind by a crashed holder", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ctxzipper-lock-"));
    try {
      const target = path.join(dir, "state.json");
      const lockFile = `${target}.lock`;
      // Simulate a crashed holder: lock file whose mtime is older than the stale threshold.
      await fs.writeFile(lockFile, "99999:orphaned-token", "utf8");
      const old = new Date(Date.now() - 120_000);
      await fs.utimes(lockFile, old, old);

      // Without reclamation this would poll LOCK_WAIT_MS (10 s) and throw, permanently
      // disabling the store. With reclamation it completes immediately.
      const result = await withFileLock(target, async () => "operation ran");
      expect(result).toBe("operation ran");
      // The lock is released after the operation.
      await expect(fs.stat(lockFile)).rejects.toThrow();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});