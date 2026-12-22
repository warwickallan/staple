// GH-330: reading a project does not mean reading every task and decision its pages link to, and a status-only
// recovery run may not write project pages. All through the real routes on a real database, with real run ids.
import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  activityLog,
  agents,
  companyMemberships,
  decisions,
  documentLinks,
  documentRevisions,
  documents,
  heartbeatRuns,
  issues,
  projectDocuments,
  projects,
} from "@paperclipai/db";
import { activityRoutes } from "../routes/activity.js";
import { projectRoutes } from "../routes/projects.js";
import { ensureHumanRoleDefaultGrants } from "../services/principal-access-compatibility.js";
import { STATUS_ONLY_RECOVERY_GUARD_CONTEXT } from "../services/recovery/status-only-context.js";
import {
  describeEmbeddedPostgres,
  resetCompanyIssueFixtures,
  routeApp,
  seedCompanyWithBoardAccess,
  useEmbeddedPostgres,
  type BoardActor,
} from "./helpers/route-test-harness.js";

const PRIVATE_TASK_TITLE = "Quiet reorganisation";
const PRIVATE_DECISION_TITLE = "Choose who moves teams";
const OPEN_TASK_TITLE = "Write the runbook";
const OPEN_DECISION_TITLE = "Adopt the runbook";

describeEmbeddedPostgres("project documents: private links and status-only runs (GH-330)", () => {
  const previousPrivacyMode = process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
  beforeAll(() => {
    process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce";
  });
  afterAll(() => {
    if (previousPrivacyMode === undefined) delete process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
    else process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = previousPrivacyMode;
  });

  const ctx = useEmbeddedPostgres("paperclip-project-documents-privacy-", {
    resetEach: async (db) => {
      await db.delete(activityLog);
      await db.delete(documentLinks);
      await db.delete(projectDocuments);
      await db.delete(documentRevisions);
      await db.delete(documents);
      await db.delete(decisions);
      await db.delete(heartbeatRuns);
      await db.delete(issues);
      await db.delete(projects);
      await db.delete(agents);
      await resetCompanyIssueFixtures(db);
    },
  });

  async function seed() {
    const db = ctx.db;
    const { companyId, userId: ownerId, actor: owner } = await seedCompanyWithBoardAccess(db, "Docs privacy");
    const memberId = `member-${randomUUID()}`;
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: memberId, status: "active", membershipRole: "operator", updatedAt: new Date(),
    });
    await ensureHumanRoleDefaultGrants(db, { companyId, principalId: memberId, membershipRole: "operator", grantedByUserId: null });
    const member: BoardActor = {
      type: "board", source: "session", userId: memberId, companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "operator", status: "active" }], isInstanceAdmin: false,
    };
    const [project] = await db.insert(projects).values({ companyId, name: "Handbook" }).returning();
    const agentRow = (name: string) => ({ companyId, name, role: "engineer", status: "active" as const, adapterType: "process", adapterConfig: {}, runtimeConfig: {} });
    const [author] = await db.insert(agents).values(agentRow("Author")).returning();
    const [otherAgent] = await db.insert(agents).values(agentRow("Other")).returning();

    const privateTaskId = randomUUID();
    const openTaskId = randomUUID();
    await db.insert(issues).values([
      { id: privateTaskId, companyId, identifier: "DPV-1", title: PRIVATE_TASK_TITLE, status: "todo", priority: "medium",
        visibility: "private", privacyRootIssueId: privateTaskId, responsibleUserId: ownerId },
      { id: openTaskId, companyId, identifier: "DPV-2", title: OPEN_TASK_TITLE, status: "todo", priority: "medium" },
    ]);

    async function seedRun(agentId: string, issueId: string, contextSnapshot: Record<string, unknown>) {
      const id = randomUUID();
      await db.insert(heartbeatRuns).values({
        id, companyId, agentId, scopeKind: "issue", issueId, status: "running", contextSnapshot,
      } as typeof heartbeatRuns.$inferInsert);
      return id;
    }
    async function seedDecision(title: string, issueId: string) {
      const [row] = await db.insert(decisions).values({
        companyId, originAgentId: author!.id, originIssueId: issueId, originRunId: await seedRun(author!.id, issueId, {}),
        ruleKey: "docs-privacy", title, body: "Made up for this test.", options: [], inputs: [],
        expiresAt: new Date(Date.now() + 86_400_000), signedSpec: "docs-privacy", targetSnapshots: {},
      } as typeof decisions.$inferInsert).returning();
      return row!.id;
    }
    const privateDecisionId = await seedDecision(PRIVATE_DECISION_TITLE, privateTaskId);
    const openDecisionId = await seedDecision(OPEN_DECISION_TITLE, openTaskId);

    const agentApp = (agentId: string, runId?: string) => routeApp(db, {
      type: "agent", agentId, companyId, runId, source: "agent_jwt",
    } as unknown as BoardActor, projectRoutes);
    return {
      companyId, seedRun, agentApp,
      author: author!, otherAgent: otherAgent!,
      privateTaskId, openTaskId, privateDecisionId, openDecisionId,
      owner: routeApp(db, owner, projectRoutes, activityRoutes),
      member: routeApp(db, member, projectRoutes, activityRoutes),
      base: `/api/projects/${project!.id}/documents`,
    };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;

  async function seedLinkedPage(f: Fixture) {
    await request(f.owner).put(`${f.base}/runbook`).send({ title: "Runbook", format: "markdown", body: "v1\n" }).expect(201);
    for (const [targetType, targetId] of [
      ["issue", f.privateTaskId], ["issue", f.openTaskId], ["decision", f.privateDecisionId], ["decision", f.openDecisionId],
    ]) {
      const res = await request(f.owner).post(`${f.base}/runbook/links`).send({ targetType, targetId });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
    }
  }

  function expectNothingPrivate(f: Fixture, text: string, where: string) {
    for (const secret of [f.privateTaskId, "DPV-1", PRIVATE_TASK_TITLE, f.privateDecisionId, PRIVATE_DECISION_TITLE]) {
      expect(text, `${where} gives away ${secret}`).not.toContain(secret);
    }
  }
  type Link = { id: string; targetType: string; targetId: string | null; private: boolean; target: { title: string } | null };
  const titles = (links: Link[]) => links.map((l) => [l.targetType, l.private ? "private" : l.target?.title]);

  it("hides a private task, and a decision on one, from a reader who can't open them, in every answer", async () => {
    const f = await seed();
    await seedLinkedPage(f);
    const hidden = [["issue", "private"], ["issue", OPEN_TASK_TITLE], ["decision", "private"], ["decision", OPEN_DECISION_TITLE]];

    const read = await request(f.member).get(`${f.base}/runbook`).expect(200);
    expectNothingPrivate(f, read.text, "page read");
    expect(titles(read.body.links)).toEqual(hidden);
    expect(read.body.links[0]).toMatchObject({ targetId: null, target: null });

    const exported = await request(f.member).get(`${f.base}/runbook/export.md`).expect(200);
    expectNothingPrivate(f, exported.text, "Markdown export");
    expect(exported.text).toContain('{ type: "issue", label: "Private task" }');
    expect(exported.text).toContain('{ type: "decision", label: "Private decision" }');
    expect(exported.text).toContain(`{ type: "issue", id: "${f.openTaskId}", label: "DPV-2" }`);

    for (const path of ["", "/runbook/revisions"]) {
      expectNothingPrivate(f, (await request(f.member).get(`${f.base}${path}`).expect(200)).text, `GET ${path}`);
    }

    // The answers to adding and removing a link carry the whole list too.
    const relinked = await request(f.member).post(`${f.base}/runbook/links`).send({ targetType: "issue", targetId: f.openTaskId }).expect(200);
    expectNothingPrivate(f, relinked.text, "add link");
    const unlinked = await request(f.member).delete(`${f.base}/runbook/links/${read.body.links[3].id}`).expect(200);
    expectNothingPrivate(f, unlinked.text, "remove link");
    expect(titles(unlinked.body)).toEqual(hidden.slice(0, 3));

    // So does the activity feed, which every member can read.
    const activity = await request(f.member).get(`/api/companies/${f.companyId}/activity?entityType=project`).expect(200);
    expect(activity.body.filter((row: { action: string }) => row.action === "project.document_linked")).toHaveLength(4);
    expectNothingPrivate(f, activity.text, "activity feed");

    // Whoever can open them sees what they always did.
    const owner = await request(f.owner).get(`${f.base}/runbook`).expect(200);
    expect(titles(owner.body.links)).toEqual([["issue", PRIVATE_TASK_TITLE], ["issue", OPEN_TASK_TITLE], ["decision", PRIVATE_DECISION_TITLE]]);
    expect(owner.body.links[0]).toMatchObject({ targetId: f.privateTaskId, target: { id: f.privateTaskId, identifier: "DPV-1" } });
    expect((await request(f.owner).get(`${f.base}/runbook/export.md`).expect(200)).text)
      .toContain(`{ type: "issue", id: "${f.privateTaskId}", label: "DPV-1" }`);
  });

  it("shows an agent only its own decisions, as reading the decision itself does", async () => {
    const f = await seed();
    await seedLinkedPage(f);
    const other = await request(f.agentApp(f.otherAgent.id)).get(`${f.base}/runbook`).expect(200);
    expectNothingPrivate(f, other.text, "another agent's page read");
    expect(other.text).not.toContain(OPEN_DECISION_TITLE);
    expect(other.text).not.toContain(f.openDecisionId);
    expect(titles(other.body.links)[1]).toEqual(["issue", OPEN_TASK_TITLE]);

    const author = await request(f.agentApp(f.author.id)).get(`${f.base}/runbook`).expect(200);
    expect(titles(author.body.links)[3]).toEqual(["decision", OPEN_DECISION_TITLE]);
  });

  it("answers a link to something the caller can't read exactly as if it didn't exist", async () => {
    const f = await seed();
    await request(f.owner).put(`${f.base}/runbook`).send({ title: "Runbook", format: "markdown", body: "v1\n" }).expect(201);
    for (const [targetType, targetId] of [["issue", f.privateTaskId], ["decision", f.privateDecisionId]]) {
      const missing = await request(f.member).post(`${f.base}/runbook/links`).send({ targetType, targetId: randomUUID() });
      const unreadable = await request(f.member).post(`${f.base}/runbook/links`).send({ targetType, targetId });
      expect(missing.status, targetType).toBe(404);
      expect(unreadable.status, targetType).toBe(404);
      expect(unreadable.body, targetType).toEqual(missing.body);
    }
    expect(await ctx.db.select().from(documentLinks)).toEqual([]);

    // Already linked by someone who can read it: still the same answer, not "already there".
    await request(f.owner).post(`${f.base}/runbook/links`).send({ targetType: "issue", targetId: f.privateTaskId }).expect(201);
    await request(f.member).post(`${f.base}/runbook/links`).send({ targetType: "issue", targetId: f.privateTaskId }).expect(404);
  });

  it("refuses a status-only recovery run on every write, and lets an ordinary run make the same ones", async () => {
    const f = await seed();
    const v1 = await request(f.owner).put(`${f.base}/runbook`).send({ title: "Runbook", format: "markdown", body: "v1\n" }).expect(201);
    const v2 = await request(f.owner).put(`${f.base}/runbook`)
      .send({ title: "Runbook", format: "markdown", body: "v2\n", baseRevisionId: v1.body.latestRevisionId }).expect(200);
    const linked = await request(f.owner).post(`${f.base}/runbook/links`).send({ targetType: "issue", targetId: f.openTaskId }).expect(201);
    const linkId = linked.body[0].id as string;

    const writes = (app: Fixture["owner"]) => [
      ["create", 201, () => request(app).put(`${f.base}/notes`).send({ title: "Notes", format: "markdown", body: "new\n" })],
      ["save", 200, () => request(app).put(`${f.base}/runbook`)
        .send({ title: "Runbook", format: "markdown", body: "v3\n", baseRevisionId: v2.body.latestRevisionId })],
      ["restore", 200, () => request(app).post(`${f.base}/runbook/revisions/${v1.body.latestRevisionId}/restore`)],
      ["remove link", 200, () => request(app).delete(`${f.base}/runbook/links/${linkId}`)],
      ["add link", 201, () => request(app).post(`${f.base}/runbook/links`).send({ targetType: "issue", targetId: f.openTaskId })],
      ["delete", 200, () => request(app).delete(`${f.base}/runbook`)],
    ] as const;

    const statusOnly = f.agentApp(f.author.id, await f.seedRun(f.author.id, f.openTaskId, { ...STATUS_ONLY_RECOVERY_GUARD_CONTEXT }));
    for (const [name, , send] of writes(statusOnly)) {
      const res = await send();
      expect(res.status, `${name}: ${JSON.stringify(res.body)}`).toBe(403);
      expect(res.body.error, name).toBe("Status-only recovery runs cannot update project documents");
    }
    const after = await request(statusOnly).get(`${f.base}/runbook`).expect(200);
    expect(after.body).toMatchObject({ body: "v2\n", latestRevisionNumber: 2 });
    expect(after.body.links.map((l: Link) => l.id)).toEqual([linkId]);
    await request(statusOnly).get(`${f.base}/notes`).expect(404);

    const ordinary = f.agentApp(f.author.id, await f.seedRun(f.author.id, f.openTaskId, {}));
    for (const [name, status, send] of writes(ordinary)) {
      const res = await send();
      expect(res.status, `${name}: ${JSON.stringify(res.body)}`).toBe(status);
    }
  });
});
