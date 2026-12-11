# GH-9 first slice

## Cause

A successful event run with no durable disposition could queue a repair. When that repair finished without a disposition, completion and recovery reconciliation treated it as another eligible source. The bounded repair counter and its per-attempt idempotency key allowed a second repair for the same agent and card. Dedupe was working per attempt; it did not enforce the one-follow-up rule.

## Change

One shared reason check identifies automatic successors. Missing-comment policy, native liveness continuation, successful-run handoff, review-path recovery, goal rollover, bounded failure/max-turn/infrastructure retries, wake-queue immediate recovery, and legacy disposition repair now stop at a follow-up. Stranded-work recovery uses the same check before scheduling. A successfully finished disposition repair that still leaves no disposition escalates to the board with an audit record instead of queuing again. New event wakes, including assignments, comments and resolved blockers, remain eligible for their first run and one follow-up. Existing atomic admission, idempotency keys, budgets, and `selfWakeOnly` checks remain in place.

## Evidence and gap

Added `heartbeat-follow-up-limit.test.ts` to `staple-tests.txt`; it covers comment intake, one repair, and a follow-up's comment/failure paths. Updated legacy tests that expected a second repair. `git diff --check` passed. I did not run tests, types, the live repro, or CI: this worktree has no installed dependencies and the brief forbids installation. External provider comment delivery and unrelated new events are outside this slice.

## FIX-1

Restored the upstream delayed-dispatch gates, supersession cases, source identity, and accounting assertions against the first repair; changed second-repair expectations have `// Staple GH-9:` comments. The new follow-up-limit escalation requires a successfully finished disposition repair with no durable path. Queued, running, failed, and missing-comment runs do not escalate, including in the recovery sweep. Repeated escalation for one card and agent reuses its open board action; the card stays in progress and the action is not an execution hold.

Completion gives a missing-comment retry the sole follow-up slot, suppressing immediate recovery, review-path, liveness, and goal-rollover successors. The shared check uses specific reasons, so event wakes and person retries with lineage markers retain their follow-up. Skips append a run event while preserving comment status and retry time. The helper moved above `services` and `modules`. Removed the earlier selfWakeOnly and watchdog tests because they passed without GH-9; they are no longer claimed as evidence. Added completion-path, marker, sweep, audit, and escalation tests. Dependencies are absent, so tests and the live repro could not run; `git diff --check` passed.

## FIX-2

The missing-comment retry was classified as an automatic follow-up before its original comment audit could record `retry_exhausted`; it returned `not_applicable` instead. The same early return caused the mention-during-another-agent-run test to time out while waiting for the primary agent's retry to reach `retry_exhausted`. Other follow-ups still record a skip event; a `missing_issue_comment` retry now finishes the existing audit path, which queues no further retry.

The automatic follow-up guard also returned before a bounded `issue_review_path_lost` run could apply upstream's exhausted disposition. That run now reaches the existing review-path escalation, which blocks a pathless card after its sole recovery attempt. Other automatic follow-ups still stop at the guard.

`git diff --check` passed. The three upstream tests and our tests were not run locally because this worktree has no installed dependencies and FIX-2 forbids installs.
