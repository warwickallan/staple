import { randomUUID } from "node:crypto";
import { Router } from "express";
import { isNotNull } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  activityLog,
  agents,
  approvals,
  companyMemberships,
  heartbeatRuns,
  issueAccessGrants,
  issueComments,
  issueReadStates,
  issueRelations,
  issues,
  projects,
  type Db,
} from "@paperclipai/db";
import { attentionRoutes } from "../routes/attention.js";
import { companyRoutes } from "../routes/companies.js";
import { dashboardRoutes } from "../routes/dashboard.js";
import { issueRoutes } from "../routes/issues.js";
import { projectRoutes } from "../routes/projects.js";
import { ensureHumanRoleDefaultGrants } from "../services/principal-access-compatibility.js";
import {
  describeEmbeddedPostgres,
  resetCompanyIssueFixtures,
  routeApp,
  seedCompanyWithBoardAccess,
  useEmbeddedPostgres,
  type BoardActor,
} from "./helpers/route-test-harness.js";

// GH-13 (follow-up to agent-created-private-visibility.test.ts): COUNT surfaces.
//
// A PRIVATE agent-created task must not be counted for a company member who cannot
// read it. The sibling suite proves the list, summaries, sidebar badges, inbox and
// the blocked-count route narrow with issueReadSqlCondition (services/authorization.ts).
// This suite covers the count surfaces a reviewer says do not:
//
//   surface                                   query                                         read condition?
//   GET /companies/:id/dashboard  tasks.*     services/dashboard.ts:47-51 (executionIssue-  NO  -> LEAK
//                                             Condition only, no issueReadSqlCondition)
//   GET /companies/:id/dashboard  pending-    services/dashboard.ts:53-57 (no approval-     NO  -> LEAK
//     Approvals                               ReadSqlCondition)
//   GET /companies/:id/projects   taskCount   services/projects.ts:471-479 (attachListMetrics) NO -> LEAK
//   GET /companies/stats          issueCount  services/companies.ts:565-568 (group by company) NO -> LEAK
//   GET /companies/:id/attention  blockedTask services/attention.ts:1143-1218 (blockedWork-   NO  -> LEAK
//                                 Count     CountMap; dependents loaded without a read filter)
//   GET /companies/:id/issues?includeLiveDescendantSummary=true  liveDescendantCount
//                                             services/issues.ts:3663-3749 (recursive CTE,  NO  -> LEAK
//                                             no read filter on the descendants)
//
// Each surface has a plain CONTROL test (200 for both users, the owner's number counts the
// private task, the member's route works) and an `it.fails` LEAK test that asserts only the
// member's number. A leak test is `it.fails` so the suite stays green until the product is
// fixed; once it is fixed vitest reports the `it.fails` as failing, which is the cue to turn
// it into a plain `it`. Status and shape checks live in the controls, so a 404, a typo or a
// missing row cannot make a leak test pass by accident.

const OLD = new Date("2026-01-01T00:00:00Z");

// Agent-scope tasks are listed with the defaults a fresh browser sends.
const LIST_WITH_LIVE_SUMMARY =
  "view=compact&includeRoutineExecutions=true&includeAgentCreatedTasks=true&includeLiveDescendantSummary=true&limit=100";

describeEmbeddedPostgres("private agent-created tasks and count surfaces", () => {
  const previousPrivacyMode = process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
  beforeAll(() => {
    process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce";
  });
  afterAll(() => {
    if (previousPrivacyMode === undefined) delete process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
    else process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = previousPrivacyMode;
  });

  const ctx = useEmbeddedPostgres("paperclip-agent-private-counts-", {
    resetEach: async (db) => {
      await db.delete(activityLog);
      await db.delete(issueComments);
      await db.delete(issueReadStates);
      await db.delete(issueAccessGrants);
      await db.delete(issueRelations);
      await db.delete(issues).where(isNotNull(issues.parentId));
      await db.delete(issues);
      await db.delete(heartbeatRuns);
      await db.delete(approvals);
      await db.delete(projects);
      await db.delete(agents);
      await resetCompanyIssueFixtures(db);
    },
  });

  // companyRoutes serves "/stats" below the "/companies" mount of the real app; the harness
  // mounts every factory at "/api", so wrap it to reach GET /api/companies/stats.
  const companyStatsRoutes = (db: Db) => {
    const router = Router();
    router.use("/companies", companyRoutes(db));
    return router;
  };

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

  // U1: company owner and the task's responsible user. U2: operator with no access to the private task.
  async function seedBase() {
    const { companyId, userId: u1, actor: ownerActor } = await seedCompanyWithBoardAccess(ctx.db, "Agent private counts");
    const u2 = `member-${randomUUID()}`;
    await ctx.db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: u2, status: "active", membershipRole: "operator", updatedAt: new Date(),
    });
    await ensureHumanRoleDefaultGrants(ctx.db, { companyId, principalId: u2, membershipRole: "operator", grantedByUserId: null });
    const [agent] = await ctx.db
      .insert(agents)
      .values({ companyId, name: "Worker", role: "engineer", adapterType: "process" })
      .returning();
    const [project] = await ctx.db
      .insert(projects)
      .values({ companyId, name: "Open project", visibility: "open" })
      .returning();
    const appFor = (actor: BoardActor) =>
      routeApp(ctx.db, actor, issueRoutes, dashboardRoutes, projectRoutes, attentionRoutes, companyStatsRoutes);
    return {
      companyId,
      u1,
      u2,
      agentId: agent!.id,
      projectId: project!.id,
      owner: { app: appFor(ownerActor) },
      member: { app: appFor(actorFor(companyId, u2, "operator")) },
    };
  }
  type Base = Awaited<ReturnType<typeof seedBase>>;
  type App = Base["owner"]["app"];

  let seq = 0;
  type IssueInsert = typeof issues.$inferInsert;
  /** A normal agent-created task. */
  function agentIssue(f: Base, over: Partial<IssueInsert> = {}): IssueInsert {
    seq += 1;
    return {
      id: randomUUID(), companyId: f.companyId, identifier: `ACL-${seq}`, title: `Agent task ${seq}`, priority: "medium",
      status: "todo", scope: "agent", createdByAgentId: f.agentId, createdAt: OLD, updatedAt: OLD, ...over,
    };
  }
  /** A private agent-created task: rooted at itself, responsible user U1, so U2 has no access. */
  function privateAgentIssue(f: Base, over: Partial<IssueInsert> = {}): IssueInsert {
    const id = over.id ?? randomUUID();
    return agentIssue(f, { ...over, id, visibility: "private", privacyRootIssueId: id, responsibleUserId: f.u1 });
  }

  const get = async (app: App, path: string) => {
    const res = await request(app).get(path);
    expect(res.status, `${path}: ${JSON.stringify(res.body)}`).toBe(200);
    return res.body;
  };

  // ---------------------------------------------------------------------------------------------
  // 1. GET /api/companies/:id/dashboard  tasks.open / inProgress / blocked / done
  //    services/dashboard.ts:47-51 groups issues by status under executionIssueCondition() only.
  //    Buckets (dashboard.ts:84-89): inProgress=in_progress, blocked=blocked, done=done,
  //    open = every status except done and cancelled (so open includes in_progress and blocked).
  //    Seed: one normal and one private task in each of todo / in_progress / blocked / done.
  //      U1 sees all 8: open 6, inProgress 2, blocked 2, done 2.
  //      U2 can read the 4 normal ones: open 3, inProgress 1, blocked 1, done 1.
  // ---------------------------------------------------------------------------------------------
  async function seedDashboardTasks() {
    const f = await seedBase();
    const statuses = ["todo", "in_progress", "blocked", "done"] as const;
    await ctx.db.insert(issues).values(statuses.flatMap((status) => [
      agentIssue(f, { status }),
      privateAgentIssue(f, { status }),
    ]));
    return f;
  }

  it("dashboard tasks: both users get 200, the owner's buckets count the private tasks", async () => {
    const f = await seedDashboardTasks();
    const owner = await get(f.owner.app, `/api/companies/${f.companyId}/dashboard`);
    expect(owner.tasks).toEqual({ open: 6, inProgress: 2, blocked: 2, done: 2 });
    const member = await get(f.member.app, `/api/companies/${f.companyId}/dashboard`);
    expect(member.tasks).toEqual({
      open: expect.any(Number), inProgress: expect.any(Number), blocked: expect.any(Number), done: expect.any(Number),
    });
  });

  it.fails("LEAK #13: dashboard tasks counts private agent tasks for a user without access", async () => {
    const f = await seedDashboardTasks();
    const member = await get(f.member.app, `/api/companies/${f.companyId}/dashboard`);
    expect(member.tasks).toEqual({ open: 3, inProgress: 1, blocked: 1, done: 1 });
  });

  // ---------------------------------------------------------------------------------------------
  // 1b. GET /api/companies/:id/dashboard  pendingApprovals
  //     services/dashboard.ts:53-57 counts pending approvals by company with no
  //     approvalReadSqlCondition (services/authorization.ts:3248), which hides an approval whose
  //     payload.issueId names a task the actor cannot read.
  //     Seed: one pending approval with no task, one whose payload.issueId is the private task.
  //       U1: 2.   U2 (approval about the private task hidden): 1.
  // ---------------------------------------------------------------------------------------------
  async function seedDashboardApprovals() {
    const f = await seedBase();
    const privateRow = privateAgentIssue(f, { status: "todo" });
    await ctx.db.insert(issues).values(privateRow);
    await ctx.db.insert(approvals).values([
      { companyId: f.companyId, type: "request_board_approval", status: "pending", payload: {} },
      { companyId: f.companyId, type: "request_board_approval", status: "pending", payload: { issueId: privateRow.id } },
    ]);
    return f;
  }

  it("dashboard pendingApprovals: both users get 200, the owner counts the approval about the private task", async () => {
    const f = await seedDashboardApprovals();
    const owner = await get(f.owner.app, `/api/companies/${f.companyId}/dashboard`);
    expect(owner.pendingApprovals).toBe(2);
    const member = await get(f.member.app, `/api/companies/${f.companyId}/dashboard`);
    expect(member.pendingApprovals).toEqual(expect.any(Number));
  });

  it.fails("LEAK #13: dashboard pendingApprovals counts an approval about a private agent task for a user without access", async () => {
    const f = await seedDashboardApprovals();
    const member = await get(f.member.app, `/api/companies/${f.companyId}/dashboard`);
    expect(member.pendingApprovals).toBe(1);
  });

  // ---------------------------------------------------------------------------------------------
  // 2. GET /api/companies/:id/projects  taskCount
  //    services/projects.ts:471-479 (attachListMetrics) counts issues per project by company and
  //    project only. The project is open, so U2 can list it.
  //    Seed: 2 normal + 1 private task in the project.   U1: 3.   U2 (readable tasks): 2.
  // ---------------------------------------------------------------------------------------------
  async function seedProjectTasks() {
    const f = await seedBase();
    await ctx.db.insert(issues).values([
      agentIssue(f, { projectId: f.projectId }),
      agentIssue(f, { projectId: f.projectId }),
      privateAgentIssue(f, { projectId: f.projectId }),
    ]);
    return f;
  }
  const projectRow = (body: Array<{ id: string; taskCount?: number }>, projectId: string) =>
    body.find((row) => row.id === projectId);

  it("projects taskCount: both users list the project, the owner's taskCount counts the private task", async () => {
    const f = await seedProjectTasks();
    const owner = projectRow(await get(f.owner.app, `/api/companies/${f.companyId}/projects`), f.projectId);
    expect(owner?.taskCount).toBe(3);
    const member = projectRow(await get(f.member.app, `/api/companies/${f.companyId}/projects`), f.projectId);
    expect(member?.taskCount).toEqual(expect.any(Number));
  });

  it.fails("LEAK #13: projects taskCount counts a private agent task for a user without access", async () => {
    const f = await seedProjectTasks();
    const member = projectRow(await get(f.member.app, `/api/companies/${f.companyId}/projects`), f.projectId);
    expect(member?.taskCount).toBe(2);
  });

  // ---------------------------------------------------------------------------------------------
  // 3. GET /api/companies/stats  issueCount
  //    services/companies.ts:565-568 is `select company_id, count(*) from issues group by company_id`;
  //    routes/companies.ts:408-420 only filters which companies are returned, not what is counted.
  //    Seed: 2 normal + 1 private task.   U1: 3.   U2 (readable tasks): 2.
  // ---------------------------------------------------------------------------------------------
  async function seedStatsTasks() {
    const f = await seedBase();
    await ctx.db.insert(issues).values([agentIssue(f), agentIssue(f), privateAgentIssue(f)]);
    return f;
  }

  it("companies stats issueCount: both users get their company, the owner's issueCount counts the private task", async () => {
    const f = await seedStatsTasks();
    const owner = await get(f.owner.app, "/api/companies/stats");
    expect(owner[f.companyId]).toEqual({ agentCount: 1, issueCount: 3 });
    const member = await get(f.member.app, "/api/companies/stats");
    expect(member[f.companyId]).toEqual({ agentCount: 1, issueCount: expect.any(Number) });
  });

  it.fails("LEAK #13: companies stats issueCount counts a private agent task for a user without access", async () => {
    const f = await seedStatsTasks();
    const member = await get(f.member.app, "/api/companies/stats");
    expect(member[f.companyId].issueCount).toBe(2);
  });

  // ---------------------------------------------------------------------------------------------
  // 4. Attention card "Blocks N tasks": GET /api/companies/:id/attention  detail.blockedTaskCount
  //    routes/attention.ts:132 -> attentionService.list. The blocked tasks that start the card are
  //    listed with readCondition (attention.ts:2193), but blockedWorkCountMap (attention.ts:1143-1218,
  //    called at :2305) then counts the terminal blocker's open dependents with a query that has no
  //    read condition, so the number includes tasks the viewer cannot see.
  //    Seed: one unassigned todo blocker B (readable by everyone) blocks a normal blocked task N and a
  //    private blocked task P. B has no live work, so blockerAttention.state is needs_attention with
  //    terminalBlockerIssueId = B for both (issues.ts:4560-4740) and one card is emitted for B.
  //      U1: card for B says it blocks 2 tasks.   U2 (only N readable): 1.
  // ---------------------------------------------------------------------------------------------
  async function seedBlockedWork() {
    const f = await seedBase();
    const blocker = agentIssue(f, { status: "todo", title: "Shared blocker" });
    const normalBlocked = agentIssue(f, { status: "blocked", assigneeAgentId: f.agentId, title: "Blocked normal" });
    const privateBlocked = privateAgentIssue(f, { status: "blocked", assigneeAgentId: f.agentId, title: "Blocked private" });
    await ctx.db.insert(issues).values([blocker, normalBlocked, privateBlocked]);
    await ctx.db.insert(issueRelations).values([
      { companyId: f.companyId, issueId: blocker.id!, relatedIssueId: normalBlocked.id!, type: "blocks" },
      { companyId: f.companyId, issueId: blocker.id!, relatedIssueId: privateBlocked.id!, type: "blocks" },
    ]);
    return f;
  }
  type AttentionItem = { sourceKind?: string; detail?: { kind?: string; blockedTaskCount?: number } };
  const blockerCards = (feed: { items?: AttentionItem[] }) =>
    (feed.items ?? []).filter((item) => item.sourceKind === "blocker_attention"
      && item.detail?.kind === "blocker" && typeof item.detail.blockedTaskCount === "number");

  it("attention blockedTaskCount: both users get one blocker card, the owner's card counts the private task", async () => {
    const f = await seedBlockedWork();
    const owner = blockerCards(await get(f.owner.app, `/api/companies/${f.companyId}/attention?all=true`));
    expect(owner).toHaveLength(1);
    expect(owner[0]!.detail!.blockedTaskCount).toBe(2);
    const member = blockerCards(await get(f.member.app, `/api/companies/${f.companyId}/attention?all=true`));
    expect(member).toHaveLength(1);
  });

  it.fails("LEAK #13: attention blockedTaskCount counts a private agent task for a user without access", async () => {
    const f = await seedBlockedWork();
    const member = blockerCards(await get(f.member.app, `/api/companies/${f.companyId}/attention?all=true`));
    expect(member[0]?.detail?.blockedTaskCount).toBe(1);
  });

  // ---------------------------------------------------------------------------------------------
  // 5. liveDescendantCount: GET /api/companies/:id/issues?includeLiveDescendantSummary=true
  //    (the same map feeds inbox/mine, routes/issues.ts:9027). liveDescendantCountMapForIssues
  //    (services/issues.ts:3663-3749) counts every visible descendant that has a queued or running
  //    heartbeat run, found through issues.execution_run_id or the run's context_snapshot.issueId.
  //    The targets are only the rows the read condition already returned, but the descendants
  //    under a readable parent are not filtered, so a private child's run is counted on the parent.
  //    Seed: readable parent N with two in-progress children, each with a running run:
  //    D (normal) and C (private).   U1: N.liveDescendantCount 2.   U2 (only D readable): 1.
  // ---------------------------------------------------------------------------------------------
  async function seedLiveDescendants() {
    const f = await seedBase();
    const runs = await ctx.db
      .insert(heartbeatRuns)
      .values([
        { companyId: f.companyId, agentId: f.agentId, status: "running", startedAt: new Date() },
        { companyId: f.companyId, agentId: f.agentId, status: "running", startedAt: new Date() },
      ])
      .returning({ id: heartbeatRuns.id });
    const parentId = randomUUID();
    const parent = agentIssue(f, { id: parentId, status: "in_progress", assigneeAgentId: f.agentId, title: "Readable parent" });
    const normalChild = agentIssue(f, {
      status: "in_progress", assigneeAgentId: f.agentId, parentId, executionRunId: runs[0]!.id, title: "Live normal child",
    });
    const privateChild = privateAgentIssue(f, {
      status: "in_progress", assigneeAgentId: f.agentId, parentId, executionRunId: runs[1]!.id, title: "Live private child",
    });
    await ctx.db.insert(issues).values(parent);
    await ctx.db.insert(issues).values([normalChild, privateChild]);
    return { ...f, parentId: parentId, normalChildId: normalChild.id!, privateChildId: privateChild.id! };
  }
  type ListedIssue = { id: string; liveDescendantCount?: number };
  const listed = async (app: App, f: { companyId: string }) =>
    (await get(app, `/api/companies/${f.companyId}/issues?${LIST_WITH_LIVE_SUMMARY}`)) as ListedIssue[];

  it("live descendants: both users list the parent, the owner's liveDescendantCount counts the private child", async () => {
    const f = await seedLiveDescendants();
    const owner = await listed(f.owner.app, f);
    expect(owner.find((row) => row.id === f.parentId)?.liveDescendantCount).toBe(2);
    const member = await listed(f.member.app, f);
    // The read condition does work on the list itself: U2 sees the parent and the normal child, not the private one.
    expect(member.map((row) => row.id)).toEqual(expect.arrayContaining([f.parentId, f.normalChildId]));
    expect(member.map((row) => row.id)).not.toContain(f.privateChildId);
    expect(member.find((row) => row.id === f.parentId)?.liveDescendantCount).toBeGreaterThanOrEqual(1);
  });

  it.fails("LEAK #13: liveDescendantCount counts a private agent child for a user without access", async () => {
    const f = await seedLiveDescendants();
    const member = await listed(f.member.app, f);
    expect(member.find((row) => row.id === f.parentId)?.liveDescendantCount).toBe(1);
  });
});
