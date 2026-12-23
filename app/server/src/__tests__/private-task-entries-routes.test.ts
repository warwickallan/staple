// GH-360: the audit list and its CSV, the activity feed, the decision counts and the live updates say nothing to a
// signed-in person about a task they may not read. Through the real routes and a real live connection, on a real database.
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { WebSocket } from "ws";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  activityLog, agentApiKeys, agents, approvals, companyMemberships, decisions, documents, heartbeatRuns, issueComments,
  issueDocuments, issues, principalPermissionGrants,
} from "@paperclipai/db";
import { setupLiveEventsWebSocketServer } from "../realtime/live-events-ws.js";
import { activityRoutes } from "../routes/activity.js";
import { decisionRoutes } from "../routes/decisions.js";
import { publishLiveEvent } from "../services/live-events.js";
import { ensureHumanRoleDefaultGrants } from "../services/principal-access-compatibility.js";
import {
  describeEmbeddedPostgres, resetCompanyIssueFixtures, routeApp, seedCompanyWithBoardAccess, useEmbeddedPostgres,
  type BoardActor,
} from "./helpers/route-test-harness.js";

const TITLE = "Quiet reorganisation";
const SAID = "Nobody else knows yet";

describeEmbeddedPostgres("entries about a private task (GH-360)", () => {
  const previous = process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
  beforeAll(() => { process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce"; });
  afterAll(() => {
    if (previous === undefined) delete process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
    else process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = previous;
  });

  const ctx = useEmbeddedPostgres("paperclip-private-entries-", {
    resetEach: async (db) => {
      await db.delete(activityLog);
      await db.delete(decisions);
      await db.delete(approvals);
      await db.delete(issueDocuments);
      await db.delete(documents);
      await db.delete(issueComments);
      await db.delete(heartbeatRuns);
      await db.delete(agentApiKeys);
      await db.delete(issues);
      await db.delete(agents);
      await resetCompanyIssueFixtures(db);
    },
  });

  /** One private and one open task, each with every kind of entry; the private ones are the newest. */
  async function seed() {
    const db = ctx.db;
    const { companyId, userId: ownerId, actor: owner } = await seedCompanyWithBoardAccess(db, "Entry privacy");
    const memberId = `member-${randomUUID()}`;
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: memberId, status: "active", membershipRole: "operator", updatedAt: new Date(),
    });
    await ensureHumanRoleDefaultGrants(db, { companyId, principalId: memberId, membershipRole: "operator", grantedByUserId: null });
    await db.insert(principalPermissionGrants).values([ownerId, memberId].map((principalId) => ({
      companyId, principalType: "user" as const, principalId, permissionKey: "audit:view_agent_actions" as const,
    }))).onConflictDoNothing();
    const member: BoardActor = {
      type: "board", source: "session", userId: memberId, companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "operator", status: "active" }], isInstanceAdmin: false,
    };
    const [agent] = await db.insert(agents).values({
      companyId, name: "Author", role: "engineer", status: "active", adapterType: "process", adapterConfig: {}, runtimeConfig: {},
    }).returning();
    const agentId = agent!.id;

    let second = 0;
    async function entry(entityType: string, entityId: string, action: string, details: Record<string, unknown> | null = null) {
      second += 1;
      await db.insert(activityLog).values({
        companyId, actorType: "agent", actorId: agentId, agentId, action, entityType, entityId, details,
        createdAt: new Date(Date.UTC(2026, 11, 1, 9, 0, second)),
      });
    }
    async function task(name: string, title: string, said: string, privately: boolean) {
      const id = randomUUID();
      await db.insert(issues).values({
        id, companyId, identifier: `ENT-${name}`, title, status: "todo", priority: "medium",
        ...(privately ? { visibility: "private" as const, privacyRootIssueId: id, responsibleUserId: ownerId } : {}),
      });
      const [comment] = await db.insert(issueComments).values({ companyId, issueId: id, authorAgentId: agentId, body: said }).returning();
      const [document] = await db.insert(documents).values({ companyId, title, latestBody: said, createdByAgentId: agentId, updatedByAgentId: agentId }).returning();
      const [link] = await db.insert(issueDocuments).values({ companyId, issueId: id, documentId: document!.id, key: `plan-${name}` }).returning();
      const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "succeeded", contextSnapshot: { issueId: id } }).returning();
      const [decision] = await db.insert(decisions).values({
        companyId, originAgentId: agentId, originIssueId: id, originRunId: run!.id, ruleKey: `rule-${name}`, title, body: said,
        options: [{ id: "yes", label: "Yes", effects: [] }], targetSnapshots: {}, signedSpec: "made up", expiresAt: new Date(Date.now() + 86_400_000),
      }).returning();
      const approvalId = randomUUID();
      await entry("issue", id, `${name}.issue`, { title });
      await entry("issue_comment", comment!.id, `${name}.comment`);
      await entry("issue_document", link!.id, `${name}.document_link`);
      await entry("issue_document", document!.id, `${name}.document`);
      // The entry's own details name no task, so only the decision itself says where it came from.
      await entry("decision", decision!.id, `${name}.decision`);
      await entry("approval", approvalId, `${name}.approval`, { issueId: id });
      return { id, decisionId: decision!.id, secrets: [title, said, id, `ENT-${name}`, comment!.id, link!.id, document!.id, decision!.id, approvalId] };
    }
    await entry("issue", randomUUID(), "gone.issue", { title: "Deleted" });
    await entry("company", companyId, "company.updated");
    const open = await task("open", "Write the runbook", "Anyone may read this", false);
    const secret = await task("secret", TITLE, SAID, true);

    const app = (actor: unknown) => routeApp(db, actor as BoardActor, activityRoutes,
      (database) => decisionRoutes(database, { wakeOriginAgent: async () => undefined }));
    return {
      companyId, ownerId, memberId, agentId, open, secret,
      owner: app(owner), member: app(member), agent: app({ type: "agent", agentId, companyId, source: "agent_jwt" }),
      audit: `/api/companies/${companyId}/audit/agent-actions`, feed: `/api/companies/${companyId}/activity`,
      stats: `/api/companies/${companyId}/decisions/stats?groupBy=ruleKey`,
    };
  }
  const KINDS = ["approval", "decision", "document", "document_link", "comment", "issue"];
  const openActions = [...KINDS.map((kind) => `open.${kind}`), "company.updated", "gone.issue"];
  const allActions = [...KINDS.map((kind) => `secret.${kind}`), ...openActions];
  const actions = (rows: Array<{ action: string }>) => rows.map((row) => row.action);
  function expectSilent(text: string, secrets: string[]) {
    for (const secret of secrets) expect(text).not.toContain(secret);
  }

  it.each(["agents", "all"])("audit list, %s: leaves out a private task's entries and gives nothing away by paging", async (scope) => {
    const f = await seed();
    const url = `${f.audit}?actorScope=${scope}`;
    const whole = await request(f.member).get(url).expect(200);
    expect(actions(whole.body.items)).toEqual(openActions);
    expect(whole.body.nextCursor).toBeNull();
    expectSilent(whole.text, f.secret.secrets);

    // Every page is full until the last, so no gap shows where the private entries were.
    const sizes: number[] = [], paged: string[] = [];
    for (let cursor: string | null = "", n = 0; cursor !== null && n < 10; n += 1) {
      const page: request.Response = await request(f.member).get(`${url}&limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`).expect(200);
      expectSilent(page.text, f.secret.secrets);
      sizes.push(page.body.items.length);
      paged.push(...actions(page.body.items));
      cursor = page.body.nextCursor;
    }
    expect(paged).toEqual(openActions);
    expect(sizes).toEqual([3, 3, 2]);

    // Asking for the task by its id answers as if it didn't exist.
    const missing = await request(f.member).get(`${url}&entityId=${randomUUID()}`).expect(200);
    const asked = await request(f.member).get(`${url}&entityId=${f.secret.id}`).expect(200);
    expect(asked.body).toEqual(missing.body);

    const owner = await request(f.owner).get(url).expect(200);
    expect(actions(owner.body.items)).toEqual(allActions);
    expect(owner.body.items.find((item: { action: string }) => item.action === "secret.comment").entity)
      .toMatchObject({ issue: { title: TITLE }, comment: { excerpt: SAID } });
  });

  it("the CSV follows the same rule, and so does the number of rows it records", async () => {
    const f = await seed();
    const lines = (text: string) => text.trim().split("\r\n").slice(1).map((line) => line.split(",")[1]);
    const member = await request(f.member).get(`${f.audit}.csv`).expect(200);
    expect(lines(member.text)).toEqual(openActions);
    expectSilent(member.text, f.secret.secrets);
    const exported = (await ctx.db.select().from(activityLog)).find((row) => row.action === "audit.exported");
    expect(exported?.details).toMatchObject({ rowCount: openActions.length });
    const owner = await request(f.owner).get(`${f.audit}.csv`).expect(200);
    expect(lines(owner.text)).toEqual(allActions);
    expect(owner.text).toContain(TITLE);
  });

  it("the activity feed leaves them out, decisions and approvals included, and still fills the limit", async () => {
    const f = await seed();
    const feed = await request(f.member).get(f.feed).expect(200);
    expectSilent(feed.text, f.secret.secrets);
    expect(actions(feed.body).filter((action) => action.startsWith("open."))).toEqual(openActions.slice(0, 6));
    expect(actions((await request(f.member).get(`${f.feed}?limit=2`).expect(200)).body)).toEqual(openActions.slice(0, 2));
    for (const kind of ["decision", "approval", "issue_comment"]) {
      const one = await request(f.member).get(`${f.feed}?entityType=${kind}`).expect(200);
      expect(one.body, kind).toHaveLength(1);
      expectSilent(one.text, f.secret.secrets);
    }
    expect(actions((await request(f.owner).get(f.feed).expect(200)).body).filter((action) => action.startsWith("secret."))).toHaveLength(6);
  });

  it("the decision counts leave out decisions from a private task", async () => {
    const f = await seed();
    const member = await request(f.member).get(f.stats).expect(200);
    expect(member.body.totals.proposed).toBe(1);
    expect(member.body.groups.map((group: { ruleKey: string }) => group.ruleKey)).toEqual(["rule-open"]);
    const owner = await request(f.owner).get(f.stats).expect(200);
    expect(owner.body.totals.proposed).toBe(2);
  });

  it("an agent sees what it saw before", async () => {
    const f = await seed();
    const audit = await request(f.agent).get(`${f.audit}?actorScope=all`).expect(200);
    expect(actions(audit.body.items)).toEqual(allActions);
    expect(audit.text).toContain(TITLE);
    const feed = actions((await request(f.agent).get(f.feed).expect(200)).body);
    for (const kind of KINDS.filter((kind) => kind !== "issue")) expect(feed).toContain(`secret.${kind}`);
    expect((await request(f.agent).get(f.stats).expect(200)).body.totals.proposed).toBe(2);
  });

  it("live updates about a private task's decision reach only those who may read the task, and agents", async () => {
    const f = await seed();
    const token = randomUUID();
    await ctx.db.insert(agentApiKeys).values({ companyId: f.companyId, agentId: f.agentId, name: "Live", keyHash: createHash("sha256").update(token).digest("hex") });
    const server = createServer();
    const wss = setupLiveEventsWebSocketServer(server, ctx.db, {
      deploymentMode: "authenticated",
      resolveCloudActor: async (req: IncomingMessage) => {
        const userId = req.headers["x-test-user"];
        return typeof userId === "string" ? { userId, companyIds: [f.companyId] } : null;
      },
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/companies/${f.companyId}/events/ws`;
    const connect = async (headers: Record<string, string>) => {
      const socket = new WebSocket(url, { headers }), got: Array<{ type: string; payload: Record<string, unknown> }> = [];
      socket.on("message", (bytes) => got.push(JSON.parse(bytes.toString())));
      await once(socket, "open");
      return { socket, got };
    };
    const who = {
      owner: await connect({ "x-test-user": f.ownerId }), member: await connect({ "x-test-user": f.memberId }),
      agent: await connect({ authorization: `Bearer ${token}` }),
    };
    try {
      const say = (action: string, entityId: string, details: Record<string, unknown> | null) => publishLiveEvent({
        companyId: f.companyId, type: "activity.logged",
        payload: { actorType: "user", actorId: f.ownerId, action, entityType: "decision", entityId, agentId: null, runId: null, details },
      });
      // Not saved yet: a new decision is announced before its own save ends, so only its details can say.
      const unsaved = { open: randomUUID(), secret: randomUUID() };
      say("decision.cancelled", f.secret.decisionId, null);
      say("decision.cancelled", f.open.decisionId, null);
      say("decision.created", unsaved.secret, { originIssueId: f.secret.id });
      say("decision.created", unsaved.open, { originIssueId: f.open.id });
      const last = randomUUID();
      publishLiveEvent({ companyId: f.companyId, type: "agent.status", payload: { agentId: last, status: "idle" } });
      const decisionsSeen = async ({ got }: (typeof who)["owner"]) => {
        await expect.poll(() => got.some((message) => message.payload.agentId === last)).toBe(true);
        return got.filter((message) => message.payload.entityType === "decision").map((message) => message.payload.entityId);
      };
      const everything = [f.secret.decisionId, f.open.decisionId, unsaved.secret, unsaved.open];
      expect(await decisionsSeen(who.member)).toEqual([f.open.decisionId, unsaved.open]);
      expect(await decisionsSeen(who.owner)).toEqual(everything);
      expect(await decisionsSeen(who.agent)).toEqual(everything);
    } finally {
      for (const { socket } of Object.values(who)) socket.terminate();
      wss.close();
      server.close();
    }
  });
});
