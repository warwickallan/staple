import { createHash, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { agentApiKeys, agents, authUsers, companyMemberships, issues } from "@paperclipai/db";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { accessRoutes } from "../routes/access.js";
import { activityRoutes } from "../routes/activity.js";
import { agentPermissionGrantRoutes } from "../routes/agent-permission-grants.js";
import { companyRoutes } from "../routes/companies.js";
import { issueRoutes } from "../routes/issues.js";
import { recordRoutes } from "../routes/records.js";
import { accessService } from "../services/access.js";
import { ensureHumanRoleDefaultGrants } from "../services/principal-access-compatibility.js";
import { describeEmbeddedPostgres, seedCompanyWithBoardAccess, useEmbeddedPostgres } from "./helpers/route-test-harness.js";

// GH-357: Paperclip v2026.1221.0 remembers memberships and grants for up to five seconds, and adds Record Databases
// that link to tasks. Staple's rules still hold through the real sign-in and routes: access that is taken away is gone
// on the very next request, and a private task never shows to someone who can't open it.
describeEmbeddedPostgres("Staple's rules on Paperclip v2026.1221.0", () => {
  const ctx = useEmbeddedPostgres("paperclip-1221-rules-");
  const saved = { privacy: process.env.PAPERCLIP_ISSUE_PRIVACY_MODE, ttl: process.env.PAPERCLIP_MEMBERSHIP_READ_CACHE_TTL_MS };
  beforeAll(() => {
    process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce";
    // Far longer than any test, so nothing here can pass by the memory running out.
    process.env.PAPERCLIP_MEMBERSHIP_READ_CACHE_TTL_MS = "600000";
  });
  afterAll(() => {
    for (const [key, value] of [["PAPERCLIP_ISSUE_PRIVACY_MODE", saved.privacy], ["PAPERCLIP_MEMBERSHIP_READ_CACHE_TTL_MS", saved.ttl]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });

  let companyId: string, owner: string, member: string, memberId: string, agentId: string, token: string;
  let app: express.Express;

  beforeEach(async () => {
    const db = ctx.db;
    ({ companyId, userId: owner } = await seedCompanyWithBoardAccess(db, "Upgrade rules"));
    member = `member-${randomUUID()}`;
    const now = new Date();
    await db.insert(authUsers).values([owner, member].map((id) => ({ id, name: id, email: `${id}@example.test`, emailVerified: true, createdAt: now, updatedAt: now })));
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: member, status: "active", membershipRole: "operator" });
    await ensureHumanRoleDefaultGrants(db, { companyId, principalId: member, membershipRole: "operator", grantedByUserId: null });
    memberId = (await db.select({ id: companyMemberships.id }).from(companyMemberships)
      .where(and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalId, member))))[0]!.id;
    const [agent] = await db.insert(agents).values({ companyId, name: "Chief", role: "ceo", adapterType: "process", status: "idle" }).returning();
    agentId = agent!.id;
    await accessService(db).ensureMembership(companyId, "agent", agentId, "member", "active");
    token = `pck_${randomUUID()}`;
    await db.insert(agentApiKeys).values({ companyId, agentId, name: "key", keyHash: createHash("sha256").update(token).digest("hex"), responsibleUserId: owner });

    app = express();
    app.use(express.json());
    app.use(actorMiddleware(db, {
      deploymentMode: "authenticated",
      resolveSession: async (req) => {
        const id = req.header("x-test-user-id");
        return id ? { session: { id: `s-${id}`, userId: id }, user: { id, name: id, email: `${id}@example.test` } } : null;
      },
    }));
    const api = express.Router();
    api.use("/companies", companyRoutes(db));
    api.use(accessRoutes(db, { deploymentMode: "authenticated", deploymentExposure: "private", bindHost: "127.0.0.1", allowedHostnames: [] }));
    api.use(agentPermissionGrantRoutes(db), activityRoutes(db), recordRoutes(db), issueRoutes(db, {} as never));
    app.use("/api", api);
    app.use(errorHandler);
  });

  const as = (user: string) => ({
    get: (path: string) => request(app).get(`/api${path}`).set("x-test-user-id", user),
    post: (path: string, body: object) => request(app).post(`/api${path}`).set("x-test-user-id", user).send(body),
    patch: (path: string, body: object) => request(app).patch(`/api${path}`).set("x-test-user-id", user).send(body),
    delete: (path: string) => request(app).delete(`/api${path}`).set("x-test-user-id", user),
  });

  it("a suspended or archived person is out on the next request", async () => {
    const look = () => as(member).get(`/companies/${companyId}/activity`);
    for (const [out, status] of [
      [() => as(owner).patch(`/companies/${companyId}/members/${memberId}`, { status: "suspended" }), "suspended"],
      [() => as(owner).post(`/companies/${companyId}/members/${memberId}/archive`, {}), "archived"],
    ] as const) {
      // Twice, so the second answer comes from memory.
      expect((await look()).status, `before ${status}`).toBe(200);
      expect((await look()).status, `before ${status}`).toBe(200);
      const done = await out();
      expect(done.status, JSON.stringify(done.body)).toBe(200);
      expect((await look()).status, `after ${status}`).toBe(403);
      if (status === "suspended") {
        expect((await as(owner).patch(`/companies/${companyId}/members/${memberId}`, { status: "active" })).status).toBe(200);
      }
    }
  });

  it("an agent has a power only while its grant stands, whatever its job title", async () => {
    const rename = (name: string) => request(app).patch(`/api/companies/${companyId}/branding`).set("authorization", `Bearer ${token}`).send({ name });
    const grant = (enabled: boolean) => as(owner).patch(`/agents/${agentId}/permission-grants`, { permissionKey: "company:manage_settings", enabled });
    expect((await rename("One")).status, "a CEO with no grant").toBe(403);
    const given = await grant(true);
    expect(given.status, JSON.stringify(given.body)).toBe(200);
    expect((await rename("Two")).status).toBe(200);
    expect((await rename("Three")).status).toBe(200);
    expect((await grant(false)).status).toBe(200);
    expect((await rename("Four")).status, "straight after it is taken away").toBe(403);
  });

  it("a record linked to a private task says nothing about it to someone who can't open the task", async () => {
    const issueId = randomUUID(), title = "Quiet reorganisation";
    await ctx.db.insert(issues).values({ id: issueId, companyId, title, status: "todo", identifier: "UPR-900", issueNumber: 900,
      createdByUserId: owner, visibility: "private", privacyRootIssueId: issueId });
    const made = await as(owner).post(`/companies/${companyId}/record-databases`, { path: "ops/notes", name: "Notes", columns: [] });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const record = await as(owner).post(`/companies/${companyId}/record-databases/${made.body.id}/records`, { title: "Weekly note", properties: {} });
    expect(record.status, JSON.stringify(record.body)).toBe(201);
    const at = `/companies/${companyId}/records/${record.body.id}`;

    expect((await as(member).get(`/issues/${issueId}`)).status, "the member can't open the task").not.toBe(200);
    for (const ref of [issueId, "UPR-900"]) expect((await as(member).post(`${at}/issues`, { issueId: ref })).status, "nor link it").toBe(404);
    const linked = await as(owner).post(`${at}/issues`, { issueId });
    expect(linked.status, JSON.stringify(linked.body)).toBe(200);
    expect(JSON.stringify((await as(owner).get(at)).body), "the owner sees the link").toContain(title);

    const hidden = async (why: string) => {
      for (const path of [at, `/companies/${companyId}/record-databases/${made.body.id}`, `/companies/${companyId}/activity`, `/companies/${companyId}/activity?entityType=record`]) {
        const res = await as(member).get(path);
        expect(res.status, `${why} ${path}`).toBe(200);
        for (const secret of [issueId, title, "UPR-900"]) expect(JSON.stringify(res.body), `${why} ${path}`).not.toContain(secret);
      }
    };
    await hidden("linked");
    expect((await as(owner).delete(`${at}/issues/${issueId}`)).status).toBe(200);
    await hidden("unlinked");
    const seen = await as(member).get(`/companies/${companyId}/activity?entityType=record`);
    expect(seen.body.map((row: { action: string }) => row.action)).toEqual(expect.arrayContaining(["record.issue_linked", "record.issue_unlinked"]));
  });
});
