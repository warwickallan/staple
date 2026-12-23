import { and, eq, sql, type SQL } from "drizzle-orm";
import { activityLog, decisions, issues, type Db } from "@paperclipai/db";
import { textAsUuid } from "../database-id-filter.js";
import { issueReadSqlCondition, type AuthorizationActor } from "./authorization.js";

// GH-360: an entry about a task is only for people who may read that task. `read` is their issueReadSqlCondition.
// Only signed-in people are held to this; what an agent sees is unchanged. An entry whose task is gone stays.

/** True when `taskIds`, a query for ids, names a task in the company that this person may not read. */
function namesUnreadableTask(companyId: SQL, taskIds: SQL, read: SQL<boolean>) {
  return sql<boolean>`exists (select 1 from (${taskIds}) as named(task_id) join ${issues} on ${issues.id} = named.task_id
    where ${issues.companyId} = ${companyId} and not coalesce(${read}, false))`;
}

/** For activityLog rows. A task's own entries go by that task; any other entry also by the tasks its details name. */
export function activityTaskReadCondition(read: SQL<boolean>) {
  const kind = activityLog.entityType, id = textAsUuid(activityLog.entityId);
  const named = ["issueId", "originIssueId", "targetIssueId", "sourceIssueId"]
    .map((key) => sql`select ${textAsUuid(sql`(${activityLog.details} ->> ${sql.raw(`'${key}'`)})`)} where ${kind} not in ('issue', 'issue_comment', 'issue_document')`);
  return sql<boolean>`not ${namesUnreadableTask(sql`${activityLog.companyId}`, sql.join([
    sql`select case when ${kind} = 'issue' then ${id} end`,
    sql`select c.issue_id from issue_comments c where ${kind} = 'issue_comment' and c.id = ${id}`,
    sql`select d.issue_id from issue_documents d where ${kind} = 'issue_document' and (d.id = ${id} or d.document_id = ${id})`,
    sql`select o.origin_issue_id from decisions o where ${kind} = 'decision' and o.id = ${id}`,
    ...named,
  ], sql` union all `), read)}`;
}

/** For decisions rows, by the task each one came from. */
export function decisionTaskReadCondition(read: SQL<boolean>) {
  return sql<boolean>`not ${namesUnreadableTask(sql`${decisions.companyId}`, sql`select ${decisions.originIssueId}`, read)}`;
}

/** For a live update about a decision. A new one is announced before it is saved, so the task it names is asked first. */
export async function canReadDecisionUpdate(db: Db, actor: AuthorizationActor, companyId: string, decisionId: string, details: unknown) {
  const told = details && typeof details === "object" ? (details as Record<string, unknown>).originIssueId : null;
  const taskId = typeof told === "string" ? told : (await db.select({ id: decisions.originIssueId }).from(decisions)
    .where(and(eq(decisions.id, decisionId), eq(decisions.companyId, companyId))).limit(1))[0]?.id;
  if (!taskId) return false;
  const rows = await db.select({ id: issues.id }).from(issues)
    .where(and(eq(issues.id, taskId), eq(issues.companyId, companyId), await issueReadSqlCondition(db, actor))).limit(1);
  return rows.length > 0;
}
