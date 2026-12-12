import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { agents, agentWakeupRequests, companies, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRunEvents, heartbeatRuns, issueComments, issueRecoveryActions, issues } from "@paperclipai/db";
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
  "approval_approved", "approval_cancelled", "chat_task_completed", "cloud_trial_migrated_resume",
  "context_compaction", "execution_changes_requested", "heartbeat_timer", "interaction_pending", "issue_assigned",
  "issue_blockers_resolved", "issue_blocker_stalled", "issue_children_completed", "issue_commented", "issue_monitor_due",
  "issue_monitor_recovery", "issue_monitor_recovery_issue", "issue_recovery_action_restored",
  "issue_reopened_via_comment", "issue_status_changed", "issue_tree_restored", "issue_tree_resumed",
  "issue_unblock_requested", "scheduled_monitor", "task_retry", "task_watchdog_stopped_subtree",
]);

it("classifies every literal wake or retry reason in production source", () => {
  const sourceRoot = fileURLToPath(new URL("../", import.meta.url));
  const reasons = new Set<string>();
  const sources: string[] = [];
  function visit(folder: string) {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.name === "__tests__") continue;
      const path = join(folder, entry.name);
      if (entry.isDirectory()) { visit(path); continue; }
      if (!entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts") ||
          entry.name.endsWith(".fixture.ts") || entry.name.endsWith(".test-fixture.ts")) continue;
      const source = withoutComments(readFileSync(path, "utf8"));
      sources.push(source);
      for (const match of source.matchAll(/\b(?:wakeReason|retryReason)\s*:\s*(["'`])([^"'`$\\\n]+)\1|\b[A-Z0-9_]*(?:WAKE_REASON|RETRY_REASON)\s*=\s*(["'`])([^"'`$\\\n]+)\3/g)) {
        const reason = match[2] ?? match[4];
        if (reason && /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(reason)) reasons.add(reason);
      }
    }
  }
  visit(sourceRoot);
  const constants = new Map<string, string>();
  for (const source of sources) {
    for (const match of source.matchAll(/\bconst\s+([A-Z][A-Z0-9_]*)\s*=\s*(["'`])([^"'`$\\\n]+)\2/g)) {
      constants.set(match[1]!, match[3]!);
    }
  }
  for (const source of sources) {
    for (const match of source.matchAll(/\b(?:wakeReason|retryReason)\s*:\s*([A-Z][A-Z0-9_]*)\b/g)) {
      const reason = constants.get(match[1]!);
      if (reason && /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(reason)) reasons.add(reason);
    }
    // TypeScript 7 has no compiler API in the typescript package, so scan the
    // text of each enqueueWakeup(...) call and its `reason:` option.
    for (const call of wakeupCalls(source)) {
      for (const option of call.matchAll(/\breason\s*:\s*/g)) {
        if (depthAt(call, option.index!) !== 1) continue; // only the options object's own `reason`
        const value = optionValue(call, option.index! + option[0].length);
        for (const literal of value.matchAll(/["'`]([a-z][a-z0-9]*(?:_[a-z0-9]+)*)["'`]/g)) reasons.add(literal[1]!);
        for (const name of value.matchAll(/\b([A-Z][A-Z0-9_]*)\b/g)) {
          const reason = constants.get(name[1]!);
          if (reason && /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(reason)) reasons.add(reason);
        }
      }
    }
  }
  for (const reason of Object.values(RECOVERY_REASON_KINDS)) reasons.add(reason);
  expect(reasons.has("task_retry")).toBe(true);
  expect([...reasons].filter(reason => isResumptionReason(reason) &&
    isAutomaticFollowUp({ wakeReason: reason })).sort()).toEqual([]);
  expect([...reasons].filter(reason => !NOT_FOLLOW_UP_REASONS.has(reason) &&
    !isResumptionReason(reason) && !isAutomaticFollowUp({ wakeReason: reason })).sort()).toEqual([]);
});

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

// Comments replaced by spaces, so later scans can't be misled by brackets or commas in them.
function withoutComments(source: string): string {
  let out = "";
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    if (c === '"' || c === "'" || c === "`") { const end = skipString(source, i); out += source.slice(i, end + 1); i = end; continue; }
    if (c === "/" && source[i + 1] === "/") { const end = source.indexOf("\n", i); const stop = end < 0 ? source.length : end; out += " ".repeat(stop - i); i = stop - 1; continue; }
    if (c === "/" && source[i + 1] === "*") { const end = source.indexOf("*/", i + 2); const stop = end < 0 ? source.length : end + 2; out += source.slice(i, stop).replace(/[^\n]/g, " "); i = stop - 1; continue; }
    out += c;
  }
  return out;
}

// The text of every enqueueWakeup(...) call, brackets matched; strings and comments skipped.
function wakeupCalls(source: string): string[] {
  const calls: string[] = [];
  for (const match of source.matchAll(/\benqueueWakeup\s*\(/g)) {
    const open = match.index! + match[0].length - 1;
    const close = matchingBracket(source, open);
    if (close > open) calls.push(source.slice(open + 1, close));
  }
  return calls;
}

function matchingBracket(source: string, open: number): number {
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    const c = source[i]!;
    if (c === '"' || c === "'" || c === "`") { i = skipString(source, i); continue; }
    if (c === "/" && source[i + 1] === "/") { i = source.indexOf("\n", i); if (i < 0) return -1; continue; }
    if (c === "/" && source[i + 1] === "*") { i = source.indexOf("*/", i) + 1; if (i <= 0) return -1; continue; }
    if (c === "(" || c === "{" || c === "[") depth++;
    else if (c === ")" || c === "}" || c === "]") { depth--; if (depth === 0) return i; }
  }
  return -1;
}

function skipString(source: string, start: number): number {
  const quote = source[start]!;
  for (let i = start + 1; i < source.length; i++) {
    if (source[i] === "\\") { i++; continue; }
    if (quote === "`" && source[i] === "$" && source[i + 1] === "{") {
      const close = matchingBracket(source, i + 1);
      if (close < 0) return source.length;
      i = close; continue;
    }
    if (source[i] === quote) return i;
  }
  return source.length;
}

// Bracket depth at a position in a call's text (1 = directly inside an argument object).
function depthAt(text: string, at: number): number {
  let depth = 0;
  for (let i = 0; i < at; i++) {
    const c = text[i]!;
    if (c === '"' || c === "'" || c === "`") { i = skipString(text, i); continue; }
    if (c === "(" || c === "{" || c === "[") depth++;
    else if (c === ")" || c === "}" || c === "]") depth--;
  }
  return depth;
}

// One option's value: up to the next comma or closing bracket at the same depth.
function optionValue(text: string, from: number): string {
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"' || c === "'" || c === "`") { i = skipString(text, i); continue; }
    if (c === "(" || c === "{" || c === "[") depth++;
    else if (c === ")" || c === "}" || c === "]") { if (depth === 0) return text.slice(from, i); depth--; }
    else if (c === "," && depth === 0) return text.slice(from, i);
  }
  return text.slice(from);
}
