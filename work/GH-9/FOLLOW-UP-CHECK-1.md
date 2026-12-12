FAIL

Checker: Antigravity (Claude Sonnet 5.5). Nothing was run and nothing was installed. I did not edit any other file or commit.

**Limit of this check:** the sandbox denied access to `C:\Staple\.git` (this worktree's gitdir), so `git diff origin/main -- app` would not run. I reviewed the current files directly and the report's account of what changed. I cannot confirm from a diff that nothing else changed, or which reasons in `FOLLOW_UP_REASONS` are new. I treated the six groups the report names as new: restart, provider wait, capacity retry, storage retry, max-turn retry, native replacement.

I also replicated the inventory scan in Node (scratch script, outside the repo). It finds 53 reasons and 0 unclassified, so the test should not fail falsely today.

## Findings

1. **BLOCKING: the added wait, restart and replacement reasons are not follow-ups. Classifying them cuts off retry chains that upstream relies on.**
   - `scheduleBoundedRetryForRun` returns `not_scheduled` / `automatic_follow_up_limit` whenever the source run's own context matches the list (`app/server/src/services/heartbeat/retries.ts:522`). The check runs before every lane-specific branch.
   - A retry run carries its lane's `retryReason` and `wakeReason` in its context (`retries.ts:816`). So the second attempt in any of these lanes is refused.
   - Lanes affected, each with its own attempt budget that is now unreachable beyond attempt 1:
     - `server_restart`: budget `SERVER_RESTART_RETRY_MAX_ATTEMPTS = 6` (`services/execution-recovery-attempt.ts:29`). It is built to back off for "a run that keeps taking the server down" (`retries.ts:584-586`, `626-628`).
     - `storage_unavailable_wait` / `storage_unavailable_retry`: `maxAttempts: 10, delayMs: 60_000` (`storage/storage-unavailable.ts:26`). The user-facing text promises automatic retry "when storage is back" (`storage-unavailable.ts:10`, `:23`).
     - `environment_provider_wait`: the "wait again" branch at `retries.ts:543-548` can never be reached from a run already in the wait lane.
     - `ai_connection_pool_wait`, `ai_connection_pool_retry`, `provider_limit_retry`, `ai_connection_busy`, `workspace_busy`, `agent_directory_busy`, `runner_revision_wait` / `_retry`: these are wait-and-recheck chains (`heartbeat.ts:2852`, `execution-recovery-attempt.ts:92-96`).
     - `max_turns_continuation_retry`: own lane (`retries.ts:704`, `751`, `877`).
     - `native_safe_replacement`: a replacement run that fails cannot be replaced again.
   - **Stall risk in `provider-limit-wait.ts:139-145`.**
     - A deferred wake that is itself a provider-limit retry calls `scheduleBoundedRetryForRun`. It now gets `not_scheduled`, so `scheduled` stays false.
     - The code then runs `releaseIssueExecutionAndPromote` (`provider-limit-wait.ts:161`). The task loses its wait and nothing is queued to resume it.
   - **A successful continuation loses its first repair.**
     - After a server restart or storage wait, the continuation run can succeed with no disposition. It now counts as a follow-up, so `reconcileDispositionRepair` takes the `followUp && !finishedRepair` branch and returns `"skipped"` (`services/recovery/service.ts:4236-4238`).
     - No repair is queued and there is no board escalation. The card sits `in_progress` with no path.
     - The same applies at `modules/wake-queue/application/use-cases.ts:677` (immediate recovery released) and at `service.ts:2256` and `2277` (the stranded sweep marks `retryExhausted`).
   - **Why this is not just GH-9's intent.** GH-9 is about a successor queued after a finished run (event run, then repair, then repair). These lanes resume the same attempt after an interruption or wait. They already have their own bounded budgets. Treating them as successors gives no extra protection, and it removes real retries and wakes.
   - The reasons that are true successors look correct: `missing_issue_comment`, `issue_disposition_repair`, `transient_failure*`, `run_liveness_continuation`, `finish_successful_run_handoff`, `issue_review_path_lost`, `assignment_recovery`, `issue_continuation_needed`, `provider_quota_recovery`, `execution_review_participant_recovery`.
   - **Suggested fix:** keep the follow-up list to successor reasons. Treat wait, restart and replacement reasons as "resumption", which does not consume the slot. For example, give them a separate set that the inventory test also accepts, so they stay classified. Then let `retries.ts:522` apply only to the successor set.

2. **BLOCKING: the inventory test misses reasons that are passed only as the wake `reason` option.**
   - Real wake reasons are often supplied as `enqueueWakeup(..., { reason: "x" })`. The queue copies that into `contextSnapshot.wakeReason` (`services/heartbeat/run-preparation.ts:1690`, `if (!contextSnapshot.wakeReason && reason) contextSnapshot.wakeReason = reason`).
   - The scan (`heartbeat-follow-up-limit.test.ts:42`, `56`) only matches `wakeReason:` / `retryReason:` literals and `*_WAKE_REASON` / `*_RETRY_REASON` constants. It never looks at `reason:`.
   - Proof it is a hole: `task_retry` is a live wake reason (`services/task-retry.ts:362`, `462`; `services/heartbeat/run-control.ts:930`). It sets no `wakeReason` literal and is in neither list. The test still passes.
   - A new automatic retry added as `enqueueWakeup(agentId, { reason: "new_auto_retry", ... })` would not fail the test. That is the exact case the order wanted impossible.
   - **Fix options:** also collect `reason:` string literals inside enqueueWakeup option objects, or assert on `wakeReason` at the one place it is derived (`enrichWakeContextSnapshot`) from a test.
   - What does work: the test fails on a new literal `wakeReason` or `retryReason` value that is in neither list. It ignores `__tests__` and `*.test.ts`. A grep found no commented-out `wakeReason:` or `retryReason:` lines in production source.
   - **Minor:** `*.test-fixture.ts` and `*.fixture.ts` files under `services/` are scanned as production source (`antigravity.test-fixture.ts`, `runtime-context.test-fixture.ts`, `canonical-host.fixture.ts`). They contain no reason literals today, so no false failure now, but one could appear.
   - **Minor:** the constant lookup is a global name-to-value map across files (`test.ts:49-54`). Two constants with the same name and different values would shadow each other.
   - **Minor:** stale entries are not detected. `successful_run_missing_state` (follow-up list) and `issue_blocker_stalled` (not-follow-up list) appear as no literal producer in the scan. Harmless, but the lists can accumulate dead names.
   - **Minor:** shorthand (`{ wakeReason, retryReason }`, `retries.ts:816`) and ternary values are not scanned. The report discloses computed reasons, but not the `reason:` gap above.

3. **BLOCKING: the new board-action test will most likely fail at its own setup.**
   - Test: `heartbeat-follow-up-limit.test.ts:142-176`. At line 151 it expects `reconcileLegacyContinuation(repair.id)` to return `"escalated"`.
   - The fixture's `enqueueWakeup` (`:98-107`) inserts the repair's wake request with `status: "queued"`, and its payload carries `issueId` (`recovery/service.ts:3558-3561`). The test marks the repair run `succeeded` (`:149`) but never marks that wake request completed.
   - `collectDispositionRepairSourceState` counts any `queued` wake request whose payload has the issue as an active path (`recovery/disposition-repair.ts:239-251`, `286`). `reconcileDispositionRepair` calls it with no exclusions (`recovery/service.ts:4214`) and returns `"skipped"` on an active path (`service.ts:4227`).
   - The sibling test does mark it completed before escalating: `heartbeat-follow-up-limit.test.ts:131`. The new test omits that.
   - **Fix:** after line 150, add `await db.update(agentWakeupRequests).set({ status: "completed" }).where(eq(agentWakeupRequests.id, repair!.wakeupRequestId!))`.
   - Once that is fixed, the rest looks right:
     - The embedded Postgres style matches its neighbours (fixture, `truncate`, direct inserts).
     - The `wakePolicy.reason` filter matches what `escalateDispositionRepair` writes (`service.ts:3992-3996`).
     - The idempotency-key double delivery and the "one new run, one comment wake, same board action" assertions are coherent.
   - **Minor:** without the GH-9 guard the test would fail at line 151, a precondition. The event-wake assertions (`:158-175`) exercise queue code that GH-9 does not touch, so they act as a regression pin rather than a test of a change. That is acceptable for item 2 of the order, which asks for no code change.
   - Types look fine by eye (`as const` on the wake options, `!` on indexed results).

4. **Ledger finding: accurate.**
   - Spot-checked citations all hold:
     - `legacy-continuation.ts:25`: cap is 2.
     - `legacy-continuation.ts:46`: clamp.
     - `legacy-continuation.ts:56`: new episodes get the cap.
     - `legacy-continuation.ts:79`: `attempt >= maxAttempts` means exhausted.
     - `recovery/service.ts:3477`, `3518`, `4159`, `4204`, `4311`.
     - `recovery/disposition-repair.ts:18`: the separate cap of 5.
     - `legacy-continuation-authority.test.ts:39`, `196`, `216` (seeded delayed slot).
     - `legacy-continuation.test.ts:30`.
   - The conclusion also holds. A bare 2 to 1 would exhaust persisted `attempt: 1, maxAttempts: 2` episodes and fail dispatch for a repair reserved at attempt 2 (`invalid_repair_binding`).
   - **Minor omissions:**
     - `legacy-continuation.ts:56` already gives handoff and old-recovery episodes a cap of 1. Only ordinary episodes get 2.
     - With the GH-9 guard, a second attempt on a new ordinary episode appears reachable only via persisted pre-deploy state or after a failed repair. The report does not say which, and I did not verify it.

## Needed before PASS

- Fix finding 1 (successor vs resumption reasons).
- Fix finding 2 (`reason:` coverage).
- Fix finding 3 (mark the repair's wake request completed).
- Re-run on CI. The tests were not run, and I could not run them.
