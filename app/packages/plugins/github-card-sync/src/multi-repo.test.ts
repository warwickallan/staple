// GH-296: card sync also covers a second, private repository for the same company: its labelled issues become cards in
// a board project, closing one closes its card, and this repository's issues sync exactly as before.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "./manifest.js";
import plugin from "./worker.js";
import { parseConfig, sync, type SyncDeps } from "./sync.js";

const companyId = "company-1";
const STAPLE = "warwickallan/staple";
const MABEL = "FusionOSv2/mabel";
const MABEL_PROJECT = "11111111-2222-4333-8444-555555555555"; // made up: real ids stay out of this public repo
const token = { type: "secret_ref", secretId: "made-up-secret" };
const config = {
  repo: STAPLE, label: "card", company: companyId, interval: 15, dryRun: false,
  repos: [{ repo: MABEL, label: "card", project: MABEL_PROJECT, githubTokenRef: token }],
};
type Gh = { number: number; title: string; state: "open" | "closed"; state_reason: string | null; labels: Array<{ name: string }> };
const gh = (number: number, extra: Partial<Gh> = {}): Gh => ({ number, title: `Issue ${number}`, state: "open", state_reason: null, labels: [{ name: "card" }], ...extra });
const deps = (): SyncDeps => ({ now: () => Date.parse("2026-12-20T10:00:00Z"), sleep: async () => undefined, waits: new Map() });

async function harness(byRepo: Record<string, () => Response>) {
  const h = createTestHarness({ manifest });
  await plugin.definition.setup(h.ctx);
  await plugin.definition.onConfigChanged?.(config, { companyId });
  const fetcher = vi.fn(async (url: string, _init?: RequestInit) => {
    const repo = Object.keys(byRepo).find(r => url.includes(`/repos/${r}/issues`));
    if (!repo) throw new Error(`unexpected fetch ${url}`);
    return byRepo[repo]!();
  });
  vi.stubGlobal("fetch", fetcher);
  const cards = () => h.ctx.issues.list({ companyId });
  return { h, fetcher, cards };
}

afterEach(() => vi.unstubAllGlobals());

describe("card sync across two repositories (GH-296)", () => {
  it("reads the extra repository's label, project and token, keeps the first as it was, and refuses a repo twice", () => {
    const parsed = parseConfig(config);
    expect(parsed.sources.map(s => [s.repo, s.label, s.project ?? null, !!s.githubTokenRef]))
      .toEqual([[STAPLE, "card", null, false], [MABEL, "card", MABEL_PROJECT, true]]);
    expect(parseConfig({ repo: STAPLE, label: "card", company: companyId }).sources).toEqual([{ repo: STAPLE, label: "card" }]);
    expect(() => parseConfig({ ...config, repos: [{ repo: "warwickallan/STAPLE", label: "card" }] })).toThrow(/configured twice/);
    expect(() => parseConfig({ ...config, repos: [{ repo: MABEL, label: "" }] })).toThrow(/repos\[0\]\.label/);
    expect(() => parseConfig({ ...config, repos: [{ repo: MABEL, label: "card", project: "not-an-id" }] })).toThrow(/repos\[0\]\.project/);
    expect(() => parseConfig({ ...config, repos: [{ repo: MABEL, label: "card", githubTokenRef: "plain-text" }] })).toThrow(/repos\[0\]\.githubTokenRef/);
  });

  it("makes a card in the MABEL project for a labelled MABEL issue, with the token, and leaves this repo's cards as before", async () => {
    const { h, fetcher, cards } = await harness({
      [STAPLE]: () => Response.json([gh(7), gh(8, { labels: [] })]),
      [MABEL]: () => Response.json([gh(7), gh(9, { labels: [{ name: "other" }] })]),
    });
    const resolve = vi.spyOn(h.ctx.secrets, "resolve");
    await sync(h.ctx, parseConfig(config), deps());

    const all = await cards();
    const staple7 = all.find(c => c.description?.startsWith(`https://github.com/${STAPLE}/issues/7`));
    const mabel7 = all.find(c => c.description?.startsWith(`https://github.com/${MABEL}/issues/7`));
    expect(all).toHaveLength(2); // same number in both repos, two cards; unlabelled #8 and #9 get none
    expect(staple7).toMatchObject({ title: "GH-7: Issue 7", status: "backlog", projectId: null });
    expect(mabel7).toMatchObject({ title: "GH-7: Issue 7", status: "backlog", projectId: MABEL_PROJECT });

    const auth = (repo: string) => (fetcher.mock.calls.find(([url]) => url.includes(`/repos/${repo}/`))![1]?.headers as Record<string, string>).Authorization;
    expect(auth(MABEL)).toMatch(/^Bearer resolved:/);
    expect(auth(STAPLE)).toBeUndefined();
    expect(resolve).toHaveBeenCalledWith(token, { companyId, configPath: "repos.0.githubTokenRef" });
  });

  it("closing a MABEL issue closes its card, and leaves this repo's card with the same number open", async () => {
    let mabelState: Gh["state"] = "open";
    const { h, cards } = await harness({
      [STAPLE]: () => Response.json([gh(7)]),
      [MABEL]: () => Response.json([gh(7, { state: mabelState, state_reason: mabelState === "closed" ? "completed" : null })]),
    });
    await sync(h.ctx, parseConfig(config), deps());
    mabelState = "closed";
    await sync(h.ctx, parseConfig(config), deps());

    const all = await cards();
    expect(all.find(c => c.description?.includes(MABEL))?.status).toBe("done");
    expect(all.find(c => c.description?.includes(STAPLE))?.status).toBe("backlog");
    expect(all).toHaveLength(2);
  });

  it("a request limit on MABEL doesn't stop this repo's sync, and waits on its own key", async () => {
    const reset = Date.parse("2026-12-20T11:00:00Z");
    const { h, cards } = await harness({
      [STAPLE]: () => Response.json([gh(7)]),
      [MABEL]: () => new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(reset / 1000)) } }),
    });
    const d = deps();
    await sync(h.ctx, parseConfig(config), d);
    expect((await cards()).map(c => c.description?.trim())).toEqual([`https://github.com/${STAPLE}/issues/7`]);
    expect(d.waits.has(companyId)).toBe(false);
    expect(d.waits.get(`${companyId}|${MABEL}`)).toBe(reset + 1_000);
  });
});
