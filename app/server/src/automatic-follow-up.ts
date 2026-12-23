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
  // These waits have no chain-wide attempt or time limit in upstream.
  "workspace_busy",
  "workspace_busy_retry",
  "ai_connection_busy",
  "ai_connection_busy_retry",
  "ai_connection_pool_wait",
  "successful_run_missing_state",
  "provider_quota_recovery",
  "execution_review_participant_recovery",
]);

/** Wait lanes with their own upstream limit do not spend the execution successor slot. */
const RESUMPTION_REASONS = new Set([
  "server_restart",
  // INTERRUPTED_PREPARATION_RETRY_MAX_ATTEMPTS in services/execution-recovery-attempt.ts.
  "interrupted_preparation",
  // AGENT_DIRECTORY_BUSY_MAX_DEFERRALS in services/heartbeat/agent-directory-busy.ts.
  "agent_directory_busy", "agent_directory_busy_retry",
  // INTERACTION_CONTINUATION_INFRA_MAX_ATTEMPTS in services/heartbeat/retries.ts.
  "interaction_continuation_infra_retry",
  // NATIVE_PROVIDER_LIMIT_WINDOW_MS in services/native-runtime/native-startup-retry.ts.
  "provider_limit_retry",
  // One retry at the reported reset; its evidence expires at the same window (services/heartbeat/provider-limit-wait.ts).
  "provider_limit_wait",
  // RUNNER_REVISION_MISMATCH_RETRY.maxAttempts in services/runner-revision-mismatch.ts.
  "runner_revision_wait",
  // STORAGE_UNAVAILABLE_RETRY.maxAttempts in storage/storage-unavailable.ts.
  "storage_unavailable_wait",
  "max_turns_continuation_retry",
  "ai_connection_pool_retry",
  "environment_provider_wait",
  "runner_revision_retry",
  "storage_unavailable_retry",
  "native_safe_replacement",
  // WORKSPACE_RUNTIME_UPDATING_RETRY.maxAttempts in services/workspace-provider-failure.ts.
  "runtime_update_wait", "runtime_update_retry",
]);

export function isResumptionReason(reason: string): boolean {
  return RESUMPTION_REASONS.has(reason);
}

export function isAutomaticFollowUp(context: Record<string, unknown> | null | undefined): boolean {
  if (!context) return false;
  // provider-limit preflight uses the shared pool retry reason, but its evidence
  // expires at NATIVE_PROVIDER_LIMIT_WINDOW_MS (services/native-runtime/native-startup-retry.ts).
  if (context.wakeReason === "provider_limit_retry" && context.retryReason === "ai_connection_pool_wait") return false;
  // Paperclip wakes every plain retry as transient_failure_retry. When the specific reason has its own limit, that decides.
  if (context.wakeReason === "transient_failure_retry" && isResumptionReason(String(context.retryReason ?? ""))) return false;
  return FOLLOW_UP_REASONS.has(String(context.retryReason ?? "")) ||
    FOLLOW_UP_REASONS.has(String(context.wakeReason ?? "")) ||
    (context.wakeReason === "goal_control" && typeof context.goalRolloverFromRunId === "string");
}
