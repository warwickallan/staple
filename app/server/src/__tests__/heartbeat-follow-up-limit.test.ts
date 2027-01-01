import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync } from "oxc-parser";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { activityLog, agents, agentWakeupRequests, companies, createDb, documentRevisions, documents, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRunEvents, heartbeatRuns, issueComments, issueDocuments, issueRecoveryActions, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createHeartbeatQueueTestDependencies } from "./helpers/heartbeat-queue.js";
import { createHeartbeatQueue } from "../services/heartbeat/queue.js";
import { createHeartbeatLifecycle } from "../services/heartbeat/run-lifecycle.js";
import { createHeartbeatRetries } from "../services/heartbeat/retries.js";
import { recoveryService } from "../services/recovery/service.js";
import { RECOVERY_REASON_KINDS } from "../services/recovery/origins.js";
import { getExecutionBlocker } from "../services/execution-blocker.js";
import { isAutomaticFollowUp, isResumptionReason } from "../automatic-follow-up.js";

// Event wakes and operator actions begin a new episode; they do not spend the
// automatic successor slot of an earlier run. Review additions to this list.
const NOT_FOLLOW_UP_REASONS = new Set([
  "approval_approved", "approval_cancelled", "approval_revision_requested", "chat_task_completed", "cloud_trial_migrated_resume",
  "approval_rejected", "context_compaction", "goal_control", "execution_changes_requested", "heartbeat_timer", "interaction_pending", "issue_assigned",
  "issue_blockers_resolved", "issue_blocker_stalled", "issue_children_completed", "issue_commented", "issue_monitor_due", "plugin_issue_wakeup_requested",
  "issue_monitor_recovery", "issue_monitor_recovery_issue", "issue_recovery_action_restored",
  "issue_reopened_via_comment", "issue_status_changed", "issue_tree_restored", "issue_tree_resumed",
  "issue_unblock_requested", "question_passed_back", "scheduled_monitor", "task_retry", "task_watchdog_stopped_subtree",
]);

it("classifies every literal wake or retry reason in production source", () => {
  // Parsed with oxc-parser (as the repo's CI scripts do): TypeScript 7 has no compiler API,
  // and text scanning can't tell code from comments, strings and regexes.
  const sourceRoot = fileURLToPath(new URL("../", import.meta.url));
  const reasons = new Set<string>();
  const programs: AstNode[] = [];
  function visit(folder: string) {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.name === "__tests__") continue;
      const path = join(folder, entry.name);
      if (entry.isDirectory()) { visit(path); continue; }
      if (!entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts") ||
          entry.name.endsWith(".fixture.ts") || entry.name.endsWith(".test-fixture.ts")) continue;
      const parsed = parseSync(path, readFileSync(path, "utf8"));
      expect(parsed.errors, path).toEqual([]);
      programs.push(parsed.program as unknown as AstNode);
    }
  }
  visit(sourceRoot);
  const constants = new Map<string, string>();
  for (const program of programs) walk(program, node => {
    if (node.type === "VariableDeclarator" && node.id?.type === "Identifier" && /^[A-Z][A-Z0-9_]*$/.test(node.id.name ?? "")) {
      const value = stringValue(node.init);
      if (value !== undefined) constants.set(node.id.name!, value);
    }
  });
  const add = (value: unknown) => {
    for (const reason of possibleValues(asNode(value), constants)) {
      if (/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(reason)) reasons.add(reason);
    }
  };
  for (const program of programs) walk(program, node => {
    if (node.type === "Property" && ["wakeReason", "retryReason"].includes(propertyName(node) ?? "")) add(node.value);
    if (node.type === "VariableDeclarator" && /(?:WAKE|RETRY)_REASON$/.test(node.id?.name ?? "")) add(node.init);
    if (node.type === "CallExpression" && calleeName(node.callee) === "enqueueWakeup") {
      const options = node.arguments?.[1];
      if (options?.type === "ObjectExpression") {
        for (const property of options.properties ?? []) {
          if (property.type === "Property" && propertyName(property) === "reason") add(property.value);
        }
      }
    }
  });
  for (const reason of Object.values(RECOVERY_REASON_KINDS)) reasons.add(reason);
  expect(reasons.has("task_retry")).toBe(true);
  expect([...reasons].filter(reason => isResumptionReason(reason) &&
    isAutomaticFollowUp({ wakeReason: reason })).sort()).toEqual([]);
  expect([...reasons].filter(reason => !NOT_FOLLOW_UP_REASONS.has(reason) &&
    !isResumptionReason(reason) && !isAutomaticFollowUp({ wakeReason: reason })).sort()).toEqual([]);
});

it("does not spend the follow-up slot on a second storage outage retry", () => {
  const firstWait = { wakeReason: "storage_unavailable_retry", retryReason: "storage_unavailable_wait" };
  const secondWait = { ...firstWait, retryOfRunId: randomUUID() };
  expect(isAutomaticFollowUp(firstWait)).toBe(false);
  expect(isAutomaticFollowUp(secondWait)).toBe(false);
});

it("does not spend the follow-up slot on a provider-limit wait", () => {
  expect(isAutomaticFollowUp({ wakeReason: "provider_limit_retry", retryReason: "ai_connection_pool_wait",
    retryOfRunId: randomUUID() })).toBe(false);
});

it("still counts consecutive execution successors", () => {
  expect(isAutomaticFollowUp({ wakeReason: "max_turns_continuation" })).toBe(true);
  expect(isAutomaticFollowUp({ wakeReason: "missing_issue_comment", retryOfRunId: randomUUID() })).toBe(true);
});

it.each(["workspace_busy", "ai_connection_busy", "ai_connection_pool_wait", "provider_quota_recovery"])(
  "keeps unbounded %s chains counted", reason => {
    expect(isAutomaticFollowUp({ retryReason: reason, retryOfRunId: randomUUID() })).toBe(true);
  },
);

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

  it("wakes once for a person's comment while the follow-up limit board action is open", async () => {
    const f = await fixture();
    const [original] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId,
      invocationSource: "on_demand", status: "succeeded", runtimeMode: "legacy", finishedAt: new Date(),
      contextSnapshot: { issueId: f.issueId, wakeReason: "issue_commented" } }).returning();
    expect(await f.recovery.reconcileLegacyContinuation(original!.id)).toBe("queued");
    const [repair] = (await db.select().from(heartbeatRuns)).filter(run => run.id !== original!.id);
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() })
      .where(eq(heartbeatRuns.id, repair!.id));
    await db.update(agentWakeupRequests).set({ status: "completed" })
      .where(eq(agentWakeupRequests.id, repair!.wakeupRequestId!));
    expect(await f.recovery.reconcileLegacyContinuation(repair!.id)).toBe("escalated");
    const boardActions = (await db.select().from(issueRecoveryActions)).filter(action =>
      action.status === "active" && action.ownerType === "board" &&
      (action.wakePolicy as Record<string, unknown> | null)?.reason === "automatic_follow_up_limit");
    expect(boardActions).toHaveLength(1);
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();

    const [comment] = await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId,
      authorUserId: "fixture-owner", body: "Please continue from this update." }).returning();
    const existingRunIds = new Set((await db.select().from(heartbeatRuns)).map(run => run.id));
    const wakeOptions = { source: "on_demand" as const, triggerDetail: "manual" as const,
      reason: "issue_commented", requestedByActorType: "user" as const, requestedByActorId: "fixture-owner",
      idempotencyKey: `issue-comment:${comment!.id}`, payload: { issueId: f.issueId, commentId: comment!.id },
      contextSnapshot: { issueId: f.issueId, wakeReason: "issue_commented", wakeCommentId: comment!.id } };
    const event = await f.queue.enqueueWakeup(f.agentId, wakeOptions);
    expect(event).not.toBeNull();
    await f.queue.enqueueWakeup(f.agentId, wakeOptions);
    const commentWakes = (await db.select().from(agentWakeupRequests)).filter(wake =>
      wake.reason === "issue_commented" && wake.idempotencyKey === wakeOptions.idempotencyKey);
    expect(commentWakes).toHaveLength(1);
    expect(commentWakes[0]?.runId).toBe(event!.id);
    expect((await db.select().from(heartbeatRuns)).filter(run => !existingRunIds.has(run.id)))
      .toMatchObject([{ id: event!.id }]);
    expect((await db.select().from(issueRecoveryActions)).filter(action => action.ownerType === "board")
      .map(action => action.id)).toEqual([boardActions[0]!.id]);
  });

  // staple#379: an agent that keeps ending its runs without finishing the task is stopped, and a person is told.
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  const SWEEP = "issue.assigned_work_invariant";
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
  async function endedRun(f: Fixture, minutes: number, contextSnapshot: Record<string, unknown> = {},
    values: Partial<typeof heartbeatRuns.$inferInsert> = {}) {
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, invocationSource: "automation",
      status: "succeeded", runtimeMode: "legacy", createdAt: ago(minutes), startedAt: ago(minutes), finishedAt: ago(minutes),
      contextSnapshot: { issueId: f.issueId, taskId: f.issueId, ...contextSnapshot }, ...values }).returning();
    return run!;
  }
  async function startedBy(f: Fixture, actor: "user" | "agent" | "system", context: Record<string, unknown>,
    values: Partial<typeof heartbeatRuns.$inferInsert> = {}) {
    const [wake] = await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.agentId, source: "automation",
      reason: String(context.wakeReason), payload: { issueId: f.issueId }, status: "completed", requestedByActorType: actor }).returning();
    const run = await endedRun(f, 30, context, { wakeupRequestId: wake!.id, ...values });
    await db.update(agentWakeupRequests).set({ runId: run.id }).where(eq(agentWakeupRequests.id, wake!.id));
    return run;
  }
  const sweepRun = (f: Fixture, minutes: number, values: Partial<typeof heartbeatRuns.$inferInsert> = {}) =>
    endedRun(f, minutes, { wakeReason: "issue_continuation_needed", source: SWEEP }, values);
  async function saveDocument(f: Fixture, runId: string, key: string) {
    const documentId = randomUUID();
    await db.insert(documents).values({ id: documentId, companyId: f.companyId, title: key, latestBody: "Part two" });
    await db.insert(issueDocuments).values({ companyId: f.companyId, issueId: f.issueId, documentId, key });
    await db.insert(documentRevisions).values({ companyId: f.companyId, documentId, revisionNumber: 1, body: "Part two", createdByRunId: runId });
  }
  const check = (f: Fixture) => f.recovery.assignedWork.checkIssue({ companyId: f.companyId, issueId: f.issueId });
  const card = async (f: Fixture) => (await db.select().from(issues).where(eq(issues.id, f.issueId)))[0]!;
  const sweepWakes = async () => (await db.select().from(heartbeatRuns)).filter(run => run.status === "queued"
    && (run.contextSnapshot as Record<string, unknown> | null)?.source === SWEEP);

  it.each([["says nothing", false], ["comments each time", true]] as const)(
    "stops after two automatic runs in a row and tells a person when the agent %s", async (_name, comments) => {
      const f = await fixture();
      await endedRun(f, 60, { wakeReason: "issue_assigned" });
      const say = async (runId: string, minutes: number) => {
        if (!comments) return;
        await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId, authorAgentId: f.agentId,
          authorType: "agent", createdByRunId: runId, body: "Still working on it.", createdAt: ago(minutes) });
      };
      // The silent agent's first automatic run is the request for a comment; the other's is the sweep's.
      const first = comments ? await sweepRun(f, 50)
        : await endedRun(f, 50, { wakeReason: "missing_issue_comment", retryReason: "missing_issue_comment" }, { issueCommentStatus: "retry_exhausted" });
      await saveDocument(f, first.id, "continuation-summary");
      await say(first.id, 50);
      // One automatic run so far: the second one still starts.
      expect(await check(f)).toMatchObject({ outcome: "repaired" });
      const [second] = await sweepWakes();
      await db.update(heartbeatRuns).set({ status: "succeeded", createdAt: ago(40), startedAt: ago(40), finishedAt: ago(40) })
        .where(eq(heartbeatRuns.id, second!.id));
      await db.update(agentWakeupRequests).set({ status: "completed" }).where(eq(agentWakeupRequests.id, second!.wakeupRequestId!));
      await say(second!.id, 40);
      await db.update(activityLog).set({ createdAt: ago(45) }).where(eq(activityLog.entityId, f.issueId));

      expect(await check(f)).toMatchObject({ outcome: "handed_to_person", retryAt: null });
      expect(await sweepWakes()).toHaveLength(0);
      expect(await card(f)).toMatchObject({ status: "blocked", assigneeAgentId: f.agentId, assigneeUserId: null });
      const notices = (await db.select().from(issueComments)).filter(comment => comment.authorType === "system");
      expect(notices).toHaveLength(1);
      expect(notices[0]!.body).toContain("Mark the task done");
      expect(notices[0]!.body).toContain("changed files in its workspace");
      expect(notices[0]!.body).toContain("Retry carries on from them");
      expect((await db.select().from(issueRecoveryActions)).filter(action => action.status === "active"))
        .toMatchObject([{ ownerType: "board" }]);

      // It stays stopped: neither the sweep nor the recovery passes start another run or clear the flag.
      await check(f);
      await f.recovery.reconcileStrandedAssignedIssues({ companyId: f.companyId, issueId: f.issueId });
      await f.recovery.reconcileActiveRecoveryActions({ companyId: f.companyId });
      expect((await db.select().from(heartbeatRuns)).filter(run => run.status === "queued")).toHaveLength(0);
      expect((await card(f)).status).toBe("blocked");
      expect((await db.select().from(issueRecoveryActions)).filter(action => action.status === "active")).toHaveLength(1);
    });

  it.each([
    ["the task's status changes", async (f: Fixture) => { await db.update(issues)
      .set({ statusVersion: sql`${issues.statusVersion} + 1` }).where(eq(issues.id, f.issueId)); }],
    ["a run a person's comment started has ended", async (f: Fixture) => { await startedBy(f, "user", { wakeReason: "issue_commented" }); }],
    ["a later run is cut off", async (f: Fixture) => { await endedRun(f, 30, { wakeReason: "issue_commented" },
      { status: "interrupted", errorCode: "server_shutdown_interrupted" }); }],
  ] as Array<[string, (f: Fixture) => Promise<void>]>)("starts no automatic run while a notice waits for a person, until %s", async (_name, act) => {
    const f = await fixture();
    const original = await endedRun(f, 60, { wakeReason: "issue_commented" });
    expect(await f.recovery.reconcileLegacyContinuation(original.id)).toBe("queued");
    const [repair] = (await db.select().from(heartbeatRuns)).filter(run => run.id !== original.id);
    await db.update(heartbeatRuns).set({ status: "succeeded", createdAt: ago(50), finishedAt: ago(50) }).where(eq(heartbeatRuns.id, repair!.id));
    await db.update(agentWakeupRequests).set({ status: "completed" }).where(eq(agentWakeupRequests.id, repair!.wakeupRequestId!));
    expect(await f.recovery.reconcileLegacyContinuation(repair!.id)).toBe("escalated");

    expect(await check(f)).toMatchObject({ outcome: "ok", verdict: { clause: "waiting", reason: "board_confirmation" } });
    await f.recovery.reconcileActiveRecoveryActions({ companyId: f.companyId });
    expect(await sweepWakes()).toHaveLength(0);
    const flagged = async () => (await db.select().from(issueRecoveryActions)).filter(action => action.status === "active" && action.ownerType === "board");
    expect(await flagged()).toHaveLength(1);

    await act(f);
    expect(await check(f)).toMatchObject({ outcome: "repaired" });
  });

  it.each([
    ["a person comments", async (f: Fixture) => { await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId,
      authorUserId: "fixture-owner", authorType: "user", body: "Carry on.", createdAt: ago(35) }); }],
    ["a person changes the status", async (f: Fixture) => { await db.insert(activityLog).values({ companyId: f.companyId, actorType: "user",
      actorId: "fixture-owner", action: "issue.updated", entityType: "issue", entityId: f.issueId, createdAt: ago(35),
      details: { status: "in_progress", _previous: { status: "blocked" } } }); }],
    ["a person presses Retry", async (f: Fixture) => { await endedRun(f, 35, { wakeReason: "task_retry" }); }],
    ["the last run was cut off", async (f: Fixture) => { await sweepRun(f, 35, { status: "interrupted", errorCode: "server_shutdown_interrupted" }); }],
  ] as Array<[string, (f: Fixture) => Promise<void>]>)("starts the count again when %s", async (_name, act) => {
    const f = await fixture();
    await sweepRun(f, 50);
    await sweepRun(f, 40);
    await act(f);
    expect(await check(f)).toMatchObject({ outcome: "repaired" });
    expect((await card(f)).status).toBe("in_progress");
  });

  async function endedFollowUp(f: Fixture) {
    const original = await endedRun(f, 60, { wakeReason: "issue_commented" });
    expect(await f.recovery.reconcileLegacyContinuation(original.id)).toBe("queued");
    const [repair] = (await db.select().from(heartbeatRuns)).filter(run => run.id !== original.id);
    await db.update(heartbeatRuns).set({ status: "succeeded", createdAt: ago(50), finishedAt: ago(50) }).where(eq(heartbeatRuns.id, repair!.id));
    await db.update(agentWakeupRequests).set({ status: "completed" }).where(eq(agentWakeupRequests.id, repair!.wakeupRequestId!));
    return repair!.id;
  }

  it.each([
    ["saves a document", async (f: Fixture, runId: string) => { await saveDocument(f, runId, "draft"); }],
    ["changes the task's status", async (f: Fixture, runId: string) => { await db.insert(activityLog).values({ companyId: f.companyId,
      actorType: "agent", actorId: f.agentId, agentId: f.agentId, runId, action: "issue.updated", entityType: "issue", entityId: f.issueId,
      createdAt: ago(45), details: { status: "in_progress", _previous: { status: "todo" } } }); }],
  ] as Array<[string, (f: Fixture, runId: string) => Promise<void>]>)("asks nobody and carries on when the one follow-up %s", async (_name, act) => {
    const f = await fixture();
    const repairId = await endedFollowUp(f);
    await act(f, repairId);

    expect(await f.recovery.reconcileLegacyContinuation(repairId)).toBe("covered");
    await f.recovery.reconcileActiveRecoveryActions({ companyId: f.companyId });
    expect((await db.select().from(issueRecoveryActions)).filter(action => action.status === "active")).toHaveLength(0);
    expect((await db.select().from(issueComments)).filter(comment => comment.authorType === "system")).toHaveLength(0);
    expect(await check(f)).toMatchObject({ outcome: "repaired" });
    expect(await sweepWakes()).toHaveLength(1);
  });

  it("stops an agent that saved work in its one follow-up and then stalls", async () => {
    const f = await fixture();
    const repairId = await endedFollowUp(f);
    await saveDocument(f, repairId, "draft");
    expect(await f.recovery.reconcileLegacyContinuation(repairId)).toBe("covered");
    const first = await sweepRun(f, 40);
    expect(await f.recovery.reconcileLegacyContinuation(first.id)).toBe("skipped");
    await sweepRun(f, 30);
    expect(await check(f)).toMatchObject({ outcome: "handed_to_person", retryAt: null });
    expect(await sweepWakes()).toHaveLength(0);
    expect((await card(f)).status).toBe("blocked");
    expect((await db.select().from(issueComments)).filter(comment => comment.authorType === "system")).toHaveLength(1);
    expect((await db.select().from(issueRecoveryActions)).filter(action => action.status === "active")).toMatchObject([{ ownerType: "board" }]);
  });

  it("still asks a person when the one follow-up leaves only a comment and Paperclip's own summary", async () => {
    const f = await fixture();
    const repairId = await endedFollowUp(f);
    await saveDocument(f, repairId, "continuation-summary");
    await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId, authorAgentId: f.agentId,
      authorType: "agent", createdByRunId: repairId, body: "I changed some files.", createdAt: ago(50) });
    expect(await f.recovery.reconcileLegacyContinuation(repairId)).toBe("escalated");
    const [notice] = (await db.select().from(issueComments)).filter(comment => comment.authorType === "system");
    expect(notice!.body).toBe("The agent finished its follow-up run without saying whether this task is done, so Paperclip has stopped starting it. "
      + "Mark the task done if it is, or comment to tell the agent what to do.");
    expect(await check(f)).toMatchObject({ outcome: "ok", verdict: { clause: "waiting", reason: "board_confirmation" } });
    expect(await sweepWakes()).toHaveLength(0);
  });

  it.each([
    ["an automatic run", "system", { wakeReason: "issue_continuation_needed", source: SWEEP }, {}],
    ["a timer run", "system", { wakeReason: "heartbeat_timer" }, { invocationSource: "timer" }],
    ["another agent's comment", "agent", { wakeReason: "issue_commented" }, {}],
  ] as const)("leaves the notice standing after %s", async (_name, actor, context, values) => {
    const f = await fixture();
    const repairId = await endedFollowUp(f);
    expect(await f.recovery.reconcileLegacyContinuation(repairId)).toBe("escalated");
    const newer = await startedBy(f, actor, context, values);
    const stands = async () => {
      await f.recovery.reconcileActiveRecoveryActions({ companyId: f.companyId });
      expect((await db.select().from(issueRecoveryActions)).filter(action => action.status === "active")).toMatchObject([{ ownerType: "board" }]);
    };
    await db.update(heartbeatRuns).set({ status: "running", finishedAt: null }).where(eq(heartbeatRuns.id, newer.id));
    await stands();
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: ago(29) }).where(eq(heartbeatRuns.id, newer.id));
    await stands();
    expect(await check(f)).toMatchObject({ outcome: "ok", verdict: { clause: "waiting", reason: "board_confirmation" } });
    expect(await sweepWakes()).toHaveLength(0);
  });

  it("still continues an agent whose automatic runs save work", async () => {
    const f = await fixture();
    await sweepRun(f, 50);
    const latest = await sweepRun(f, 40);
    await saveDocument(f, latest.id, "draft");
    expect(await check(f)).toMatchObject({ outcome: "repaired" });
    expect((await card(f)).status).toBe("in_progress");
  });

  // GH-631: the start gate cancels a continuation when the task's own summary says to wait for a review. It never ran.
  const parkedRun = (f: Fixture, minutes: number) => endedRun(f, minutes,
    { wakeReason: "issue_continuation_needed", retryReason: "issue_continuation_needed" },
    { status: "cancelled", startedAt: null, errorCode: "issue_continuation_waiting_on_review" });

  it("gives a task parked for a review that nobody was asked for one repair run, then tells a person", async () => {
    const f = await fixture();
    await endedRun(f, 60, { wakeReason: "issue_commented" });
    await parkedRun(f, 40);
    expect(await f.recovery.reconcileStrandedAssignedIssues({ companyId: f.companyId, issueId: f.issueId }))
      .toMatchObject({ dispositionRepairRequeued: 1, escalated: 0 });
    const queued = (await db.select().from(heartbeatRuns)).filter(run => run.status === "queued");
    expect(queued).toMatchObject([{ contextSnapshot: { retryReason: "issue_disposition_repair", dispositionRepairAttempt: 1 } }]);
    await db.update(heartbeatRuns).set({ status: "succeeded", createdAt: ago(30), startedAt: ago(30), finishedAt: ago(30) })
      .where(eq(heartbeatRuns.id, queued[0]!.id));
    await db.update(agentWakeupRequests).set({ status: "completed" }).where(eq(agentWakeupRequests.id, queued[0]!.wakeupRequestId!));

    expect(await f.recovery.reconcileStrandedAssignedIssues({ companyId: f.companyId, issueId: f.issueId })).toMatchObject({ escalated: 1 });
    expect((await db.select().from(issueRecoveryActions)).filter(action => action.status === "active")).toMatchObject([{ ownerType: "board" }]);
    expect((await db.select().from(issueComments)).filter(comment => comment.authorType === "system")).toHaveLength(1);
    expect((await db.select().from(heartbeatRuns)).filter(run => run.status === "queued")).toHaveLength(0);
  });

  it("tells a person at once when a parked task's agent can't be woken", async () => {
    const f = await fixture();
    await db.update(agents).set({ runtimeConfig: { heartbeat: { wakeOnDemand: false } } }).where(eq(agents.id, f.agentId));
    await parkedRun(f, 40);
    expect(await f.recovery.reconcileStrandedAssignedIssues({ companyId: f.companyId, issueId: f.issueId })).toMatchObject({ escalated: 1 });
    expect(await card(f)).toMatchObject({ status: "blocked", assigneeAgentId: f.agentId });
    expect((await db.select().from(issueRecoveryActions)).filter(action => action.status === "active")).toMatchObject([{ ownerType: "board" }]);
  });

  // PROBE (not to be kept): what happens today to a parked task, over several passes of both sweeps.
  it("PROBE a parked task goes round", async () => {
    const f = await fixture();
    await endedRun(f, 400, { wakeReason: "issue_commented" });
    await parkedRun(f, 380);
    const seen: unknown[] = [];
    for (let pass = 0; pass < 8; pass += 1) {
      const stranded = await f.recovery.reconcileStrandedAssignedIssues({ companyId: f.companyId, issueId: f.issueId });
      const swept = await check(f);
      const [wake] = await sweepWakes();
      if (wake) {
        const at = 370 - pass * 40;
        await db.update(heartbeatRuns).set({ status: "cancelled", errorCode: "issue_continuation_waiting_on_review", createdAt: ago(at), finishedAt: ago(at) })
          .where(eq(heartbeatRuns.id, wake.id));
        await db.update(agentWakeupRequests).set({ status: "cancelled" }).where(eq(agentWakeupRequests.id, wake.wakeupRequestId!));
      }
      await db.update(activityLog).set({ createdAt: ago(365 - pass * 40) }).where(eq(activityLog.entityId, f.issueId));
      seen.push([stranded.escalated, stranded.dispositionRepairRequeued, swept.outcome, Boolean(wake)]);
    }
    const told = (await db.select().from(issueComments)).filter(comment => comment.authorType === "system").length;
    expect({ seen, told, actions: (await db.select().from(issueRecoveryActions)).length, status: (await card(f)).status }).toEqual("PROBE");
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

type AstNode = {
  type: string; name?: string; value?: unknown; id?: AstNode; init?: AstNode; key?: AstNode; computed?: boolean;
  callee?: AstNode; property?: AstNode; arguments?: AstNode[]; properties?: AstNode[];
  quasis?: { value: { cooked?: string | null } }[]; expressions?: AstNode[];
  consequent?: AstNode; alternate?: AstNode; left?: AstNode; right?: AstNode; expression?: AstNode;
};

function asNode(value: unknown): AstNode | undefined {
  return value && typeof value === "object" && "type" in value ? value as AstNode : undefined;
}

function walk(node: AstNode | undefined, visit: (node: AstNode) => void): void {
  if (!node || typeof node !== "object") return;
  visit(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) for (const item of value) { if (item && typeof item === "object" && "type" in item) walk(item as AstNode, visit); }
    else if (value && typeof value === "object" && "type" in value) walk(value as AstNode, visit);
  }
}

// The strings an expression can evaluate to: literals and constants, through ternary
// branches, ?? / || / && sides and type wrappers (not the operands of a comparison).
function possibleValues(node: AstNode | undefined, constants: Map<string, string>): string[] {
  if (!node) return [];
  const direct = stringValue(node) ?? (node.type === "Identifier" ? constants.get(node.name ?? "") : undefined);
  if (direct !== undefined) return [direct];
  if (node.type === "ConditionalExpression") return [...possibleValues(node.consequent, constants), ...possibleValues(node.alternate, constants)];
  if (node.type === "LogicalExpression") return [...possibleValues(node.left, constants), ...possibleValues(node.right, constants)];
  if (["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "ParenthesizedExpression"].includes(node.type)) {
    return possibleValues(node.expression, constants);
  }
  return [];
}

// A string literal, or a template literal with no ${} expressions.
function stringValue(node: AstNode | undefined): string | undefined {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral" && !node.expressions?.length) return node.quasis?.[0]?.value.cooked ?? undefined;
  return undefined;
}

function propertyName(property: AstNode): string | undefined {
  if (property.computed) return stringValue(property.key);
  return property.key?.type === "Identifier" ? property.key.name : stringValue(property.key);
}

function calleeName(callee: AstNode | undefined): string | undefined {
  if (callee?.type === "Identifier") return callee.name;
  if (callee?.type === "MemberExpression" && !callee.computed) return callee.property?.name;
  return undefined;
}
