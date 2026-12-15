// GH-14 acceptance, the parts this PR adds (harness from project-lead-goal-routes.test.ts):
//  - a human project lead (projects.lead_user_id) with goal-owner rules (PR 151): board-only, active member, one lead;
//  - multi-hop goal-parent cycle rejection;
//  - Warwick's decision: the project lead watches the project's tasks: a completed task reaches the lead's Mine list
//    and shows unread until they read it; a non-lead never sees it.
import { randomUUID } from "node:crypto";
import express from "express";
import { sql } from "drizzle-orm";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  goals,
  issueReadStates,
  issues,
  projectAccessMembers,
  projectGoals,
  projects,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { goalRoutes } from "../routes/goals.js";
import { projectRoutes } from "../routes/projects.js";
import { issueService } from "../services/issues.js";
import { listIssueNavigationState } from "../services/issue-summaries.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

function createApp(db: ReturnType<typeof createDb>, actor: Express.Request["actor"]) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", projectRoutes(db));
  app.use("/api", goalRoutes(db));
  app.use(errorHandler);
  return app;
}

describeEmbeddedPostgres("GH-14 ownership acceptance: human project lead, goal cycles, lead watches completions", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyCounter = 0;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-gh14-ownership-");
    db = createDb(tempDb.connectionString);
  }, 120_000);

  afterEach(async () => {
    await db.delete(issueReadStates);
    await db.delete(issues);
    await db.delete(activityLog);
    await db.delete(projectGoals);
    await db.delete(projectAccessMembers);
    await db.delete(projects);
    await db.update(goals).set({ parentId: null });
    await db.delete(goals);
    await db.update(agents).set({ reportsTo: null });
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(companies);
    await db.delete(authUsers);
  });

  afterAll(async () => {
    await db?.$client.end();
    await tempDb?.cleanup();
  });

  async function seedCompany() {
    companyCounter += 1;
    const id = randomUUID();
    await db.insert(companies).values({ id, name: `GH14 ${companyCounter}`, issuePrefix: `GO${companyCounter}`, requireBoardApprovalForNewAgents: false });
    return id;
  }

  async function seedUser(companyId: string, name: string, status = "active", role = "member") {
    const id = `user-${randomUUID()}`;
    const now = new Date();
    await db.insert(authUsers).values({ id, name, email: `${id}@example.test`, emailVerified: false, createdAt: now, updatedAt: now });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: id, membershipRole: role, status });
    return id;
  }

  async function seedAgent(companyId: string, name: string) {
    const id = randomUUID();
    await db.insert(agents).values({ id, companyId, name, role: "engineer", adapterType: "process", status: "idle", permissions: {} });
    await db.insert(companyMemberships).values({ companyId, principalType: "agent", principalId: id, membershipRole: "member", status: "active" });
    return id;
  }

  async function seedGoal(companyId: string, title: string, parentId: string | null = null) {
    const id = randomUUID();
    await db.insert(goals).values({ id, companyId, title, level: "team", status: "active", parentId });
    return id;
  }

  function board(companyId: string, userId: string): Express.Request["actor"] {
    return { type: "board", userId, source: "session", isInstanceAdmin: false, companyIds: [companyId], memberships: [{ companyId, membershipRole: "admin", status: "active" }] };
  }

  function agentActor(companyId: string, agentId: string): Express.Request["actor"] {
    return { type: "agent", source: "agent_key", agentId, companyId, keyScope: { kind: "standard" } };
  }

  it("creates, reloads, switches and clears a human project lead with a goal; one lead at a time", async () => {
    const companyId = await seedCompany();
    const admin = await seedUser(companyId, "Admin", "active", "admin");
    const lead = await seedUser(companyId, "Lead Person");
    const agentLead = await seedAgent(companyId, "Lead Agent");
    const goalId = await seedGoal(companyId, "Revenue");
    const app = createApp(db, board(companyId, admin));

    const created = await request(app).post(`/api/companies/${companyId}/projects`).send({ name: "Launch", leadUserId: lead, goalIds: [goalId] });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ leadUserId: lead, leadAgentId: null, goalIds: [goalId] });
    const projectId = created.body.id as string;

    const reloaded = await request(app).get(`/api/projects/${projectId}`);
    expect(reloaded.body).toMatchObject({ leadUserId: lead, leadAgentId: null, goalIds: [goalId] });

    // switching to an agent lead clears the human lead, and back again
    const toAgent = await request(app).patch(`/api/projects/${projectId}`).send({ leadAgentId: agentLead });
    expect(toAgent.status).toBe(200);
    expect((await request(app).get(`/api/projects/${projectId}`)).body).toMatchObject({ leadAgentId: agentLead, leadUserId: null });
    const toPerson = await request(app).patch(`/api/projects/${projectId}`).send({ leadUserId: lead });
    expect(toPerson.status).toBe(200);
    expect((await request(app).get(`/api/projects/${projectId}`)).body).toMatchObject({ leadUserId: lead, leadAgentId: null });

    // both at once is refused; clearing works
    expect((await request(app).patch(`/api/projects/${projectId}`).send({ leadUserId: lead, leadAgentId: agentLead })).status).toBe(422);
    expect((await request(app).patch(`/api/projects/${projectId}`).send({ leadUserId: null })).status).toBe(200);
    expect((await request(app).get(`/api/projects/${projectId}`)).body).toMatchObject({ leadUserId: null, leadAgentId: null });
  }, 60_000);

  it("refuses a lead who is not an active member, and lets only the board set or replace a human lead", async () => {
    const companyId = await seedCompany();
    const admin = await seedUser(companyId, "Admin", "active", "admin");
    const lead = await seedUser(companyId, "Lead");
    const suspended = await seedUser(companyId, "Suspended", "suspended");
    const agentId = await seedAgent(companyId, "Worker");
    const boardApp = createApp(db, board(companyId, admin));
    const project = await request(boardApp).post(`/api/companies/${companyId}/projects`).send({ name: "Ops" });
    const projectId = project.body.id as string;

    expect((await request(boardApp).patch(`/api/projects/${projectId}`).send({ leadUserId: suspended })).status).toBe(422);
    expect((await request(boardApp).patch(`/api/projects/${projectId}`).send({ leadUserId: `user-${randomUUID()}` })).status).toBe(422);

    const agentApp = createApp(db, agentActor(companyId, agentId));
    // the same agent may edit the agent lead on an open project (PR 97), so these 403s come from the human-lead rule
    expect((await request(agentApp).patch(`/api/projects/${projectId}`).send({ leadAgentId: agentId })).status).toBe(200);
    const agentSetsHuman = await request(agentApp).patch(`/api/projects/${projectId}`).send({ leadUserId: lead });
    expect(agentSetsHuman.status).toBe(403);
    expect(agentSetsHuman.body.error).toMatch(/human lead/);

    expect((await request(boardApp).patch(`/api/projects/${projectId}`).send({ leadUserId: lead })).status).toBe(200);
    const agentReplaces = await request(agentApp).patch(`/api/projects/${projectId}`).send({ leadAgentId: agentId });
    expect(agentReplaces.status).toBe(403);
    expect(agentReplaces.body.error).toMatch(/replace a project's human lead/);
    expect((await request(boardApp).get(`/api/projects/${projectId}`)).body.leadUserId).toBe(lead);
  }, 60_000);

  it("rejects a parent change that would make a cycle at any depth, and allows a legitimate one", async () => {
    const companyId = await seedCompany();
    const admin = await seedUser(companyId, "Admin", "active", "admin");
    const a = await seedGoal(companyId, "A");
    const b = await seedGoal(companyId, "B", a);
    const c = await seedGoal(companyId, "C", b);
    const d = await seedGoal(companyId, "D");
    const app = createApp(db, board(companyId, admin));

    for (const descendant of [b, c]) {
      const res = await request(app).patch(`/api/goals/${a}`).send({ parentId: descendant });
      expect(res.status).toBe(422);
      expect(res.body.error).toMatch(/cycle/);
    }
    expect((await request(app).patch(`/api/goals/${a}`).send({ parentId: a })).status).toBe(422);
    expect((await request(app).patch(`/api/goals/${c}`).send({ parentId: d })).status).toBe(200);
    // c now sits under d (not under a), so a under c is legitimate: a -> c -> d
    expect((await request(app).patch(`/api/goals/${a}`).send({ parentId: c })).status).toBe(200);
    // and now d under a would close the loop d -> a -> c -> d (three hops)
    const loop = await request(app).patch(`/api/goals/${d}`).send({ parentId: a });
    expect(loop.status).toBe(422);
    expect(loop.body.error).toMatch(/cycle/);
  }, 60_000);

  it("the project lead sees a completed task in their Mine list, unread until read; a non-lead never does", async () => {
    const companyId = await seedCompany();
    const lead = await seedUser(companyId, "Lead");
    const other = await seedUser(companyId, "Other");
    const projectId = randomUUID();
    await db.insert(projects).values({ id: projectId, companyId, name: "Led", leadUserId: lead });
    const unledId = randomUUID();
    await db.insert(projects).values({ id: unledId, companyId, name: "Unled" });
    const [done] = await db.insert(issues).values({ companyId, projectId, title: "Shipped", status: "done", priority: "medium", completedAt: new Date() }).returning();
    const [open] = await db.insert(issues).values({ companyId, projectId, title: "Still going", status: "in_progress", priority: "medium" }).returning();
    const [elsewhere] = await db.insert(issues).values({ companyId, projectId: unledId, title: "Not led", status: "done", priority: "medium", completedAt: new Date() }).returning();
    const svc = issueService(db);

    const mine = (await svc.list(companyId, { touchedByUserId: lead })).map((i) => i.id);
    expect(mine).toContain(done!.id);
    expect(mine).not.toContain(open!.id);
    expect(mine).not.toContain(elsewhere!.id);
    expect((await svc.list(companyId, { touchedByUserId: other })).map((i) => i.id)).not.toContain(done!.id);

    // A completed subtask under the open task, for the navigation counts.
    const [child] = await db.insert(issues).values({ companyId, projectId, parentId: open!.id, title: "Sub shipped", status: "done", priority: "medium", completedAt: new Date() }).returning();
    const ids = [done!.id, open!.id, elsewhere!.id];
    const nav = (userId: string) => listIssueNavigationState(db, companyId, ids, sql<boolean>`true`, userId);

    expect((await svc.list(companyId, { unreadForUserId: lead })).map((i) => i.id)).toEqual(expect.arrayContaining([done!.id, child!.id]));
    const before = await nav(lead);
    expect(before.get(done!.id)).toMatchObject({ isParticipantForMe: true, isUnreadForMe: true });
    expect(before.get(open!.id)).toMatchObject({ isParticipantForMe: false, isUnreadForMe: false, subtaskCount: 1, unreadSubtaskCount: 1 });
    expect(before.get(elsewhere!.id)).toMatchObject({ isParticipantForMe: false, isUnreadForMe: false });
    const otherNav = await nav(other);
    expect(otherNav.get(done!.id)).toMatchObject({ isParticipantForMe: false, isUnreadForMe: false });
    expect(otherNav.get(open!.id)).toMatchObject({ subtaskCount: 1, unreadSubtaskCount: 0 });

    const readAt = new Date(Date.now() + 1000);
    await svc.markRead(companyId, done!.id, lead, readAt);
    await svc.markRead(companyId, child!.id, lead, readAt);
    expect((await svc.list(companyId, { unreadForUserId: lead })).map((i) => i.id)).not.toContain(done!.id);
    expect((await svc.list(companyId, { touchedByUserId: lead })).map((i) => i.id)).toContain(done!.id);
    const after = await nav(lead);
    expect(after.get(done!.id)).toMatchObject({ isParticipantForMe: true, isUnreadForMe: false });
    expect(after.get(open!.id)).toMatchObject({ subtaskCount: 1, unreadSubtaskCount: 0 });
  }, 60_000);
});
