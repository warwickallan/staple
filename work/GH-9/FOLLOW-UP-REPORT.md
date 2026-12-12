# GH-9 follow-up build

## Change

- Expanded `isAutomaticFollowUp` to recognize the existing restart, provider wait, capacity retry, storage retry, max-turn retry, and native replacement reason strings that were absent from its hand-kept list (`app/server/src/automatic-follow-up.ts`).
- Added a source inventory test beside the GH-9 tests. It reads production server TypeScript, collects literal `wakeReason` and `retryReason` values and literal reason constants used in those fields, includes the recovery reason registry, and requires each to be an automatic follow-up or in the explicit event/operator list (`app/server/src/__tests__/heartbeat-follow-up-limit.test.ts`). A dependency-free scan found 52 direct reasons; the recovery registry adds one more. All are classified. The test would report the newly added automatic reasons against the previous classifier.
- Added an embedded Postgres test that opens the `automatic_follow_up_limit` board action through a finished disposition repair, records a person's comment, delivers its event wake twice with the same key, and checks for one new run, one comment wake request, and the same sole board action (`app/server/src/__tests__/heartbeat-follow-up-limit.test.ts`).

## Evidence and limits

I inspected the producer strings and queue/recovery paths and ran the dependency-free source inventory scan. `git diff --check` passed. I did not run Vitest, type checks, the application, or CI: dependencies are absent, and the build brief forbids installation. GitHub CI must run the tests. The inventory covers literal values and directly assigned literal constants in server source; a future computed reason still needs review.

## Repair ledger finding (investigation only)

The legacy episode cap is `LEGACY_DISPOSITION_REPAIR_MAX_ATTEMPTS = 2` at `app/server/src/services/recovery/legacy-continuation.ts:25`. `legacyDispositionEpisode` clamps stored episodes to that cap and uses it for new ordinary legacy episodes (`legacy-continuation.ts:46`, `legacy-continuation.ts:56`); `decideLegacyContinuation` allows an enqueue until `attempt >= maxAttempts` (`legacy-continuation.ts:79`). Recovery persists the episode maximum in the board action and repair run, and validates the reserved attempt at dispatch (`app/server/src/services/recovery/service.ts:3477`, `service.ts:3518`, `service.ts:4159`). Its reconciliation also uses the episode maximum to decide whether another attempt can be reserved (`service.ts:4204`, `service.ts:4311`). A separate, broader disposition-repair cap is **5** at `app/server/src/services/recovery/disposition-repair.ts:18`; changing the legacy 2 alone would not change that lane.

The one-follow-up guard already escalates a *finished* automatic disposition repair instead of granting its source a further repair (`service.ts:4219`, `service.ts:4236`). That makes a one-attempt legacy cap consistent for newly created episodes. A bare change from 2 to 1 is **not safe as an isolated edit**: persisted episodes with `attempt: 1, maxAttempts: 2` would be clamped to an exhausted episode, and a repair already reserved at attempt 2 would fail dispatch validation (`legacy-continuation.ts:46`, `service.ts:4159`). The delayed-dispatch tests deliberately seed that state and require its one already reserved repair to remain promotable and gated (`app/server/src/__tests__/legacy-continuation-authority.test.ts:39`, `legacy-continuation-authority.test.ts:196`, `legacy-continuation-authority.test.ts:216`). The pure ledger test also asserts the two-attempt contract (`app/server/src/services/recovery/legacy-continuation.test.ts:30`). Lowering the cap needs a compatibility decision for persisted slots and updates to those tests; no ledger code was changed here.

## Fix 1

- Separated resumption reasons from successor follow-ups in `automatic-follow-up.ts`. Resumptions remain classified by the inventory but do not spend the follow-up slot. Added a regression test that schedules a storage retry, fails that retry run, and schedules attempt 2 within the storage lane's budget.
- The inventory now reads literal `reason` values in `enqueueWakeup` option objects, including conditional literals, and classifies operator `task_retry` as an event/operator wake. It excludes `*.fixture.ts` and `*.test-fixture.ts`. The board-action test now completes the repair wake request before expecting escalation.
- Evidence: inspected the retry and recovery paths and the changed source; `git diff --check` passed. Vitest, type checks, application runs, and CI were not run because dependencies are absent and installation is prohibited. CI still needs to exercise the tests.
- Minor findings left open from the independent check: the inventory's global constant-name map can shadow duplicates; it does not detect stale classification entries or shorthand/computed `wakeReason` and `retryReason` values. The board-action test pins event wake behavior but its escalation setup is a precondition. The ledger report omitted that handoff and old-recovery episodes already have a cap of 1; whether a second attempt on a new ordinary episode is reachable beyond persisted state or failed repair remains unverified.

## Fix 2 (Marley, after check 2)

Check 2 (Claude Sonnet, work/GH-9/FOLLOW-UP-CHECK-2.md) found that fix 1 moved reasons that were already on main's follow-up list (from PR 34) into the resumption set, which changes live behaviour this PR was not ordered to change. FOLLOW_UP_REASONS is now exactly main's list. The resumption set holds only reasons that were never on it (server_restart, max_turns_continuation_retry, ai_connection_pool_retry, environment_provider_wait, runner_revision_retry, storage_unavailable_retry, native_safe_replacement), so behaviour is unchanged from main. The storage-retry test is removed: under main's list it would fail.

Also: CI typecheck failed because typescript@7 has no compiler API; the inventory scan now reads each enqueueWakeup(...) call as text (top-level `reason:` only), and heartbeat_timer is classified as not a follow-up.

**Open decision for #9 (not this PR):** checks 1 and 2 disagree on whether wait/busy lanes already on main's list (storage_unavailable_wait, provider_limit_retry, workspace/ai_connection/agent_directory busy, ai_connection_pool_wait, runner_revision_wait, max_turns_continuation, successful_run_missing_state, interrupted_preparation, interaction_continuation_infra_retry) should consume the one-follow-up slot. Check 1 says this cuts retry chains that have their own budgets (and may stall provider-limit waits); check 2 says max_turns_continuation and successful_run_missing_state are real successors.

## Fix 3 (Marley, after Codex check 3)

Check 3 (Codex) found the scan missed single-quoted and backtick reasons, and that a comment inside an enqueueWakeup call could hide its `reason`. Now: comments are blanked before any scan; direct literals and constants accept any quote style; template `${...}` expressions are skipped by bracket matching. Checked with a plain-JS copy of the scan: the check's examples (`'x'`, backtick, `/* ( */`, `/* , */`, a template with `${...}` before `reason`) are all caught, a nested contextSnapshot `reason` is still ignored, and the real server source yields 55 reasons, all classified. Known limit: a regex literal containing a quote could confuse the comment blanking; none affects today's source.

## Fix 4 (Marley, after Codex check 4)

Check 4 showed text scanning can't be made right for valid TypeScript (a quote inside a regex literal, `reason:` inside another option's string). The inventory now parses each file with oxc-parser 0.127.0, which the repo already pins and uses in scripts/ci, and walks the AST: `wakeReason`/`retryReason` properties, `*_WAKE_REASON`/`*_RETRY_REASON` constants, and the `reason` property of the options object passed to `enqueueWakeup` (plain or member call). Values are followed only through ternary branches, `??`/`||`/`&&` sides and type wrappers, so a comparison operand (`action === "approve"`) is not a reason. Verified with the real oxc-parser 0.127.0 (scratch install) on check 4's examples plus ternary, `??`, constant, member-call and nested cases, and on the real server source: 57 reasons, all classified. The parser found two real event reasons the text scan missed, now classified as not follow-ups: `approval_rejected`, `plugin_issue_wakeup_requested`. Risk: the server test imports a root-level dev dependency; CI will show whether that resolves.

## Fix 5 (Marley, after Codex check 5)

Check 5: `add(node.value)` passed `unknown` where `AstNode | undefined` was required (TS2345). `add` now takes `unknown` and narrows it with `asNode`. Proof: the inventory code compiled standalone with typescript 7.0.2 (strict, noUncheckedIndexedAccess) and oxc-parser 0.127.0 types: exit 0; the previous version gives exactly the two TS2345 errors check 5 named.

## Fix 6 (Marley, from CI after check 6 PASS)

CI ran the parser-based inventory for real: 11 of 12 test files passed; the inventory found `goal_control` unclassified. It counts as a follow-up only with `goalRolloverFromRunId` (automatic-follow-up.ts), so a plain goal_control wake is an event: added to NOT_FOLLOW_UP_REASONS. Test-list change only; no app code changed.
