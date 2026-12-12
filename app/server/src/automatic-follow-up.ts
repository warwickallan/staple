/** Only automatic successor reasons consume an event wake's follow-up slot.
 * Lineage IDs also occur on independent event wakes and operator retries. */
const FOLLOW_UP_REASONS = new Set([
  "missing_issue_comment",
  "issue_disposition_repair",
  "transient_failure",
  "transient_failure_retry",
  "max_turns_continuation",
  "run_liveness_continuation",
  "finish_successful_run_handoff",
  "issue_review_path_lost",
  "assignment_recovery",
  "issue_continuation_needed",
  "workspace_busy",
  "workspace_busy_retry",
  "interrupted_preparation",
  "ai_connection_busy",
  "ai_connection_busy_retry",
  "agent_directory_busy",
  "agent_directory_busy_retry",
  "interaction_continuation_infra_retry",
  "provider_limit_retry",
  "ai_connection_pool_wait",
  "runner_revision_wait",
  "storage_unavailable_wait",
  "successful_run_missing_state",
  "provider_quota_recovery",
  "execution_review_participant_recovery",
]);

/** Classified wake reasons that are not on the follow-up list (unchanged from main). Whether
 * wait/busy lanes already on that list should leave it is a separate decision (#9). */
const RESUMPTION_REASONS = new Set([
  "server_restart",
  "max_turns_continuation_retry",
  "ai_connection_pool_retry",
  "environment_provider_wait",
  "runner_revision_retry",
  "storage_unavailable_retry",
  "native_safe_replacement",
]);

export function isResumptionReason(reason: string): boolean {
  return RESUMPTION_REASONS.has(reason);
}

export function isAutomaticFollowUp(context: Record<string, unknown> | null | undefined): boolean {
  if (!context) return false;
  return FOLLOW_UP_REASONS.has(String(context.retryReason ?? "")) ||
    FOLLOW_UP_REASONS.has(String(context.wakeReason ?? "")) ||
    (context.wakeReason === "goal_control" && typeof context.goalRolloverFromRunId === "string");
}
