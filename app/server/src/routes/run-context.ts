import type { Request, Response } from "express";
import { eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { heartbeatRuns } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";

export function isStatusOnlyRecoveryContext(contextSnapshot: unknown) {
  if (!contextSnapshot || typeof contextSnapshot !== "object" || Array.isArray(contextSnapshot)) return false;
  const context = contextSnapshot as Record<string, unknown>;
  return (
    context.recoveryIntent === "status_only" &&
    context.allowDeliverableWork === false &&
    context.allowDocumentUpdates === false &&
    context.resumeRequiresNormalModel === true
  );
}

/** The calling agent's own run in this company, or null when there is none. */
export async function loadActorRunContext(db: Db, req: Request, companyId: string) {
  if (req.actor.type !== "agent") return null;
  const runId = req.actor.runId?.trim();
  if (!runId || !isUuidLike(runId)) return null;
  const run = await db
    .select({
      id: heartbeatRuns.id,
      companyId: heartbeatRuns.companyId,
      agentId: heartbeatRuns.agentId,
      contextSnapshot: heartbeatRuns.contextSnapshot,
    })
    .from(heartbeatRuns)
    .where(eq(heartbeatRuns.id, runId))
    .then((rows) => rows[0] ?? null);
  if (!run || run.companyId !== companyId || run.agentId !== req.actor.agentId) return null;
  return run;
}

/**
 * Status-only recovery runs may report status but not change documents (#290 for tasks, #330 for projects).
 * Answers 403 and returns false when the caller is one; `subject` names the thing being written.
 */
export async function assertDocumentMutationAllowedByRunContext(
  db: Db,
  req: Request,
  res: Response,
  companyId: string,
  refusal: { error: string; subject: Record<string, string> },
) {
  const run = await loadActorRunContext(db, req, companyId);
  if (!run || !isStatusOnlyRecoveryContext(run.contextSnapshot)) return true;
  res.status(403).json({
    error: refusal.error,
    details: {
      ...refusal.subject,
      runId: run.id,
      recoveryIntent: "status_only",
      resumeRequiresNormalModel: true,
    },
  });
  return false;
}
