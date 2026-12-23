import { and, desc, eq, gt, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { activityLog, agentWakeupRequests, documentRevisions, heartbeatRuns, issueComments, issueDocuments, issueWorkProducts, type Db } from "@paperclipai/db";
import { ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY } from "@paperclipai/shared";
import { isAutomaticFollowUp } from "../../automatic-follow-up.js";

/** Automatic runs in a row that may finish without moving the task before a person is asked. */
export const REPEATED_AUTOMATIC_RUN_LIMIT = 2;

function statusChanged() {
  const details = activityLog.details;
  return sql`coalesce(${details}->>'toStatus', ${details}->>'status')
    <> coalesce(${details}#>>'{_previous,status}', ${details}->>'previousStatus', ${details}->>'fromStatus')`;
}

/** Whether a person has started a run on this task (a comment, Retry or a new assignment) since the run a notice is about.
 * Automatic, timer and other agents' runs aren't an answer: they would clear the notice and let the runs go round again. */
export async function personStartedRunSince(db: Db, issue: { id: string; companyId: string }, noticeRunId: unknown): Promise<boolean> {
  if (typeof noticeRunId !== "string") return false;
  const rows = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
    .innerJoin(agentWakeupRequests, and(eq(agentWakeupRequests.companyId, heartbeatRuns.companyId),
      or(eq(agentWakeupRequests.runId, heartbeatRuns.id), eq(agentWakeupRequests.id, heartbeatRuns.wakeupRequestId))))
    .where(and(eq(heartbeatRuns.companyId, issue.companyId), sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issue.id}`,
      eq(agentWakeupRequests.requestedByActorType, "user"),
      sql`${heartbeatRuns.createdAt} > (select notice_run.created_at from heartbeat_runs notice_run
        where notice_run.id::text = ${noticeRunId} and notice_run.company_id = ${issue.companyId})`)).limit(1);
  return rows.length > 0;
}

/** Whether any of these runs itself saved a document or work product, or changed the task's status. */
export async function runsMovedTask(db: Db, issue: { id: string; companyId: string }, runIds: string[]): Promise<boolean> {
  const moved = await Promise.all([
    db.select({ id: activityLog.id }).from(activityLog).where(and(
      eq(activityLog.companyId, issue.companyId), eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issue.id),
      inArray(activityLog.runId, runIds), ne(activityLog.actorType, "system"), statusChanged())).limit(1),
    db.select({ id: documentRevisions.id }).from(documentRevisions)
      .innerJoin(issueDocuments, eq(issueDocuments.documentId, documentRevisions.documentId)).where(and(
        eq(documentRevisions.companyId, issue.companyId), eq(issueDocuments.issueId, issue.id),
        ne(issueDocuments.key, ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY),
        inArray(documentRevisions.createdByRunId, runIds))).limit(1),
    db.select({ id: issueWorkProducts.id }).from(issueWorkProducts).where(and(
      eq(issueWorkProducts.companyId, issue.companyId), eq(issueWorkProducts.issueId, issue.id),
      inArray(issueWorkProducts.createdByRunId, runIds))).limit(1),
  ]);
  return moved.some(rows => rows.length > 0);
}

/**
 * Whether the assignee's newest runs were all started automatically, all
 * succeeded, and left the task where it was. A run that was cut off or failed,
 * one a person or an event started, one that saved a document or work product,
 * a person's comment and a status change each start the count again. The
 * agent's own comments do not: an agent that only comments is not moving.
 */
export async function repeatedAutomaticRunsLeftTaskUnmoved(db: Db,
  issue: { id: string; companyId: string; assigneeAgentId: string | null }): Promise<boolean> {
  const runs = await db.select({ id: heartbeatRuns.id, status: heartbeatRuns.status, agentId: heartbeatRuns.agentId,
    createdAt: heartbeatRuns.createdAt, contextSnapshot: heartbeatRuns.contextSnapshot }).from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, issue.companyId), sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issue.id}`))
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(REPEATED_AUTOMATIC_RUN_LIMIT);
  if (runs.length < REPEATED_AUTOMATIC_RUN_LIMIT || !runs.every(run => run.status === "succeeded"
    && run.agentId === issue.assigneeAgentId && isAutomaticFollowUp(run.contextSnapshot))) return false;

  const runIds = runs.map(run => run.id);
  const since = runs[runs.length - 1]!.createdAt;
  if (await runsMovedTask(db, issue, runIds)) return false;
  const moved = await Promise.all([
    db.select({ id: issueComments.id }).from(issueComments).where(and(
      eq(issueComments.companyId, issue.companyId), eq(issueComments.issueId, issue.id), gt(issueComments.createdAt, since),
      sql`${issueComments.authorUserId} is not null`, isNull(issueComments.authorAgentId),
      isNull(issueComments.derivedAuthorAgentId), isNull(issueComments.createdByRunId))).limit(1),
    db.select({ id: activityLog.id }).from(activityLog).where(and(
      eq(activityLog.companyId, issue.companyId), eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issue.id),
      gt(activityLog.createdAt, since), ne(activityLog.actorType, "system"),
      statusChanged())).limit(1),
  ]);
  return moved.every(rows => rows.length === 0);
}
