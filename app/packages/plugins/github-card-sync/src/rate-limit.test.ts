// GH-225 item 2: when GitHub refuses for a request limit, card sync waits for the reset, tries again and logs it,
// instead of failing with 403. Any other 403 still fails.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "./manifest.js";
import plugin from "./worker.js";
import { MAX_INLINE_WAIT_MS, parseConfig, rateLimitRetryAt, sync, type SyncDeps } from "./sync.js";

const companyId = "company-1";
const repo = "warwickallan/staple";
const config = { repo, label: "sync", company: companyId, interval: 15, dryRun: false };
const gh = (number: number) => ({ number, title: `Issue ${number}`, state: "open", state_reason: null, labels: [{ name: "sync" }] });
const T0 = Date.parse("2026-12-19T10:00:00.000Z");

const limited = (headers: Record<string, string>, status = 403) =>
  new Response(JSON.stringify({ message: "API rate limit exceeded" }), { status, headers });
const used = (resetMs: number) => ({ "x-ratelimit-limit": "60", "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(resetMs / 1000)) });

// A clock the test moves, and a sleep that moves it.
function clock(start = T0) {
  let t = start;
  const slept: number[] = [];
  const deps: SyncDeps = { now: () => t, sleep: async ms => { slept.push(ms); t += ms; }, waits: new Map() };
  return { deps, slept, set: (ms: number) => { t = ms; } };
}

async function harness(responses: Array<() => Response>) {
  const h = createTestHarness({ manifest });
  await plugin.definition.setup(h.ctx);
  await plugin.definition.onConfigChanged?.(config, { companyId });
  const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => (responses.shift() ?? (() => Response.json([gh(1)])))());
  vi.stubGlobal("fetch", fetcher);
  return { h, fetcher };
}
const actions = (h: Awaited<ReturnType<typeof harness>>["h"]) => h.logs.map(entry => entry.meta?.action as { type?: string } | undefined).filter(Boolean);
const cards = (h: Awaited<ReturnType<typeof harness>>["h"]) => h.ctx.issues.list({ companyId });

afterEach(() => vi.unstubAllGlobals());

describe("card sync and GitHub's request limit (GH-225)", () => {
  it("a limit that resets within a minute: waits for the reset, tries again in the same pass, and logs it", async () => {
    const c = clock();
    const { h, fetcher } = await harness([() => limited(used(T0 + 30_000))]);
    await sync(h.ctx, parseConfig(config), c.deps);
    expect(c.slept).toEqual([31_000]);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(await cards(h)).toHaveLength(1);
    expect(actions(h)).toContainEqual({ type: "rate-limited", status: 403, waitMs: 31_000, retry: "now" });
  });

  it("a 429 with retry-after: waits that long and tries again", async () => {
    const c = clock();
    const { h, fetcher } = await harness([() => limited({ "retry-after": "10" }, 429)]);
    await sync(h.ctx, parseConfig(config), c.deps);
    expect(c.slept).toEqual([11_000]);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(await cards(h)).toHaveLength(1);
  });

  it("a limit that resets later: no failure, no change, no GitHub call until the reset, then it syncs", async () => {
    const c = clock();
    const reset = T0 + 2 * 3_600_000;
    const { h, fetcher } = await harness([() => limited(used(reset))]);
    await expect(sync(h.ctx, parseConfig(config), c.deps)).resolves.toEqual([]);
    expect(c.slept).toEqual([]);
    expect(await cards(h)).toHaveLength(0);
    expect(actions(h)).toContainEqual({ type: "rate-limited", status: 403, retry: new Date(reset + 1_000).toISOString() });
    c.set(reset - 60_000);
    await sync(h.ctx, parseConfig(config), c.deps);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(actions(h)).toContainEqual({ type: "rate-limit-wait", until: new Date(reset + 1_000).toISOString() });
    c.set(reset + 2_000);
    await sync(h.ctx, parseConfig(config), c.deps);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(await cards(h)).toHaveLength(1);
    expect(c.deps.waits.size).toBe(0);
  });

  it("still limited after the short wait: it waits across passes instead of failing", async () => {
    const c = clock();
    const { h, fetcher } = await harness([() => limited(used(T0 + 5_000)), () => limited(used(T0 + 3_600_000))]);
    await expect(sync(h.ctx, parseConfig(config), c.deps)).resolves.toEqual([]);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(c.deps.waits.get(companyId)).toBe(T0 + 3_600_000 + 1_000);
  });

  it("any other 403 still fails, as before", async () => {
    const c = clock();
    const { h } = await harness([() => new Response(JSON.stringify({ message: "Resource not accessible" }), { status: 403 })]);
    await expect(sync(h.ctx, parseConfig(config), c.deps)).rejects.toThrow("GitHub issues request failed: HTTP 403");
    expect(c.deps.waits.size).toBe(0);
  });

  it("the scheduled job no longer fails on a long limit", async () => {
    const { h, fetcher } = await harness([() => limited(used(Date.now() + 3_600_000))]);
    await h.runJob("sync", { trigger: "manual" });   // threw "HTTP 403" before GH-225
    expect(fetcher).toHaveBeenCalledOnce();
    expect(actions(h).some(a => a?.type === "rate-limited")).toBe(true);
  });

  it("rateLimitRetryAt reads GitHub's headers", () => {
    const at = (status: number, headers: Record<string, string>) => rateLimitRetryAt(new Response(null, { status, headers }), T0);
    expect(at(403, used(T0 + 90_000))).toBe(T0 + 90_000);
    expect(at(403, used(T0 - 5_000))).toBe(T0);
    expect(at(403, { "x-ratelimit-remaining": "0" })).toBe(T0 + 60_000);
    expect(at(429, { "retry-after": "7" })).toBe(T0 + 7_000);
    expect(at(403, { "x-ratelimit-remaining": "12" })).toBeNull();
    expect(at(403, {})).toBeNull();
    expect(at(500, { "retry-after": "7" })).toBeNull();
    expect(MAX_INLINE_WAIT_MS).toBe(60_000);
  });
});
