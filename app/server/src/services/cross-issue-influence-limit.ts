import { and, count, eq, gt, isNull, min, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { activityLog, heartbeatRuns } from "@paperclipai/db";
import { isUuidLike, issueWriteDenialResponse } from "@paperclipai/shared";
import { forbidden } from "../errors.js";
import { logger } from "../middleware/logger.js";

export const CROSS_ISSUE_INFLUENCE_LIMIT = 20;
export const RUNLESS_ISSUE_WRITE_BURST_LIMIT = 60;
export const RUNLESS_ISSUE_WRITE_BURST_WINDOW_MS = 10 * 60 * 1000;
export const CROSS_ISSUE_INFLUENCE_ENFORCE_AT = new Date("2026-08-11T00:00:00.000Z");

const CROSS_ISSUE_INFLUENCE_ACTIVITY = "issue.cross_issue_influence_observed";
const CROSS_ISSUE_INFLUENCE_REJECTED_ACTIVITY = "issue.cross_issue_influence_cap_rejected";

/**
 * Every kind shares one per-run counter (or per-agent rolling 10-minute burst
 * guard for runless writes authorized via tasks:write_without_run). `interaction_resolution`
 * covers the issue-thread accept/reject/respond/verdict routes: an open `anyone`
 * resolver audience is not a licence to resolve, wake, and spawn suggested tasks
 * across the whole company from one run.
 */
export type CrossIssueInfluenceKind = "comment" | "update" | "interaction_resolution";

export type CrossIssueInfluenceDecision = {
  allowed: boolean;
  mode: "log_only" | "enforce";
  scope?: "run" | "burst";
  count: number;
  cap: number;
  enforceAt: string;
  retryAfterSeconds?: number;
};

export function crossIssueInfluenceRunContextError() {
  // Copy comes from the shared issue-write denial contract (the open cross-task write design (failure UX))
  // so the agent reading this 403 is told the fix, not just the refusal.
  const { body } = issueWriteDenialResponse("cross_issue_influence_run_context_required");
  return forbidden(body.error, body.details);
}

function issueWriteRunContextUnavailableError() {
  const { body } = issueWriteDenialResponse("issue_write_run_context_unavailable");
  return forbidden(body.error, body.details);
}

function readRunSourceIssueId(contextSnapshot: unknown) {
  if (!contextSnapshot || typeof contextSnapshot !== "object" || Array.isArray(contextSnapshot)) return null;
  const context = contextSnapshot as Record<string, unknown>;
  for (const candidate of [context.issueId, context.taskId]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return null;
}

export function evaluateCrossIssueInfluenceLimit(input: {
  priorCount: number;
  now?: Date;
}): CrossIssueInfluenceDecision {
  const now = input.now ?? new Date();
  const mode = now >= CROSS_ISSUE_INFLUENCE_ENFORCE_AT ? "enforce" : "log_only";
  const nextCount = input.priorCount + 1;
  return {
    allowed: mode === "log_only" || nextCount <= CROSS_ISSUE_INFLUENCE_LIMIT,
    mode,
    count: nextCount,
    cap: CROSS_ISSUE_INFLUENCE_LIMIT,
    enforceAt: CROSS_ISSUE_INFLUENCE_ENFORCE_AT.toISOString(),
  };
}

export function evaluateRunlessIssueWriteBurstLimit(input: {
  priorCount: number;
  oldestCreatedAt?: Date | null;
  now?: Date;
}): CrossIssueInfluenceDecision {
  const now = input.now ?? new Date();
  const mode = now >= CROSS_ISSUE_INFLUENCE_ENFORCE_AT ? "enforce" : "log_only";
  const nextCount = input.priorCount + 1;
  const allowed = mode === "log_only" || nextCount <= RUNLESS_ISSUE_WRITE_BURST_LIMIT;
  let retryAfterSeconds: number | undefined;
  if (!allowed) {
    const maxSeconds = Math.ceil(RUNLESS_ISSUE_WRITE_BURST_WINDOW_MS / 1000);
    const remainingMs = input.oldestCreatedAt
      ? input.oldestCreatedAt.getTime() + RUNLESS_ISSUE_WRITE_BURST_WINDOW_MS - now.getTime()
      : RUNLESS_ISSUE_WRITE_BURST_WINDOW_MS;
    retryAfterSeconds = Math.min(maxSeconds, Math.max(1, Math.ceil(remainingMs / 1000)));
  }
  return {
    allowed,
    mode,
    scope: "burst",
    count: nextCount,
    cap: RUNLESS_ISSUE_WRITE_BURST_LIMIT,
    enforceAt: CROSS_ISSUE_INFLUENCE_ENFORCE_AT.toISOString(),
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
  };
}

/**
 * Atomically observes one cross-issue influence attempt for a heartbeat run.
 *
 * Locking the run row serializes concurrent attempts from the same run. The
 * observation is intentionally recorded before the route mutation: once the
 * rollout reaches enforcement, failures cannot be used to race or probe past
 * the fail-closed backstop.
 */
export async function observeCrossIssueInfluence(
  db: Db,
  input: {
    companyId: string;
    runId?: string | null;
    allowWithoutRun?: boolean;
    agentId: string;
    responsibleUserId?: string | null;
    targetIssueId: string;
    targetIssueIdentifier?: string | null;
    kind: CrossIssueInfluenceKind;
    now?: Date;
  },
): Promise<CrossIssueInfluenceDecision | null> {
  if (input.runId === undefined || input.runId === null) {
    if (!input.allowWithoutRun) throw crossIssueInfluenceRunContextError();
    const now = input.now ?? new Date();
    const windowStart = new Date(now.getTime() - RUNLESS_ISSUE_WRITE_BURST_WINDOW_MS);

    return db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`cross-issue-influence-burst:${input.companyId}:${input.agentId}`}, 0))`,
      );

      const windowRow = await tx
        .select({
          count: count(),
          oldestCreatedAt: min(activityLog.createdAt),
        })
        .from(activityLog)
        .where(and(
          eq(activityLog.companyId, input.companyId),
          eq(activityLog.agentId, input.agentId),
          isNull(activityLog.runId),
          eq(activityLog.action, CROSS_ISSUE_INFLUENCE_ACTIVITY),
          gt(activityLog.createdAt, windowStart),
        ))
        .then((rows) => rows[0]);
      const priorCount = Number(windowRow?.count ?? 0);
      const oldestCreatedAt =
        windowRow?.oldestCreatedAt instanceof Date
          ? windowRow.oldestCreatedAt
          : windowRow?.oldestCreatedAt
            ? new Date(windowRow.oldestCreatedAt)
            : null;
      const decision = evaluateRunlessIssueWriteBurstLimit({
        priorCount,
        oldestCreatedAt,
        now,
      });

      await tx.insert(activityLog).values({
        companyId: input.companyId,
        actorType: "agent",
        actorId: input.agentId,
        agentId: input.agentId,
        runId: null,
        responsibleUserId: input.responsibleUserId ?? null,
        action: decision.allowed
          ? CROSS_ISSUE_INFLUENCE_ACTIVITY
          : CROSS_ISSUE_INFLUENCE_REJECTED_ACTIVITY,
        entityType: "issue",
        entityId: input.targetIssueId,
        ...(input.now ? { createdAt: input.now } : {}),
        details: {
          kind: input.kind,
          scope: "burst",
          withoutRun: true,
          sourceIssueId: null,
          targetIssueId: input.targetIssueId,
          targetIssueIdentifier: input.targetIssueIdentifier ?? null,
          count: decision.count,
          cap: decision.cap,
          mode: decision.mode,
          enforceAt: decision.enforceAt,
          allowed: decision.allowed,
          ...(decision.retryAfterSeconds !== undefined
            ? { retryAfterSeconds: decision.retryAfterSeconds }
            : {}),
        },
      });

      const logContext = {
        event: "cross_issue_influence_cap",
        scope: "burst",
        companyId: input.companyId,
        runId: null,
        agentId: input.agentId,
        sourceIssueId: null,
        targetIssueId: input.targetIssueId,
        kind: input.kind,
        count: decision.count,
        cap: decision.cap,
        mode: decision.mode,
        enforceAt: decision.enforceAt,
        allowed: decision.allowed,
        ...(decision.retryAfterSeconds !== undefined
          ? { retryAfterSeconds: decision.retryAfterSeconds }
          : {}),
      };
      if (decision.allowed) {
        logger.info(logContext, "runless issue write observed");
      } else {
        logger.warn(logContext, "runless issue write burst limit exceeded");
      }

      return decision;
    });
  }

  // API-key callers control the run header. Reject malformed UUIDs before the
  // database can turn an untrusted identifier into a PostgreSQL cast error.
  if (!isUuidLike(input.runId)) throw crossIssueInfluenceRunContextError();
  const runId = input.runId;

  return db.transaction(async (tx) => {
    const run = await tx
      .select({
        id: heartbeatRuns.id,
        companyId: heartbeatRuns.companyId,
        agentId: heartbeatRuns.agentId,
        responsibleUserId: heartbeatRuns.responsibleUserId,
        contextSnapshot: heartbeatRuns.contextSnapshot,
      })
      .from(heartbeatRuns)
      .where(and(
        eq(heartbeatRuns.id, runId),
        eq(heartbeatRuns.companyId, input.companyId),
        eq(heartbeatRuns.agentId, input.agentId),
      ))
      .for("update")
      .then((rows) => rows[0] ?? null);
    if (
      !run ||
      run.companyId !== input.companyId ||
      run.agentId !== input.agentId
    ) {
      throw issueWriteRunContextUnavailableError();
    }

    // An unscoped run (timer heartbeat with no checked-out issue) has no source
    // issue, so every issue write it makes is cross-issue by definition and
    // spends the cap. The locked run row above is the attribution anchor;
    // rejecting these writes as run-less left live heartbeat runs unable to
    // comment or update any task at all.
    const sourceIssueId = readRunSourceIssueId(run.contextSnapshot);
    if (
      sourceIssueId !== null &&
      (sourceIssueId === input.targetIssueId ||
        (input.targetIssueIdentifier && sourceIssueId.toUpperCase() === input.targetIssueIdentifier.toUpperCase()))
    ) {
      return null;
    }

    const priorCount = await tx
      .select({ count: count() })
      .from(activityLog)
      .where(and(
        eq(activityLog.companyId, input.companyId),
        eq(activityLog.runId, runId),
        eq(activityLog.action, CROSS_ISSUE_INFLUENCE_ACTIVITY),
      ))
      .then((rows) => Number(rows[0]?.count ?? 0));
    const decision = evaluateCrossIssueInfluenceLimit({ priorCount, now: input.now });

    await tx.insert(activityLog).values({
      companyId: input.companyId,
      actorType: "agent",
      actorId: input.agentId,
      agentId: input.agentId,
      runId,
      responsibleUserId: input.responsibleUserId ?? run.responsibleUserId ?? null,
      action: decision.allowed
        ? CROSS_ISSUE_INFLUENCE_ACTIVITY
        : CROSS_ISSUE_INFLUENCE_REJECTED_ACTIVITY,
      entityType: "issue",
      entityId: input.targetIssueId,
      ...(input.now ? { createdAt: input.now } : {}),
      details: {
        kind: input.kind,
        sourceIssueId,
        targetIssueId: input.targetIssueId,
        targetIssueIdentifier: input.targetIssueIdentifier ?? null,
        count: decision.count,
        cap: decision.cap,
        mode: decision.mode,
        enforceAt: decision.enforceAt,
        allowed: decision.allowed,
      },
    });

    const logContext = {
      event: "cross_issue_influence_cap",
      companyId: input.companyId,
      runId,
      agentId: input.agentId,
      sourceIssueId,
      targetIssueId: input.targetIssueId,
      kind: input.kind,
      count: decision.count,
      cap: decision.cap,
      mode: decision.mode,
      enforceAt: decision.enforceAt,
      allowed: decision.allowed,
    };
    if (decision.allowed) {
      logger.info(logContext, "cross-issue influence observed");
    } else {
      logger.warn(logContext, "cross-issue influence cap exceeded");
    }

    return decision;
  });
}

export function crossIssueInfluenceLimitError(
  decision: CrossIssueInfluenceDecision,
  context: { actorLabel?: string | null; assigneeLabel?: string | null; issueIdentifier?: string | null } = {},
) {
  // The cap is a rate backstop, not a permission decision — the shared copy
  // contract says so explicitly, and names the next run (or burst window) as the way forward.
  const { body } = issueWriteDenialResponse("cross_issue_influence_cap_exceeded", {
    ...context,
    cap: decision.cap,
    scope: decision.scope ?? "run",
    count: decision.count,
    retryAfterSeconds: decision.retryAfterSeconds ?? null,
    enforceAt: decision.enforceAt,
  });
  return {
    error: body.error,
    details: {
      ...body.details,
      cap: decision.cap,
      ...(decision.scope ? { scope: decision.scope } : {}),
      count: decision.count,
      ...(decision.retryAfterSeconds !== undefined
        ? { retryAfterSeconds: decision.retryAfterSeconds }
        : {}),
      mode: decision.mode,
      enforceAt: decision.enforceAt,
    },
  };
}
