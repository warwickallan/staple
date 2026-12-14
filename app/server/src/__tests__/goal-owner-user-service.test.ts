import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  goals,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { HttpError } from "../errors.js";
import { goalService } from "../services/goals.js";
import { buildHostServices } from "../services/plugin-host-services.js";
import { createPluginEventBus } from "../services/plugin-event-bus.js";
import { createHostClientHandlers } from "../../../packages/plugins/sdk/src/host-client-factory.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres goal owner user service tests on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

describeEmbeddedPostgres("goalService ownerUserId invariants and plugin host policy", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyCounter = 0;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-goal-owner-user-service-");
    db = createDb(tempDb.connectionString);
  }, 120_000);

  afterEach(async () => {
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

  async function seedCompany(name = "Service Co") {
    companyCounter += 1;
    const id = randomUUID();
    await db.insert(companies).values({
      id,
      name,
      issuePrefix: `GS${companyCounter}`,
      requireBoardApprovalForNewAgents: false,
    });
    return id;
  }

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

  async function expectHttpError(promise: Promise<unknown>, status: number, messageContains?: string) {
    const error = await promise.then(() => null, (err: unknown) => err);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(status);
    if (messageContains) {
      expect((error as Error).message).toContain(messageContains);
    }
  }

  it("enforces XOR single-owner, trims ownerUserId, and clears the opposite owner on switch in goalService", async () => {
    const companyId = await seedCompany("XOR Co");
    const userA = await seedUser({ name: "Alice", companyId, role: "admin" });
    const userB = await seedUser({ name: "Bob", companyId, role: "member" });
    const agentId = await seedAgent({ companyId, name: "Agent Lead" });
    const svc = goalService(db);

    await expectHttpError(
      svc.create(companyId, { title: "Empty", ownerUserId: "" }),
      422,
      "cannot be empty",
    );
    await expectHttpError(
      svc.create(companyId, { title: "Blank", ownerUserId: "   " }),
      422,
      "cannot be empty",
    );
    await expectHttpError(
      svc.create(companyId, { title: "Dual", ownerUserId: userA, ownerAgentId: agentId }),
      422,
      "one accountable owner",
    );

    const createdHuman = await svc.create(companyId, {
      title: "Human Goal",
      ownerUserId: `  ${userA}  `,
    });
    expect(createdHuman.ownerUserId).toBe(userA);
    expect(createdHuman.ownerAgentId).toBeNull();

    const createdAgent = await svc.create(companyId, {
      title: "Agent Goal",
      ownerAgentId: agentId,
    });
    expect(createdAgent.ownerAgentId).toBe(agentId);
    expect(createdAgent.ownerUserId).toBeNull();

    await expectHttpError(
      svc.update(createdHuman.id, { ownerUserId: userB, ownerAgentId: agentId }),
      422,
    );
    await expectHttpError(
      svc.update(createdHuman.id, { ownerUserId: "   " }),
      422,
    );

    const switchedToAgent = await svc.update(createdHuman.id, { ownerAgentId: agentId });
    expect(switchedToAgent).toMatchObject({ ownerAgentId: agentId, ownerUserId: null });

    const switchedToHuman = await svc.update(createdHuman.id, { ownerUserId: `  ${userB}  ` });
    expect(switchedToHuman).toMatchObject({ ownerUserId: userB, ownerAgentId: null });

    const renamed = await svc.update(createdHuman.id, { title: "Renamed Goal" });
    expect(renamed).toMatchObject({ title: "Renamed Goal", ownerUserId: userB, ownerAgentId: null });

    const cleared = await svc.update(createdHuman.id, { ownerUserId: null });
    expect(cleared).toMatchObject({ ownerUserId: null, ownerAgentId: null });
  });

  it("enforces active company membership for all callers including system/seed calls", async () => {
    const companyA = await seedCompany("Members A");
    const companyB = await seedCompany("Members B");
    const activeA = await seedUser({ name: "Active A", companyId: companyA, role: "admin" });
    const pendingA = await seedUser({ name: "Pending A", companyId: companyA, status: "pending" });
    const suspendedA = await seedUser({ name: "Suspended A", companyId: companyA, status: "suspended" });
    const archivedA = await seedUser({ name: "Archived A", companyId: companyA, status: "archived" });
    const outsiderB = await seedUser({ name: "Outsider B", companyId: companyB, role: "admin" });
    const unknownUser = `missing-${randomUUID()}`;
    const agentA = await seedAgent({ companyId: companyA, name: "Agent A" });

    const svc = goalService(db);

    for (const actorType of [undefined, "system", "board"] as const) {
      const options = actorType ? { actorType } : undefined;
      for (const badUser of [unknownUser, outsiderB, pendingA, suspendedA, archivedA, agentA]) {
        await expectHttpError(
          svc.create(companyA, { title: "Invalid Member", ownerUserId: badUser }, options),
          422,
          "active member",
        );
      }
    }
    expect(await svc.list(companyA)).toHaveLength(0);

    const seeded = await svc.create(companyA, {
      title: "Seeded Goal",
      ownerUserId: activeA,
    });
    expect(seeded.ownerUserId).toBe(activeA);

    for (const actorType of [undefined, "system", "board"] as const) {
      const options = actorType ? { actorType } : undefined;
      for (const badUser of [unknownUser, outsiderB, pendingA, suspendedA, archivedA, agentA]) {
        await expectHttpError(
          svc.update(seeded.id, { ownerUserId: badUser }, options),
          422,
          "active member",
        );
      }
    }

    // If an active owner is later suspended, unrelated updates keep working
    await db
      .update(companyMemberships)
      .set({ status: "suspended" })
      .where(eq(companyMemberships.principalId, activeA));
    const afterSuspension = await svc.update(seeded.id, { title: "Still Editable" });
    expect(afterSuspension).toMatchObject({ title: "Still Editable", ownerUserId: activeA });
  });

  it("denies agent and plugin callers from setting, clearing, or replacing human owners while allowing agent-owned goals", async () => {
    const companyId = await seedCompany("Policy Co");
    const userA = await seedUser({ name: "Alice", companyId, role: "admin" });
    const userB = await seedUser({ name: "Bob", companyId, role: "member" });
    const agentA = await seedAgent({ companyId, name: "Agent A" });
    const agentB = await seedAgent({ companyId, name: "Agent B" });
    const svc = goalService(db);

    const humanGoal = await svc.create(
      companyId,
      { title: "Board Human Goal", ownerUserId: userA },
      { actorType: "board" },
    );

    for (const actorType of ["agent", "plugin"] as const) {
      await expectHttpError(
        svc.create(companyId, { title: "Blocked Human Set", ownerUserId: userA }, { actorType }),
        403,
      );
      await expectHttpError(
        svc.create(companyId, { title: "Blocked Null Human", ownerUserId: null }, { actorType }),
        403,
      );
      await expectHttpError(
        svc.create(companyId, { title: "Blocked Blank Human", ownerUserId: "   " }, { actorType }),
        403,
      );

      await expectHttpError(
        svc.update(humanGoal.id, { ownerUserId: userB }, { actorType }),
        403,
      );
      await expectHttpError(
        svc.update(humanGoal.id, { ownerUserId: userA }, { actorType }),
        403,
      );
      await expectHttpError(
        svc.update(humanGoal.id, { ownerUserId: null }, { actorType }),
        403,
      );
      await expectHttpError(
        svc.update(humanGoal.id, { ownerAgentId: agentA }, { actorType }),
        403,
      );

      // Non-owner updates (and explicit ownerAgentId: null) preserve ownerUserId
      const nonOwnerEdit = await svc.update(
        humanGoal.id,
        { title: `Updated by ${actorType}`, ownerAgentId: null },
        { actorType },
      );
      expect(nonOwnerEdit).toMatchObject({
        title: `Updated by ${actorType}`,
        ownerUserId: userA,
        ownerAgentId: null,
      });

      // Agents and plugins can still create and reassign non-human-owned goals
      const ownedByAgent = await svc.create(
        companyId,
        { title: `${actorType} Agent Goal`, ownerAgentId: agentA },
        { actorType },
      );
      expect(ownedByAgent).toMatchObject({ ownerAgentId: agentA, ownerUserId: null });

      await expectHttpError(
        svc.update(ownedByAgent.id, { ownerUserId: userA }, { actorType }),
        403,
      );
      await expectHttpError(
        svc.update(ownedByAgent.id, { ownerUserId: null }, { actorType }),
        403,
      );

      const reassigned = await svc.update(
        ownedByAgent.id,
        { ownerAgentId: agentB },
        { actorType },
      );
      expect(reassigned).toMatchObject({ ownerAgentId: agentB, ownerUserId: null });

      const unowned = await svc.update(
        ownedByAgent.id,
        { ownerAgentId: null },
        { actorType },
      );
      expect(unowned).toMatchObject({ ownerAgentId: null, ownerUserId: null });
    }
  });

  it("enforces plugin goal policy through plugin host services and capability handlers", async () => {
    const companyId = await seedCompany("Plugin Host Co");
    const userA = await seedUser({ name: "Alice", companyId, role: "admin" });
    const userB = await seedUser({ name: "Bob", companyId, role: "member" });
    const agentA = await seedAgent({ companyId, name: "Agent A" });
    const agentB = await seedAgent({ companyId, name: "Agent B" });
    const svc = goalService(db);

    const humanGoal = await svc.create(
      companyId,
      { title: "Human Goal", ownerUserId: userA },
      { actorType: "board" },
    );

    const host = buildHostServices(db, "goal-owner-policy-plugin", "goal-owner-policy", createPluginEventBus());
    const handlers = createHostClientHandlers({
      pluginId: "goal-owner-policy",
      capabilities: ["goals.create", "goals.update"],
      services: host,
    });

    try {
      await expectHttpError(
        handlers["goals.create"](
          { companyId, title: "Plugin Spoof", ownerUserId: userA } as never,
          { invocationScope: { companyId } },
        ),
        403,
      );
      await expectHttpError(
        host.goals.create({ companyId, title: "Plugin Null Spoof", ownerUserId: null } as never),
        403,
      );

      await expectHttpError(
        handlers["goals.update"](
          { companyId, goalId: humanGoal.id, patch: { ownerUserId: userB } },
          { invocationScope: { companyId } },
        ),
        403,
      );
      await expectHttpError(
        handlers["goals.update"](
          { companyId, goalId: humanGoal.id, patch: { ownerUserId: null } },
          { invocationScope: { companyId } },
        ),
        403,
      );
      await expectHttpError(
        handlers["goals.update"](
          { companyId, goalId: humanGoal.id, patch: { ownerAgentId: agentA } },
          { invocationScope: { companyId } },
        ),
        403,
      );

      const titleUpdated = await handlers["goals.update"](
        { companyId, goalId: humanGoal.id, patch: { title: "Plugin Safe Edit" } },
        { invocationScope: { companyId } },
      );
      expect(titleUpdated).toMatchObject({
        title: "Plugin Safe Edit",
        ownerUserId: userA,
        ownerAgentId: null,
      });

      const pluginGoal = await handlers["goals.create"](
        { companyId, title: "Plugin Agent Goal", ownerAgentId: agentA },
        { invocationScope: { companyId } },
      );
      expect(pluginGoal).toMatchObject({ ownerAgentId: agentA, ownerUserId: null });

      const pluginReassigned = await handlers["goals.update"](
        { companyId, goalId: pluginGoal.id, patch: { ownerAgentId: agentB } },
        { invocationScope: { companyId } },
      );
      expect(pluginReassigned).toMatchObject({ ownerAgentId: agentB, ownerUserId: null });

      await expectHttpError(
        handlers["goals.update"](
          { companyId, goalId: pluginGoal.id, patch: { ownerUserId: userA } },
          { invocationScope: { companyId } },
        ),
        403,
      );
    } finally {
      host.dispose();
    }
  });
});
