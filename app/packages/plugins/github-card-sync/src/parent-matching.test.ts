import { describe, expect, it } from "vitest";
import { parseConfig, plan } from "./sync.js";

// Only live parent cards (no parentId, not cancelled) match a GitHub issue.
const repo = "warwickallan/staple";
const config = parseConfig({ repo, label: "sync", company: "company-1", interval: 15, dryRun: true });
const link = (number: number) => `https://github.com/${repo}/issues/${number}\n`;
const gh = (number: number, state: "open" | "closed" = "open", state_reason: string | null = null) =>
  ({ number, title: `Issue ${number}`, state, state_reason, labels: [{ name: "sync" }] });
const card = (id: string, number: number, extra: Record<string, unknown> = {}) =>
  ({ id, description: link(number), status: "backlog", parentId: null, assigneeAgentId: null, assigneeUserId: null, ...extra }) as never;

describe("parent-only matching", () => {
  it("ignores a sub-card with the same issue URL", () => {
    expect(plan([gh(1, "closed", "completed")], [card("parent", 1), card("sub", 1, { parentId: "parent" })], config))
      .toEqual([{ type: "update", number: 1, card: "parent", status: "done" }]);
  });

  it("ignores a cancelled card with the same issue URL", () => {
    expect(plan([gh(2, "closed", "completed")], [card("old", 2, { status: "cancelled" }), card("live", 2)], config))
      .toEqual([{ type: "update", number: 2, card: "live", status: "done" }]);
  });

  it("creates a new card when an open issue has only a cancelled card", () => {
    expect(plan([gh(3)], [card("old", 3, { status: "cancelled" })], config).map(a => a.type)).toEqual(["create"]);
  });

  it("still reports two live parent cards as a duplicate", () => {
    expect(plan([gh(4)], [card("a", 4), card("b", 4), card("sub", 4, { parentId: "a" })], config))
      .toEqual([{ type: "duplicate", number: 4, cards: ["a", "b"] }]);
  });

  it("is idempotent: planning again after applying the first plan gives no actions", () => {
    const issues = [gh(5, "closed", "completed"), gh(6, "closed", "not_planned"), gh(7)];
    const cards = [card("p5", 5), card("s5", 5, { parentId: "p5" }), card("c6", 6, { status: "cancelled" })];
    const first = plan(issues, cards, config);
    expect(first.map(a => a.type).sort()).toEqual(["create", "update"]);
    const applied = cards.map(c => (first.some(a => a.type === "update" && a.card === (c as { id: string }).id) ? { ...(c as object), status: "done" } : c));
    for (const a of first) if (a.type === "create") applied.push(card(`new-${a.number}`, a.number, { status: a.status }));
    expect(plan(issues, applied as never[], config)).toEqual([]);
  });
});
