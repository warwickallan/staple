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
import { createGoalSchema, updateGoalSchema } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { HttpError } from "../errors.js";
import { errorHandler } from "../middleware/index.js";
import { goalRoutes } from "../routes/goals.js";
import { goalService } from "../services/goals.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres goal owner user tests on this host: ${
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
  app.use("/api", goalRoutes(db));
  app.use(errorHandler);
  return app;
}

describe("goal ownerUserId validator contracts", () => {
  it("preserves create defaults while dropping defaults on update and enforcing single owner", () => {
    const agentId = randomUUID();

    const created = createGoalSchema.parse({ title: "Ship goals", ownerUserId: "  user-1  " });
    expect(created).toEqual({
      title: "Ship goals",
      level: "task",
      status: "planned",
      ownerUserId: "user-1",
    });

    const patched = updateGoalSchema.parse({ ownerUserId: "  user-2  " });
    expect(patched).toEqual({ ownerUserId: "user-2" });
    expect("level" in patched).toBe(false);
    expect("status" in patched).toBe(false);

    expect(createGoalSchema.safeParse({ title: "Blank", ownerUserId: "   " }).success).toBe(false);
    expect(updateGoalSchema.safeParse({ ownerUserId: "   " }).success).toBe(false);

    expect(
      createGoalSchema.safeParse({ title: "Both", ownerAgentId: agentId, ownerUserId: "user-1" }).success,
    ).toBe(false);
    expect(
      updateGoalSchema.safeParse({ ownerAgentId: agentId, ownerUserId: "user-1" }).success,
    ).toBe(false);
  });
});

describeEmbeddedPostgres("goal ownerUserId routes and service", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyCounter = 0;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-goal-owner-user-routes-");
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

  async function seedUser(input: {
    id?: string;
    name: string;
    companyId?: string;
    role?: string;
    status?: string;
  }) {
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
      issuePrefix: `GO${companyCounter}`,
      requireBoardApprovalForNewAgents: false,
    });
    return id;
  }

  async function seedAgent(input: {
    companyId: string;
    name: string;
    status?: string;
  }) {
    const id = randomUUID();
    await db.insert(agents).values({
      id,
      companyId: input.companyId,
      name: input.name,
      role: "engineer",
      adapterType: "process",
      status: input.status ?? "idle",
      permissions: {},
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

  it("creates, reloads, switches between human and agent owners with XOR clearing, and clears ownerUserId", async () => {
    const companyId = await seedCompany("Primary Co");
    const ownerUserA = await seedUser({ name: "Alice", companyId, role: "admin" });
    const ownerUserB = await seedUser({ name: "Bob", companyId, role: "member" });
    const ownerAgent = await seedAgent({ companyId, name: "Agent Lead" });

    const app = createApp(db, boardActor(companyId, ownerUserA));

    const created = await request(app)
      .post(`/api/companies/${companyId}/goals`)
      .send({
        title: "Reach 99.95% uptime",
        level: "team",
        status: "active",
        ownerUserId: ownerUserA,
      });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({
      title: "Reach 99.95% uptime",
      level: "team",
      status: "active",
      ownerUserId: ownerUserA,
      ownerAgentId: null,
    });

    const goalId = created.body.id as string;

    const reloaded = await request(app).get(`/api/goals/${goalId}`);
    expect(reloaded.status).toBe(200);
    expect(reloaded.body.ownerUserId).toBe(ownerUserA);
    expect(reloaded.body.ownerAgentId).toBeNull();

    const listed = await request(app).get(`/api/companies/${companyId}/goals`);
    expect(listed.status).toBe(200);
    expect(listed.body).toEqual([
      expect.objectContaining({
        id: goalId,
        ownerUserId: ownerUserA,
        ownerAgentId: null,
      }),
    ]);

    // Unrelated update keeps ownerUserId and level/status intact
    const renamed = await request(app)
      .patch(`/api/goals/${goalId}`)
      .send({ title: "Maintain 99.95% uptime" });
    expect(renamed.status).toBe(200);
    expect(renamed.body).toMatchObject({
      title: "Maintain 99.95% uptime",
      level: "team",
      status: "active",
      ownerUserId: ownerUserA,
      ownerAgentId: null,
    });

    // Switching human -> agent clears ownerUserId automatically
    const switchedToAgent = await request(app)
      .patch(`/api/goals/${goalId}`)
      .send({ ownerAgentId: ownerAgent });
    expect(switchedToAgent.status).toBe(200);
    expect(switchedToAgent.body.ownerAgentId).toBe(ownerAgent);
    expect(switchedToAgent.body.ownerUserId).toBeNull();

    const reloadedAgent = await request(app).get(`/api/goals/${goalId}`);
    expect(reloadedAgent.status).toBe(200);
    expect(reloadedAgent.body.ownerAgentId).toBe(ownerAgent);
    expect(reloadedAgent.body.ownerUserId).toBeNull();

    // Switching agent -> human clears ownerAgentId automatically
    const switchedToHuman = await request(app)
      .patch(`/api/goals/${goalId}`)
      .send({ ownerUserId: ownerUserB });
    expect(switchedToHuman.status).toBe(200);
    expect(switchedToHuman.body.ownerUserId).toBe(ownerUserB);
    expect(switchedToHuman.body.ownerAgentId).toBeNull();

    const reloadedHuman = await request(app).get(`/api/goals/${goalId}`);
    expect(reloadedHuman.status).toBe(200);
    expect(reloadedHuman.body.ownerUserId).toBe(ownerUserB);
    expect(reloadedHuman.body.ownerAgentId).toBeNull();

    // Clearing ownerUserId leaves both owner columns null
    const cleared = await request(app)
      .patch(`/api/goals/${goalId}`)
      .send({ ownerUserId: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.ownerUserId).toBeNull();
    expect(cleared.body.ownerAgentId).toBeNull();
  });

  it("rejects both ownerUserId and ownerAgentId non-null and rejects non-active or outsider users with 422", async () => {
    const companyA = await seedCompany("Co A");
    const companyB = await seedCompany("Co B");
    const adminA = await seedUser({ name: "Admin A", companyId: companyA, role: "admin" });
    const suspendedA = await seedUser({
      name: "Suspended A",
      companyId: companyA,
      role: "member",
      status: "suspended",
    });
    const archivedA = await seedUser({
      name: "Archived A",
      companyId: companyA,
      role: "member",
      status: "archived",
    });
    const outsiderB = await seedUser({ name: "Outsider B", companyId: companyB, role: "admin" });
    const unknownUser = `missing-${randomUUID()}`;
    const agentA = await seedAgent({ companyId: companyA, name: "Agent A" });

    const app = createApp(db, boardActor(companyA, adminA));

    // Reject both ownerAgentId and ownerUserId on POST with 422
    const bothOnCreate = await request(app)
      .post(`/api/companies/${companyA}/goals`)
      .send({
        title: "Dual owner",
        ownerAgentId: agentA,
        ownerUserId: adminA,
      });
    expect(bothOnCreate.status).toBe(422);
    expect(await db.select({ id: goals.id }).from(goals)).toHaveLength(0);

    // Reject unknown, outsider, suspended, and archived ownerUserId on POST with 422
    for (const invalidUser of [unknownUser, outsiderB, suspendedA, archivedA]) {
      const res = await request(app)
        .post(`/api/companies/${companyA}/goals`)
        .send({ title: "Invalid user owner", ownerUserId: invalidUser });
      expect(res.status, `POST invalid user ${invalidUser}`).toBe(422);
    }
    expect(await db.select({ id: goals.id }).from(goals)).toHaveLength(0);

    // Create a valid human-owned goal, then test PATCH rejections
    const created = await request(app)
      .post(`/api/companies/${companyA}/goals`)
      .send({ title: "Valid Goal", ownerUserId: adminA });
    expect(created.status).toBe(201);
    const goalId = created.body.id as string;

    const bothOnPatch = await request(app)
      .patch(`/api/goals/${goalId}`)
      .send({ ownerAgentId: agentA, ownerUserId: adminA });
    expect(bothOnPatch.status).toBe(422);

    for (const invalidUser of [unknownUser, outsiderB, suspendedA, archivedA]) {
      const res = await request(app)
        .patch(`/api/goals/${goalId}`)
        .send({ ownerUserId: invalidUser });
      expect(res.status, `PATCH invalid user ${invalidUser}`).toBe(422);
    }

    const [persisted] = await db.select().from(goals).where(eq(goals.id, goalId));
    expect(persisted?.ownerUserId).toBe(adminA);
    expect(persisted?.ownerAgentId).toBeNull();

    // Direct service-level enforcement matches route invariants
    const svc = goalService(db);
    const svcDualCreate = await svc
      .create(companyA, { title: "Service dual", ownerAgentId: agentA, ownerUserId: adminA })
      .then(() => null, (err: unknown) => err);
    expect(svcDualCreate).toBeInstanceOf(HttpError);
    expect((svcDualCreate as HttpError).status).toBe(422);

    const svcDualUpdate = await svc
      .update(goalId, { ownerAgentId: agentA, ownerUserId: adminA })
      .then(() => null, (err: unknown) => err);
    expect(svcDualUpdate).toBeInstanceOf(HttpError);
    expect((svcDualUpdate as HttpError).status).toBe(422);
  });

  it("blocks agents from setting, clearing, or overwriting ownerUserId, and blocks viewer/suspended board actors", async () => {
    const companyId = await seedCompany("Authz Co");
    const adminId = await seedUser({ name: "Admin", companyId, role: "admin" });
    const memberId = await seedUser({ name: "Member", companyId, role: "member" });
    const viewerId = await seedUser({ name: "Viewer", companyId, role: "viewer" });
    const suspendedId = await seedUser({
      name: "Suspended",
      companyId,
      role: "admin",
      status: "suspended",
    });
    const agentId = await seedAgent({ companyId, name: "Standard Agent" });
    const otherAgentId = await seedAgent({ companyId, name: "Other Agent" });

    const adminApp = createApp(db, boardActor(companyId, adminId));
    const humanGoalRes = await request(adminApp)
      .post(`/api/companies/${companyId}/goals`)
      .send({ title: "Human Owned Goal", ownerUserId: adminId });
    expect(humanGoalRes.status).toBe(201);
    const humanGoalId = humanGoalRes.body.id as string;

    const agentGoalRes = await request(adminApp)
      .post(`/api/companies/${companyId}/goals`)
      .send({ title: "Agent Owned Goal", ownerAgentId: agentId });
    expect(agentGoalRes.status).toBe(201);
    const agentGoalId = agentGoalRes.body.id as string;

    const agentApp = createApp(db, {
      type: "agent",
      source: "agent_key",
      agentId,
      companyId,
      keyScope: { kind: "standard" },
    });

    // Agent cannot create a goal with ownerUserId (set or explicit null)
    expect(
      (
        await request(agentApp)
          .post(`/api/companies/${companyId}/goals`)
          .send({ title: "Agent sets human", ownerUserId: adminId })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(agentApp)
          .post(`/api/companies/${companyId}/goals`)
          .send({ title: "Agent sets null human", ownerUserId: null })
      ).status,
    ).toBe(403);

    // Agent cannot set ownerUserId on an agent-owned goal
    expect(
      (
        await request(agentApp)
          .patch(`/api/goals/${agentGoalId}`)
          .send({ ownerUserId: memberId })
      ).status,
    ).toBe(403);

    // Agent cannot change, clear, or overwrite ownerUserId via ownerAgentId on a human-owned goal
    expect(
      (
        await request(agentApp)
          .patch(`/api/goals/${humanGoalId}`)
          .send({ ownerUserId: memberId })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(agentApp)
          .patch(`/api/goals/${humanGoalId}`)
          .send({ ownerUserId: null })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(agentApp)
          .patch(`/api/goals/${humanGoalId}`)
          .send({ ownerAgentId: otherAgentId })
      ).status,
    ).toBe(403);

    // Agent CAN still edit non-owner fields on a human-owned goal without stripping ownerUserId
    const agentTitleEdit = await request(agentApp)
      .patch(`/api/goals/${humanGoalId}`)
      .send({ title: "Human Goal Updated By Agent" });
    expect(agentTitleEdit.status).toBe(200);
    expect(agentTitleEdit.body.ownerUserId).toBe(adminId);
    expect(agentTitleEdit.body.ownerAgentId).toBeNull();

    // Agent CAN still reassign an agent-owned goal to another agent
    const agentReassign = await request(agentApp)
      .patch(`/api/goals/${agentGoalId}`)
      .send({ ownerAgentId: otherAgentId });
    expect(agentReassign.status).toBe(200);
    expect(agentReassign.body.ownerAgentId).toBe(otherAgentId);
    expect(agentReassign.body.ownerUserId).toBeNull();

    // Viewer and suspended board actors are blocked on create and patch
    const viewerApp = createApp(db, boardActor(companyId, viewerId, "viewer"));
    expect(
      (
        await request(viewerApp)
          .post(`/api/companies/${companyId}/goals`)
          .send({ title: "Viewer create", ownerUserId: adminId })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(viewerApp)
          .patch(`/api/goals/${humanGoalId}`)
          .send({ ownerUserId: memberId })
      ).status,
    ).toBe(403);

    const suspendedApp = createApp(db, boardActor(companyId, suspendedId, "admin", "suspended"));
    expect(
      (
        await request(suspendedApp)
          .post(`/api/companies/${companyId}/goals`)
          .send({ title: "Suspended create", ownerUserId: adminId })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(suspendedApp)
          .patch(`/api/goals/${humanGoalId}`)
          .send({ ownerUserId: memberId })
      ).status,
    ).toBe(403);
  });
});
