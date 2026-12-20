// GH-31: a project's own documents, end to end through the routes on a real database. Covers #31's acceptance as an
// API: create a project page and a nested page, edit and restore, link to a task and a decision, an agent updating with
// attribution and stale-write protection, two writes at once, another company refused through read, write, list and
// link, and the Markdown export.
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  companies,
  createDb,
  decisions,
  documentLinks,
  documentRevisions,
  documents,
  heartbeatRuns,
  issues,
  projectDocuments,
  projects,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

type Db = ReturnType<typeof createDb>;
let projectRoutes: typeof import("../routes/projects.js").projectRoutes;

function createApp(db: Db, actor: Express.Request["actor"]) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", projectRoutes(db));
  app.use((error: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error.status ?? 500).json({ error: error.message ?? "Internal server error", details: error.details });
  });
  return app;
}

describePostgres("project documents (GH-31)", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    ({ projectRoutes } = await import("../routes/projects.js"));
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-project-documents-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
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
    await db.delete(companies);
  });

  afterAll(async () => tempDb?.cleanup());

  async function seedCompany(name: string) {
    const company = await db.insert(companies).values({
      name,
      issuePrefix: `P${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    }).returning().then((rows) => rows[0]!);
    const project = await db.insert(projects).values({ companyId: company.id, name: `${name} handbook` })
      .returning().then((rows) => rows[0]!);
    const agent = await db.insert(agents).values({
      companyId: company.id,
      name: `${name} writer`,
      role: "engineer",
      status: "active" as const,
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
    }).returning().then((rows) => rows[0]!);
    const issue = await db.insert(issues).values({
      companyId: company.id,
      identifier: `${company.issuePrefix}-1`,
      title: "Write the runbook",
      status: "todo",
      priority: "medium",
    }).returning().then((rows) => rows[0]!);
    const board = createApp(db, {
      type: "board", userId: `owner-${company.id}`, companyIds: [company.id], source: "local_implicit", isInstanceAdmin: true,
    } as Express.Request["actor"]);
    const agentApp = createApp(db, {
      type: "agent", agentId: agent.id, companyId: company.id, source: "agent_key",
    } as Express.Request["actor"]);
    return { company, project, agent, issue, board, agentApp };
  }

  async function seedDecision(companyId: string, agentId: string, issueId: string) {
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, scopeKind: "issue", issueId, status: "succeeded" } as typeof heartbeatRuns.$inferInsert);
    return db.insert(decisions).values({
      companyId,
      originAgentId: agentId,
      originIssueId: issueId,
      originRunId: runId,
      ruleKey: "docs-trial",
      title: "Adopt the runbook",
      body: "Use this runbook for releases.",
      options: [],
      inputs: [],
      expiresAt: new Date(Date.now() + 86_400_000),
      signedSpec: "docs-trial",
      targetSnapshots: {},
    } as typeof decisions.$inferInsert).returning().then((rows) => rows[0]!);
  }

  it("creates a page and a nested page, edits and restores, links a task and a decision, and exports Markdown", async () => {
    const { project, agent, issue, board, company } = await seedCompany("Docs Co");
    const base = `/api/projects/${project.id}/documents`;

    const parent = await request(board).put(`${base}/runbook`).send({ title: "Runbook", format: "markdown", body: "# Runbook\n\nv1\n" });
    expect(parent.status, JSON.stringify(parent.body)).toBe(201);
    const child = await request(board).put(`${base}/release-steps`)
      .send({ title: "Release steps", format: "markdown", body: "1. Tag\n", parentKey: "runbook" });
    expect(child.status, JSON.stringify(child.body)).toBe(201);
    expect(child.body.parentKey).toBe("runbook");

    const list = await request(board).get(base).expect(200);
    expect(list.body.map((d: { key: string; parentKey: string | null }) => [d.key, d.parentKey]))
      .toEqual([["release-steps", "runbook"], ["runbook", null]]);

    // A page cannot be moved under its own subpage.
    const cycle = await request(board).put(`${base}/runbook`).send({
      title: "Runbook", format: "markdown", body: "# Runbook\n\nv1\n", baseRevisionId: parent.body.latestRevisionId, parentKey: "release-steps",
    });
    expect(cycle.status).toBe(422);

    const v2 = await request(board).put(`${base}/runbook`).send({
      title: "Runbook", format: "markdown", body: "# Runbook\n\nv2\n", baseRevisionId: parent.body.latestRevisionId,
    }).expect(200);
    expect(v2.body.latestRevisionNumber).toBe(2);
    const restored = await request(board).post(`${base}/runbook/revisions/${parent.body.latestRevisionId}/restore`).expect(200);
    expect(restored.body.latestRevisionNumber).toBe(3);
    expect((await request(board).get(`${base}/runbook`).expect(200)).body.body).toBe("# Runbook\n\nv1\n");

    const decision = await seedDecision(company.id, agent.id, issue.id);
    await request(board).post(`${base}/runbook/links`).send({ targetType: "issue", targetId: issue.id }).expect(201);
    const linked = await request(board).post(`${base}/runbook/links`).send({ targetType: "decision", targetId: decision.id }).expect(201);
    expect(linked.body.map((l: { targetType: string; target: { title: string } | null }) => [l.targetType, l.target?.title]))
      .toEqual([["issue", "Write the runbook"], ["decision", "Adopt the runbook"]]);

    const exported = await request(board).get(`${base}/runbook/export.md`).expect(200);
    expect(exported.headers["content-type"]).toContain("text/markdown");
    expect(exported.text).toContain(`id: "${parent.body.id}"`);
    expect(exported.text).toContain(`source: "/api/projects/${project.id}/documents/runbook"`);
    expect(exported.text).toContain(`{ type: "issue", id: "${issue.id}", label: "${issue.identifier}" }`);
    expect(exported.text.endsWith("---\n# Runbook\n\nv1\n")).toBe(true);

    // Deleting the parent keeps the subpage, now at the top level.
    await request(board).delete(`${base}/runbook`).expect(200);
    expect((await request(board).get(`${base}/release-steps`).expect(200)).body.parentKey).toBeNull();
  });

  it("lets an agent find, read and update a page as itself, and refuses a stale write", async () => {
    const { project, agent, board, agentApp } = await seedCompany("Agent Co");
    const base = `/api/projects/${project.id}/documents`;
    const created = await request(board).put(`${base}/onboarding`).send({ title: "Onboarding", format: "markdown", body: "Start with zephyrquill.\n" }).expect(201);

    const found = await request(agentApp).get(`${base}?q=zephyrquill`).expect(200);
    expect(found.body.map((d: { key: string }) => d.key)).toEqual(["onboarding"]);
    const read = await request(agentApp).get(`${base}/onboarding`).expect(200);

    const updated = await request(agentApp).put(`${base}/onboarding`).send({
      title: "Onboarding", format: "markdown", body: "Start with zephyrquill, then the runbook.\n", baseRevisionId: read.body.latestRevisionId,
    });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    expect(updated.body.updatedByAgentId).toBe(agent.id);
    const revisions = await request(agentApp).get(`${base}/onboarding/revisions`).expect(200);
    expect(revisions.body[0]).toMatchObject({ revisionNumber: 2, createdByAgentId: agent.id });

    const stale = await request(agentApp).put(`${base}/onboarding`).send({
      title: "Onboarding", format: "markdown", body: "stale", baseRevisionId: created.body.latestRevisionId,
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toBe("Document was updated by someone else");
  });

  it("gives one of two simultaneous writes the page and the other a 409, every round", async () => {
    const { project, board } = await seedCompany("Race Co");
    const base = `/api/projects/${project.id}/documents`;
    await request(board).put(`${base}/notes`).send({ format: "markdown", body: "v1" }).expect(201);
    for (let round = 0; round < 8; round += 1) {
      const current = (await request(board).get(`${base}/notes`).expect(200)).body;
      const statuses = (await Promise.all(["a", "b"].map((w) => request(board).put(`${base}/notes`)
        .send({ format: "markdown", body: `round ${round} ${w}`, baseRevisionId: current.latestRevisionId }))))
        .map((r) => r.status).sort();
      expect(statuses, `round ${round}`).toEqual([200, 409]);
    }
  });

  it("refuses another company's key for read, write, list, revisions, export and links", async () => {
    const own = await seedCompany("Own Co");
    const other = await seedCompany("Other Co");
    const base = `/api/projects/${own.project.id}/documents`;
    const page = await request(own.board).put(`${base}/secret-plan`).send({ format: "markdown", body: "own only" }).expect(201);

    // A signed-in board user of the other company only (local_implicit would see every company by design).
    const outsider = createApp(db, {
      type: "board", userId: "outsider", companyIds: [other.company.id], source: "session", isInstanceAdmin: false,
    } as Express.Request["actor"]);
    for (const [who, app] of [["other company's agent", other.agentApp], ["other company's board user", outsider]] as const) {
      expect((await request(app).get(base)).status, who).toBe(404);
      expect((await request(app).get(`${base}/secret-plan`)).status, who).toBe(404);
      expect((await request(app).get(`${base}/secret-plan/revisions`)).status, who).toBe(404);
      expect((await request(app).get(`${base}/secret-plan/export.md`)).status, who).toBe(404);
      expect((await request(app).put(`${base}/secret-plan`).send({
        format: "markdown", body: "taken", baseRevisionId: page.body.latestRevisionId,
      })).status, who).toBe(404);
    }
    // Own company cannot link its page to another company's task.
    expect((await request(own.board).post(`${base}/secret-plan/links`).send({ targetType: "issue", targetId: other.issue.id })).status).toBe(404);
    // And the other company's search of its own project shows nothing of ours.
    const theirs = await request(other.board).get(`/api/projects/${other.project.id}/documents?q=own`).expect(200);
    expect(theirs.body).toEqual([]);
    expect((await request(own.board).get(`${base}/secret-plan`).expect(200)).body.body).toBe("own only");
  });
});
