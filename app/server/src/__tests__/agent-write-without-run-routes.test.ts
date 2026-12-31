import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq, isNull, ne } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agentApiKeys,
  agents,
  agentWakeupRequests,
  authUsers,
  boardApiKeys,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueComments,
  issues,
  principalPermissionGrants,
} from "@paperclipai/db";
import { LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { createApp } from "../app.js";
import {
  RUNLESS_ISSUE_WRITE_BURST_LIMIT,
  RUNLESS_ISSUE_WRITE_BURST_WINDOW_MS,
} from "../services/cross-issue-influence-limit.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { createStorageService } from "../storage/service.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) {
  console.warn(`Skipping agent write without run route tests: ${support.reason}`);
}

const ADAPTER = "agent_write_without_run_fixture";
const HEARTBEAT = {
  enabled: false,
  wakeOnDemand: false,
  wakeOnAssignment: false,
  intervalSec: 0,
  maxConcurrentRuns: 1,
};
// Wake-enabled peer (Rook, PR 92): wakes on demand and on assignment, so only the
// runless-write rule can keep it asleep. The timer stays off so nothing else wakes it.
const WAKE_ENABLED_HEARTBEAT = {
  enabled: false,
  wakeOnDemand: true,
  wakeOnAssignment: true,
  intervalSec: 0,
  maxConcurrentRuns: 1,
};
const hash = (token: string) => createHash("sha256").update(token).digest("hex");

/**
 * Verifies GH-49: an explicitly board-granted active agent seat can comment on
 * and update same-company cards with its agent key and no heartbeat run, while
 * ungranted/revoked/restricted actors stay fail-closed, audit entries preserve
 * real attribution (`runId: null`), no unintended wakes occur, and the 10-minute
 * burst guard (60) is enforced separately from the per-run cap (20).
 */
describePostgres("agent card writes without a heartbeat run (tasks:write_without_run)", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let home: string;
  let previousHome: string | undefined;
  let previousDatabaseUrl: string | undefined;
  let server: Server | undefined;
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  let baseUrl = "";
  const startedRuns: string[] = [];

  const companyAId = randomUUID();
  const companyBId = randomUUID();
  const boardUserId = `board-owner-${randomUUID()}`;
  const viewerUserId = `board-viewer-${randomUUID()}`;

  const writerId = randomUUID();
  const peerId = randomUUID();
  const lowTrustId = randomUUID();
  const foreignAgentId = randomUUID();
  const wakePeerId = randomUUID();

  const activeRunId = randomUUID();
  const wakeTestRunId = randomUUID();
  const wakePeerIssueId = randomUUID();
  const wakeReassignIssueId = randomUUID();
  const wakeRunBackedIssueId = randomUUID();
  const ownOpenIssueId = randomUUID();
  const ownUnlockedInProgressId = randomUUID();
  const ownLockedInProgressId = randomUUID();
  const unassignedIssueId = randomUUID();
  const peerOpenIssueId = randomUUID();
  const doneIssueId = randomUUID();
  const dmThreadId = randomUUID();
  const foreignIssueId = randomUUID();

  const boardToken = `pcp_board_${randomUUID()}`;
  const writerToken = `pcp_agent_${randomUUID()}`;
  const viewerBoundToken = `pcp_agent_viewer_${randomUUID()}`;
  const skillTestToken = `pcp_agent_skill_${randomUUID()}`;
  const taskBridgeToken = `pcp_agent_bridge_${randomUUID()}`;
  const lowTrustToken = `pcp_agent_low_${randomUUID()}`;

  beforeAll(async () => {
    previousHome = process.env.PAPERCLIP_HOME;
    previousDatabaseUrl = process.env.DATABASE_URL;
    home = await mkdtemp(join(tmpdir(), "agent-write-without-run-"));
    process.env.PAPERCLIP_HOME = home;
    delete process.env.DATABASE_URL;
    database = await startEmbeddedPostgresTestDatabase("agent-write-without-run-");
    db = createDb(database.connectionString);

    registerServerAdapter({
      type: ADAPTER,
      supportsLocalAgentJwt: false,
      execute: async (input) => {
        startedRuns.push(input.runId);
        return { exitCode: 0, signal: null, timedOut: false, resultJson: {} };
      },
      testEnvironment: async () => ({
        adapterType: ADAPTER,
        status: "pass",
        checks: [],
        testedAt: new Date().toISOString(),
      }),
    });

    await db.insert(companies).values([
      {
        id: companyAId,
        name: "Chat Write Co",
        issuePrefix: `CW${companyAId.slice(0, 4).toUpperCase()}`,
        defaultResponsibleUserId: boardUserId,
      },
      {
        id: companyBId,
        name: "Foreign Co",
        issuePrefix: `FC${companyBId.slice(0, 4).toUpperCase()}`,
        defaultResponsibleUserId: boardUserId,
      },
    ]);

    await db.insert(authUsers).values([
      {
        id: boardUserId,
        name: "Owner",
        email: `${boardUserId}@example.test`,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: viewerUserId,
        name: "Viewer",
        email: `${viewerUserId}@example.test`,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);

    await db.insert(companyMemberships).values([
      {
        companyId: companyAId,
        principalType: "user",
        principalId: boardUserId,
        status: "active",
        membershipRole: "owner",
      },
      {
        companyId: companyAId,
        principalType: "user",
        principalId: viewerUserId,
        status: "active",
        membershipRole: "viewer",
      },
      {
        companyId: companyBId,
        principalType: "user",
        principalId: boardUserId,
        status: "active",
        membershipRole: "owner",
      },
      {
        companyId: companyAId,
        principalType: "agent",
        principalId: writerId,
        status: "active",
        membershipRole: "member",
      },
      {
        companyId: companyAId,
        principalType: "agent",
        principalId: peerId,
        status: "active",
        membershipRole: "member",
      },
      {
        companyId: companyAId,
        principalType: "agent",
        principalId: lowTrustId,
        status: "active",
        membershipRole: "member",
      },
      {
        companyId: companyBId,
        principalType: "agent",
        principalId: foreignAgentId,
        status: "active",
        membershipRole: "member",
      },
      {
        companyId: companyAId,
        principalType: "agent",
        principalId: wakePeerId,
        status: "active",
        membershipRole: "member",
      },
    ]);

    await db.insert(agents).values([
      {
        id: writerId,
        companyId: companyAId,
        name: "Writer Seat",
        adapterType: ADAPTER,
        status: "idle",
        adapterConfig: {},
        runtimeConfig: { heartbeat: HEARTBEAT },
      },
      {
        id: peerId,
        companyId: companyAId,
        name: "Peer Seat",
        adapterType: ADAPTER,
        status: "idle",
        adapterConfig: {},
        runtimeConfig: { heartbeat: HEARTBEAT },
      },
      {
        id: lowTrustId,
        companyId: companyAId,
        name: "Low Trust Seat",
        adapterType: ADAPTER,
        status: "idle",
        adapterConfig: {},
        runtimeConfig: { heartbeat: HEARTBEAT },
        permissions: {
          trustPreset: LOW_TRUST_REVIEW_PRESET,
          authorizationPolicy: {
            trustBoundary: {
              mode: LOW_TRUST_REVIEW_PRESET,
              companyId: companyAId,
              issueIds: [ownOpenIssueId],
            },
          },
        },
      },
      {
        id: foreignAgentId,
        companyId: companyBId,
        name: "Foreign Seat",
        adapterType: ADAPTER,
        status: "idle",
        adapterConfig: {},
        runtimeConfig: { heartbeat: HEARTBEAT },
      },
      {
        id: wakePeerId,
        companyId: companyAId,
        name: "Wake-Enabled Peer Seat",
        adapterType: ADAPTER,
        status: "idle",
        adapterConfig: {},
        runtimeConfig: { heartbeat: WAKE_ENABLED_HEARTBEAT },
      },
    ]);

    await db.insert(heartbeatRuns).values([
      {
        id: activeRunId,
        companyId: companyAId,
        agentId: writerId,
        status: "running",
        responsibleUserId: boardUserId,
        contextSnapshot: { issueId: ownLockedInProgressId },
      },
      {
        // A separate live run for the run-backed wake check, so the cap test's
        // per-run counter on activeRunId is untouched.
        id: wakeTestRunId,
        companyId: companyAId,
        agentId: writerId,
        status: "running",
        responsibleUserId: boardUserId,
        contextSnapshot: { issueId: ownOpenIssueId },
      },
    ]);

    await db.insert(issues).values([
      {
        id: ownOpenIssueId,
        companyId: companyAId,
        title: "Writer todo card",
        status: "todo",
        assigneeAgentId: writerId,
        responsibleUserId: boardUserId,
        issueNumber: 1,
      },
      {
        id: ownUnlockedInProgressId,
        companyId: companyAId,
        title: "Writer unlocked in_progress card",
        status: "in_progress",
        assigneeAgentId: writerId,
        checkoutRunId: null,
        executionRunId: null,
        responsibleUserId: boardUserId,
        issueNumber: 2,
      },
      {
        id: ownLockedInProgressId,
        companyId: companyAId,
        title: "Writer live-run in_progress card",
        status: "in_progress",
        assigneeAgentId: writerId,
        checkoutRunId: activeRunId,
        executionRunId: activeRunId,
        responsibleUserId: boardUserId,
        issueNumber: 3,
      },
      {
        id: unassignedIssueId,
        companyId: companyAId,
        title: "Unassigned card",
        status: "todo",
        assigneeAgentId: null,
        responsibleUserId: boardUserId,
        issueNumber: 4,
      },
      {
        id: peerOpenIssueId,
        companyId: companyAId,
        title: "Peer todo card",
        status: "todo",
        assigneeAgentId: peerId,
        responsibleUserId: boardUserId,
        issueNumber: 5,
      },
      {
        id: doneIssueId,
        companyId: companyAId,
        title: "Completed peer card",
        status: "done",
        assigneeAgentId: peerId,
        responsibleUserId: boardUserId,
        issueNumber: 6,
      },
      {
        id: dmThreadId,
        companyId: companyAId,
        title: "DM conversation thread",
        status: "in_progress",
        assigneeAgentId: writerId,
        conversationAgentId: writerId,
        conversationUserId: boardUserId,
        conversationState: "active",
        responsibleUserId: boardUserId,
        issueNumber: 7,
      },
      {
        id: wakePeerIssueId,
        companyId: companyAId,
        title: "Wake-enabled peer todo card",
        status: "todo",
        assigneeAgentId: wakePeerId,
        responsibleUserId: boardUserId,
        issueNumber: 8,
      },
      {
        id: wakeReassignIssueId,
        companyId: companyAId,
        title: "Unassigned card to hand to the wake-enabled peer",
        status: "todo",
        assigneeAgentId: null,
        responsibleUserId: boardUserId,
        issueNumber: 9,
      },
      {
        id: wakeRunBackedIssueId,
        companyId: companyAId,
        title: "Wake-enabled peer card for the run-backed check",
        status: "todo",
        assigneeAgentId: wakePeerId,
        responsibleUserId: boardUserId,
        issueNumber: 10,
      },
      {
        id: foreignIssueId,
        companyId: companyBId,
        title: "Foreign card",
        status: "todo",
        assigneeAgentId: foreignAgentId,
        responsibleUserId: boardUserId,
        issueNumber: 1,
      },
    ]);

    await db.insert(agentApiKeys).values([
      {
        companyId: companyAId,
        agentId: writerId,
        name: "Writer chat key",
        keyHash: hash(writerToken),
        responsibleUserId: boardUserId,
      },
      {
        companyId: companyAId,
        agentId: writerId,
        name: "Viewer-bound key",
        keyHash: hash(viewerBoundToken),
        responsibleUserId: viewerUserId,
      },
      {
        companyId: companyAId,
        agentId: writerId,
        name: "Skill test key",
        keyHash: hash(skillTestToken),
        responsibleUserId: boardUserId,
        scopeConfig: { kind: "skill_test", issueId: ownOpenIssueId },
      },
      {
        companyId: companyAId,
        agentId: writerId,
        name: "Task bridge key",
        keyHash: hash(taskBridgeToken),
        responsibleUserId: boardUserId,
        scopeConfig: { kind: "task_bridge", parentIssueId: ownOpenIssueId },
      },
      {
        companyId: companyAId,
        agentId: lowTrustId,
        name: "Low trust key",
        keyHash: hash(lowTrustToken),
        responsibleUserId: boardUserId,
      },
    ]);

    await db.insert(boardApiKeys).values({
      userId: boardUserId,
      name: "Board",
      keyHash: hash(boardToken),
    });

    await db.insert(principalPermissionGrants).values({
      companyId: companyAId,
      principalType: "user",
      principalId: boardUserId,
      permissionKey: "users:manage_permissions",
      scope: null,
      grantedByUserId: boardUserId,
    });

    app = await createApp(db, {
      uiMode: "none",
      serverPort: 0,
      bindHost: "127.0.0.1",
      allowedHostnames: ["127.0.0.1"],
      deploymentMode: "authenticated",
      deploymentExposure: "private",
      authReady: true,
      companyDeletionEnabled: false,
      managedPluginAutoInstall: [],
      storageService: createStorageService(createLocalDiskStorageProvider(home)),
      decisionServiceOptions: { wakeOriginAgent: async () => null },
    });
    await app.locals.bundledPluginsStartup;
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server!.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No HTTP test address");
    baseUrl = `http://127.0.0.1:${address.port}`;
  }, 180_000);

  afterAll(async () => {
    unregisterServerAdapter(ADAPTER);
    await app?.locals.paperclipShutdown?.();
    if (server) {
      await new Promise<void>((resolve, reject) =>
        server!.close((error) => (error ? reject(error) : resolve())),
      );
    }
    await db?.$client.end({ timeout: 5 });
    await database?.cleanup();
    if (home) await rm(home, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.PAPERCLIP_HOME;
    else process.env.PAPERCLIP_HOME = previousHome;
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
  }, 60_000);

  async function requestJson(
    method: "POST" | "PATCH",
    path: string,
    token: string,
    body: Record<string, unknown>,
    extraHeaders: Record<string, string> = {},
  ) {
    const response = await fetch(`${baseUrl}/api${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = null;
    }
    return { status: response.status, body: parsed, text, headers: response.headers };
  }

  it("refuses runless comments and updates by default when tasks:write_without_run is not granted", async () => {
    const commentDenied = await requestJson(
      "POST",
      `/issues/${ownOpenIssueId}/comments`,
      writerToken,
      { body: "Should fail without grant" },
    );
    expect(commentDenied.status, commentDenied.text).toBe(403);
    expect(commentDenied.body?.details).toMatchObject({
      code: "cross_issue_influence_run_context_required",
    });

    const patchUpdateDenied = await requestJson(
      "PATCH",
      `/issues/${ownOpenIssueId}`,
      writerToken,
      { title: "Denied title" },
    );
    expect(patchUpdateDenied.status, patchUpdateDenied.text).toBe(403);
    expect(patchUpdateDenied.body?.details).toMatchObject({
      code: "cross_issue_influence_run_context_required",
    });

    const patchCommentDenied = await requestJson(
      "PATCH",
      `/issues/${ownOpenIssueId}`,
      writerToken,
      { comment: "Denied patch comment" },
    );
    expect(patchCommentDenied.status, patchCommentDenied.text).toBe(403);
    expect(patchCommentDenied.body?.details).toMatchObject({
      code: "cross_issue_influence_run_context_required",
    });

    const existingComments = await db
      .select()
      .from(issueComments)
      .where(eq(issueComments.issueId, ownOpenIssueId));
    expect(existingComments).toHaveLength(0);
    expect(startedRuns).toHaveLength(0);
  }, 60_000);

  it("allows granted agent seat to comment and update cards without a run, audits as agent with runId null, and triggers no unintended wakes", async () => {
    const granted = await requestJson(
      "PATCH",
      `/agents/${writerId}/permission-grants`,
      boardToken,
      { permissionKey: "tasks:write_without_run", enabled: true },
    );
    expect(granted.status, granted.text).toBe(200);

    // 1. Comment on own card (including an @mention of peerId).
    const ownComment = await requestJson(
      "POST",
      `/issues/${ownOpenIssueId}/comments`,
      writerToken,
      { body: `Progress from chat [Peer](agent://${peerId})` },
    );
    expect(ownComment.status, ownComment.text).toBe(201);
    expect(ownComment.body).toMatchObject({
      authorAgentId: writerId,
      createdByRunId: null,
      onBehalfOfUserId: boardUserId,
    });

    // 2. PATCH update on own unlocked in_progress card without runId.
    const ownInProgressUpdate = await requestJson(
      "PATCH",
      `/issues/${ownUnlockedInProgressId}`,
      writerToken,
      { title: "Updated from external chat", description: "Fresh notes" },
    );
    expect(ownInProgressUpdate.status, ownInProgressUpdate.text).toBe(200);
    expect(ownInProgressUpdate.body).toMatchObject({
      id: ownUnlockedInProgressId,
      title: "Updated from external chat",
    });

    // 3. PATCH field update + comment on unassigned card.
    const unassignedUpdate = await requestJson(
      "PATCH",
      `/issues/${unassignedIssueId}`,
      writerToken,
      { priority: "high", comment: "Triaged from external chat" },
    );
    expect(unassignedUpdate.status, unassignedUpdate.text).toBe(200);

    // Self-comments (even with @mentions), own PATCHes, and unassigned writes
    // produce zero wake requests of any kind.
    expect(
      await db
        .select()
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.companyId, companyAId)),
    ).toHaveLength(0);

    // 4. Comment on peer's todo card and on a done card. Neither dispatches a wake.
    const peerComment = await requestJson(
      "POST",
      `/issues/${peerOpenIssueId}/comments`,
      writerToken,
      { body: "Coordination note from chat" },
    );
    expect(peerComment.status, peerComment.text).toBe(201);

    const doneComment = await requestJson(
      "POST",
      `/issues/${doneIssueId}/comments`,
      writerToken,
      { body: "Post-close note from chat" },
    );
    expect(doneComment.status, doneComment.text).toBe(201);

    // Audit checks: real agent attribution, responsibleUserId set, runId: null.
    const commentAudit = await db
      .select()
      .from(activityLog)
      .where(and(
        eq(activityLog.companyId, companyAId),
        eq(activityLog.entityId, ownOpenIssueId),
        eq(activityLog.action, "issue.comment_added"),
      ));
    expect(commentAudit).toHaveLength(1);
    expect(commentAudit[0]).toMatchObject({
      actorType: "agent",
      actorId: writerId,
      agentId: writerId,
      runId: null,
      responsibleUserId: boardUserId,
    });

    const updateAudit = await db
      .select()
      .from(activityLog)
      .where(and(
        eq(activityLog.companyId, companyAId),
        eq(activityLog.entityId, ownUnlockedInProgressId),
        eq(activityLog.action, "issue.updated"),
      ));
    expect(updateAudit).toHaveLength(1);
    expect(updateAudit[0]).toMatchObject({
      actorType: "agent",
      actorId: writerId,
      agentId: writerId,
      runId: null,
      responsibleUserId: boardUserId,
    });

    // Runless writes do not dispatch, so a peer with wakes off records no request.
    const wakeDeadline = Date.now() + 2_000;
    let wakeRequests = await db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.companyId, companyAId));
    while (Date.now() < wakeDeadline && wakeRequests.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      wakeRequests = await db
        .select()
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.companyId, companyAId));
    }
    const extraRuns = await db
      .select()
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.companyId, companyAId),
        ne(heartbeatRuns.id, activeRunId),
        ne(heartbeatRuns.id, wakeTestRunId),
      ));
    expect(extraRuns).toHaveLength(0);
    expect(wakeRequests).toHaveLength(0);
    expect(startedRuns).toHaveLength(0);

    // Live run checkout lock on in_progress card still protects active runs.
    const lockedConflict = await requestJson(
      "PATCH",
      `/issues/${ownLockedInProgressId}`,
      writerToken,
      { title: "Attempt stomp" },
    );
    expect(lockedConflict.status, lockedConflict.text).toBe(409);

    // Internal DM threads & /agents/me/chat/messages still require a run.
    const dmCommentDenied = await requestJson(
      "POST",
      `/issues/${dmThreadId}/comments`,
      writerToken,
      { body: "No run DM comment" },
    );
    expect(dmCommentDenied.status, dmCommentDenied.text).toBe(403);

    const dmPatchDenied = await requestJson(
      "PATCH",
      `/issues/${dmThreadId}`,
      writerToken,
      { title: "No run DM patch" },
    );
    expect([401, 403]).toContain(dmPatchDenied.status);

    const chatMsgDenied = await requestJson(
      "POST",
      "/agents/me/chat/messages",
      writerToken,
      { message: "Hello" },
    );
    expect(chatMsgDenied.status, chatMsgDenied.text).toBe(403);
  }, 60_000);

  it("runless @mention comments and runless assignment wake no one on a separate wake-enabled peer; run-backed still wakes (Hermes, PR 92)", async () => {
    const granted = await requestJson(
      "PATCH",
      `/agents/${writerId}/permission-grants`,
      boardToken,
      { permissionKey: "tasks:write_without_run", enabled: true },
    );
    expect(granted.status, granted.text).toBe(200);

    const wakeRowsFor = (agentId: string) =>
      db
        .select()
        .from(agentWakeupRequests)
        .where(and(
          eq(agentWakeupRequests.companyId, companyAId),
          eq(agentWakeupRequests.agentId, agentId),
        ));
    // Wakes are dispatched after the response, so give a would-be wake time to land.
    const settle = async (agentId: string, minCount: number) => {
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        const rows = await wakeRowsFor(agentId);
        if (rows.length >= minCount) return rows;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return wakeRowsFor(agentId);
    };
    expect(await wakeRowsFor(wakePeerId)).toHaveLength(0);

    // 1. Runless comment on the wake-enabled peer's card: the ordinary
    //    issue_commented wake would be accepted by the scheduler, so it must not be sent.
    const runlessComment = await requestJson(
      "POST",
      `/issues/${wakePeerIssueId}/comments`,
      writerToken,
      { body: `Chat note for the peer [Peer](agent://${wakePeerId})` },
    );
    expect(runlessComment.status, runlessComment.text).toBe(201);
    expect(runlessComment.body).toMatchObject({ createdByRunId: null });

    // 2. Runless PATCH with a comment on the same card.
    const runlessPatchComment = await requestJson(
      "PATCH",
      `/issues/${wakePeerIssueId}`,
      writerToken,
      { priority: "high", comment: "Runless PATCH comment for the peer" },
    );
    expect(runlessPatchComment.status, runlessPatchComment.text).toBe(200);

    // 3. Runless PATCH that assigns a card to the peer (issue_assigned path).
    const runlessAssign = await requestJson(
      "PATCH",
      `/issues/${wakeReassignIssueId}`,
      writerToken,
      { assigneeAgentId: wakePeerId },
    );
    expect(runlessAssign.status, runlessAssign.text).toBe(200);
    expect(runlessAssign.body).toMatchObject({ assigneeAgentId: wakePeerId });

    expect(await settle(wakePeerId, 1)).toHaveLength(0);
    const peerRuns = await db
      .select()
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyAId), eq(heartbeatRuns.agentId, wakePeerId)));
    expect(peerRuns).toHaveLength(0);

    // 4. Run-backed comment on the peer's other card: unchanged, the peer is woken.
    const runBacked = await requestJson(
      "POST",
      `/issues/${wakeRunBackedIssueId}/comments`,
      writerToken,
      { body: "Run-backed note for the peer" },
      { "x-paperclip-run-id": wakeTestRunId },
    );
    expect(runBacked.status, runBacked.text).toBe(201);
    expect(runBacked.body).toMatchObject({ createdByRunId: wakeTestRunId });

    // Only the comment wake: once the woken run ends, the peer may also get its own
    // issue_disposition_repair follow-up, which isn't what this checks.
    const wakeRows = (await settle(wakePeerId, 1)).filter((row) => row.reason === "issue_commented");
    expect(wakeRows).toHaveLength(1);
    expect(wakeRows[0]).toMatchObject({
      agentId: wakePeerId,
      reason: "issue_commented",
      payload: expect.objectContaining({ issueId: wakeRunBackedIssueId }),
    });
    expect(wakeRows[0]?.status).not.toBe("skipped");

  }, 60_000);

  it("enforces revocation, paused/terminated status, membership, company scope, viewer ceiling, scoped keys, low trust, and bogus run headers", async () => {
    // Bogus/nonexistent X-Paperclip-Run-Id never falls back to runless mode.
    const spoofedHeader = await requestJson(
      "POST",
      `/issues/${ownOpenIssueId}/comments`,
      writerToken,
      { body: "Bogus run header" },
      { "x-paperclip-run-id": "not-a-valid-run" },
    );
    expect(spoofedHeader.status, spoofedHeader.text).toBe(403);
    expect(spoofedHeader.body?.details).toMatchObject({
      code: "cross_issue_influence_run_context_required",
    });

    const spoofedInProgressPatch = await requestJson(
      "PATCH",
      `/issues/${ownUnlockedInProgressId}`,
      writerToken,
      { title: "Bogus run header patch" },
      { "x-paperclip-run-id": "not-a-valid-run" },
    );
    expect(spoofedInProgressPatch.status, spoofedInProgressPatch.text).toBe(403);
    expect(spoofedInProgressPatch.body?.details).toMatchObject({
      code: "cross_issue_influence_run_context_required",
    });

    const nonexistentRunHeader = await requestJson(
      "POST",
      `/issues/${ownOpenIssueId}/comments`,
      writerToken,
      { body: "Fake run UUID" },
      { "x-paperclip-run-id": randomUUID() },
    );
    expect(nonexistentRunHeader.status, nonexistentRunHeader.text).toBe(403);

    // Foreign company card refused.
    const foreignDenied = await requestJson(
      "POST",
      `/issues/${foreignIssueId}/comments`,
      writerToken,
      { body: "Cross company" },
    );
    expect([403, 404]).toContain(foreignDenied.status);

    // Viewer responsible user, skill_test, and task_bridge keys refused.
    expect((await requestJson(
      "POST",
      `/issues/${ownOpenIssueId}/comments`,
      viewerBoundToken,
      { body: "Viewer responsible user" },
    )).status).toBe(403);
    expect((await requestJson(
      "POST",
      `/issues/${ownOpenIssueId}/comments`,
      skillTestToken,
      { body: "Skill test key" },
    )).status).toBe(403);
    expect((await requestJson(
      "POST",
      `/issues/${ownOpenIssueId}/comments`,
      taskBridgeToken,
      { body: "Task bridge key" },
    )).status).toBe(403);

    // Low-trust preset refused even if board granted tasks:write_without_run.
    const lowTrustGrant = await requestJson(
      "PATCH",
      `/agents/${lowTrustId}/permission-grants`,
      boardToken,
      { permissionKey: "tasks:write_without_run", enabled: true },
    );
    expect(lowTrustGrant.status, lowTrustGrant.text).toBe(200);
    const lowTrustGrantRows = await db
      .select()
      .from(principalPermissionGrants)
      .where(and(
        eq(principalPermissionGrants.companyId, companyAId),
        eq(principalPermissionGrants.principalType, "agent"),
        eq(principalPermissionGrants.principalId, lowTrustId),
        eq(principalPermissionGrants.permissionKey, "tasks:write_without_run"),
      ));
    expect(lowTrustGrantRows).toHaveLength(1);
    expect((await requestJson(
      "POST",
      `/issues/${ownOpenIssueId}/comments`,
      lowTrustToken,
      { body: "Low trust agent" },
    )).status).toBe(403);

    // Paused agent seat denied 403; terminated and pending_approval rejected at auth.
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, writerId));
    expect((await requestJson(
      "POST",
      `/issues/${ownOpenIssueId}/comments`,
      writerToken,
      { body: "Paused seat" },
    )).status).toBe(403);

    await db.update(agents).set({ status: "terminated" }).where(eq(agents.id, writerId));
    expect((await requestJson(
      "POST",
      `/issues/${ownOpenIssueId}/comments`,
      writerToken,
      { body: "Terminated seat" },
    )).status).toBe(401);

    await db.update(agents).set({ status: "idle" }).where(eq(agents.id, writerId));

    // Suspended membership denied 403.
    await db.update(companyMemberships).set({ status: "suspended" }).where(and(
      eq(companyMemberships.companyId, companyAId),
      eq(companyMemberships.principalType, "agent"),
      eq(companyMemberships.principalId, writerId),
    ));
    expect((await requestJson(
      "POST",
      `/issues/${ownOpenIssueId}/comments`,
      writerToken,
      { body: "Suspended membership" },
    )).status).toBe(403);

    await db.update(companyMemberships).set({ status: "active" }).where(and(
      eq(companyMemberships.companyId, companyAId),
      eq(companyMemberships.principalType, "agent"),
      eq(companyMemberships.principalId, writerId),
    ));

    // Revoke grant -> immediate 403 again.
    const revoked = await requestJson(
      "PATCH",
      `/agents/${writerId}/permission-grants`,
      boardToken,
      { permissionKey: "tasks:write_without_run", enabled: false },
    );
    expect(revoked.status, revoked.text).toBe(200);
    const afterRevoke = await requestJson(
      "POST",
      `/issues/${ownOpenIssueId}/comments`,
      writerToken,
      { body: "After revoke" },
    );
    expect(afterRevoke.status, afterRevoke.text).toBe(403);
    expect(afterRevoke.body?.details).toMatchObject({
      code: "cross_issue_influence_run_context_required",
    });
  }, 60_000);

  it("guards runless writes with a 60-per-10-minute burst limit and Retry-After while leaving run-scoped per-run counters isolated", async () => {
    await requestJson(
      "PATCH",
      `/agents/${writerId}/permission-grants`,
      boardToken,
      { permissionKey: "tasks:write_without_run", enabled: true },
    );
    await db.delete(activityLog);

    // Seed 142 earlier writes today (>10 minutes ago) plus 58 recent writes
    // inside the active 10-minute window: no daily total applies.
    const nowMs = Date.now();
    await db.insert(activityLog).values([
      ...Array.from({ length: 142 }, (_, idx) => ({
        companyId: companyAId,
        actorType: "agent" as const,
        actorId: writerId,
        agentId: writerId,
        runId: null,
        responsibleUserId: boardUserId,
        action: "issue.cross_issue_influence_observed",
        entityType: "issue",
        entityId: ownOpenIssueId,
        createdAt: new Date(nowMs - RUNLESS_ISSUE_WRITE_BURST_WINDOW_MS - 60_000 - idx * 60_000),
      })),
      ...Array.from({ length: RUNLESS_ISSUE_WRITE_BURST_LIMIT - 2 }, () => ({
        companyId: companyAId,
        actorType: "agent" as const,
        actorId: writerId,
        agentId: writerId,
        runId: null,
        responsibleUserId: boardUserId,
        action: "issue.cross_issue_influence_observed",
        entityType: "issue",
        entityId: ownOpenIssueId,
        createdAt: new Date(nowMs - 60_000),
      })),
    ]);

    // 59th in-window write: comment succeeds.
    const fiftyNinth = await requestJson(
      "POST",
      `/issues/${ownOpenIssueId}/comments`,
      writerToken,
      { body: "Fifty-ninth burst runless write" },
    );
    expect(fiftyNinth.status, fiftyNinth.text).toBe(201);

    // 60th in-window write: PATCH update succeeds.
    const sixtieth = await requestJson(
      "PATCH",
      `/issues/${unassignedIssueId}`,
      writerToken,
      { title: "Sixtieth burst runless write" },
    );
    expect(sixtieth.status, sixtieth.text).toBe(200);

    // 61st in-window write: comment refused fail-closed with 429 burst limit and Retry-After.
    const sixtyFirstComment = await requestJson(
      "POST",
      `/issues/${ownOpenIssueId}/comments`,
      writerToken,
      { body: "Sixty-first should fail closed" },
    );
    expect(sixtyFirstComment.status, sixtyFirstComment.text).toBe(429);
    const retryAfterHeader = Number(sixtyFirstComment.headers.get("retry-after"));
    expect(Number.isInteger(retryAfterHeader)).toBe(true);
    expect(retryAfterHeader).toBeGreaterThanOrEqual(1);
    expect(retryAfterHeader).toBeLessThanOrEqual(600);
    expect(sixtyFirstComment.body?.details).toMatchObject({
      code: "cross_issue_influence_cap_exceeded",
      scope: "burst",
      cap: 60,
      count: 61,
      mode: "enforce",
      retryAfterSeconds: retryAfterHeader,
    });
    expect(String((sixtyFirstComment.body?.details as { boundary?: string })?.boundary)).toContain("Short burst limit of 60 writes per 10 minutes");
    expect(String(sixtyFirstComment.body?.error)).toContain(`${retryAfterHeader} second`);

    // 62nd in-window write: PATCH update also shares the burst counter and refuses 429
    // without incrementing the observed count (still 61).
    const sixtySecondPatch = await requestJson(
      "PATCH",
      `/issues/${unassignedIssueId}`,
      writerToken,
      { title: "Should also hit burst limit" },
    );
    expect(sixtySecondPatch.status, sixtySecondPatch.text).toBe(429);
    expect(sixtySecondPatch.body?.details).toMatchObject({
      code: "cross_issue_influence_cap_exceeded",
      scope: "burst",
      cap: 60,
      count: 61,
    });
    expect(Number(sixtySecondPatch.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);

    const rejectedLogs = await db
      .select()
      .from(activityLog)
      .where(and(
        eq(activityLog.companyId, companyAId),
        eq(activityLog.agentId, writerId),
        isNull(activityLog.runId),
        eq(activityLog.action, "issue.cross_issue_influence_cap_rejected"),
      ));
    expect(rejectedLogs).toHaveLength(2);

    // Run-scoped write with an active heartbeat run still uses its per-run
    // counter (starts at 1, cap 20) and is not blocked by the exhausted burst guard.
    const runScopedComment = await requestJson(
      "POST",
      `/issues/${peerOpenIssueId}/comments`,
      writerToken,
      { body: "Run-scoped comment after burst limit" },
      { "x-paperclip-run-id": activeRunId },
    );
    expect(runScopedComment.status, runScopedComment.text).toBe(201);
    expect(runScopedComment.body).toMatchObject({
      authorAgentId: writerId,
      createdByRunId: activeRunId,
    });

    const runCapLogs = await db
      .select()
      .from(activityLog)
      .where(and(
        eq(activityLog.companyId, companyAId),
        eq(activityLog.runId, activeRunId),
        eq(activityLog.action, "issue.cross_issue_influence_observed"),
      ));
    expect(runCapLogs).toHaveLength(1);
    expect(runCapLogs[0]?.details).toMatchObject({ count: 1, cap: 20, kind: "comment" });

    // Wait for this comment's own issue_commented wake row before later cases.
    // A company-wide row count isn't enough: earlier cases already leave wake
    // rows, so the loop would return at once and this wake could land inside
    // the next case's "no new wake" window.
    const runScopedCommentId = runScopedComment.body?.id;
    expect(typeof runScopedCommentId).toBe("string");
    const ownWake = async () =>
      (await db
        .select({ id: agentWakeupRequests.id, payload: agentWakeupRequests.payload })
        .from(agentWakeupRequests)
        .where(and(
          eq(agentWakeupRequests.companyId, companyAId),
          eq(agentWakeupRequests.agentId, peerId),
        )))
        .filter((row) => (row.payload as { commentId?: unknown } | null)?.commentId === runScopedCommentId);
    const wakeSettleDeadline = Date.now() + 10_000;
    let ownWakeRows = await ownWake();
    while (Date.now() < wakeSettleDeadline && ownWakeRows.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      ownWakeRows = await ownWake();
    }
    expect(ownWakeRows).toHaveLength(1);
  }, 60_000);

  it("creates no wake for a runless write when the peer's wakes are on, and still wakes for a run-backed write", async () => {
    const grant = await requestJson(
      "PATCH",
      `/agents/${writerId}/permission-grants`,
      boardToken,
      { permissionKey: "tasks:write_without_run", enabled: true },
    );
    expect(grant.status, grant.text).toBe(200);

    await db.delete(activityLog).where(and(
      eq(activityLog.companyId, companyAId),
      eq(activityLog.agentId, writerId),
      isNull(activityLog.runId),
      eq(activityLog.action, "issue.cross_issue_influence_observed"),
    ));

    await db.update(agents).set({
      runtimeConfig: {
        heartbeat: {
          enabled: false,
          wakeOnDemand: true,
          wakeOnAssignment: true,
          intervalSec: 0,
          maxConcurrentRuns: 1,
        },
      },
    }).where(eq(agents.id, peerId));

    const commentIdOf = (row: { payload: unknown }) => {
      if (!row.payload || typeof row.payload !== "object") return null;
      const commentId = (row.payload as { commentId?: unknown }).commentId;
      return typeof commentId === "string" ? commentId : null;
    };
    const listWakes = () => db
      .select()
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.companyId, companyAId));
    const beforeIds = new Set((await listWakes()).map((row) => row.id));
    // Only wakes for this case's peer or about its card count. Another case's woken
    // wake-enabled peer can queue its own follow-up wakes (issue_disposition_repair)
    // at any time, and those are not caused by this case's runless writes.
    const aboutThisCase = (row: { agentId: string; payload: unknown }) =>
      row.agentId === peerId ||
      (row.payload as { issueId?: unknown } | null)?.issueId === peerOpenIssueId;
    const freshWakes = async () =>
      (await listWakes()).filter((row) => !beforeIds.has(row.id) && aboutThisCase(row));

    const runlessComment = await requestJson(
      "POST",
      `/issues/${peerOpenIssueId}/comments`,
      writerToken,
      { body: "Runless note to a wake-enabled peer" },
    );
    expect(runlessComment.status, runlessComment.text).toBe(201);
    const runlessCommentId = runlessComment.body?.id;
    expect(typeof runlessCommentId).toBe("string");

    const runlessPatch = await requestJson(
      "PATCH",
      `/issues/${peerOpenIssueId}`,
      writerToken,
      { comment: "Runless patch note to a wake-enabled peer" },
    );
    expect(runlessPatch.status, runlessPatch.text).toBe(200);
    const patchComment = runlessPatch.body?.comment as { id?: unknown } | null | undefined;
    const runlessPatchCommentId = patchComment?.id;
    expect(typeof runlessPatchCommentId).toBe("string");

    const absenceDeadline = Date.now() + 2_000;
    let runlessWakes = await freshWakes();
    while (Date.now() < absenceDeadline && runlessWakes.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      runlessWakes = await freshWakes();
    }
    expect(runlessWakes).toHaveLength(0);

    const runBacked = await requestJson(
      "POST",
      `/issues/${peerOpenIssueId}/comments`,
      writerToken,
      { body: "Run-backed note to a wake-enabled peer" },
      { "x-paperclip-run-id": activeRunId },
    );
    expect(runBacked.status, runBacked.text).toBe(201);
    expect(runBacked.body).toMatchObject({
      authorAgentId: writerId,
      createdByRunId: activeRunId,
    });
    const runBackedCommentId = runBacked.body?.id;
    expect(typeof runBackedCommentId).toBe("string");

    const wakeDeadline = Date.now() + 2_000;
    let admitted = (await freshWakes()).filter((row) => (
      row.agentId === peerId &&
      row.reason === "issue_commented" &&
      commentIdOf(row) === runBackedCommentId
    ));
    while (Date.now() < wakeDeadline && admitted.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      admitted = (await freshWakes()).filter((row) => (
        row.agentId === peerId &&
        row.reason === "issue_commented" &&
        commentIdOf(row) === runBackedCommentId
      ));
    }
    expect(admitted.length).toBeGreaterThan(0);
    expect(admitted[0]?.runId).toEqual(expect.any(String));
    const wakes = await freshWakes();
    expect(wakes.filter((row) => commentIdOf(row) === runlessCommentId)).toHaveLength(0);
    expect(wakes.filter((row) => commentIdOf(row) === runlessPatchCommentId)).toHaveLength(0);

    await db.update(agents).set({
      runtimeConfig: { heartbeat: HEARTBEAT },
    }).where(eq(agents.id, peerId));
  }, 60_000);

  it("lets a granted process seat attach a file wherever it may comment, and nowhere else (GH-585)", async () => {
    const granted = await requestJson("PATCH", `/agents/${writerId}/permission-grants`, boardToken,
      { permissionKey: "tasks:write_without_run", enabled: true });
    expect(granted.status, granted.text).toBe(200);
    const [peerActiveId, peerPrivateId] = [randomUUID(), randomUUID()];
    await db.insert(issues).values([
      { id: peerActiveId, companyId: companyAId, title: "Peer in_progress card", status: "in_progress",
        assigneeAgentId: peerId, responsibleUserId: boardUserId, issueNumber: 11 },
      { id: peerPrivateId, companyId: companyAId, title: "Peer private card", status: "todo", visibility: "private",
        assigneeAgentId: peerId, responsibleUserId: boardUserId, issueNumber: 12 },
    ]);
    const attach = async (issueId: string, companyId = companyAId) => {
      const body = new FormData();
      body.append("file", new Blob(["proof"], { type: "text/plain" }), "proof.txt");
      const response = await fetch(`${baseUrl}/api/companies/${companyId}/issues/${issueId}/attachments`, {
        method: "POST", headers: { authorization: `Bearer ${writerToken}` }, body,
      });
      await response.arrayBuffer();
      return response.status;
    };

    // The fixture adapter stands for a seat Paperclip runs: today's rule.
    expect(await attach(ownUnlockedInProgressId)).toBe(401);
    expect(await attach(peerActiveId)).toBe(409);

    await db.update(agents).set({ adapterType: "process" }).where(eq(agents.id, writerId));
    try {
      for (const id of [ownOpenIssueId, ownUnlockedInProgressId, peerActiveId, doneIssueId]) {
        expect(await attach(id), id).toBe(201);
      }
      expect(await attach(peerPrivateId)).toBe(404);
      expect(await attach(foreignIssueId, companyBId)).toBe(403);

      const audit = await db.select().from(activityLog).where(and(
        eq(activityLog.entityId, peerActiveId), eq(activityLog.action, "issue.attachment_added"),
      ));
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ actorType: "agent", agentId: writerId, runId: null });
    } finally {
      await db.update(agents).set({ adapterType: ADAPTER }).where(eq(agents.id, writerId));
    }
  }, 60_000);
});
