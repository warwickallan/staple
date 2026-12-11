/** A queued successor carries its source in the persisted run context. Keep this
 * check independent of wake reason so one recovery lane cannot start another. */
export function isAutomaticFollowUp(context: Record<string, unknown> | null | undefined): boolean {
  if (!context) return false;
  const legacyEpisode = context.legacyDispositionEpisode;
  const legacyAttempt = legacyEpisode && typeof legacyEpisode === "object" && !Array.isArray(legacyEpisode)
    ? (legacyEpisode as Record<string, unknown>).attempt : null;
  return (typeof context.retryOfRunId === "string" && context.retryOfRunId.length > 0)
    || (typeof context.parentRunId === "string" && context.parentRunId.length > 0)
    || (typeof context.predecessorRunId === "string" && context.predecessorRunId.length > 0)
    || (typeof context.goalRolloverFromRunId === "string" && context.goalRolloverFromRunId.length > 0)
    || (context.reviewPathLost === true && typeof context.sourceRunId === "string" && context.sourceRunId.length > 0)
    || (typeof context.dispositionRepairAttempt === "number" && context.dispositionRepairAttempt > 0)
    || (typeof legacyAttempt === "number" && legacyAttempt > 0);
}
