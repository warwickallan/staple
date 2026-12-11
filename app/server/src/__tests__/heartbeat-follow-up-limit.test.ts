import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { agents, agentWakeupRequests, companies, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRunEvents, heartbeatRuns, issueRecoveryActions, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createHeartbeatQueueTestDependencies } from "./helpers/heartbeat-queue.js";
import { createHeartbeatQueue } from "../services/heartbeat/queue.js";
import { createHeartbeatLifecycle } from "../services/heartbeat/run-lifecycle.js";
import { createHeartbeatRetries } from "../services/heartbeat/retries.js";
import { recoveryService } from "../services/recovery/service.js";
import { getExecutionBlocker } from "../services/execution-blocker.js";

const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("one automatic follow-up per event wake", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("heartbeat-follow-up-limit-");
    db = createDb(temporary.connectionString, { maxConnections: 4 });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
  });
  beforeEach(async () => {
    await db.execute(sql`truncate table companies restart identity cascade`);
  });

  async function fixture(selfWakeOnly = false) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Follow-up fixture",
      issuePrefix: `F${companyId.slice(0, 6)}`, defaultResponsibleUserId: "fixture-owner" });
    const [agent] = await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer",
      status: "idle", adapterType: "codex_local",
      runtimeConfig: { heartbeat: { wakeOnDemand: true, selfWakeOnly } } }).returning();
    await db.insert(issues).values({ id: issueId, companyId, title: "Card", status: "in_progress",
      assigneeAgentId: agentId, responsibleUserId: "fixture-owner" });
    const deps = createHeartbeatQueueTestDependencies(db);
    deps.getAgent.mockResolvedValue(agent);
    const queue = createHeartbeatQueue(db, deps);
    const recovery = recoveryService(db, {
      enqueueWakeup: async (targetAgentId, opts) => db.transaction(async tx => {
        const [wake] = await tx.insert(agentWakeupRequests).values({ companyId, agentId: targetAgentId,
          source: "automation", reason: opts?.reason, payload: opts?.payload,
          idempotencyKey: opts?.idempotencyKey, status: "queued" }).returning();
        const [run] = await tx.insert(heartbeatRuns).values({ companyId, agentId: targetAgentId,
          invocationSource: "automation", status: "queued", runtimeMode: "legacy",
          wakeupRequestId: wake.id, contextSnapshot: opts?.contextSnapshot }).returning();
        await tx.update(agentWakeupRequests).set({ runId: run.id }).where(eq(agentWakeupRequests.id, wake.id));
        return run;
      }),
    });
    return { companyId, agentId, issueId, agent, queue, recovery };
  }

  it("keeps a real comment event wake and queues only one disposition repair", async () => {
    const f = await fixture();
    const event = await f.queue.enqueueWakeup(f.agentId, { source: "on_demand", triggerDetail: "system",
      reason: "issue_commented", requestedByActorType: "system", payload: { issueId: f.issueId },
      contextSnapshot: { issueId: f.issueId, wakeReason: "issue_commented" } });
    expect(event).not.toBeNull();
    await db.update(heartbeatRuns).set({ status: "succeeded", runtimeMode: "legacy",
      finishedAt: new Date(), resultJson: { summary: "No disposition" } }).where(eq(heartbeatRuns.id, event!.id));
    if (event!.wakeupRequestId) await db.update(agentWakeupRequests).set({ status: "completed" })
      .where(eq(agentWakeupRequests.id, event!.wakeupRequestId));
    expect(await f.recovery.reconcileLegacyContinuation(event!.id)).toBe("queued");
    const repairs = (await db.select().from(agentWakeupRequests)).filter(wake => wake.reason === "issue_disposition_repair");
    expect(repairs).toHaveLength(1);
    const [repair] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, repairs[0]!.runId!));
    await f.recovery.reconcileActiveRecoveryActions({ companyId: f.companyId });
    expect((await db.select().from(issueRecoveryActions)).filter(action => action.ownerType === "board")).toHaveLength(0);
    expect((await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]?.status).toBe("in_progress");
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, repair.id));
    await db.update(agentWakeupRequests).set({ status: "completed" }).where(eq(agentWakeupRequests.id, repairs[0]!.id));
    expect(await f.recovery.reconcileLegacyContinuation(repair.id)).toBe("escalated");
    await f.recovery.reconcileLegacyContinuation(repair.id);
    await f.recovery.reconcileActiveRecoveryActions({ companyId: f.companyId });
    expect((await db.select().from(agentWakeupRequests)).filter(wake => wake.reason === "issue_disposition_repair"))
      .toHaveLength(1);
    expect((await db.select().from(issueRecoveryActions)).filter(action => action.status === "active" && action.ownerType === "board")).toHaveLength(1);
    expect((await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]?.status).toBe("in_progress");
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
  });

  it("does not give a follow-up its own comment or failure retry", async () => {
    const f = await fixture();
    const retryQueuedAt = new Date();
    const [followUp] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId,
      invocationSource: "automation", status: "succeeded", runtimeMode: "legacy",
      issueCommentStatus: "retry_queued", issueCommentRetryQueuedAt: retryQueuedAt,
      contextSnapshot: { issueId: f.issueId, wakeReason: "issue_disposition_repair", retryOfRunId: randomUUID() } }).returning();
    const lifecycle = createHeartbeatLifecycle(db, {
      getCurrentUserRedactionOptions: async () => ({ enabled: false }),
    } as Parameters<typeof createHeartbeatLifecycle>[1]);
    expect(await lifecycle.finalizeIssueCommentPolicy(followUp, f.agent)).toMatchObject({
      outcome: "not_applicable", queuedRun: null,
    });
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, followUp.id)))[0])
      .toMatchObject({ issueCommentStatus: "retry_queued", issueCommentRetryQueuedAt: retryQueuedAt });
    expect((await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, followUp.id)))
      .some(event => (event.payload as Record<string, unknown> | null)?.reason === "automatic_follow_up_limit")).toBe(true);
    const retries = createHeartbeatRetries(db, {} as Parameters<typeof createHeartbeatRetries>[1]);
    expect(await retries.scheduleBoundedRetryForRun({ ...followUp, status: "failed" }, f.agent))
      .toMatchObject({ outcome: "not_scheduled", reason: "automatic_follow_up_limit" });
    expect(await db.select().from(heartbeatRuns)).toHaveLength(1);
  });

  it.each(["queued", "running", "failed"] as const)("does not escalate a %s disposition repair", async status => {
    const f = await fixture();
    const [event] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId,
      invocationSource: "on_demand", status: "succeeded", runtimeMode: "legacy", finishedAt: new Date(),
      contextSnapshot: { issueId: f.issueId, wakeReason: "issue_commented" } }).returning();
    expect(await f.recovery.reconcileLegacyContinuation(event.id)).toBe("queued");
    const [repair] = (await db.select().from(heartbeatRuns)).filter(run => run.id !== event.id);
    await db.update(heartbeatRuns).set({ status, finishedAt: status === "failed" ? new Date() : null })
      .where(eq(heartbeatRuns.id, repair.id));
    await f.recovery.reconcileActiveRecoveryActions({ companyId: f.companyId });
    expect((await db.select().from(issueRecoveryActions)).filter(action => action.ownerType === "board")).toHaveLength(0);
    expect((await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]?.status).toBe("in_progress");
  });

  it("does not escalate a successful missing-comment retry", async () => {
    const f = await fixture();
    const [retry] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId,
      invocationSource: "automation", status: "succeeded", runtimeMode: "legacy", finishedAt: new Date(),
      contextSnapshot: { issueId: f.issueId, wakeReason: "missing_issue_comment", retryReason: "missing_issue_comment" } }).returning();
    expect(await f.recovery.reconcileLegacyContinuation(retry.id)).toBe("skipped");
    expect((await db.select().from(issueRecoveryActions)).filter(action => action.ownerType === "board")).toHaveLength(0);
  });

  it.each(["parentRunId", "predecessorRunId", "retryOfRunId"])("an event wake with %s still owns one repair", async marker => {
    const f = await fixture();
    const [event] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId,
      invocationSource: "on_demand", status: "succeeded", runtimeMode: "legacy", finishedAt: new Date(),
      contextSnapshot: { issueId: f.issueId, wakeReason: "issue_commented", [marker]: randomUUID() } }).returning();
    expect(await f.recovery.reconcileLegacyContinuation(event.id)).toBe("queued");
    expect((await db.select().from(agentWakeupRequests)).filter(wake => wake.reason === "issue_disposition_repair")).toHaveLength(1);
  });

  it("a person pressing Retry retains one follow-up despite its retry source", async () => {
    const f = await fixture();
    const [manual] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId,
      invocationSource: "on_demand", status: "succeeded", runtimeMode: "legacy", finishedAt: new Date(),
      contextSnapshot: { issueId: f.issueId, wakeReason: "task_retry", retryOfRunId: randomUUID() } }).returning();
    expect(await f.recovery.reconcileLegacyContinuation(manual.id)).toBe("queued");
    expect((await db.select().from(agentWakeupRequests)).filter(wake => wake.reason === "issue_disposition_repair")).toHaveLength(1);
  });
});
