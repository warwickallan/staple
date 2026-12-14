import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  goals,
  projectAccessMembers,
  projectGoals,
  projects,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { goalRoutes } from "../routes/goals.js";
import { projectRoutes } from "../routes/projects.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres project lead & goal ownership tests on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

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

describeEmbeddedPostgres("project lead, goal link, and goal ownership routes", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyCounter = 0;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-project-lead-goal-routes-");
    db = createDb(tempDb.connectionString);
  }, 120_000);

  afterEach(async () => {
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

  async function seedUser(input: { id?: string; name: string; companyId?: string; role?: string; status?: string }) {
    const id = input.id ?? `user-${randomUUID()}`;
    const now = new Date();
    await db.insert(authUsers).values({
      id,
      name: input.name,
      email: `${id}@example.test`,
      emailVerified: false,
      createdAt: now,
      updatedAt: now,
    });
    if (input.companyId) {
      await db.insert(companyMemberships).values({
        companyId: input.companyId,
        principalType: "user",
        principalId: id,
        membershipRole: input.role ?? "member",
        status: input.status ?? "active",
      });
    }
    return id;
  }

  async function seedCompany(name = "Acme Co") {
    companyCounter += 1;
    const id = randomUUID();
    await db.insert(companies).values({
      id,
      name,
      issuePrefix: `PL${companyCounter}`,
      requireBoardApprovalForNewAgents: false,
    });
    return id;
  }

  async function seedAgent(input: {
    companyId: string;
    name: string;
    status?: string;
    permissions?: Record<string, unknown>;
  }) {
    const id = randomUUID();
    await db.insert(agents).values({
      id,
      companyId: input.companyId,
      name: input.name,
      role: "engineer",
      adapterType: "process",
      status: input.status ?? "idle",
      permissions: input.permissions ?? {},
    });
    await db.insert(companyMemberships).values({
      companyId: input.companyId,
      principalType: "agent",
      principalId: id,
      membershipRole: "member",
      status: input.status === "terminated" ? "archived" : "active",
    });
    return id;
  }

  async function seedGoal(input: {
    companyId: string;
    title: string;
    level?: "company" | "team" | "agent" | "task";
    ownerAgentId?: string | null;
    parentId?: string | null;
  }) {
    const id = randomUUID();
    await db.insert(goals).values({
      id,
      companyId: input.companyId,
      title: input.title,
      level: input.level ?? "team",
      status: "active",
      ownerAgentId: input.ownerAgentId ?? null,
      parentId: input.parentId ?? null,
    });
    return id;
  }

  function boardActor(
    companyId: string,
    userId: string,
    membershipRole: "owner" | "admin" | "member" | "viewer" = "admin",
    status: "active" | "suspended" = "active",
  ): Express.Request["actor"] {
    return {
      type: "board",
      userId,
      source: "session",
      isInstanceAdmin: false,
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole, status }],
    };
  }

  it("creates, edits, reloads, and clears project lead, decision owner, and linked goals", async () => {
    const companyId = await seedCompany("Primary Co");
    const adminUser = await seedUser({ name: "Admin", companyId, role: "admin" });
    const sponsorUser = await seedUser({ name: "Sponsor", companyId, role: "member" });
    const leadA = await seedAgent({ companyId, name: "Lead Alpha" });
    const leadB = await seedAgent({ companyId, name: "Lead Beta" });
    const goalA = await seedGoal({ companyId, title: "Revenue" });
    const goalB = await seedGoal({ companyId, title: "Reliability" });

    const app = createApp(db, boardActor(companyId, adminUser));

    const created = await request(app)
      .post(`/api/companies/${companyId}/projects`)
      .send({
        name: "Core Platform",
        status: "planned",
        leadAgentId: leadA,
        decisionOwnerUserId: adminUser,
        goalIds: [goalA, goalB],
      });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      name: "Core Platform",
      leadAgentId: leadA,
      decisionOwnerUserId: adminUser,
      goalId: goalA,
      goalIds: [goalA, goalB],
    });

    const projectId = created.body.id as string;

    const reloaded1 = await request(app).get(`/api/projects/${projectId}`);
    expect(reloaded1.status).toBe(200);
    expect(reloaded1.body.leadAgentId).toBe(leadA);
    expect(reloaded1.body.decisionOwnerUserId).toBe(adminUser);
    expect(reloaded1.body.goalIds).toEqual([goalA, goalB]);
    expect(reloaded1.body.goals.map((g: { id: string }) => g.id)).toEqual([goalA, goalB]);

    const updated = await request(app)
      .patch(`/api/projects/${projectId}`)
      .send({
        leadAgentId: leadB,
        decisionOwnerUserId: sponsorUser,
        goalIds: [goalB],
      });
    expect(updated.status).toBe(200);
    expect(updated.body).toMatchObject({
      leadAgentId: leadB,
      decisionOwnerUserId: sponsorUser,
      goalId: goalB,
      goalIds: [goalB],
    });

    const reloaded2 = await request(app).get(`/api/projects/${projectId}`);
    expect(reloaded2.status).toBe(200);
    expect(reloaded2.body).toMatchObject({
      leadAgentId: leadB,
      decisionOwnerUserId: sponsorUser,
      goalId: goalB,
      goalIds: [goalB],
    });

    const cleared = await request(app)
      .patch(`/api/projects/${projectId}`)
      .send({
        leadAgentId: null,
        decisionOwnerUserId: null,
        goalIds: [],
      });
    expect(cleared.status).toBe(200);

    const reloaded3 = await request(app).get(`/api/projects/${projectId}`);
    expect(reloaded3.status).toBe(200);
    expect(reloaded3.body.leadAgentId).toBeNull();
    expect(reloaded3.body.decisionOwnerUserId).toBeNull();
    expect(reloaded3.body.goalId).toBeNull();
    expect(reloaded3.body.goalIds).toEqual([]);
    expect(reloaded3.body.goals).toEqual([]);
  });

  it("validates project lead agents and decision owners cleanly without 500s or cross-company leaks", async () => {
    const companyA = await seedCompany("Company A");
    const companyB = await seedCompany("Company B");
    const adminA = await seedUser({ name: "Admin A", companyId: companyA, role: "admin" });
    const suspendedA = await seedUser({ name: "Suspended A", companyId: companyA, role: "member", status: "suspended" });
    const activeLeadA = await seedAgent({ companyId: companyA, name: "Active Lead A" });
    const terminatedA = await seedAgent({ companyId: companyA, name: "Terminated Lead A", status: "terminated" });
    const otherCompanyLead = await seedAgent({ companyId: companyB, name: "Other Lead B" });

    const app = createApp(db, boardActor(companyA, adminA));

    // Reject unknown, cross-company, and terminated leadAgentId on create
    for (const invalidLead of [randomUUID(), otherCompanyLead, terminatedA]) {
      const res = await request(app)
        .post(`/api/companies/${companyA}/projects`)
        .send({ name: "Bad Project", leadAgentId: invalidLead });
      expect(res.status).toBe(422);
    }
    expect(await db.select({ id: projects.id }).from(projects)).toHaveLength(0);

    // Reject suspended member as decisionOwnerUserId
    const badSponsor = await request(app)
      .post(`/api/companies/${companyA}/projects`)
      .send({ name: "Bad Sponsor", decisionOwnerUserId: suspendedA });
    expect(badSponsor.status).toBe(422);

    // Create a valid project with a lead agent, then verify update rejects invalid lead changes
    const valid = await request(app)
      .post(`/api/companies/${companyA}/projects`)
      .send({ name: "Valid Project", leadAgentId: activeLeadA });
    expect(valid.status).toBe(201);
    const projectId = valid.body.id as string;

    const crossUpdate = await request(app)
      .patch(`/api/projects/${projectId}`)
      .send({ leadAgentId: otherCompanyLead });
    expect(crossUpdate.status).toBe(422);

    // If an existing lead is later terminated, unrelated project updates still work
    await db.update(agents).set({ status: "terminated" }).where(eq(agents.id, activeLeadA));
    const unrelatedUpdate = await request(app)
      .patch(`/api/projects/${projectId}`)
      .send({ name: "Renamed Project" });
    expect(unrelatedUpdate.status).toBe(200);
    expect(unrelatedUpdate.body.name).toBe("Renamed Project");
    expect(unrelatedUpdate.body.leadAgentId).toBe(activeLeadA);

    // Changing TO a terminated agent on patch is rejected
    const badTerminatedPatch = await request(app)
      .patch(`/api/projects/${projectId}`)
      .send({ leadAgentId: terminatedA });
    expect(badTerminatedPatch.status).toBe(422);
  });

  it("creates, edits, reloads, clears, and validates goal owner and parent goal", async () => {
    const companyA = await seedCompany("Goals A");
    const companyB = await seedCompany("Goals B");
    const adminA = await seedUser({ name: "Admin A", companyId: companyA, role: "admin" });
    const owner1 = await seedAgent({ companyId: companyA, name: "Owner 1" });
    const owner2 = await seedAgent({ companyId: companyA, name: "Owner 2" });
    const terminatedOwner = await seedAgent({ companyId: companyA, name: "Terminated", status: "terminated" });
    const foreignOwner = await seedAgent({ companyId: companyB, name: "Foreign Owner" });
    const rootGoalId = await seedGoal({ companyId: companyA, title: "Company North Star", level: "company" });
    const altParentId = await seedGoal({ companyId: companyA, title: "Platform Pillar", level: "team" });
    const foreignGoalId = await seedGoal({ companyId: companyB, title: "Foreign Goal", level: "company" });

    const app = createApp(db, boardActor(companyA, adminA));

    // Create goal with ownerAgentId and parentId
    const created = await request(app)
      .post(`/api/companies/${companyA}/goals`)
      .send({
        title: "Zero Sev1s",
        level: "team",
        status: "active",
        ownerAgentId: owner1,
        parentId: rootGoalId,
      });
    expect(created.status).toBe(201);
    const goalId = created.body.id as string;

    const reloaded1 = await request(app).get(`/api/goals/${goalId}`);
    expect(reloaded1.status).toBe(200);
    expect(reloaded1.body.ownerAgentId).toBe(owner1);
    expect(reloaded1.body.parentId).toBe(rootGoalId);

    // Edit owner and parent goal
    const updated = await request(app)
      .patch(`/api/goals/${goalId}`)
      .send({
        ownerAgentId: owner2,
        parentId: altParentId,
      });
    expect(updated.status).toBe(200);

    const reloaded2 = await request(app).get(`/api/goals/${goalId}`);
    expect(reloaded2.body.ownerAgentId).toBe(owner2);
    expect(reloaded2.body.parentId).toBe(altParentId);

    // Validation rejections: self-parent, cross-company parent, cross-company/terminated/unknown owner
    const selfParent = await request(app)
      .patch(`/api/goals/${goalId}`)
      .send({ parentId: goalId });
    expect(selfParent.status).toBe(422);

    const foreignParent = await request(app)
      .patch(`/api/goals/${goalId}`)
      .send({ parentId: foreignGoalId });
    expect(foreignParent.status).toBe(422);

    for (const badOwner of [randomUUID(), foreignOwner, terminatedOwner]) {
      const badCreate = await request(app)
        .post(`/api/companies/${companyA}/goals`)
        .send({ title: "Invalid Owner", ownerAgentId: badOwner });
      expect(badCreate.status).toBe(422);

      const badPatch = await request(app)
        .patch(`/api/goals/${goalId}`)
        .send({ ownerAgentId: badOwner });
      expect(badPatch.status).toBe(422);
    }

    // Clear owner and parent goal
    const cleared = await request(app)
      .patch(`/api/goals/${goalId}`)
      .send({ ownerAgentId: null, parentId: null });
    expect(cleared.status).toBe(200);

    const reloaded3 = await request(app).get(`/api/goals/${goalId}`);
    expect(reloaded3.body.ownerAgentId).toBeNull();
    expect(reloaded3.body.parentId).toBeNull();
  });

  it("enforces viewer, membership, private project, and scoped-agent boundaries on mutations", async () => {
    const companyId = await seedCompany("Authz Co");
    const adminId = await seedUser({ name: "Admin", companyId, role: "admin" });
    const viewerId = await seedUser({ name: "Viewer", companyId, role: "viewer" });
    const suspendedId = await seedUser({ name: "Suspended", companyId, role: "admin", status: "suspended" });
    const outsiderId = await seedUser({ name: "Outsider" });

    const standardAgentId = await seedAgent({ companyId, name: "Standard Agent" });
    const pendingAgentId = await seedAgent({ companyId, name: "Pending Agent", status: "pending_approval" });
    const terminatedAgentId = await seedAgent({ companyId, name: "Terminated Agent", status: "terminated" });

    const [openProject] = await db.insert(projects).values({
      companyId,
      name: "Open Project",
      status: "planned",
      visibility: "open",
    }).returning();
    const [outsideProject] = await db.insert(projects).values({
      companyId,
      name: "Outside Boundary Project",
      status: "planned",
      visibility: "open",
    }).returning();
    const [privateProject] = await db.insert(projects).values({
      companyId,
      name: "Private Project",
      status: "planned",
      visibility: "private",
      privacyOwnerUserId: adminId,
    }).returning();
    await db.insert(projectAccessMembers).values({
      companyId,
      projectId: privateProject!.id,
      subjectType: "user",
      subjectId: adminId,
    });

    const lowTrustAgentId = await seedAgent({
      companyId,
      name: "Low Trust Agent",
      permissions: {
        trustPreset: "low_trust_review",
        authorizationPolicy: {
          trustBoundary: {
            mode: "low_trust_review",
            companyId,
            projectIds: [openProject!.id],
          },
        },
      },
    });
    const goalId = await seedGoal({ companyId, title: "Guarded Goal" });

    // Viewer board user is blocked across creates & edits
    const viewerApp = createApp(db, boardActor(companyId, viewerId, "viewer"));
    expect((await request(viewerApp).post(`/api/companies/${companyId}/projects`).send({ name: "X" })).status).toBe(403);
    expect((await request(viewerApp).patch(`/api/projects/${openProject!.id}`).send({ leadAgentId: standardAgentId })).status).toBe(403);
    expect((await request(viewerApp).post(`/api/companies/${companyId}/goals`).send({ title: "X" })).status).toBe(403);
    expect((await request(viewerApp).patch(`/api/goals/${goalId}`).send({ ownerAgentId: standardAgentId })).status).toBe(403);

    // Suspended board member is blocked
    const suspendedApp = createApp(db, boardActor(companyId, suspendedId, "admin", "suspended"));
    expect((await request(suspendedApp).patch(`/api/projects/${openProject!.id}`).send({ leadAgentId: standardAgentId })).status).toBe(403);
    expect((await request(suspendedApp).patch(`/api/goals/${goalId}`).send({ ownerAgentId: standardAgentId })).status).toBe(403);

    // Non-member outsider gets 404 on private project without existence leak
    const outsiderApp = createApp(db, {
      type: "board",
      userId: outsiderId,
      source: "session",
      isInstanceAdmin: false,
      companyIds: [],
      memberships: [],
    });
    expect((await request(outsiderApp).patch(`/api/projects/${privateProject!.id}`).send({ leadAgentId: standardAgentId })).status).toBe(404);

    // Non-member standard agent gets 404 on private project (cannot mutate hidden project)
    const standardAgentApp = createApp(db, {
      type: "agent",
      source: "agent_key",
      agentId: standardAgentId,
      companyId,
      keyScope: { kind: "standard" },
    });
    expect((await request(standardAgentApp).patch(`/api/projects/${privateProject!.id}`).send({ leadAgentId: standardAgentId })).status).toBe(404);

    // Active standard agent CAN edit leadAgentId and goalIds on open project and owner on goal,
    // but CANNOT set human decisionOwnerUserId (board-only)
    expect((await request(standardAgentApp).patch(`/api/projects/${openProject!.id}`).send({ decisionOwnerUserId: adminId })).status).toBe(403);
    expect((await request(standardAgentApp).patch(`/api/projects/${openProject!.id}`).send({ leadAgentId: standardAgentId, goalIds: [goalId] })).status).toBe(200);
    expect((await request(standardAgentApp).patch(`/api/goals/${goalId}`).send({ ownerAgentId: standardAgentId })).status).toBe(200);

    // Agent acting on behalf of a viewer user is blocked
    const agentForViewerApp = createApp(db, {
      type: "agent",
      source: "agent_key",
      agentId: standardAgentId,
      companyId,
      keyScope: { kind: "standard" },
      onBehalfOfUserId: viewerId,
      onBehalfOfMemberships: [{ companyId, membershipRole: "viewer", status: "active" }],
    });
    expect((await request(agentForViewerApp).patch(`/api/projects/${openProject!.id}`).send({ leadAgentId: null })).status).toBe(403);
    expect((await request(agentForViewerApp).patch(`/api/goals/${goalId}`).send({ ownerAgentId: null })).status).toBe(403);

    // Low-trust, skill_test, task_bridge, pending_approval, and terminated agents are denied
    // mutations; PATCH on an unreadable project hides existence behind 404 while a readable
    // project whose edit is denied returns 403.
    const restrictedCases: Array<{
      actor: Express.Request["actor"];
      openProjectPatchStatus: 403 | 404;
      outsideProjectPatchStatus?: 403 | 404;
    }> = [
      {
        actor: { type: "agent", source: "agent_key", agentId: lowTrustAgentId, companyId, keyScope: { kind: "standard" } },
        openProjectPatchStatus: 403,
        outsideProjectPatchStatus: 404,
      },
      {
        actor: { type: "agent", source: "agent_jwt", agentId: standardAgentId, companyId, keyScope: { kind: "skill_test", issueId: randomUUID() } },
        openProjectPatchStatus: 404,
      },
      {
        actor: { type: "agent", source: "agent_key", agentId: standardAgentId, companyId, keyScope: { kind: "task_bridge", parentIssueId: randomUUID() } },
        openProjectPatchStatus: 404,
      },
      {
        actor: { type: "agent", source: "agent_key", agentId: pendingAgentId, companyId, keyScope: { kind: "standard" } },
        openProjectPatchStatus: 403,
      },
      {
        actor: { type: "agent", source: "agent_key", agentId: terminatedAgentId, companyId, keyScope: { kind: "standard" } },
        openProjectPatchStatus: 403,
      },
    ];
    for (const testCase of restrictedCases) {
      const restrictedApp = createApp(db, testCase.actor);
      expect((await request(restrictedApp).post(`/api/companies/${companyId}/projects`).send({ name: "Blocked" })).status).toBe(403);
      expect((await request(restrictedApp).patch(`/api/projects/${openProject!.id}`).send({ name: "Blocked" })).status).toBe(testCase.openProjectPatchStatus);
      if (testCase.outsideProjectPatchStatus !== undefined) {
        expect((await request(restrictedApp).patch(`/api/projects/${outsideProject!.id}`).send({ name: "Blocked" })).status).toBe(testCase.outsideProjectPatchStatus);
      }
      expect((await request(restrictedApp).post(`/api/companies/${companyId}/goals`).send({ title: "Blocked" })).status).toBe(403);
      expect((await request(restrictedApp).patch(`/api/goals/${goalId}`).send({ title: "Blocked" })).status).toBe(403);
    }
  });
});
