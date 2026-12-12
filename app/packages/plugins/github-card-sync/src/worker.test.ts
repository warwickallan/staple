import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "./manifest.js";
import plugin from "./worker.js";
import { parseConfig, plan } from "./sync.js";

const companyId = "company-1";
const repo = "warwickallan/staple";
const link = (number: number) => `https://github.com/${repo}/issues/${number}\n`;
const config = { repo, label: "sync", company: companyId, interval: 15, dryRun: false };
const gh = (number: number, state: "open" | "closed" = "open", state_reason: string | null = null) =>
  ({ number, title: `Issue ${number}`, state, state_reason, labels: [{ name: "sync" }] });

async function harness(issues: ReturnType<typeof gh>[], overrides: Record<string, unknown> = {}) {
  const h = createTestHarness({ manifest });
  await plugin.definition.setup(h.ctx);
  await plugin.definition.onConfigChanged?.({ ...config, ...overrides }, { companyId });
  const fetcher = vi.fn(async (url: string, _init?: RequestInit) => {
    expect(url).toContain("https://api.github.com/repos/warwickallan/staple/issues?");
    return Response.json(issues);
  });
  vi.stubGlobal("fetch", fetcher);
  return { h, fetcher };
}

afterEach(() => vi.unstubAllGlobals());

describe("GitHub card sync job", () => {
  it("sends the headers required by GitHub", async () => {
    const { h, fetcher } = await harness([]);
    await h.runJob("sync");
    expect(fetcher).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      headers: expect.objectContaining({
        "User-Agent": "staple-github-card-sync",
        Accept: "application/vnd.github+json",
      }),
    }));
  });

  it("creates an issue only once when it appears on two GitHub pages", async () => {
    const { h, fetcher } = await harness([]);
    const firstPage = Array.from({ length: 100 }, (_, index) => gh(index + 1));
    fetcher.mockImplementation(async (_url: string, _init?: RequestInit) => Response.json(fetcher.mock.calls.length === 1 ? firstPage : [gh(1)]));
    await h.runJob("sync");
    expect(fetcher).toHaveBeenCalledTimes(2);
    const cards = await h.ctx.issues.list({ companyId, limit: 200 });
    expect(cards).toHaveLength(100);
    expect(cards.filter(card => card.description === link(1))).toHaveLength(1);
    expect(plan([gh(1), gh(1)], [], parseConfig(config)).filter(action => action.type === "create")).toHaveLength(1);
  });

  it("accepts a cleared optional GitHub token reference", async () => {
    const { h, fetcher } = await harness([], { githubTokenRef: "   " });
    await h.runJob("sync");
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher.mock.calls[0]?.[1]?.headers).not.toHaveProperty("Authorization");
    expect(parseConfig({ ...config, githubTokenRef: "" }).githubTokenRef).toBeUndefined();
  });

  it("creates missing cards, closes an open unassigned card, and is idempotent", async () => {
    const { h } = await harness([gh(1), gh(2, "closed", "completed"), gh(3, "closed", "not_planned"), gh(4, "closed")]);
    const existing = await h.ctx.issues.create({ companyId, title: "Existing", description: link(4), status: "todo" });
    await h.runJob("sync");
    const cards = await h.ctx.issues.list({ companyId });
    expect(cards).toHaveLength(4);
    expect(cards.find(card => card.description === link(1))).toMatchObject({ status: "backlog", assigneeAgentId: null, assigneeUserId: null });
    expect(cards.find(card => card.description === link(2))).toMatchObject({ status: "done", assigneeAgentId: null });
    expect(cards.find(card => card.description === link(3))).toMatchObject({ status: "cancelled", assigneeAgentId: null });
    expect(await h.ctx.issues.get(existing.id, companyId)).toMatchObject({ status: "done" });
    await h.runJob("sync");
    expect(await h.ctx.issues.list({ companyId })).toHaveLength(4);
  });

  it("reports duplicates, reopened done cards, and assigned cards without changing them", async () => {
    const { h } = await harness([gh(5, "closed", "completed"), gh(6), gh(7, "closed", "completed")]);
    const duplicateA = await h.ctx.issues.create({ companyId, title: "A", description: link(5), status: "todo" });
    const duplicateB = await h.ctx.issues.create({ companyId, title: "B", description: link(5), status: "todo" });
    const reopened = await h.ctx.issues.create({ companyId, title: "Done", description: link(6), status: "done" });
    const assigned = await h.ctx.issues.create({ companyId, title: "Owned", description: link(7), status: "in_progress", assigneeUserId: "user-1" });
    await h.runJob("sync");
    expect(h.logs.map(entry => entry.meta?.action)).toEqual(expect.arrayContaining([
      { type: "duplicate", number: 5, cards: [duplicateA.id, duplicateB.id] },
      { type: "reopened", number: 6, card: reopened.id },
      { type: "assigned-skip", number: 7, card: assigned.id, desired: "done" },
    ]));
    expect((await h.ctx.issues.list({ companyId })).map(card => card.status)).toEqual(["todo", "todo", "done", "in_progress"]);
  });

  it("uses the first issue link and leaves dry runs unchanged", async () => {
    const { h } = await harness([gh(8), gh(9)], { dryRun: true });
    await h.ctx.issues.create({ companyId, title: "Mentions", description: `${link(8)}${link(9)}`, status: "todo" });
    await h.runJob("sync");
    expect(await h.ctx.issues.list({ companyId })).toHaveLength(1);
    expect(h.logs.some(entry => (entry.meta?.action as { number?: number } | undefined)?.number === 9)).toBe(true);
  });

  it("honours the configured interval and allows manual runs", async () => {
    const { h, fetcher } = await harness([gh(10)], { interval: 30 });
    await h.runJob("sync", { trigger: "schedule", scheduledAt: "2026-12-12T00:15:00.000Z" });
    expect(fetcher).not.toHaveBeenCalled();
    await h.runJob("sync", { trigger: "manual" });
    expect(fetcher).toHaveBeenCalledOnce();
  });
});
