import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, authUsers, companies, companyMemberships, createDb,
  principalPermissionGrants, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "@paperclipai/db";
import { agentPermissionGrantRoutes } from "../routes/agent-permission-grants.js";
import { LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import { companyRoutes } from "../routes/companies.js";
import { agentCommentaryRoutes } from "../routes/agent-commentary.js";
import { errorHandler } from "../middleware/error-handler.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { accessService } from "../services/access.js";
import * as activityLogging from "../services/activity-log.js";

describe("Board agent permission grants", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("agent-permission-grants-");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });

  async function seed() {
    const companyId = randomUUID(), agentId = randomUUID(), userId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Permission grants", issuePrefix: `G${companyId.slice(0, 6)}` });
    await db.insert(authUsers).values({ id: userId, name: "Owner", email: `${userId}@example.com`,
      createdAt: new Date(), updatedAt: new Date() });
    await db.insert(agents).values({ id: agentId, companyId, name: "Reader", adapterType: "process", status: "idle" });
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: userId, membershipRole: "owner", status: "active" },
      { companyId, principalType: "agent", principalId: agentId, membershipRole: "member", status: "active" },
    ]);
    await db.insert(principalPermissionGrants).values({ companyId, principalType: "user",
      principalId: userId, permissionKey: "users:manage_permissions" });
    return { companyId, agentId, userId };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;
  function app(actor: express.Request["actor"]) {
    const api = express();
    api.use(express.json());
    api.use((req, _res, next) => { req.actor = actor; next(); });
    api.use(agentPermissionGrantRoutes(db));
    api.use(agentCommentaryRoutes(db));
    api.use("/companies", companyRoutes(db));
    api.use(errorHandler);
    return api;
  }
  function owner(f: Fixture) {
    return app({ type: "board", source: "session", userId: f.userId, companyIds: [f.companyId],
      memberships: [{ companyId: f.companyId, membershipRole: "owner", status: "active" }] });
  }
  const path = (f: Fixture) => `/agents/${f.agentId}/permission-grants`;
  const grant = { permissionKey: "commentary:view", enabled: true };
  const grants = (f: Fixture) => db.select().from(principalPermissionGrants).where(and(
    eq(principalPermissionGrants.companyId, f.companyId), eq(principalPermissionGrants.principalType, "agent"),
    eq(principalPermissionGrants.principalId, f.agentId),
  ));

  it("grants and revokes commentary reads while preserving other grants and recording the operator", async () => {
    const f = await seed();
    await db.insert(principalPermissionGrants).values({ companyId: f.companyId, principalType: "agent",
      principalId: f.agentId, permissionKey: "tasks:assign", scope: { keep: true } });
    const reader = app({ type: "agent", source: "agent_key", companyId: f.companyId, agentId: f.agentId });
    const commentary = `/companies/${f.companyId}/agent-commentary`;
    expect((await request(reader).get(commentary)).status).toBe(403);
    const response = await request(owner(f)).patch(path(f)).send(grant);
    expect(response.status, response.text).toBe(200);
    expect(response.body).toEqual({ agentId: f.agentId, companyId: f.companyId, ...grant });
    expect((await request(reader).get(commentary)).status).toBe(200);
    expect(await grants(f)).toEqual(expect.arrayContaining([
      expect.objectContaining({ permissionKey: "tasks:assign", scope: { keep: true } }),
      expect.objectContaining({ permissionKey: "commentary:view", scope: null, grantedByUserId: f.userId }),
    ]));
    expect((await request(owner(f)).patch(path(f)).send({ ...grant, enabled: false })).status).toBe(200);
    expect((await request(reader).get(commentary)).status).toBe(403);
    expect(await grants(f)).toEqual([expect.objectContaining({ permissionKey: "tasks:assign", scope: { keep: true } })]);
    const audit = await db.select().from(activityLog).where(and(eq(activityLog.entityId, f.agentId),
      eq(activityLog.action, "agent.permission_grant_updated")));
    expect(audit).toHaveLength(2);
    expect(audit.map(row => row.details)).toEqual(expect.arrayContaining([grant, { ...grant, enabled: false }]));
    expect(audit.every(row => row.actorId === f.userId && row.companyId === f.companyId)).toBe(true);
  });

  it("enforces the company settings grant and the agent's authorization scope at the route", async () => {
    const f = await seed();
    const settingsGrant = { permissionKey: "company:manage_settings", enabled: true };
    const actor = {
      type: "agent", source: "agent_key", companyId: f.companyId, agentId: f.agentId,
      onBehalfOfUserId: f.userId,
      onBehalfOfMemberships: [{ companyId: f.companyId, membershipRole: "owner", status: "active" }],
    } satisfies express.Request["actor"];
    const update = (currentActor: express.Request["actor"]) =>
      request(app(currentActor)).patch(`/companies/${f.companyId}`).send({ description: "Updated settings" });

    await update(actor).expect(403);
    await request(owner(f)).patch(path(f)).send(settingsGrant).expect(200);
    await update(actor).expect(200);

    const issueId = randomUUID();
    await update({ ...actor, source: "agent_jwt", keyScope: { kind: "skill_test", issueId } }).expect(403);
    await update({ ...actor, keyId: randomUUID(), keyScope: { kind: "task_bridge", parentIssueId: issueId } }).expect(403);
    await update({ ...actor, authorizingUserId: randomUUID() }).expect(403);

    await db.update(agents).set({ permissions: {
      trustPreset: LOW_TRUST_REVIEW_PRESET,
      authorizationPolicy: { trustBoundary: { mode: LOW_TRUST_REVIEW_PRESET, companyId: f.companyId } },
    } }).where(eq(agents.id, f.agentId));
    await update(actor).expect(403);

    await db.update(agents).set({ permissions: {} }).where(eq(agents.id, f.agentId));
    await request(owner(f)).patch(path(f)).send({ ...settingsGrant, enabled: false }).expect(200);
    await update(actor).expect(403);
  });

  it("denies agent self-grants, foreign-company owners, and users without permission-management authority", async () => {
    const f = await seed(), foreign = await seed();
    const self = app({ type: "agent", source: "agent_key", companyId: f.companyId, agentId: f.agentId });
    expect((await request(self).patch(path(f)).send(grant)).status).toBe(403);
    expect((await request(app({ type: "none", source: "none" })).patch(path(f)).send(grant)).status).toBe(401);
    expect((await request(owner(foreign)).patch(path(f)).send(grant)).status).toBe(404);
    await db.update(companyMemberships).set({ membershipRole: "viewer" }).where(and(
      eq(companyMemberships.companyId, f.companyId), eq(companyMemberships.principalId, f.userId)));
    await db.delete(principalPermissionGrants).where(eq(principalPermissionGrants.principalId, f.userId));
    expect((await request(owner(f)).patch(path(f)).send(grant)).status).toBe(403);
    expect(await grants(f)).toEqual([]);
  });

  it("rejects invalid grants and inactive agents or memberships without reactivating them", async () => {
    const f = await seed(), api = owner(f);
    expect((await request(api).patch(path(f)).send({ ...grant, permissionKey: "invalid" })).status).toBe(400);
    expect((await request(api).patch(path(f)).send({ ...grant, scope: { companyId: "foreign" } })).status).toBe(400);
    await db.update(agents).set({ status: "pending_approval" }).where(eq(agents.id, f.agentId));
    expect((await request(api).patch(path(f)).send(grant)).status).toBe(409);
    await db.update(agents).set({ status: "idle" }).where(eq(agents.id, f.agentId));
    await db.update(companyMemberships).set({ status: "suspended" }).where(and(
      eq(companyMemberships.companyId, f.companyId), eq(companyMemberships.principalId, f.agentId)));
    expect((await request(api).patch(path(f)).send(grant)).status).toBe(409);
    expect(await grants(f)).toEqual([]);
    await db.delete(companyMemberships).where(and(
      eq(companyMemberships.companyId, f.companyId), eq(companyMemberships.principalId, f.agentId)));
    expect((await request(api).patch(path(f)).send(grant)).status).toBe(409);
  });

  it("serializes concurrent additions of the same grant", async () => {
    const f = await seed(), api = owner(f);
    const responses = await Promise.all([request(api).patch(path(f)).send(grant), request(api).patch(path(f)).send(grant)]);
    expect(responses.map(response => response.status)).toEqual([200, 200]);
    expect(await grants(f)).toHaveLength(1);
  });

  it("rolls back the grant if its audit record cannot be saved", async () => {
    const f = await seed();
    const failure = vi.spyOn(activityLogging, "logActivity").mockRejectedValueOnce(new Error("Audit storage unavailable"));
    try {
      expect((await request(owner(f)).patch(path(f)).send(grant)).status).toBe(500);
      expect(await grants(f)).toEqual([]);
    } finally { failure.mockRestore(); }
  });

  it("backfills a revocable OpenClaw-only grant for eligible existing CEO seats", async () => {
    const f = await seed();
    await db.update(agents).set({ role: "ceo" }).where(eq(agents.id, f.agentId));
    const otherSeats = [
      { role: "engineer", status: "idle", membership: "active" },
      { role: "ceo", status: "pending_approval", membership: "active" },
      { role: "ceo", status: "terminated", membership: "active" },
      { role: "ceo", status: "idle", membership: "active", lifecycleHolds: ["setup"] },
      { role: "ceo", status: "idle", membership: "suspended" },
      { role: "ceo", status: "idle", membership: null },
    ].map((seat) => ({ ...seat, id: randomUUID() }));
    await db.insert(agents).values(otherSeats.map(({ id, role, status, lifecycleHolds }) => ({
      id, companyId: f.companyId, name: id, adapterType: "process", role, status, lifecycleHolds,
    })));
    await db.insert(companyMemberships).values(otherSeats.flatMap(({ id, membership }) => membership ? [{
      companyId: f.companyId, principalType: "agent", principalId: id, membershipRole: "member", status: membership,
    }] : []));

    const migration = await readFile(new URL(
      "../../../packages/db/src/migrations/0515_legacy_ceo_agent_invite_grant.sql", import.meta.url,
    ), "utf8");
    await db.execute(sql.raw(migration));
    await db.execute(sql.raw(migration));

    const seatGrants = await db.select().from(principalPermissionGrants).where(and(
      eq(principalPermissionGrants.companyId, f.companyId),
      eq(principalPermissionGrants.principalType, "agent"),
    ));
    expect(seatGrants).toEqual([
      expect.objectContaining({ principalId: f.agentId, permissionKey: "agents:invite", scope: null }),
    ]);
    const access = accessService(db);
    await expect(access.hasPermission(f.companyId, "agent", f.agentId, "agents:invite")).resolves.toBe(true);
    await expect(access.hasPermission(f.companyId, "agent", f.agentId, "users:invite")).resolves.toBe(false);
    await request(owner(f)).patch(path(f)).send({ permissionKey: "agents:invite", enabled: false }).expect(200);
    await expect(access.hasPermission(f.companyId, "agent", f.agentId, "agents:invite")).resolves.toBe(false);
    await expect(grants(f)).resolves.toEqual([]);
  });

  it("backfills a revocable company settings grant only for eligible existing CEO seats", async () => {
    const f = await seed();
    await db.update(agents).set({ role: "ceo" }).where(eq(agents.id, f.agentId));
    const otherSeats = [
      { role: "engineer", status: "idle", membership: "active" },
      { role: "ceo", status: "pending_approval", membership: "active" },
      { role: "ceo", status: "terminated", membership: "active" },
      { role: "ceo", status: "idle", membership: "active", lifecycleHolds: ["setup"] },
      { role: "ceo", status: "idle", membership: "suspended" },
      { role: "ceo", status: "idle", membership: null },
    ].map((seat) => ({ ...seat, id: randomUUID() }));
    await db.insert(agents).values(otherSeats.map(({ id, role, status, lifecycleHolds }) => ({
      id, companyId: f.companyId, name: id, adapterType: "process", role, status, lifecycleHolds,
    })));
    await db.insert(companyMemberships).values(otherSeats.flatMap(({ id, membership }) => membership ? [{
      companyId: f.companyId, principalType: "agent", principalId: id, membershipRole: "member", status: membership,
    }] : []));

    const migration = await readFile(new URL(
      "../../../packages/db/src/migrations/0516_legacy_ceo_company_settings_grant.sql", import.meta.url,
    ), "utf8");
    await db.execute(sql.raw(migration));
    await db.execute(sql.raw(migration));

    const seatGrants = await db.select().from(principalPermissionGrants).where(and(
      eq(principalPermissionGrants.companyId, f.companyId),
      eq(principalPermissionGrants.principalType, "agent"),
    ));
    expect(seatGrants).toEqual([
      expect.objectContaining({ principalId: f.agentId, permissionKey: "company:manage_settings", scope: null }),
    ]);
    const access = accessService(db);
    await expect(access.hasPermission(f.companyId, "agent", f.agentId, "company:manage_settings")).resolves.toBe(true);
    await expect(access.hasPermission(f.companyId, "agent", otherSeats[0].id, "company:manage_settings")).resolves.toBe(false);
  });
});
