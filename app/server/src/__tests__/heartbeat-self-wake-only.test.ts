import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { activityLog, agents, agentWakeupRequests, companies, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns, issueComments, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createHeartbeatQueueTestDependencies } from "./helpers/heartbeat-queue.js";
import { createHeartbeatQueue, DEFERRED_WAKE_CONTEXT_KEY } from "../services/heartbeat/queue.js";
import { heartbeatTimerPolicyIsWellFormed, parseHeartbeatPolicy, projectTimerHeartbeatSchedule } from "../services/heartbeat/timer-policy.js";
import { isHeartbeatSelfWakeOnly } from "../services/heartbeat-policy.js";
import { assignedWorkSweep } from "../services/recovery/assigned-work-sweep.js";
import { observeCrossIssueInfluence } from "../services/cross-issue-influence-limit.js";
import { createHeartbeatRetries } from "../services/heartbeat/retries.js";
import { createHeartbeatLifecycle } from "../services/heartbeat/run-lifecycle.js";

const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("self-wake-only agents", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-self-wake-only");
    db = createDb(database.connectionString, { maxConnections: 4 });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });
  beforeEach(async () => {
    await db.execute(sql`truncate table companies restart identity cascade`);
  });

  async function fixture(heartbeat: Record<string, unknown> = { selfWakeOnly: true, wakeOnDemand: false }) {
    const [company] = await db.insert(companies).values({ name: "Outside agents", issuePrefix: "OUT",
      defaultResponsibleUserId: "board-user" }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Outside agent", status: "idle",
      adapterType: "process", adapterConfig: { command: "/bin/true" }, runtimeConfig: { heartbeat } }).returning();
    const [issue] = await db.insert(issues).values({ companyId: company.id, title: "Owned card",
      status: "in_progress", assigneeAgentId: agent.id }).returning();
    const deps = createHeartbeatQueueTestDependencies(db);
    deps.getAgent.mockResolvedValue(agent);
    deps.getSchedulingSuppression.mockResolvedValue({ suppressed: true, reason: "task_drain" });
    return { company, agent, issue, deps, queue: createHeartbeatQueue(db, deps) };
  }

  it.each([
    ["assignment", "issue_assigned"], ["on_demand", "issue_commented"],
    ["automation", "issue_status_changed"], ["automation", "issue_dependency_resolved"],
    ["automation", "issue_interaction_response"], ["on_demand", "issue_comment_mentioned"],
    ["timer", "heartbeat_timer"], ["automation", "recovery"],
  ] as const)("records a %s/%s automatic skip", async (source, reason) => {
    const f = await fixture({ selfWakeOnly: true, wakeOnDemand: true, enabled: true, intervalSec: 60 });
    const skipped = vi.fn();
    expect(await f.queue.enqueueWakeup(f.agent.id, { source, reason, triggerDetail: "system",
      requestedByActorType: "system", payload: { issueId: f.issue.id }, onSkip: skipped })).toBeNull();
    expect(skipped).toHaveBeenCalledWith("heartbeat.selfWakeOnly");
    expect(await db.select().from(heartbeatRuns)).toHaveLength(0);
    expect(await db.select().from(agentWakeupRequests)).toEqual([
      expect.objectContaining({ status: "skipped", reason: "heartbeat.selfWakeOnly", agentId: f.agent.id }),
    ]);
  });

  it("skips a board user's manual wake", async () => {
    const f = await fixture();
    expect(await f.queue.enqueueWakeup(f.agent.id, { source: "on_demand", triggerDetail: "manual",
      requestedByActorType: "user", requestedByActorId: "board-user", manualUserWake: true })).toBeNull();
    expect((await db.select().from(agentWakeupRequests))[0].reason).toBe("heartbeat.selfWakeOnly");
  });

  it("allows only its authenticated manual wake, strips task scope, and admits two distinct runs", async () => {
    const f = await fixture();
    const options = { source: "on_demand" as const, triggerDetail: "manual" as const,
      requestedByActorType: "agent" as const, requestedByActorId: f.agent.id,
      selfWake: true, allowRunCoalescing: false,
      payload: { issueId: f.issue.id, taskId: f.issue.id, taskKey: "OUT-1" },
      contextSnapshot: { issueId: f.issue.id, taskId: f.issue.id, taskKey: "OUT-1" } };
    const [first, second] = await Promise.all([
      f.queue.enqueueWakeup(f.agent.id, options), f.queue.enqueueWakeup(f.agent.id, options),
    ]);
    expect(first?.id).toBeTruthy();
    expect(second?.id).toBeTruthy();
    expect(second?.id).not.toBe(first?.id);
    for (const run of [first!, second!]) {
      expect(run.issueId).toBeNull();
      expect(run.scopeKind).toBe("company");
      expect(run.contextSnapshot).not.toHaveProperty("issueId");
      expect(run.contextSnapshot).not.toHaveProperty("taskId");
      expect(run.contextSnapshot).not.toHaveProperty("taskKey");
      const [receipt] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.runId, run.id));
      expect(receipt.payload).not.toHaveProperty("issueId");
      expect(receipt.payload).not.toHaveProperty("taskId");
      expect(receipt.payload).not.toHaveProperty("taskKey");
    }
    expect((await db.select().from(issues).where(eq(issues.id, f.issue.id)))[0].executionRunId).toBeNull();

    const [other] = await db.insert(agents).values({ companyId: f.company.id, name: "Other", status: "idle",
      adapterType: "process", adapterConfig: {} }).returning();
    expect(await f.queue.enqueueWakeup(f.agent.id, { ...options, requestedByActorId: other.id })).toBeNull();
    expect((await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.reason, "heartbeat.selfWakeOnly")))).toHaveLength(1);
  });

  it.each(["commentId", "wakeCommentId", "wakeCommentIds", "nested context", "payload.issue",
    "failedRunId in data"] as const)("keeps a self wake free of %s card references", async (route) => {
    const f = await fixture();
    const [comment] = await db.insert(issueComments).values({ companyId: f.company.id, issueId: f.issue.id,
      authorAgentId: f.agent.id, origin: "comment", body: "Existing card comment" }).returning();
    const failedRunId = randomUUID();
    const smuggled: { contextSnapshot?: Record<string, unknown>; payload?: Record<string, unknown> } = {
      commentId: { payload: { commentId: comment.id } },
      wakeCommentId: { contextSnapshot: { wakeCommentId: comment.id } },
      wakeCommentIds: { payload: { wakeCommentIds: [comment.id] } },
      "nested context": { payload: { context: { issueId: f.issue.id },
        [DEFERRED_WAKE_CONTEXT_KEY]: { issueId: f.issue.id } } },
      "payload.issue": { payload: { issue: { id: f.issue.id } } },
      "failedRunId in data": { contextSnapshot: { failedRunId }, payload: { failedRunId } },
    }[route];
    const run = await f.queue.enqueueWakeup(f.agent.id, { source: "on_demand", triggerDetail: "manual",
      requestedByActorType: "agent", requestedByActorId: f.agent.id, selfWake: true,
      contextSnapshot: { actorId: f.agent.id, responsibleUserId: "board-user",
        originIdentityContextId: "identity", ...smuggled.contextSnapshot },
      payload: smuggled.payload ?? null });
    expect(run?.scopeKind).toBe("company");
    expect(run?.issueId).toBeNull();
    expect(run?.contextSnapshot).toMatchObject({ actorId: f.agent.id,
      responsibleUserId: "board-user", originIdentityContextId: "identity", selfWakeOnly: true });
    const [receipt] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.runId, run!.id));
    for (const value of [run!.contextSnapshot, receipt.payload]) {
      const serialized = JSON.stringify(value);
      expect(serialized).not.toContain(comment.id);
      expect(serialized).not.toContain(f.issue.id);
      expect(serialized).not.toContain(failedRunId);
    }
  });

  it("refuses an exact failed-run retry for a self-wake agent", async () => {
    const f = await fixture();
    await expect(f.queue.enqueueWakeup(f.agent.id, { source: "on_demand", triggerDetail: "manual",
      requestedByActorType: "agent", requestedByActorId: f.agent.id, selfWake: true,
      failedRunId: "failed-card" })).rejects.toThrow(/self.wake|failed.run/i);
    expect(await db.select().from(heartbeatRuns)).toHaveLength(0);
  });

  it("ignores a forged selfWakeOnly in every caller input", async () => {
    const f = await fixture({ wakeOnDemand: true });
    const run = await f.queue.enqueueWakeup(f.agent.id, { source: "on_demand", triggerDetail: "manual",
      requestedByActorType: "agent", requestedByActorId: f.agent.id,
      contextSnapshot: { selfWakeOnly: true },
      payload: { selfWakeOnly: true, [DEFERRED_WAKE_CONTEXT_KEY]: { selfWakeOnly: true } } });
    expect(run?.contextSnapshot).not.toHaveProperty("selfWakeOnly");
    const [receipt] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.runId, run!.id));
    expect(receipt.payload).not.toHaveProperty("selfWakeOnly");
    expect(receipt.payload?.[DEFERRED_WAKE_CONTEXT_KEY]).not.toHaveProperty("selfWakeOnly");
  });

  it("removes a forged selfWakeOnly after merging an older queued context", async () => {
    const f = await fixture({ wakeOnDemand: true });
    const [older] = await db.insert(heartbeatRuns).values({ companyId: f.company.id,
      agentId: f.agent.id, status: "queued", invocationSource: "on_demand", triggerDetail: "manual",
      contextSnapshot: { selfWakeOnly: true } }).returning();
    const run = await f.queue.enqueueWakeup(f.agent.id, { source: "on_demand", triggerDetail: "manual",
      requestedByActorType: "agent", requestedByActorId: f.agent.id,
      contextSnapshot: { selfWakeOnly: true }, payload: { selfWakeOnly: true } });
    expect(run?.id).toBe(older.id);
    expect(run?.contextSnapshot).not.toHaveProperty("selfWakeOnly");
  });

  it("attributes comment and status writes to its unscoped run and refuses write 21", async () => {
    const f = await fixture();
    const run = await f.queue.enqueueWakeup(f.agent.id, { source: "on_demand", triggerDetail: "manual",
      requestedByActorType: "agent", requestedByActorId: f.agent.id, selfWake: true });
    expect(run).not.toBeNull();
    const input = { companyId: f.company.id, runId: run!.id, agentId: f.agent.id,
      targetIssueId: f.issue.id, targetIssueIdentifier: f.issue.identifier };
    expect((await observeCrossIssueInfluence(db, { ...input, kind: "comment" }))?.allowed).toBe(true);
    await db.insert(issueComments).values({ companyId: f.company.id, issueId: f.issue.id,
      authorAgentId: f.agent.id, createdByRunId: run!.id, origin: "comment", body: "I own this card." });
    expect((await observeCrossIssueInfluence(db, { ...input, kind: "update" }))?.allowed).toBe(true);
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, f.issue.id));
    for (let i = 2; i < 20; i++) {
      expect((await observeCrossIssueInfluence(db, { ...input, kind: "comment" }))?.allowed).toBe(true);
    }
    expect((await observeCrossIssueInfluence(db, { ...input, kind: "update" }))?.allowed).toBe(false);
    const [comment] = await db.select().from(issueComments).where(eq(issueComments.createdByRunId, run!.id));
    expect(comment.authorAgentId).toBe(f.agent.id);
    expect((await db.select().from(issues).where(eq(issues.id, f.issue.id)))[0].status).toBe("todo");
    const evidence = await db.select().from(activityLog).where(and(eq(activityLog.runId, run!.id),
      eq(activityLog.action, "issue.cross_issue_influence_observed")));
    expect(evidence).toHaveLength(20);
    expect(evidence.every(row => row.agentId === f.agent.id && row.actorId === f.agent.id)).toBe(true);
  });

  it("leaves an assigned in-progress card alone during the work sweep", async () => {
    const f = await fixture();
    const enqueueWakeup = vi.fn(async () => null);
    const sweep = assignedWorkSweep(db, { enqueueWakeup });
    expect(await sweep.checkIssue({ companyId: f.company.id, issueId: f.issue.id })).toBeNull();
    expect(enqueueWakeup).not.toHaveBeenCalled();
    expect((await db.select().from(issues).where(eq(issues.id, f.issue.id)))[0].status).toBe("in_progress");
  });

  it("does not schedule a retry for a finished self-wake run", async () => {
    const f = await fixture();
    const run = await f.queue.enqueueWakeup(f.agent.id, { source: "on_demand", triggerDetail: "manual",
      requestedByActorType: "agent", requestedByActorId: f.agent.id, selfWake: true });
    expect(run).not.toBeNull();
    const [finished] = await db.update(heartbeatRuns).set({ status: "failed", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, run!.id)).returning();
    const retries = createHeartbeatRetries(db, {} as Parameters<typeof createHeartbeatRetries>[1]);
    expect(await retries.scheduleBoundedRetryForRun(finished, f.agent)).toMatchObject({
      outcome: "not_scheduled", reason: "heartbeat.selfWakeOnly",
    });
    expect(await db.select().from(heartbeatRuns)).toHaveLength(1);
    expect((await db.select().from(issues).where(eq(issues.id, f.issue.id)))[0].status).toBe("in_progress");
  });

  it("does not require a missing-comment retry from an older task run", async () => {
    const f = await fixture();
    const [finished] = await db.insert(heartbeatRuns).values({ companyId: f.company.id, agentId: f.agent.id,
      status: "succeeded", finishedAt: new Date(), invocationSource: "assignment", triggerDetail: "system",
      contextSnapshot: { issueId: f.issue.id, taskId: f.issue.id } }).returning();
    const lifecycle = createHeartbeatLifecycle(db, {} as Parameters<typeof createHeartbeatLifecycle>[1]);
    expect(await lifecycle.finalizeIssueCommentPolicy(finished, f.agent)).toMatchObject({
      outcome: "not_applicable", queuedRun: null,
    });
    expect(await db.select().from(heartbeatRuns)).toHaveLength(1);
    expect((await db.select().from(issues).where(eq(issues.id, f.issue.id)))[0].status).toBe("in_progress");
  });

  it("keeps the absent and false settings on the old policy", async () => {
    for (const heartbeat of [{ wakeOnDemand: true }, { selfWakeOnly: false, wakeOnDemand: true }]) {
      await db.execute(sql`truncate table companies restart identity cascade`);
      const f = await fixture(heartbeat);
      expect(isHeartbeatSelfWakeOnly(f.agent)).toBe(false);
      expect(heartbeatTimerPolicyIsWellFormed(f.agent)).toBe(true);
      expect(await f.queue.enqueueWakeup(f.agent.id, { source: "on_demand", triggerDetail: "manual",
        requestedByActorType: "agent", requestedByActorId: f.agent.id })).not.toBeNull();
    }
    await db.execute(sql`truncate table companies restart identity cascade`);
    const f = await fixture({ selfWakeOnly: true, enabled: true, intervalSec: 60 });
    expect(projectTimerHeartbeatSchedule(f.agent, new Date(), { actionable: null, cap: null }).deadline).toBeNull();
  });
});
