import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync } from "oxc-parser";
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
  "approval_rejected", "context_compaction", "goal_control", "execution_changes_requested", "heartbeat_timer", "interaction_pending", "issue_assigned",
  "issue_blockers_resolved", "issue_blocker_stalled", "issue_children_completed", "issue_commented", "issue_monitor_due", "plugin_issue_wakeup_requested",
  "issue_monitor_recovery", "issue_monitor_recovery_issue", "issue_recovery_action_restored",
  "issue_reopened_via_comment", "issue_status_changed", "issue_tree_restored", "issue_tree_resumed",
  "issue_unblock_requested", "scheduled_monitor", "task_retry", "task_watchdog_stopped_subtree",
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
