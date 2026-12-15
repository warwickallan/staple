import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents, applyPendingMigrations, authUsers, companies, companyMemberships, createDb,
  principalPermissionGrants, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
} from "@paperclipai/db";
import { LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import { errorHandler } from "../middleware/error-handler.js";
import { accessRoutes } from "../routes/access.js";
import { agentPermissionGrantRoutes } from "../routes/agent-permission-grants.js";
import { agentRoutes } from "../routes/agents.js";
import { companySkillPolicyRoutes } from "../routes/company-skill-policy.js";
import { inboxAgentPolicyRoutes } from "../routes/inbox-agent-policy.js";
import { accessService } from "../services/access.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

// GH-8: CEO seats keep the one power their role used to give, changing an
// agent's permissions, without the wider powers users:manage_permissions opens.
// Real routes and services; the migrations run through the real migrator.
const WIDE = "users:manage_permissions", NARROW = "agents:manage_permissions";
const CEO_GRANT = "0518_legacy_ceo_manage_permissions_grant.sql";
const NARROWING = "0524_narrow_ceo_manage_permissions_grant.sql";
type Actor = express.Request["actor"];

describe("agents:manage_permissions", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("agent-manage-permissions-");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });

  /** Puts the migrations back to pending, as on a database that has not run them, and runs the migrator. */
  async function migrate(...files: string[]) {
    for (const file of files) {
      const content = await readFile(new URL(`../../../packages/db/src/migrations/${file}`, import.meta.url), "utf8");
      const hash = createHash("sha256").update(content).digest("hex");
      const gone = await db.execute(sql`DELETE FROM drizzle.__drizzle_migrations WHERE hash = ${hash} RETURNING hash`);
      expect([...gone], file).toHaveLength(1);
    }
    await applyPendingMigrations(database.connectionString);
  }

  async function seat(companyId: string, role: string, grants: Array<typeof WIDE | typeof NARROW | "agents:create"> = [], permissions = {}) {
    const id = randomUUID();
    await db.insert(agents).values({ id, companyId, name: `${role} ${id}`, role, adapterType: "process", status: "idle", permissions });
    await db.insert(companyMemberships).values({ companyId, principalType: "agent", principalId: id, membershipRole: "member", status: "active" });
    for (const permissionKey of grants) {
      await db.insert(principalPermissionGrants).values({ companyId, principalType: "agent", principalId: id, permissionKey, grantedByUserId: "someone" });
    }
    return id;
  }

  /** The shape of an RC1 company: an owner, a CEO seat that may hire, and a worker. */
  async function world(ceoGrants: Parameters<typeof seat>[2] = ["agents:create"]) {
    const companyId = randomUUID(), owner = `owner-${companyId}`, operator = `operator-${companyId}`, viewer = `viewer-${companyId}`;
    await db.insert(companies).values({ id: companyId, name: "Narrow grant", issuePrefix: `N${companyId.slice(0, 6)}` });
    for (const [id, membershipRole] of [[owner, "owner"], [operator, "operator"], [viewer, "viewer"]] as const) {
      await db.insert(authUsers).values({ id, name: id, email: `${id}@example.test`, createdAt: new Date(), updatedAt: new Date() });
      await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: id, membershipRole, status: "active" });
    }
    for (const permissionKey of [WIDE, "agents:create"] as const) {
      await db.insert(principalPermissionGrants).values({ companyId, principalType: "user", principalId: owner, permissionKey, grantedByUserId: owner });
    }
    return { companyId, owner, operator, viewer, ceo: await seat(companyId, "ceo", ceoGrants), worker: await seat(companyId, "engineer") };
  }
  type World = Awaited<ReturnType<typeof world>>;

  function as(actor: Actor) {
    const api = express();
    api.use(express.json());
    api.use((req, _res, next) => { req.actor = actor; next(); });
    api.use(accessRoutes(db, { deploymentMode: "authenticated", deploymentExposure: "private", bindHost: "127.0.0.1", allowedHostnames: [] }));
    api.use(agentRoutes(db));
    api.use(agentPermissionGrantRoutes(db));
    api.use(inboxAgentPolicyRoutes(db));
    api.use(companySkillPolicyRoutes(db));
    api.use(errorHandler);
    return request(api);
  }
  const asAgent = (w: World, agentId: string, extra: Partial<Actor> = {}) =>
    as({ type: "agent", source: "agent_jwt", agentId, companyId: w.companyId, ...extra } as Actor);
  /** An agent's run for a person, with the membership the sign-in layer attaches. */
  const onBehalfOf = (w: World, userId: string) => {
    const membershipRole = userId === w.owner ? "owner" : userId === w.operator ? "operator" : "viewer";
    return asAgent(w, w.ceo, { onBehalfOfUserId: userId, onBehalfOfMemberships: [{ companyId: w.companyId, membershipRole, status: "active" }] } as Partial<Actor>);
  };
  const asOwner = (w: World) => as({ type: "board", source: "session", userId: w.owner, companyIds: [w.companyId],
    memberships: [{ companyId: w.companyId, membershipRole: "owner", status: "active" }] } as Actor);
  const change = (caller: ReturnType<typeof as>, target: string, body = {}) =>
    caller.patch(`/agents/${target}/permissions`).send({ canCreateAgents: false, canAssignTasks: true, ...body });
  const grantsOf = async (agentId: string) => (await db.select().from(principalPermissionGrants).where(and(
    eq(principalPermissionGrants.principalType, "agent"), eq(principalPermissionGrants.principalId, agentId),
  ))).map((row) => row.permissionKey).filter((key) => key === WIDE || key === NARROW);

  async function statuses(w: World, agentId: string) {
    const caller = asAgent(w, agentId);
    return {
      members: (await caller.get(`/companies/${w.companyId}/members`)).status,
      inboxRead: (await caller.get(`/companies/${w.companyId}/users/${w.owner}/inbox-agent-policy`)).status,
      inboxWrite: (await caller.put(`/companies/${w.companyId}/users/${w.owner}/inbox-agent-policy`).send({ mode: "open", allowedAgentIds: [] })).status,
      skillPolicyReset: (await caller.delete(`/companies/${w.companyId}/skill-policy`)).status,
      permissions: (await change(caller, w.worker)).status,
    };
  }
  const ONLY_PERMISSIONS = { members: 403, inboxRead: 403, inboxWrite: 403, skillPolicyReset: 403, permissions: 200 };

  it("upgrading from RC1: a CEO seat can change an agent's permissions, and the other three areas stay closed", async () => {
    const w = await world();
    await migrate(CEO_GRANT, NARROWING);
    expect(await grantsOf(w.ceo)).toEqual([NARROW]);
    expect(await grantsOf(w.worker)).toEqual([]);
    expect(await statuses(w, w.ceo)).toEqual(ONLY_PERMISSIONS);
    expect((await statuses(w, w.worker)).permissions).toBe(403);
  });

  it("a database that already ran 0518 gets the same result, and running again changes nothing", async () => {
    const w = await world();
    await migrate(CEO_GRANT, NARROWING);
    // Back to how 0518 alone left it.
    await db.execute(sql`DELETE FROM principal_permission_grants WHERE principal_id = ${w.ceo} AND permission_key = ${NARROW}`);
    await db.execute(sql.raw(await readFile(new URL(`../../../packages/db/src/migrations/${CEO_GRANT}`, import.meta.url), "utf8")));
    expect(await grantsOf(w.ceo)).toEqual([WIDE]);
    expect((await statuses(w, w.ceo)).members).toBe(200);
    await migrate(NARROWING);
    expect(await grantsOf(w.ceo)).toEqual([NARROW]);
    expect(await statuses(w, w.ceo)).toEqual(ONLY_PERMISSIONS);
    await migrate(NARROWING);
    expect(await grantsOf(w.ceo)).toEqual([NARROW]);
  });

  it("keeps every wide grant a person or the app made, before or after 0518", async () => {
    const w = await world([]);
    const before = await seat(w.companyId, "ceo", [WIDE]);
    const unsigned = await seat(w.companyId, "engineer"), scoped = await seat(w.companyId, "ceo"), after = await seat(w.companyId, "ceo");
    // Plugins and imports can leave a grant unsigned.
    await accessService(db).setPrincipalPermission(w.companyId, "agent", unsigned, WIDE, true, null);
    await accessService(db).setPrincipalGrants(w.companyId, "agent", scoped, [{ permissionKey: WIDE, scope: { keep: true } }], null);
    await migrate(CEO_GRANT);
    // A person confirms the grant 0518 made.
    expect(await grantsOf(after)).toContain(WIDE);
    const confirmed = await asOwner(w).patch(`/agents/${after}/permission-grants`).send({ permissionKey: WIDE, enabled: true });
    expect(confirmed.status, confirmed.text).toBe(200);
    await migrate(NARROWING);
    for (const kept of [before, unsigned, scoped, after]) expect(await grantsOf(kept), kept).toContain(WIDE);
    expect((await statuses(w, before)).members).toBe(200);
    expect((await statuses(w, before)).permissions).toBe(200);
  });

  it("does not hand the narrow grant to a seat that had stopped being CEO, or whose wide grant a person removed", async () => {
    const w = await world();
    const former = await seat(w.companyId, "ceo");
    await migrate(CEO_GRANT);
    await db.update(agents).set({ role: "engineer" }).where(eq(agents.id, former));
    await asOwner(w).patch(`/agents/${w.ceo}/permission-grants`).send({ permissionKey: WIDE, enabled: false });
    await migrate(NARROWING);
    expect(await grantsOf(former)).toEqual([]);
    expect(await grantsOf(w.ceo)).toEqual([]);
    expect((await statuses(w, w.ceo)).permissions).toBe(403);
  });

  it("removing the narrow grant closes the route, even for a CEO, and a person can give it back", async () => {
    const w = await world([NARROW, "agents:create"]);
    expect((await change(asAgent(w, w.ceo), w.worker)).status).toBe(200);
    const path = `/agents/${w.ceo}/permission-grants`;
    expect((await asOwner(w).patch(path).send({ permissionKey: NARROW, enabled: false })).status).toBe(200);
    const closed = await change(asAgent(w, w.ceo), w.worker);
    expect(closed.status).toBe(403);
    expect(closed.body.error).toContain(NARROW);
    expect((await asOwner(w).patch(path).send({ permissionKey: NARROW, enabled: true })).status).toBe(200);
    expect((await change(asAgent(w, w.ceo), w.worker)).status).toBe(200);
  });

  it("cannot hand out grants, to itself or another seat, or hiring it does not hold", async () => {
    const w = await world([NARROW]);
    const caller = asAgent(w, w.ceo);
    for (const target of [w.ceo, w.worker]) {
      for (const permissionKey of [WIDE, NARROW, "agents:create"]) {
        expect((await caller.patch(`/agents/${target}/permission-grants`).send({ permissionKey, enabled: true })).status).toBe(403);
      }
      expect((await change(caller, target, { canCreateAgents: true })).status).toBe(403);
      // Extra keys in the permissions body are ignored, not granted.
      await change(caller, target, { [WIDE]: true, permissionGrants: [{ permissionKey: WIDE }], grants: [WIDE] });
    }
    expect(await grantsOf(w.ceo)).toEqual([NARROW]);
    expect(await grantsOf(w.worker)).toEqual([]);
    const create = await db.select().from(principalPermissionGrants).where(and(
      eq(principalPermissionGrants.companyId, w.companyId), eq(principalPermissionGrants.permissionKey, "agents:create"),
      eq(principalPermissionGrants.principalType, "agent")));
    expect(create).toEqual([]);
  });

  it("works on a run for any working member, and is refused for a viewer, another company and a low-trust seat", async () => {
    const w = await world([NARROW, "agents:create"]), other = await world();
    for (const person of [w.owner, w.operator]) expect((await change(onBehalfOf(w, person), w.worker)).status, person).toBe(200);
    expect((await change(onBehalfOf(w, w.viewer), w.worker)).status).toBe(403);
    expect((await change(asAgent(w, w.ceo, { authorizingUserId: w.owner } as Partial<Actor>), w.worker)).status).toBe(200);
    expect((await change(asAgent(w, w.ceo, { authorizingUserId: w.viewer } as Partial<Actor>), w.worker)).status).toBe(403);
    expect((await change(asAgent(w, w.ceo), other.worker)).status).toBeGreaterThanOrEqual(403);
    const lowTrust = await seat(w.companyId, "ceo", [NARROW], { trustPreset: LOW_TRUST_REVIEW_PRESET,
      authorizationPolicy: { trustBoundary: { mode: LOW_TRUST_REVIEW_PRESET, projectIds: [randomUUID()] } } });
    expect((await change(asAgent(w, lowTrust), w.worker)).status).toBe(403);
  });
});
