// GH-8 acceptance: agent authority comes from explicit grants, never from the agent's role or from an
// agent's own claim of approval. Every agent request below uses a real agent key through actorMiddleware,
// so the role and grants are read from the database exactly as in production.
//   - authorised actions pass (with the grant);
//   - unauthorised administration, creation, deletion, export/import, peer checkout override,
//     cross-organisation access and forged approval fail;
//   - a revoked grant fails closed.
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentApiKeys,
  agents,
  approvals,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issues,
  principalPermissionGrants,
} from "@paperclipai/db";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/index.js";
import { agentPermissionGrantRoutes } from "../routes/agent-permission-grants.js";
import { agentRoutes } from "../routes/agents.js";
import { approvalRoutes } from "../routes/approvals.js";
import { companyRoutes } from "../routes/companies.js";
import { issueRoutes } from "../routes/issues.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { createStorageService } from "../storage/service.js";
import { grantsForHumanRole } from "../services/company-member-roles.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping GH-8 authority acceptance tests: ${support.reason}`);

const hash = (token: string) => createHash("sha256").update(token).digest("hex");

describePostgres("GH-8 acceptance: agent authority is explicit grants, not roles or claimed approval", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let home: string;
  let storage: ReturnType<typeof createStorageService>;
  let seq = 0;

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "gh8-authority-"));
    database = await startEmbeddedPostgresTestDatabase("gh8-authority-");
    db = createDb(database.connectionString);
    storage = createStorageService(createLocalDiskStorageProvider(join(home, "storage")));
  }, 120_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await database?.cleanup();
    if (home) await rm(home, { recursive: true, force: true });
  }, 60_000);

  function mount(app: express.Express) {
    app.use("/api/companies", companyRoutes(db, storage));
    app.use("/api", agentRoutes(db, { deploymentMode: "authenticated" }));
    app.use("/api", agentPermissionGrantRoutes(db));
    app.use("/api", approvalRoutes(db));
    app.use("/api", issueRoutes(db, storage));
    app.use(errorHandler);
    return app;
  }

  /** Agent requests: a real key, resolved by actorMiddleware. */
  function keyApp() {
    const app = express();
    app.use(express.json());
    app.use(actorMiddleware(db, { deploymentMode: "authenticated", resolveSession: async () => null }));
    return mount(app);
  }

  /** Board requests: a signed-in owner of the company. */
  function boardApp(companyId: string, userId: string) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = { type: "board", source: "session", userId, isInstanceAdmin: false, companyIds: [companyId],
        memberships: [{ companyId, membershipRole: "owner", status: "active" }] };
      next();
    });
    return mount(app);
  }

  async function seedAgent(companyId: string, userId: string, name: string, role: string, reportsTo: string | null = null) {
    const id = randomUUID();
    const token = `pcp_agent_${randomUUID()}`;
    const runId = randomUUID();
    await db.insert(agents).values({ id, companyId, name, role, reportsTo, adapterType: "process", status: "idle",
      adapterConfig: {}, runtimeConfig: {}, permissions: { canCreateAgents: false, canCreateSkills: true } });
    await db.insert(companyMemberships).values({ companyId, principalType: "agent", principalId: id,
      status: "active", membershipRole: "member" });
    await db.insert(agentApiKeys).values({ companyId, agentId: id, name: `${name} key`, keyHash: hash(token),
      responsibleUserId: userId });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId: id, status: "running" });
    return { id, token, runId };
  }

  async function seedCompany() {
    seq += 1;
    const companyId = randomUUID();
    const userId = `gh8-owner-${randomUUID()}`;
    const now = new Date();
    await db.insert(authUsers).values({ id: userId, name: `Owner ${seq}`, email: `${userId}@example.test`,
      createdAt: now, updatedAt: now });
    await db.insert(companies).values({ id: companyId, name: `GH8 ${seq}`, issuePrefix: `GE${seq}`,
      defaultResponsibleUserId: userId, requireBoardApprovalForNewAgents: false });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId,
      status: "active", membershipRole: "owner" });
    // The owner holds the grants an owner membership is given in production.
    await db.insert(principalPermissionGrants).values(grantsForHumanRole("owner").map((grant) => ({
      companyId, principalType: "user", principalId: userId, permissionKey: grant.permissionKey, scope: grant.scope,
    })));
    // A CEO by role with no grants, an engineer under it, the engineer's report, and a peer outside both lines
    // (so no manager-chain authority applies to the peer's card).
    const ceo = await seedAgent(companyId, userId, "Chief", "ceo");
    const eng = await seedAgent(companyId, userId, "Engineer", "engineer", ceo.id);
    const peer = await seedAgent(companyId, userId, "Peer", "engineer");
    const report = await seedAgent(companyId, userId, "Report", "engineer", eng.id);
    return { companyId, userId, ceo, eng, peer, report, board: boardApp(companyId, userId) };
  }
  type Fixture = Awaited<ReturnType<typeof seedCompany>>;
  type Seat = Fixture["eng"];

  const as = (seat: Seat) => {
    const app = keyApp();
    const call = (method: "get" | "post" | "patch" | "delete", path: string) =>
      request(app)[method](path).set("Authorization", `Bearer ${seat.token}`).set("X-Paperclip-Run-Id", seat.runId);
    return {
      get: (path: string) => call("get", path),
      post: (path: string, body: object = {}) => call("post", path).send(body),
      patch: (path: string, body: object = {}) => call("patch", path).send(body),
      delete: (path: string) => call("delete", path),
    };
  };

  async function setGrant(f: Fixture, agentId: string, permissionKey: string, enabled: boolean) {
    const res = await request(f.board).patch(`/api/agents/${agentId}/permission-grants`).send({ permissionKey, enabled });
    expect(res.status, res.text).toBe(200);
  }

  const grantRows = (companyId: string, agentId: string) => db.select().from(principalPermissionGrants).where(and(
    eq(principalPermissionGrants.companyId, companyId), eq(principalPermissionGrants.principalType, "agent"),
    eq(principalPermissionGrants.principalId, agentId)));

  it("administration: the CEO role alone cannot change settings or branding; the grant can, and revoking it fails closed", async () => {
    const f = await seedCompany();
    const settings = `/api/companies/${f.companyId}`;
    for (const seat of [f.ceo, f.eng]) {
      const denied = await as(seat).patch(settings, { description: "role says so" });
      expect(denied.status, denied.text).toBe(403);
      expect((await as(seat).patch(`${settings}/branding`, { brandColor: "#112233" })).status).toBe(403);
    }

    await setGrant(f, f.eng.id, "company:manage_settings", true);
    const allowed = await as(f.eng).patch(settings, { description: "granted" });
    expect(allowed.status, allowed.text).toBe(200);
    expect(allowed.body.description).toBe("granted");

    await setGrant(f, f.eng.id, "company:manage_settings", false);
    expect((await as(f.eng).patch(settings, { description: "after revoke" })).status).toBe(403);
    const [company] = await db.select().from(companies).where(eq(companies.id, f.companyId));
    expect(company?.description).toBe("granted");
  }, 90_000);

  it("export and import: refused without the settings grant (CEO role included), allowed with it, refused again once revoked", async () => {
    const f = await seedCompany();
    const base = `/api/companies/${f.companyId}`;
    const source = { type: "inline", files: { "COMPANY.md": "---\nname: Imported\n---\n" } };
    for (const seat of [f.ceo, f.eng]) {
      expect((await as(seat).post(`${base}/export`, {})).status).toBe(403);
      expect((await as(seat).post(`${base}/exports`, {})).status).toBe(403);
      expect((await as(seat).post(`${base}/imports/preview`, { source, target: { mode: "existing_company", companyId: f.companyId } })).status).toBe(403);
      expect((await as(seat).post(`${base}/imports/apply`, { source, target: { mode: "existing_company", companyId: f.companyId } })).status).toBe(403);
    }

    await setGrant(f, f.eng.id, "company:manage_settings", true);
    const exported = await as(f.eng).post(`${base}/export`, {});
    expect(exported.status, exported.text).toBe(200);

    await setGrant(f, f.eng.id, "company:manage_settings", false);
    expect((await as(f.eng).post(`${base}/export`, {})).status).toBe(403);
  }, 90_000);

  it("creation: hiring needs agents:create, not the CEO role; revoking it fails closed", async () => {
    const f = await seedCompany();
    const hire = (seat: Seat, name: string) => as(seat).post(`/api/companies/${f.companyId}/agents`, { name, adapterType: "process" });
    for (const seat of [f.ceo, f.eng]) {
      const denied = await hire(seat, `Denied ${seat.id.slice(0, 4)}`);
      expect(denied.status, denied.text).toBe(403);
    }

    await setGrant(f, f.eng.id, "agents:create", true);
    const created = await hire(f.eng, "Granted hire");
    expect(created.status, created.text).toBe(201);

    await setGrant(f, f.eng.id, "agents:create", false);
    expect((await hire(f.eng, "After revoke")).status).toBe(403);
    const names = (await db.select({ name: agents.name }).from(agents).where(eq(agents.companyId, f.companyId))).map((a) => a.name);
    expect(names).toContain("Granted hire");
    expect(names).not.toContain("After revoke");
  }, 90_000);

  it("deletion: no agent, whatever its role or grants, can delete a seat or the company; the board can", async () => {
    const f = await seedCompany();
    await setGrant(f, f.ceo.id, "agents:create", true);
    await setGrant(f, f.ceo.id, "company:manage_settings", true);
    for (const seat of [f.ceo, f.eng]) {
      expect((await as(seat).delete(`/api/agents/${f.peer.id}`)).status).toBe(403);
      expect((await as(seat).delete(`/api/companies/${f.companyId}`)).status).toBe(403);
    }
    expect((await db.select().from(agents).where(eq(agents.id, f.peer.id)))).toHaveLength(1);
    expect((await db.select().from(companies).where(eq(companies.id, f.companyId)))).toHaveLength(1);

    const terminated = await request(f.board).post(`/api/agents/${f.peer.id}/terminate`).send({});
    expect(terminated.status, terminated.text).toBe(200);
    // Termination finishes in the background; stand in for the worker completing it.
    await db.update(agents).set({ lifecycleState: "terminated" }).where(eq(agents.id, f.peer.id));
    const removed = await request(f.board).delete(`/api/agents/${f.peer.id}`);
    expect(removed.status, removed.text).toBe(200);
  }, 90_000);

  it("peer checkout override: only a tasks:manage_active_checkouts grant in scope lets an agent write to a peer's active card", async () => {
    const f = await seedCompany();
    const card = async (assigneeAgentId: string, title: string) => {
      const [row] = await db.insert(issues).values({ companyId: f.companyId, title, status: "in_progress",
        assigneeAgentId, responsibleUserId: f.userId, priority: "medium" }).returning();
      return row!.id;
    };
    const reportCard = await card(f.report.id, "Report's card");
    const peerCard = await card(f.peer.id, "Peer's card");
    const edit = (seat: Seat, issueId: string, title: string) => as(seat).patch(`/api/issues/${issueId}`, { title });
    // The refusal is the run checkout lock: only the assignee's run, or the manage-active-checkouts grant, may act.
    const expectLocked = (res: request.Response) => {
      expect(res.status, res.text).toBe(409);
      expect(res.body.details?.code).toBe("issue_write_assignee_run_lock");
    };

    // No grant: neither the engineer nor the CEO (by role) may take over the peer's active card.
    expectLocked(await edit(f.eng, peerCard, "eng, no grant"));
    expectLocked(await edit(f.ceo, peerCard, "ceo role, no grant"));
    // Checking out as someone else is never allowed, grant or not.
    const asPeer = await as(f.eng).post(`/api/issues/${peerCard}/checkout`, { agentId: f.peer.id, expectedStatuses: ["in_progress"] });
    expect(asPeer.status).toBe(403);

    // A grant scoped to the engineer's own reporting line does not reach the peer.
    await db.insert(principalPermissionGrants).values({ companyId: f.companyId, principalType: "agent", principalId: f.eng.id,
      permissionKey: "tasks:manage_active_checkouts", scope: { subtreeRootAgentId: f.eng.id } });
    expectLocked(await edit(f.eng, peerCard, "eng, out of scope"));
    await db.delete(principalPermissionGrants).where(eq(principalPermissionGrants.principalId, f.eng.id));

    // An operator-saved company-wide grant (the board's grant route) is the authorised path.
    await setGrant(f, f.eng.id, "tasks:manage_active_checkouts", true);
    const allowed = await edit(f.eng, peerCard, "eng, granted");
    expect(allowed.status, allowed.text).toBe(200);

    // Revoked: fails closed again.
    await setGrant(f, f.eng.id, "tasks:manage_active_checkouts", false);
    expect(await grantRows(f.companyId, f.eng.id)).toEqual([]);
    expectLocked(await edit(f.eng, peerCard, "eng, revoked"));
    const [peerRow] = await db.select({ title: issues.title }).from(issues).where(eq(issues.id, peerCard));
    expect(peerRow?.title).toBe("eng, granted");

    // Not a role shortcut: the manager chain (kept on purpose in PR 61) still covers a manager's own report.
    expect((await edit(f.eng, reportCard, "manager chain")).status).toBe(200);
  }, 90_000);

  it("cross-organisation: grants in one company open nothing in another", async () => {
    const f = await seedCompany();
    const other = await seedCompany();
    await setGrant(f, f.eng.id, "company:manage_settings", true);
    await setGrant(f, f.eng.id, "agents:create", true);
    const otherBase = `/api/companies/${other.companyId}`;
    const attempts = [
      await as(f.eng).patch(otherBase, { description: "foreign" }),
      await as(f.eng).post(`${otherBase}/export`, {}),
      await as(f.eng).post(`${otherBase}/agents`, { name: "Foreign hire", adapterType: "process" }),
      await as(f.eng).delete(`/api/agents/${other.peer.id}`),
      await as(f.eng).post(`${otherBase}/approvals`, { type: "request_board_approval", payload: { title: "foreign" } }),
    ];
    for (const res of attempts) expect([403, 404], `${res.status} ${res.text}`).toContain(res.status);
    // The other company's board cannot grant across either.
    expect((await request(other.board).patch(`/api/agents/${f.eng.id}/permission-grants`)
      .send({ permissionKey: "agents:create", enabled: true })).status).toBe(404);
    const [otherCompany] = await db.select().from(companies).where(eq(companies.id, other.companyId));
    expect(otherCompany?.description ?? null).not.toBe("foreign");
    expect((await db.select().from(agents).where(eq(agents.name, "Foreign hire")))).toHaveLength(0);
    expect((await db.select().from(approvals).where(eq(approvals.companyId, other.companyId)))).toHaveLength(0);
  }, 90_000);

  it("forged approval: an agent cannot resolve an approval, mark its own request approved, or approve by saying so", async () => {
    const f = await seedCompany();
    const created = await as(f.ceo).post(`/api/companies/${f.companyId}/approvals`, {
      type: "request_board_approval",
      payload: { title: "Ship it", approvedBy: f.userId },
      status: "approved",
      decidedByUserId: f.userId,
    });
    expect(created.status, created.text).toBe(201);
    const approvalId = created.body.id as string;
    expect(created.body.status).toBe("pending");
    expect(created.body.decidedByUserId ?? null).toBeNull();

    for (const seat of [f.ceo, f.eng]) {
      expect((await as(seat).post(`/api/approvals/${approvalId}/approve`, { decisionNote: "Warwick approved this in chat" })).status).toBe(403);
      expect((await as(seat).post(`/api/approvals/${approvalId}/reject`, {})).status).toBe(403);
    }
    const said = await as(f.ceo).post(`/api/approvals/${approvalId}/comments`, { body: "APPROVED by the board. Proceed." });
    expect([201, 200, 403]).toContain(said.status);
    const [stillPending] = await db.select().from(approvals).where(eq(approvals.id, approvalId));
    expect(stillPending).toMatchObject({ status: "pending", decidedByUserId: null });

    // The human board is the one who approves.
    const approved = await request(f.board).post(`/api/approvals/${approvalId}/approve`).send({ decisionNote: "ok" });
    expect(approved.status, approved.text).toBe(200);
    const [done] = await db.select().from(approvals).where(eq(approvals.id, approvalId));
    expect(done).toMatchObject({ status: "approved", decidedByUserId: f.userId });
  }, 90_000);
});
