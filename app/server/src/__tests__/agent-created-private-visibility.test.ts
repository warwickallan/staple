import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  activityLog,
  agents,
  companyMemberships,
  issueAccessGrants,
  issueComments,
  issueReadStates,
  issueRelations,
  issues,
} from "@paperclipai/db";
import { issueRoutes } from "../routes/issues.js";
import { sidebarBadgeRoutes } from "../routes/sidebar-badges.js";
import { ensureHumanRoleDefaultGrants } from "../services/principal-access-compatibility.js";
import {
  describeEmbeddedPostgres,
  resetCompanyIssueFixtures,
  routeApp,
  seedCompanyWithBoardAccess,
  useEmbeddedPostgres,
  type BoardActor,
} from "./helpers/route-test-harness.js";

// GH-13: with "show agent work" on by default, a fresh browser asks for
// includeAgentCreatedTasks=true with no other filter. A PRIVATE task created by
// an agent must stay out of the list and out of every count or summary that the
// Issues page and the sidebar read, for users with no access to it.
//
// Privacy mechanism (not invented here): issues.visibility = 'private' with
// privacy_root_issue_id set, readable by the responsible/creator/assignee user
// or by an active row in issue_access_grants. Every route below narrows its
// query with issueReadSqlCondition (services/authorization.ts).
//
// Routes, and the UI caller of each:
//   GET /companies/:id/issues                  issuesApi.list / listCompact (Issues.tsx)
//   GET /companies/:id/issues/count?attention  issuesApi.count (blocked-task count)
//   GET /companies/:id/issues/summaries        issuesApi.summaries (recent tasks, dashboard)
//   GET /companies/:id/inbox/mine              issuesApi.inboxMine (Inbox.tsx)
//   GET /companies/:id/sidebar-badges          sidebarBadgesApi.get (useInboxBadge.ts)

const OLD = new Date("2026-01-01T00:00:00Z");
const AGENT_COMMENT_AT = new Date("2026-01-02T00:00:00Z");
const PRIVATE_TITLE = "Agent private task";
const NORMAL_TITLE = "Agent normal task";

// What a fresh browser sends, in the three projections the pages use.
const DEFAULT_LISTS = [
  "",
  "view=compact&includeRoutineExecutions=true&includeAgentCreatedTasks=true&limit=100",
  "view=index&includeRoutineExecutions=true&includeAgentCreatedTasks=true&limit=100",
];
const HIDE_AGENT_LISTS = DEFAULT_LISTS.slice(1).map((qs) => qs.replace("includeAgentCreatedTasks=true", "includeAgentCreatedTasks=false"));

describeEmbeddedPostgres("private agent-created tasks under the show-agent-work default", () => {
  const previousPrivacyMode = process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
  beforeAll(() => {
    process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce";
  });
  afterAll(() => {
    if (previousPrivacyMode === undefined) delete process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
    else process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = previousPrivacyMode;
  });

  const ctx = useEmbeddedPostgres("paperclip-agent-private-visibility-", {
    resetEach: async (db) => {
      await db.delete(activityLog);
      await db.delete(issueComments);
      await db.delete(issueReadStates);
      await db.delete(issueAccessGrants);
      await db.delete(issueRelations);
      await db.delete(issues);
      await db.delete(agents);
      await resetCompanyIssueFixtures(db);
    },
  });

  function actorFor(companyId: string, userId: string, membershipRole: string): BoardActor {
    return {
      type: "board",
      source: "session",
      userId,
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole, status: "active" }],
      isInstanceAdmin: false,
    };
  }

  async function seed() {
    const { companyId, userId: u1, actor: owner } = await seedCompanyWithBoardAccess(ctx.db, "Agent private visibility");
    const u2 = `member-${randomUUID()}`; // no special access
    const u3 = `granted-${randomUUID()}`; // explicit grant on the private task
    for (const principalId of [u2, u3]) {
      await ctx.db.insert(companyMemberships).values({
        companyId, principalType: "user", principalId, status: "active", membershipRole: "operator", updatedAt: new Date(),
      });
      await ensureHumanRoleDefaultGrants(ctx.db, { companyId, principalId, membershipRole: "operator", grantedByUserId: null });
    }
    const [agent] = await ctx.db
      .insert(agents)
      .values({ companyId, name: "Worker", role: "engineer", adapterType: "process" })
      .returning();
    const agentId = agent!.id;

    const privateId = randomUUID();
    const normalId = randomUUID();
    const privateBlockerId = randomUUID();
    const normalBlockerId = randomUUID();
    const base = { companyId, priority: "medium", scope: "agent" as const, createdByAgentId: agentId, createdAt: OLD, updatedAt: OLD };
    await ctx.db.insert(issues).values([
      // The agent created it on behalf of U1: private, rooted at itself.
      { ...base, id: privateId, identifier: "APV-1", title: PRIVATE_TITLE, status: "blocked", assigneeAgentId: agentId,
        visibility: "private", privacyRootIssueId: privateId, responsibleUserId: u1 },
      { ...base, id: normalId, identifier: "APV-2", title: NORMAL_TITLE, status: "blocked", assigneeAgentId: agentId },
      // Unassigned open blockers, so each blocked task shows up in the blocked-attention count.
      { ...base, id: privateBlockerId, identifier: "APV-3", title: "Blocker of private", status: "todo" },
      { ...base, id: normalBlockerId, identifier: "APV-4", title: "Blocker of normal", status: "todo" },
    ]);
    await ctx.db.insert(issueRelations).values([
      { companyId, issueId: privateBlockerId, relatedIssueId: privateId, type: "blocks" },
      { companyId, issueId: normalBlockerId, relatedIssueId: normalId, type: "blocks" },
    ]);
    await ctx.db.insert(issueAccessGrants).values({
      issueId: privateId, subjectType: "user", subjectId: u3, source: "explicit", grantedByUserId: u1,
    });
    // Every user has touched both tasks, then the agent replied: both are unread for
    // whoever can read them. Only the read condition can separate them for U2.
    for (const userId of [u1, u2, u3]) {
      await ctx.db.insert(issueComments).values([privateId, normalId].map((issueId) => ({
        companyId, issueId, authorUserId: userId, body: "Direct reply", createdAt: OLD,
      })));
    }
    await ctx.db.insert(issueComments).values([privateId, normalId].map((issueId) => ({
      companyId, issueId, authorAgentId: agentId, body: "Agent update", createdAt: AGENT_COMMENT_AT,
    })));

    const appFor = (userId: string, role: string) => routeApp(ctx.db, actorFor(companyId, userId, role), issueRoutes, sidebarBadgeRoutes);
    return {
      companyId, privateId, normalId, privateBlockerId, normalBlockerId,
      owner: { id: u1, app: routeApp(ctx.db, owner, issueRoutes, sidebarBadgeRoutes) },
      member: { id: u2, app: appFor(u2, "operator") },
      granted: { id: u3, app: appFor(u3, "operator") },
    };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;
  type App = Fixture["owner"]["app"];

  const get = async (app: App, path: string) => {
    const res = await request(app).get(path);
    expect(res.status, `${path}: ${JSON.stringify(res.body)}`).toBe(200);
    return res.body;
  };
  const ids = (rows: Array<{ id: string }>) => rows.map((row) => row.id);
  const listIds = async (app: App, f: Fixture, qs: string) =>
    ids(await get(app, `/api/companies/${f.companyId}/issues${qs ? `?${qs}` : ""}`));
  const sortIds = (values: string[]) => [...values].sort();

  it("(a) hides the private task from a user without access in the list and in every count or summary", async () => {
    const f = await seed();
    const { app } = f.member;

    // List: the private task is absent, the ordinary agent task is present.
    for (const qs of DEFAULT_LISTS) {
      const listed = await listIds(app, f, qs);
      expect(listed, `list ?${qs}`).not.toContain(f.privateId);
      expect(listed, `list ?${qs}`).toEqual(expect.arrayContaining([f.normalId, f.normalBlockerId, f.privateBlockerId]));
    }
    const compact = await get(app, `/api/companies/${f.companyId}/issues?${DEFAULT_LISTS[1]}`);
    expect(compact.map((row: { title: string }) => row.title)).not.toContain(PRIVATE_TITLE);

    // Summaries (recent tasks, dashboard): asking for the private id by name returns nothing for it.
    for (const extra of ["", "&navigation=true"]) {
      const summaries = await get(app, `/api/companies/${f.companyId}/issues/summaries?ids=${f.privateId},${f.normalId}${extra}`);
      expect(ids(summaries), `summaries${extra}`).toEqual([f.normalId]);
      expect(JSON.stringify(summaries)).not.toContain(f.privateId);
      expect(JSON.stringify(summaries)).not.toContain(PRIVATE_TITLE);
    }

    // Blocked-task count: equals what the blocked list shows, and the list omits the private task.
    const blockedList = await listIds(app, f, "attention=blocked&view=compact");
    const blockedCount = await get(app, `/api/companies/${f.companyId}/issues/count?attention=blocked`);
    expect(blockedList).not.toContain(f.privateId);
    expect(blockedCount.count).toBe(blockedList.length);
    expect(blockedCount.count).toBe(1);

    // Sidebar badge: unread ids and the inbox total leave out the private task.
    const badges = await get(app, `/api/companies/${f.companyId}/sidebar-badges`);
    expect(badges.unreadIssueIds).toEqual([f.normalId]);
    expect(badges.inbox).toBe(badges.unreadIssueIds.length);
    expect(JSON.stringify(badges)).not.toContain(f.privateId);

    // Inbox Mine snapshot: the user commented on both, only the readable one comes back.
    const mine = await get(app, `/api/companies/${f.companyId}/inbox/mine`);
    expect(ids(mine.issues)).toContain(f.normalId);
    expect(JSON.stringify(mine)).not.toContain(f.privateId);
    expect(JSON.stringify(mine)).not.toContain(PRIVATE_TITLE);
  });

  it.each(["owner", "granted"] as const)("(b) shows and counts both tasks for the %s user", async (who) => {
    const f = await seed();
    const { app } = f[who];
    const both = sortIds([f.privateId, f.normalId]);

    for (const qs of DEFAULT_LISTS) {
      expect(await listIds(app, f, qs), `list ?${qs}`).toEqual(expect.arrayContaining(both));
    }
    for (const extra of ["", "&navigation=true"]) {
      const summaries = await get(app, `/api/companies/${f.companyId}/issues/summaries?ids=${f.privateId},${f.normalId}${extra}`);
      expect(sortIds(ids(summaries)), `summaries${extra}`).toEqual(both);
    }
    const blockedList = await listIds(app, f, "attention=blocked&view=compact");
    const blockedCount = await get(app, `/api/companies/${f.companyId}/issues/count?attention=blocked`);
    expect(sortIds(blockedList)).toEqual(both);
    expect(blockedCount.count).toBe(blockedList.length);

    const badges = await get(app, `/api/companies/${f.companyId}/sidebar-badges`);
    expect(sortIds(badges.unreadIssueIds)).toEqual(both);
    expect(badges.inbox).toBe(badges.unreadIssueIds.length);

    const mine = await get(app, `/api/companies/${f.companyId}/inbox/mine`);
    expect(ids(mine.issues)).toEqual(expect.arrayContaining(both));
  });

  it("(c) hides both agent tasks when the user turns show-agent-work off, and the private one stays hidden when they opt back in by participation", async () => {
    const f = await seed();

    // includeAgentCreatedTasks=false: every task here has scope 'agent', so the list is empty for U2.
    for (const qs of HIDE_AGENT_LISTS) {
      expect(await listIds(f.member.app, f, qs), `U2 list ?${qs}`).toEqual([]);
    }
    // Same for the owner: the flag hides agent work, it does not widen or narrow access.
    for (const qs of HIDE_AGENT_LISTS) {
      expect(await listIds(f.owner.app, f, qs), `U1 list ?${qs}`).toEqual([]);
    }

    // The count and summary endpoints do not take includeAgentCreatedTasks by design:
    //  - issues/count?attention=blocked reads only issueReadSqlCondition (routes/issues.ts blockedCountFilters
    //    carries no includeAgentCreatedTasks), so it is the same with the flag on or off;
    //  - issues/summaries is a lookup by explicit id; sidebar-badges and inbox/mine are personal participation
    //    views with no such parameter.
    // So for U2 they stay as asserted in (a): they still exclude the private task. The flag changes the list only.
    const blockedCount = await get(f.member.app, `/api/companies/${f.companyId}/issues/count?attention=blocked&includeAgentCreatedTasks=false`);
    const blockedList = await listIds(f.member.app, f, "attention=blocked&view=compact&includeAgentCreatedTasks=true");
    expect(blockedList).not.toContain(f.privateId);
    expect(blockedCount.count).toBe(blockedList.length);

    // Opt-in by participation (creationVisibilityUserId): U2 touched both tasks, so the ordinary one comes back,
    // but touching a private task must never lift the read condition.
    const participated = await listIds(
      f.member.app, f,
      "view=compact&includeAgentCreatedTasks=false&includeParticipatedTasks=true&includeRoutineExecutions=true&limit=100",
    );
    expect(participated).not.toContain(f.privateId);
    expect(participated).toContain(f.normalId);
  });
});
