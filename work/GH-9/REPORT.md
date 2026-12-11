# GH-9 first slice

## Cause

A successful event run with no durable disposition could queue a repair. When that repair finished without a disposition, completion and recovery reconciliation treated it as another eligible source. The bounded repair counter and its per-attempt idempotency key allowed a second repair for the same agent and card. Dedupe was working per attempt; it did not enforce the one-follow-up rule.

## Change

One shared lineage check reads the persisted predecessor markers. Missing-comment policy, native liveness continuation, successful-run handoff, review-path recovery, goal rollover, bounded failure/max-turn/infrastructure retries, wake-queue immediate recovery, and legacy disposition repair now stop at a follow-up. Stranded-work recovery uses the same check before scheduling. A repair that still leaves no disposition escalates to the board with an audit record instead of queuing again. New event wakes, including assignments, comments and resolved blockers, remain eligible for their first run and one follow-up. Existing atomic admission, idempotency keys, budgets, and `selfWakeOnly` checks remain in place.

## Evidence and gap

Added `heartbeat-follow-up-limit.test.ts` to `staple-tests.txt`; it covers comment intake, one repair, a follow-up's comment/failure paths, `selfWakeOnly`, and visibility of an active stuck-run watchdog action. Updated legacy tests that expected a second repair. `git diff --check` passed. I did not run tests, types, the live repro, or CI: this worktree has no installed dependencies and the brief forbids installation. The watchdog test checks visibility of an existing action; it does not exercise watchdog detection or timing. External provider comment delivery and unrelated new events are outside this slice.
