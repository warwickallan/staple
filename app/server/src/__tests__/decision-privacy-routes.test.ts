// GH-334: a signed-in person sees a decision only if they may see the task it came from. Through the real routes on a
// real database, with decisions made by the real service.
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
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
import { decisionRoutes } from "../routes/decisions.js";
import { projectRoutes } from "../routes/projects.js";
import { decisionService } from "../services/decisions.js";
import { ensureHumanRoleDefaultGrants } from "../services/principal-access-compatibility.js";
import {
  describeEmbeddedPostgres,
  resetCompanyIssueFixtures,
  routeApp,
  seedCompanyWithBoardAccess,
  useEmbeddedPostgres,
  type BoardActor,
} from "./helpers/route-test-harness.js";

const PRIVATE_TITLE = "Choose who moves teams";
const options = { wakeOriginAgent: async () => undefined };

describeEmbeddedPostgres("decisions from a private task (GH-334)", () => {
  const previous = { mode: process.env.PAPERCLIP_ISSUE_PRIVACY_MODE, secret: process.env.PAPERCLIP_DECISION_SIGNING_SECRET };
  beforeAll(() => {
    process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce";
    process.env.PAPERCLIP_DECISION_SIGNING_SECRET = "0123456789abcdef0123456789abcdef";
  });
  afterAll(() => {
    for (const [key, value] of [["PAPERCLIP_ISSUE_PRIVACY_MODE", previous.mode], ["PAPERCLIP_DECISION_SIGNING_SECRET", previous.secret]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const ctx = useEmbeddedPostgres("paperclip-decision-privacy-", {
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
    const { companyId, userId: ownerId, actor: owner } = await seedCompanyWithBoardAccess(db, "Decision privacy");
    const memberId = `member-${randomUUID()}`;
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: memberId, status: "active", membershipRole: "operator", updatedAt: new Date(),
    });
    await ensureHumanRoleDefaultGrants(db, { companyId, principalId: memberId, membershipRole: "operator", grantedByUserId: null });
    const member: BoardActor = {
      type: "board", source: "session", userId: memberId, companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "operator", status: "active" }], isInstanceAdmin: false,
    };
    const [agent] = await db.insert(agents).values({
      companyId, name: "Author", role: "engineer", status: "active", adapterType: "process", adapterConfig: {}, runtimeConfig: {},
    }).returning();
    const agentId = agent!.id;
    const privateTaskId = randomUUID();
    const openTaskId = randomUUID();
    const hiddenTaskId = randomUUID();
    const task = { companyId, status: "todo", priority: "medium" };
    await db.insert(issues).values([
      { ...task, id: privateTaskId, identifier: "DCP-1", title: "Quiet reorganisation",
        visibility: "private", privacyRootIssueId: privateTaskId, responsibleUserId: ownerId },
      { ...task, id: openTaskId, identifier: "DCP-2", title: "Write the runbook" },
      { ...task, id: hiddenTaskId, identifier: "DCP-3", title: "Tidied away", hiddenAt: new Date() },
    ]);

    const runs = new Map<string, string>();
    async function decide(title: string, issueId: string, createdAt: string) {
      if (!runs.has(issueId)) {
        const id = randomUUID();
        await db.insert(heartbeatRuns).values({ id, companyId, agentId, status: "running", contextSnapshot: { issueId } });
        runs.set(issueId, id);
      }
      const runId = runs.get(issueId)!;
      const row = await decisionService(db, options).create({
        companyId, actor: { type: "agent", agentId, companyId, runId, source: "agent_jwt" }, agentId, runId, title,
        body: "Made up for this test.", options: [{ id: "yes", label: "Yes", effects: [] }, { id: "no", label: "No", effects: [] }],
      });
      await db.update(decisions).set({ createdAt: new Date(createdAt) }).where(eq(decisions.id, row.id));
      return row.id;
    }
    const app = (actor: unknown) => routeApp(db, actor as BoardActor, (database) => decisionRoutes(database, options), projectRoutes);
    return {
      companyId, privateTaskId, openTaskId, hiddenTaskId, decide,
      owner: app(owner), member: app(member),
      agent: app({ type: "agent", agentId, companyId, source: "agent_jwt" }),
      list: `/api/companies/${companyId}/decisions`,
      status: async (id: string) => (await db.select({ status: decisions.status }).from(decisions).where(eq(decisions.id, id)))[0]?.status,
    };
  }
  const titles = (rows: Array<{ title: string }>) => rows.map((row) => row.title);

  it("leaves a private task's decisions out of the list and still fills the limit", async () => {
    const f = await seed();
    await f.decide("Open one", f.openTaskId, "2026-12-01T09:00:00Z");
    await f.decide("Open two", f.openTaskId, "2026-12-01T10:00:00Z");
    await f.decide("Open three", f.openTaskId, "2026-12-01T11:00:00Z");
    // Five newer private ones, all made at the same instant, so a page of two ends part way through them.
    for (let n = 0; n < 5; n += 1) await f.decide(PRIVATE_TITLE, f.privateTaskId, "2026-12-02T09:00:00Z");

    // The list as the Docs tab's decision picker asks for it, with no filters.
    const picker = await request(f.member).get(f.list).expect(200);
    expect(titles(picker.body)).toEqual(["Open three", "Open two", "Open one"]);
    expect(picker.text).not.toContain(PRIVATE_TITLE);
    expect(picker.text).not.toContain(f.privateTaskId);

    expect(titles((await request(f.member).get(`${f.list}?limit=2`).expect(200)).body)).toEqual(["Open three", "Open two"]);
    expect(titles((await request(f.member).get(`${f.list}?limit=2&status=open`).expect(200)).body)).toEqual(["Open three", "Open two"]);

    // Someone who can open the task sees every one, each once.
    const owner = await request(f.owner).get(f.list).expect(200);
    expect(titles(owner.body)).toEqual([...Array(5).fill(PRIVATE_TITLE), "Open three", "Open two", "Open one"]);
    expect(new Set(owner.body.map((row: { id: string }) => row.id)).size).toBe(8);
  });

  const byId = (app: Awaited<ReturnType<typeof seed>>["owner"], id: string) => ({
    read: () => request(app).get(`/api/decisions/${id}`),
    answer: () => request(app).post(`/api/decisions/${id}/decide`).send({ optionId: "yes" }),
    dismiss: () => request(app).post(`/api/decisions/${id}/dismiss`).send({}),
    cancel: () => request(app).post(`/api/decisions/${id}/cancel`).send({}),
  });

  it.each(["read", "answer", "dismiss", "cancel"] as const)("%s by id: a private task's decision answers as if it didn't exist", async (action) => {
    const f = await seed();
    const id = await f.decide(PRIVATE_TITLE, f.privateTaskId, "2026-12-01T09:00:00Z");
    const missing = await byId(f.member, randomUUID())[action]();
    const hidden = await byId(f.member, id)[action]();
    expect(missing.status).toBe(404);
    expect(hidden.status, JSON.stringify(hidden.body)).toBe(404);
    expect(hidden.body).toEqual(missing.body);
    expect(await f.status(id)).toBe("open");
  });

  it("changes nothing for people who may read the task, or for the agent that asked", async () => {
    const f = await seed();
    // Same outcome for a private task's owner, for a member on an open task, and for a member on a task since hidden.
    for (const [who, app, issueId] of [
      ["owner, private task", f.owner, f.privateTaskId], ["member, open task", f.member, f.openTaskId], ["member, hidden task", f.member, f.hiddenTaskId],
    ] as const) {
      for (const [action, status] of [["read", "open"], ["answer", "decided"], ["dismiss", "decided"], ["cancel", "cancelled"]] as const) {
        const id = await f.decide(`${who}: ${action}`, issueId, "2026-12-01T09:00:00Z");
        const res = await byId(app, id)[action]();
        expect(res.status, `${who}, ${action}: ${JSON.stringify(res.body)}`).toBe(200);
        expect(await f.status(id), `${who}, ${action}`).toBe(status);
      }
      const listed = await request(app).get(f.list).expect(200);
      expect(titles(listed.body).filter((title) => title.startsWith(who)), who).toHaveLength(4);
    }

    const own = await f.decide(PRIVATE_TITLE, f.privateTaskId, "2026-12-01T09:00:00Z");
    await byId(f.agent, own).read().expect(200);
    await byId(f.agent, own).cancel().expect(200);
  });

  it("lets a project page link a decision whose task has since been hidden, as the picker offers it", async () => {
    const f = await seed();
    const id = await f.decide("Tidied decision", f.hiddenTaskId, "2026-12-01T09:00:00Z");
    const [project] = await ctx.db.insert(projects).values({ companyId: f.companyId, name: "Handbook" }).returning();
    const page = `/api/projects/${project!.id}/documents/runbook`;
    await request(f.member).put(page).send({ title: "Runbook", format: "markdown", body: "v1\n" }).expect(201);
    const linked = await request(f.member).post(`${page}/links`).send({ targetType: "decision", targetId: id });
    expect(linked.status, JSON.stringify(linked.body)).toBe(201);
    expect(linked.body[0]).toMatchObject({ private: false, target: { title: "Tidied decision" } });
  });
});
