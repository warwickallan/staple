import type { Request, Response } from "express";
import type { accessService } from "../services/index.js";
import { getAccessibleResource } from "./authz.js";

export interface ReadableIssueFields {
  id: string;
  companyId: string;
  projectId: string | null;
  parentId: string | null;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  status: string;
}

/** Whether the actor may read this task: the issue:read check, without answering the request. */
export async function canReadIssue(
  access: ReturnType<typeof accessService>,
  actor: Request["actor"],
  issue: ReadableIssueFields,
): Promise<boolean> {
  const decision = await access.decide({
    actor,
    action: "issue:read",
    resource: {
      type: "issue",
      companyId: issue.companyId,
      issueId: issue.id,
      projectId: issue.projectId,
      parentIssueId: issue.parentId,
      assigneeAgentId: issue.assigneeAgentId,
      assigneeUserId: issue.assigneeUserId,
      status: issue.status,
    },
    scope: {
      issueId: issue.id,
      projectId: issue.projectId,
      parentIssueId: issue.parentId,
      assigneeAgentId: issue.assigneeAgentId,
      assigneeUserId: issue.assigneeUserId,
    },
  });
  return decision.allowed;
}

/**
 * The task when the actor may read it. Company access alone is not enough: a
 * private task stays hidden from members who cannot read it. A denial answers
 * with the same 404 as a missing task, so the task's existence does not leak.
 */
export async function getReadableIssue<T extends ReadableIssueFields>(
  access: ReturnType<typeof accessService>,
  req: Request,
  res: Response,
  issue: T | null | undefined | Promise<T | null | undefined>,
  notFoundMessage: string,
): Promise<T | null> {
  const resolved = await getAccessibleResource(req, res, issue, notFoundMessage);
  if (!resolved) return null;
  if (await canReadIssue(access, req.actor, resolved)) return resolved;
  res.status(404).json({ error: notFoundMessage });
  return null;
}
