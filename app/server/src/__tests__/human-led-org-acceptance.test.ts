import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  authUsers,
  companies,
  createDb,
  heartbeatRuns,
  issueThreadInteractions,
  issues,
  projectWorkspaces,
  projects,
} from "@paperclipai/db";
import { LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import { readPaperclipSkillSyncPreference } from "@paperclipai/adapter-utils/server-utils";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { accessRoutes } from "../routes/access.js";
import { agentRoutes } from "../routes/agents.js";
import { companyRoutes } from "../routes/companies.js";
import { issueRoutes } from "../routes/issues.js";
import { assertCanManageProjectWorkspaceRuntimeServices } from "../routes/workspace-runtime-service-authz.js";
import { accessService } from "../services/access.js";
import { attentionService } from "../services/attention.js";
import { builtInAgentService } from "../services/built-in-agents.js";
import { configureAgentLifecycle } from "../services/agent-lifecycle.js";
import { agentJoinGrantsFromDefaults } from "../services/invite-grants.js";

// GH #16 acceptance, reproduced on main:
//   "Create zero-agent human-led org; add peer agents; direct assignment, human
//    escalation, multi-root chart and external join work. Positive/negative
//    authorization tests pass."
//
// Real routes (companies, access, agents, issues) and real services over an
// embedded Postgres, in one app with a swappable actor. Nothing here changes
// product code. Gaps that exist today are pinned, not fixed.
//
// Helpers reused, pattern by pattern:
//   - embedded Postgres + createDb + swappable-actor express app:
//       access-routes-permissions-upgrade.test.ts, agent-task-hierarchy-depth-routes.test.ts
//   - seeded heartbeat run for an agent_jwt actor: agent-task-hierarchy-depth-routes.test.ts
//   - attention list + ownerless confirmation card: attention-audience-service.test.ts,
//     attention-escalation-owners.test.ts
//   - workspace runtime authz seeding: workspace-runtime-service-authz.test.ts
//   - low-trust agent permissions shape: workspace-runtime-service-authz.test.ts

vi.hoisted(() => {
  process.env.PAPERCLIP_HOME = "/tmp/paperclip-test-home";
  process.env.PAPERCLIP_INSTANCE_ID = "vitest";
  process.env.PAPERCLIP_LOG_DIR = "/tmp/paperclip-test-home/logs";
  process.env.PAPERCLIP_IN_WORKTREE = "false";
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping #16 human-led org acceptance on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

type Db = ReturnType<typeof createDb>;
type Actor = Express.Request["actor"];

const FOUNDER = "founder-user";

type World = {
  companyId: string;
  createStatus: number;
  onboardingStatus: number;
  agentsAtStart: unknown[];
  peerA: string;
  peerB: string;
};

describeEmbeddedPostgres("#16 human-led org acceptance", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let app!: express.Express;
  let currentActor: Actor = { type: "none", source: "none" } as Actor;
  let worldPromise: Promise<World> | null = null;
  let companyCounter = 0;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-human-led-acceptance-");
    db = createDb(tempDb.connectionString);
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = currentActor;
      next();
    });
    // Same mount shape as app.ts: companies under /companies, the rest on /api.
    app.use("/api/companies", companyRoutes(db));
    app.use("/api", accessRoutes(db, {
      deploymentMode: "authenticated",
      deploymentExposure: "private",
      bindHost: "127.0.0.1",
      allowedHostnames: [],
    }));
    app.use("/api", agentRoutes(db));
    app.use("/api", issueRoutes(db, {} as never));
    app.use(errorHandler);
    await db.insert(authUsers).values({
      id: FOUNDER,
      name: "Founder",
      email: "founder@human-led.example.test",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }, 90_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function act(actor: Actor) {
    currentActor = actor;
    return request(app);
  }

  const instanceAdminActor = (): Actor =>
    ({ type: "board", userId: FOUNDER, source: "session", isInstanceAdmin: true } as Actor);

  const founderActor = (companyId: string): Actor =>
    ({
      type: "board",
      userId: FOUNDER,
      source: "session",
      isInstanceAdmin: true,
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "owner", status: "active" }],
    } as Actor);

  const anonymousActor = (): Actor => ({ type: "none", source: "none" } as Actor);

  const peerActor = (companyId: string, agentId: string, runId?: string): Actor =>
    ({
      type: "agent",
      agentId,
      companyId,
      source: "agent_jwt",
      runId,
      onBehalfOfUserId: null,
      onBehalfOfMemberships: [],
    } as Actor);

  async function joinPeerByInvite(companyId: string, name: string) {
    const invite = await act(founderActor(companyId))
      .post(`/api/companies/${companyId}/invites`)
      .send({ allowedJoinTypes: "agent" });
    expect(invite.status, JSON.stringify(invite.body)).toBe(201);
    const accepted = await act(anonymousActor())
      .post(`/api/invites/${invite.body.token}/accept`)
      .send({ requestType: "agent", agentName: name, adapterType: "process" });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(202);
    const approved = await act(founderActor(companyId))
      .post(`/api/companies/${companyId}/join-requests/${accepted.body.id}/approve`)
      .send({});
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.createdAgentId).toBeTruthy();
    const agentId = approved.body.createdAgentId as string;
    // A hire is stored "preparing"/"paused" with lifecycle work queued (agent-lifecycle records.ts).
    // In production the lifecycle worker prepares it in the background and it ends "ready"/"idle",
    // with no human step. Drive that worker here, as budget-enforcement-scoping.test.ts does.
    const worker = configureAgentLifecycle(db, {
      requiredPluginIds: async () => [], runHost: async () => "complete", runPlugin: async () => "complete",
    });
    try { await worker.process(agentId); } finally { await worker.stop(); }
    return agentId;
  }

  async function buildWorld(): Promise<World> {
    const created = await act(instanceAdminActor()).post("/api/companies").send({ name: "Human led" });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const companyId = created.body.id as string;

    const onboarding = await act(founderActor(companyId))
      .patch(`/api/companies/${companyId}`)
      .send({ onboardingCompletedAt: "2026-12-14T09:00:00.000Z" });

    const listed = await act(founderActor(companyId)).get(`/api/companies/${companyId}/agents`);
    const agentsAtStart = Array.isArray(listed.body) ? listed.body : [];

    const peerA = await joinPeerByInvite(companyId, "Peer A");
    const peerB = await joinPeerByInvite(companyId, "Peer B");
    return {
      companyId,
      createStatus: created.status,
      onboardingStatus: onboarding.status,
      agentsAtStart,
      peerA,
      peerB,
    };
  }

  const world = () => (worldPromise ??= buildWorld());

  async function seedRun(companyId: string, agentId: string, issueId: string) {
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      scopeKind: "issue",
      issueId,
      nativeIssueId: issueId,
      status: "running",
      contextSnapshot: { issueId },
    });
    return runId;
  }

  async function seedAssignedIssue(companyId: string, assigneeAgentId: string, status = "in_progress") {
    const id = randomUUID();
    companyCounter += 1;
    await db.insert(issues).values({
      id,
      companyId,
      identifier: `HLO-${900 + companyCounter}`,
      issueNumber: 900 + companyCounter,
      title: `Seeded card ${companyCounter}`,
      status,
      priority: "medium",
      assigneeAgentId,
      originFingerprint: `hlo-fp-${companyCounter}`,
    });
    return id;
  }

  // 1 ----------------------------------------------------------------------
  it("1. a board user creates a zero-agent company, finishes onboarding, and the founder owns responsibility, decisions and budget", async () => {
    const w = await world();
    expect(w.createStatus).toBe(201);
    const [company] = await db.select().from(companies).where(eq(companies.id, w.companyId));
    expect(company!.defaultResponsibleUserId).toBe(FOUNDER);
    expect(company!.defaultDecisionOwnerUserId).toBe(FOUNDER);
    expect(company!.budgetOwnerUserId).toBe(FOUNDER);

    expect(w.onboardingStatus).toBe(200);
    const [finished] = await db.select().from(companies).where(eq(companies.id, w.companyId));
    expect(finished!.onboardingCompletedAt).not.toBeNull();

    expect(w.agentsAtStart).toEqual([]);
  }, 60_000);

  // 2 ----------------------------------------------------------------------
  it("2. two peer agents join by external invite and approval as role general with no manager, so the org has two roots", async () => {
    const w = await world();
    const rows = await db.select().from(agents).where(eq(agents.companyId, w.companyId));
    expect(rows.map((row) => row.id).sort()).toEqual([w.peerA, w.peerB].sort());
    for (const row of rows) {
      expect(row.role).toBe("general");
      expect(row.reportsTo).toBeNull();
      // Joined peers are usable without any human step once the lifecycle worker has prepared them.
      expect(row.status).toBe("idle");
    }

    const access = accessService(db);
    for (const agentId of [w.peerA, w.peerB]) {
      const grants = await access.listPrincipalGrants(w.companyId, "agent", agentId);
      const keys = grants.map((grant) => grant.permissionKey);
      // Joined peers get the new-agent defaults (lib/agent-permissions.ts), company-wide tasks:assign included.
      const assign = grants.find((grant) => grant.permissionKey === "tasks:assign");
      expect(assign, "joined peer holds tasks:assign").toBeTruthy();
      expect(assign!.scope ?? null).toBeNull();
      expect(keys).not.toContain("agents:create");
      expect(keys).not.toContain("users:manage_permissions");
      expect(keys).not.toContain("company:manage_settings");
    }
  }, 60_000);

  it("2b. the org chart route shows two roots with no reports", async () => {
    const w = await world();
    const res = await act(founderActor(w.companyId)).get(`/api/companies/${w.companyId}/org`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toHaveLength(2);
    expect(res.body.map((node: { id: string }) => node.id).sort()).toEqual([w.peerA, w.peerB].sort());
    for (const node of res.body as Array<{ reportsTo?: string | null; reports: unknown[] }>) {
      expect(node.reportsTo ?? null).toBeNull();
      expect(node.reports).toEqual([]);
    }
  }, 60_000);

  // 3 ----------------------------------------------------------------------
  it("3. the board assigns a card to peer A, and peer A reassigns it to peer B", async () => {
    const w = await world();
    const created = await act(founderActor(w.companyId))
      .post(`/api/companies/${w.companyId}/issues`)
      .send({ title: "Direct assignment", status: "backlog", assigneeAgentId: w.peerA });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.assigneeAgentId).toBe(w.peerA);

    const runId = await seedRun(w.companyId, w.peerA, created.body.id);
    const moved = await act(peerActor(w.companyId, w.peerA, runId))
      .patch(`/api/issues/${created.body.id}`)
      .send({ assigneeAgentId: w.peerB });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(moved.body.assigneeAgentId).toBe(w.peerB);

    const [row] = await db.select().from(issues).where(eq(issues.id, created.body.id));
    expect(row!.assigneeAgentId).toBe(w.peerB);
  }, 60_000);

  // 4 ----------------------------------------------------------------------
  it("4. an ownerless card made by a peer escalates to the founder as the decision owner", async () => {
    const w = await world();
    const task = await seedAssignedIssue(w.companyId, w.peerB);
    await db.update(issues).set({ createdByAgentId: w.peerB, originKind: "routine_execution" }).where(eq(issues.id, task));
    const cardId = randomUUID();
    await db.insert(issueThreadInteractions).values({
      id: cardId,
      companyId: w.companyId,
      issueId: task,
      kind: "request_confirmation",
      status: "pending",
      title: "Approve the plan",
      createdByAgentId: w.peerB,
      addresseeUserId: null,
      addresseeAgentId: null,
      payload: { version: 1, prompt: "Approve this plan?" },
    });

    const mine = await attentionService(db).list(w.companyId, { userId: FOUNDER, view: "mine" });
    const card = mine.items.find((item) => item.subject.id === cardId);
    expect(card?.audience).toEqual({ kind: "user", userId: FOUNDER, reason: "escalation_owner" });

    const pool = await attentionService(db).list(w.companyId, { userId: FOUNDER, view: "unassigned" });
    expect(pool.items.some((item) => item.subject.id === cardId)).toBe(false);
  }, 60_000);

  it("4b. a peer hands its card back to the founder who created it", async () => {
    const w = await world();
    const created = await act(founderActor(w.companyId))
      .post(`/api/companies/${w.companyId}/issues`)
      .send({ title: "Needs a human", status: "backlog", assigneeAgentId: w.peerB });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const runId = await seedRun(w.companyId, w.peerB, created.body.id);

    const handed = await act(peerActor(w.companyId, w.peerB, runId))
      .patch(`/api/issues/${created.body.id}`)
      .send({ assigneeAgentId: null, assigneeUserId: FOUNDER });
    expect(handed.status, JSON.stringify(handed.body)).toBe(200);
    expect(handed.body.assigneeUserId).toBe(FOUNDER);
    expect(handed.body.assigneeAgentId).toBeNull();
  }, 60_000);

  // 5 ----------------------------------------------------------------------
  describe("5. authorization", () => {
    it("positive: the founder may change company settings and agent permissions", async () => {
      const w = await world();
      const settings = await act(founderActor(w.companyId))
        .patch(`/api/companies/${w.companyId}`)
        .send({ description: "Run by people and peers" });
      expect(settings.status, JSON.stringify(settings.body)).toBe(200);

      const perms = await act(founderActor(w.companyId))
        .patch(`/api/agents/${w.peerB}/permissions`)
        .send({ canCreateAgents: false, canAssignTasks: true });
      expect(perms.status, JSON.stringify(perms.body)).toBe(200);
    }, 60_000);

    it("negative: a peer is denied company settings", async () => {
      const w = await world();
      const res = await act(peerActor(w.companyId, w.peerA))
        .patch(`/api/companies/${w.companyId}`)
        .send({ description: "Nope" });
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      const [company] = await db.select().from(companies).where(eq(companies.id, w.companyId));
      expect(company!.description).not.toBe("Nope");
    }, 60_000);

    it("negative: a peer without users:manage_permissions cannot patch another agent's permissions", async () => {
      const w = await world();
      const before = await accessService(db).listPrincipalGrants(w.companyId, "agent", w.peerB);
      const res = await act(peerActor(w.companyId, w.peerA))
        .patch(`/api/agents/${w.peerB}/permissions`)
        .send({ canCreateAgents: true, canAssignTasks: true });
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      const after = await accessService(db).listPrincipalGrants(w.companyId, "agent", w.peerB);
      expect(after.map((grant) => grant.permissionKey).sort()).toEqual(before.map((grant) => grant.permissionKey).sort());
      expect(after.map((grant) => grant.permissionKey)).not.toContain("agents:create");
    }, 60_000);

    it("negative: a peer without agents:create cannot link an approval to its own issue", async () => {
      const w = await world();
      const issueId = await seedAssignedIssue(w.companyId, w.peerA);
      const runId = await seedRun(w.companyId, w.peerA, issueId);
      const res = await act(peerActor(w.companyId, w.peerA, runId))
        .post(`/api/issues/${issueId}/approvals`)
        .send({ approvalId: randomUUID() });
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect(res.body.error).toContain("Missing permission to link approvals");
    }, 60_000);

    it("negative: a low-trust peer is denied company_scope:read (company timeline)", async () => {
      const w = await world();
      const projectId = randomUUID();
      await db.insert(projects).values({ id: projectId, companyId: w.companyId, name: "Boundary", status: "in_progress" });
      const lowTrustId = randomUUID();
      await db.insert(agents).values({
        id: lowTrustId,
        companyId: w.companyId,
        name: "Low trust peer",
        role: "general",
        status: "idle",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {
          trustPreset: LOW_TRUST_REVIEW_PRESET,
          authorizationPolicy: {
            trustBoundary: { mode: LOW_TRUST_REVIEW_PRESET, companyId: w.companyId, projectIds: [projectId] },
          },
        },
      });
      const access = accessService(db);
      await access.ensureMembership(w.companyId, "agent", lowTrustId, "member", "active");
      await access.setPrincipalGrants(w.companyId, "agent", lowTrustId, agentJoinGrantsFromDefaults(null, lowTrustId), null);

      const denied = await act(peerActor(w.companyId, lowTrustId)).get(`/api/companies/${w.companyId}/timeline`);
      expect(denied.status, JSON.stringify(denied.body)).toBe(403);
      expect(denied.body.error).toContain("authorization boundary");
    }, 60_000);

    it("positive: a standard peer passes the same company_scope:read read", async () => {
      const w = await world();
      const res = await act(peerActor(w.companyId, w.peerA)).get(`/api/companies/${w.companyId}/timeline`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    }, 60_000);
  });

  // 6 ----------------------------------------------------------------------
  describe("pinned: role shortcuts in a zero-CEO org", () => {
    it("pinned: a peer with no reports manages workspace runtime services only for workspaces linked to its own assigned issues (gap for #16 next slice)", async () => {
      // routes/workspace-runtime-service-authz.ts: the CEO shortcut (:123) never applies and the
      // reporting-subtree lookup (:194) returns only the peer itself, so a peer is confined to
      // workspaces tied to issues assigned to itself. Nobody short of the board has company reach.
      const w = await world();
      const seedWorkspace = async (name: string) => {
        const projectId = randomUUID();
        const projectWorkspaceId = randomUUID();
        await db.insert(projects).values({ id: projectId, companyId: w.companyId, name, status: "in_progress" });
        await db.insert(projectWorkspaces).values({
          id: projectWorkspaceId,
          companyId: w.companyId,
          projectId,
          name: "Primary",
          sourceType: "local_path",
          cwd: `/tmp/paperclip-hlo-${projectWorkspaceId}`,
          isPrimary: true,
        });
        return { projectId, projectWorkspaceId };
      };
      const own = await seedWorkspace("Own workspace");
      const others = await seedWorkspace("Other peer workspace");
      const issueRow = (projectId: string, projectWorkspaceId: string, assigneeAgentId: string, n: number) => ({
        id: randomUUID(),
        companyId: w.companyId,
        projectId,
        projectWorkspaceId,
        title: `Workspace card ${n}`,
        status: "todo",
        priority: "medium",
        assigneeAgentId,
      });
      await db.insert(issues).values(issueRow(own.projectId, own.projectWorkspaceId, w.peerA, 1));
      await db.insert(issues).values(issueRow(others.projectId, others.projectWorkspaceId, w.peerB, 2));

      const req = { actor: { type: "agent", agentId: w.peerA, companyId: w.companyId, source: "agent_key" } } as never;
      await expect(assertCanManageProjectWorkspaceRuntimeServices(db, req, {
        companyId: w.companyId,
        projectWorkspaceId: own.projectWorkspaceId,
      })).resolves.toBeUndefined();
      await expect(assertCanManageProjectWorkspaceRuntimeServices(db, req, {
        companyId: w.companyId,
        projectWorkspaceId: others.projectWorkspaceId,
      })).rejects.toMatchObject({
        status: 403,
        message: "Missing permission to manage workspace runtime services",
      });
    }, 60_000);

    it("pinned: the root-CEO change-grant backfill adds nothing for peer roots, which already hold those grants from joining (not a gap; GH-16 ruling)", async () => {
      // services/built-in-agents.ts ensureRootAgentDefaultChangeGrants (:857) selects only a single
      // root with role ceo, so role-general peer roots yield 0 ensured grants. Peers need none: the
      // standard join grants already give them agents:configure and skills:create
      // (gh16-human-led-orgs-routes.test.ts case 1). Marley, 15 Dec.
      const w = await world();
      const access = accessService(db);
      const keysFor = async (agentId: string) =>
        (await access.listPrincipalGrants(w.companyId, "agent", agentId)).map((grant) => grant.permissionKey).sort();
      const beforeA = await keysFor(w.peerA);
      const beforeB = await keysFor(w.peerB);

      const ensured = await builtInAgentService(db).ensureCompanyDefaultAgentGrants(w.companyId);
      expect(ensured).toBe(0);
      expect(await keysFor(w.peerA)).toEqual(beforeA);
      expect(await keysFor(w.peerB)).toEqual(beforeB);

      // Contrast: the same call for a company with one root CEO ensures the two root change grants.
      const ceoCompanyId = randomUUID();
      await db.insert(companies).values({
        id: ceoCompanyId,
        name: "Has a CEO",
        issuePrefix: "HCE",
        requireBoardApprovalForNewAgents: false,
      });
      await db.insert(agents).values({
        id: randomUUID(),
        companyId: ceoCompanyId,
        name: "CEO",
        role: "ceo",
        status: "idle",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      });
      expect(await builtInAgentService(db).ensureCompanyDefaultAgentGrants(ceoCompanyId)).toBe(2);
    }, 60_000);

    it("pinned: peers that joined by invite on the process adapter get no core skills, because process takes no skills", async () => {
      // GH-16 (Marley, 15 Dec): every agent approved through an invite join now gets the core Paperclip
      // skills when its adapter takes skills (services/core-skill-defaults.ts, the same rule as hiring).
      // These peers use the process adapter, which takes none; a claude_local peer gets them
      // (gh16-human-led-orgs-routes.test.ts case 3).
      const w = await world();
      for (const agentId of [w.peerA, w.peerB]) {
        const [row] = await db.select().from(agents).where(eq(agents.id, agentId));
        const config = (row!.adapterConfig ?? {}) as Record<string, unknown>;
        expect(readPaperclipSkillSyncPreference(config).desiredSkillEntries).toEqual([]);
      }
    }, 60_000);
  });
});
