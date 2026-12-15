// GH-16, the slice after the acceptance suite (human-led-org-acceptance.test.ts), on Marley's rulings (15 Dec):
//   1. Peers that join by invite already hold the change grants a lone root CEO is backfilled with
//      (agents:configure, skills:create), so a peer-led org has no gap there.
//   3. Every agent approved through an invite join starts with the core Paperclip skills (instructions,
//      not authority) when its adapter takes skills; its grants are unchanged.
//   4. No CEO-role bypass on issue approval links: the agents:create grant decides for every agent.
// Harness as in human-led-org-acceptance.test.ts: real routes over embedded Postgres, a swappable actor.
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, approvals, authUsers, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import { readPaperclipSkillSyncPreference } from "@paperclipai/adapter-utils/server-utils";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { accessRoutes } from "../routes/access.js";
import { agentRoutes } from "../routes/agents.js";
import { companyRoutes } from "../routes/companies.js";
import { issueRoutes } from "../routes/issues.js";
import { accessService } from "../services/access.js";
import { configureAgentLifecycle } from "../services/agent-lifecycle.js";
import { PAPERCLIP_CORE_SKILL_KEYS } from "../services/company-skills.js";
import { coreSkillSelectionsForAdapter } from "../services/core-skill-defaults.js";
import { agentJoinGrantsFromDefaults } from "../services/invite-grants.js";

vi.hoisted(() => {
  process.env.PAPERCLIP_HOME = "/tmp/paperclip-test-home";
  process.env.PAPERCLIP_INSTANCE_ID = "vitest";
  process.env.PAPERCLIP_LOG_DIR = "/tmp/paperclip-test-home/logs";
  process.env.PAPERCLIP_IN_WORKTREE = "false";
});

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping GH-16 human-led org routes: ${support.reason}`);

type Actor = Express.Request["actor"];
const FOUNDER = "gh16-founder";

describePostgres("GH-16: peer-led orgs get the CEO's instructions, not its authority", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let app!: express.Express;
  let currentActor: Actor = { type: "none", source: "none" } as Actor;
  let counter = 0;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-gh16-orgs-");
    db = createDb(tempDb.connectionString);
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.actor = currentActor; next(); });
    app.use("/api/companies", companyRoutes(db));
    app.use("/api", accessRoutes(db, { deploymentMode: "authenticated", deploymentExposure: "private",
      bindHost: "127.0.0.1", allowedHostnames: [] }));
    app.use("/api", agentRoutes(db));
    app.use("/api", issueRoutes(db, {} as never));
    app.use(errorHandler);
    await db.insert(authUsers).values({ id: FOUNDER, name: "Founder", email: "founder@gh16.example.test",
      createdAt: new Date(), updatedAt: new Date() });
  }, 90_000);

  afterAll(async () => { await tempDb?.cleanup(); });

  const act = (actor: Actor) => { currentActor = actor; return request(app); };
  const founder = (companyId: string): Actor => ({ type: "board", userId: FOUNDER, source: "session",
    isInstanceAdmin: true, companyIds: [companyId], memberships: [{ companyId, membershipRole: "owner", status: "active" }] } as Actor);
  const agentActor = (companyId: string, agentId: string, runId?: string): Actor => ({ type: "agent", agentId, companyId,
    source: "agent_jwt", runId, onBehalfOfUserId: null, onBehalfOfMemberships: [] } as Actor);

  async function humanLedCompany() {
    const created = await act({ type: "board", userId: FOUNDER, source: "session", isInstanceAdmin: true } as Actor)
      .post("/api/companies").send({ name: `Human led ${++counter}` });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    return created.body.id as string;
  }

  async function joinByInvite(companyId: string, name: string, adapterType: string) {
    const invite = await act(founder(companyId)).post(`/api/companies/${companyId}/invites`).send({ allowedJoinTypes: "agent" });
    expect(invite.status, JSON.stringify(invite.body)).toBe(201);
    const accepted = await act({ type: "none", source: "none" } as Actor)
      .post(`/api/invites/${invite.body.token}/accept`).send({ requestType: "agent", agentName: name, adapterType });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(202);
    const approved = await act(founder(companyId))
      .post(`/api/companies/${companyId}/join-requests/${accepted.body.id}/approve`).send({});
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    const agentId = approved.body.createdAgentId as string;
    const worker = configureAgentLifecycle(db, { requiredPluginIds: async () => [], runHost: async () => "complete", runPlugin: async () => "complete" });
    try { await worker.process(agentId); } finally { await worker.stop(); }
    return agentId;
  }

  const desiredSkillKeys = async (agentId: string) => {
    const [row] = await db.select().from(agents).where(eq(agents.id, agentId));
    return readPaperclipSkillSyncPreference((row!.adapterConfig ?? {}) as Record<string, unknown>)
      .desiredSkillEntries.map((entry) => entry.key);
  };
  const grantKeys = async (companyId: string, agentId: string) =>
    (await accessService(db).listPrincipalGrants(companyId, "agent", agentId)).map((grant) => grant.permissionKey).sort();

  it("1. peers that join by invite already hold agents:configure and skills:create, so peer roots lack no change grant", async () => {
    const companyId = await humanLedCompany();
    const peerA = await joinByInvite(companyId, "Peer A", "process");
    const peerB = await joinByInvite(companyId, "Peer B", "process");
    for (const peer of [peerA, peerB]) {
      const [row] = await db.select().from(agents).where(eq(agents.id, peer));
      expect(row!.reportsTo).toBeNull();
      expect(row!.role).toBe("general");
      expect(await grantKeys(companyId, peer)).toEqual(expect.arrayContaining(["agents:configure", "skills:create"]));
    }
  }, 120_000);

  it("3. an invite-joined peer on a skills-capable adapter starts with the core Paperclip skills; grants are unchanged", async () => {
    const companyId = await humanLedCompany();
    const localPeer = await joinByInvite(companyId, "Local peer", "claude_local");
    // The company's runner selection may move a claude_local join onto Paperclip Runner (as on Linux CI); the runner
    // config then drops the operational skill, the same rule as hiring. So expect the core set for the adapter it got.
    const [stored] = await db.select().from(agents).where(eq(agents.id, localPeer));
    const expectedSkills = (coreSkillSelectionsForAdapter(stored!.adapterType, (stored!.adapterConfig ?? {}) as Record<string, unknown>) ?? [])
      .map((entry) => entry.key);
    expect(expectedSkills.length, `adapter ${stored!.adapterType} takes skills`).toBeGreaterThanOrEqual(PAPERCLIP_CORE_SKILL_KEYS.length - 1);
    expect(await desiredSkillKeys(localPeer), `adapter ${stored!.adapterType}`).toEqual(expectedSkills);
    // Instructions, not authority: the same standard join grants as any invite-joined agent, and no agents:create.
    const expectedGrants = agentJoinGrantsFromDefaults(null, localPeer).map((grant) => grant.permissionKey).sort();
    expect(await grantKeys(companyId, localPeer)).toEqual(expectedGrants);
    expect(await grantKeys(companyId, localPeer)).not.toContain("agents:create");

    // An adapter that takes no skills (process, http, gateways) gets none, by the same rule as hiring.
    const processPeer = await joinByInvite(companyId, "Process peer", "process");
    expect(await desiredSkillKeys(processPeer)).toEqual([]);
  }, 120_000);

  it("4. a CEO without agents:create cannot link an approval to its card; with the grant it can", async () => {
    const companyId = await humanLedCompany();
    const ceoId = randomUUID();
    await db.insert(agents).values({ id: ceoId, companyId, name: "Chief", role: "ceo", status: "idle",
      adapterType: "process", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    const access = accessService(db);
    await access.ensureMembership(companyId, "agent", ceoId, "member", "active");
    await access.setPrincipalGrants(companyId, "agent", ceoId, agentJoinGrantsFromDefaults(null, ceoId), null);
    expect(await grantKeys(companyId, ceoId)).not.toContain("agents:create");

    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, identifier: `GHS-${counter}`, issueNumber: 1,
      title: "CEO card", status: "in_progress", priority: "medium", assigneeAgentId: ceoId });
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId: ceoId, scopeKind: "issue", issueId,
      nativeIssueId: issueId, status: "running", contextSnapshot: { issueId } });
    const [approval] = await db.insert(approvals).values({ companyId, type: "request_board_approval",
      payload: { title: "Link me" }, status: "pending", requestedByAgentId: ceoId }).returning();
    const link = () => act(agentActor(companyId, ceoId, runId)).post(`/api/issues/${issueId}/approvals`).send({ approvalId: approval!.id });

    const denied = await link();
    expect(denied.status, JSON.stringify(denied.body)).toBe(403);
    expect(denied.body.error).toContain("Missing permission to link approvals");

    await access.setPrincipalPermission(companyId, "agent", ceoId, "agents:create", true, null);
    const linked = await link();
    expect(linked.status, JSON.stringify(linked.body)).toBe(201);
    expect(JSON.stringify(linked.body)).toContain(approval!.id);
  }, 120_000);
});
