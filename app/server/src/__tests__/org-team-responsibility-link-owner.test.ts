import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  createMemoryOrgTeamRepository,
  orgTeamService,
  type MemoryOrgTeamResponsibilitySeed,
  type OrgTeamRepository,
} from "../services/org-teams.js";

// GH-15 follow-up to PR 133: a team link records which owner consented. If the responsibility later changes
// owner, the new owner never consented, so the link is hidden until the new owner re-links.
const companyId = "company-1";

function board(userId: string) {
  return { kind: "board" as const, companyId, userId };
}

function agent(agentId: string, actingForUserId: string | null = null) {
  return { kind: "agent" as const, companyId, agentId, actingForUserId };
}

function harness() {
  const responsibilities: MemoryOrgTeamResponsibilitySeed[] = [
    { id: "resp-a", companyId, ownerUserId: "warwick", title: "Platform uptime", status: "active" },
    { id: "resp-b", companyId, ownerUserId: "alex", title: "Release cadence", status: "active" },
  ];
  const base = createMemoryOrgTeamRepository({
    agents: [
      { companyId, id: "lead-a" },
      { companyId, id: "specialist" },
    ],
    goals: [],
    projects: [],
    channels: [],
    responsibilities,
    responsibilityLinks: [],
    issues: [],
  });
  const linkCalls: { responsibilityId: string; linkedByUserId: string }[] = [];
  const repo: OrgTeamRepository = {
    ...base,
    linkResponsibility: async (teamId, company, responsibilityId, linkedByUserId) => {
      linkCalls.push({ responsibilityId, linkedByUserId });
      return base.linkResponsibility(teamId, company, responsibilityId, linkedByUserId);
    },
  };
  const svc = orgTeamService(repo, { responsibilitiesEnabled: () => true });
  return { svc, base, responsibilities, linkCalls };
}

async function setup() {
  const h = harness();
  const team = await h.svc.create(board("warwick"), { companyId, name: "Platform", leadAgentId: "lead-a" });
  await h.svc.addMember(board("warwick"), team.id, "specialist");
  return { ...h, team };
}

const shownIds = async (svc: ReturnType<typeof harness>["svc"], teamId: string) =>
  (await svc.workload(agent("specialist"), teamId)).responsibilities.map((row) => row.id);

describe("team responsibility links record the consenting owner", () => {
  it("stores the linker as the owner, for a board owner and for an agent acting for the owner", async () => {
    const { svc, team, linkCalls } = await setup();
    await svc.linkResponsibility(board("warwick"), team.id, "resp-a");
    await svc.linkResponsibility(agent("lead-a", "alex"), team.id, "resp-b");
    expect(linkCalls).toEqual([
      { responsibilityId: "resp-a", linkedByUserId: "warwick" },
      { responsibilityId: "resp-b", linkedByUserId: "alex" },
    ]);
    expect(await shownIds(svc, team.id)).toEqual(["resp-a", "resp-b"]);
  });

  it("hides the link when the owner changes, and shows it again once the new owner re-links", async () => {
    const { svc, team, responsibilities, linkCalls } = await setup();
    await svc.linkResponsibility(board("warwick"), team.id, "resp-a");
    expect(await shownIds(svc, team.id)).toEqual(["resp-a"]);

    responsibilities[0]!.ownerUserId = "alex";
    expect(await shownIds(svc, team.id)).toEqual([]);

    // The old owner can no longer link it; only the new owner's re-link restores it.
    await expect(svc.linkResponsibility(board("warwick"), team.id, "resp-a")).rejects.toMatchObject({ status: 403 });
    await expect(svc.linkResponsibility(board("alex"), team.id, "resp-a")).resolves.toEqual({
      teamId: team.id,
      responsibilityId: "resp-a",
    });
    expect(linkCalls.at(-1)).toEqual({ responsibilityId: "resp-a", linkedByUserId: "alex" });
    expect(await shownIds(svc, team.id)).toEqual(["resp-a"]);

    // The same owner linking again is still a duplicate.
    await expect(svc.linkResponsibility(board("alex"), team.id, "resp-a")).rejects.toMatchObject({ status: 409 });
  });

  it("hides a link that has no recorded linker", async () => {
    const { svc, base, team } = await setup();
    // A row the backfill could not fill (no owner at migration time) has a NULL linker.
    await base.linkResponsibility(team.id, companyId, "resp-a", null as unknown as string);
    expect(await shownIds(svc, team.id)).toEqual([]);
  });

  it("still lets the owner, the lead or the board unlink a hidden link", async () => {
    const { svc, responsibilities, team } = await setup();
    await svc.linkResponsibility(board("warwick"), team.id, "resp-a");
    await svc.linkResponsibility(agent("lead-a", "alex"), team.id, "resp-b");
    responsibilities[0]!.ownerUserId = "alex";
    responsibilities[1]!.ownerUserId = "someone-else";
    expect(await shownIds(svc, team.id)).toEqual([]);

    // Lead agent (not acting for any owner) removes a hidden link; the board removes the other.
    await expect(svc.unlinkResponsibility(agent("lead-a"), team.id, "resp-a")).resolves.toEqual({
      teamId: team.id,
      responsibilityId: "resp-a",
    });
    await expect(svc.unlinkResponsibility(board("warwick"), team.id, "resp-b")).resolves.toEqual({
      teamId: team.id,
      responsibilityId: "resp-b",
    });
    await expect(svc.unlinkResponsibility(agent("lead-a"), team.id, "resp-a")).rejects.toMatchObject({ status: 404 });
  });
});

describe("migration 0521 backfills the linker from the responsibility owner", () => {
  const migrations = resolve(dirname(fileURLToPath(import.meta.url)), "../../../packages/db/src/migrations");
  const sql = readFileSync(resolve(migrations, "0521_org_team_responsibility_linker.sql"), "utf8");

  it("adds a nullable column, then updates existing rows from responsibilities.owner_user_id", () => {
    expect(sql).toMatch(/^-- paperclip:migration-compat online_compatible: /);
    expect(sql).toContain('ALTER TABLE "org_team_responsibilities" ADD COLUMN "linked_by_user_id" text;');
    expect(sql).not.toMatch(/linked_by_user_id" text NOT NULL/i);
    expect(sql).toMatch(
      /UPDATE org_team_responsibilities otr SET linked_by_user_id = r\.owner_user_id FROM responsibilities r WHERE r\.id = otr\.responsibility_id AND otr\.linked_by_user_id IS NULL;/,
    );
    expect(sql.indexOf("ADD COLUMN")).toBeLessThan(sql.indexOf("UPDATE"));
  });

  it("is registered in the journal and chained in the snapshots", () => {
    const journal = JSON.parse(readFileSync(resolve(migrations, "meta/_journal.json"), "utf8")) as {
      entries: { idx: number; tag: string; when: number }[];
    };
    // Find 0521 by tag: later migrations (0522+) append after it, so it need not be the last entry.
    const at = journal.entries.findIndex((e) => e.tag === "0521_org_team_responsibility_linker");
    expect(at).toBeGreaterThan(0);
    const entry = journal.entries[at];
    expect(entry).toMatchObject({ idx: 521, tag: "0521_org_team_responsibility_linker" });
    expect(entry.when).toBeGreaterThan(journal.entries[at - 1].when);
    const prev = JSON.parse(readFileSync(resolve(migrations, "meta/0520_snapshot.json"), "utf8"));
    const next = JSON.parse(readFileSync(resolve(migrations, "meta/0521_snapshot.json"), "utf8"));
    expect(next.prevId).toBe(prev.id);
    expect(next.id).not.toBe(prev.id);
    expect(next.tables["public.org_team_responsibilities"].columns.linked_by_user_id).toEqual({
      name: "linked_by_user_id",
      type: "text",
      primaryKey: false,
      notNull: false,
    });
  });
});
