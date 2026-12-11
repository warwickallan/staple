**PASS**

I read only the prompt file. Nothing was run, so the CI result is taken from the prompt.

1. **First-check blockers**
   - **Lost assertion: fixed.** The diff now keeps `await f.finish(first)` in the accounting test. It adds `expect(await f.createRecovery().reconcileLegacyContinuation(first.id)).toBe("escalated")` and keeps an `executionRetryAccounting` assertion. The "rejects a delayed repair" test is kept and renamed, with its mutations and `superseded` expectation intact.
   - **Premature or over-broad escalation: fixed.** Escalation now needs `finishedRepair`: `retryReason` is the disposition-repair reason, the run succeeded, and `finishedAt` is set.
     - The tests cover queued, running and failed repairs, including the sweep, and a successful missing-comment retry. None of them escalates.
     - The escalation reuses its open board action, which a repeat-call assertion covers. The card stays `in_progress`.
     - `executionBlockerPredicate` excludes the new action, and `getExecutionBlocker` is asserted to return null.

2. **Brief:** met.
   - The main test shows one `issue_disposition_repair` wake and one active board action after repeated reconciles and a sweep.
   - A missing-comment retry now holds the sole follow-up slot. Completion suppresses immediate recovery, review-path, liveness and goal-rollover successors, and a completion test checks this.
   - Event wakes with `parentRunId`, `predecessorRunId` or `retryOfRunId` still get one repair, and a person's Retry still gets one repair. Both are tested.

3. **Weakened protections**
   - **MINOR:** the one-slot rule rests on a hand-kept reason list in `automatic-follow-up.ts`. A recovery reason missing from the list gets no limit. Whether the list is complete is not visible from the diff.
   - **MINOR:** the ledger still allows two attempts. `seedDelayedRepairSlot` shows a non-follow-up run with an episode at `attempt: 1` still gets attempt 2. Setting `maxAttempts` to 1 would be sturdier.
   - Not weakened: the `selfWakeOnly` check in `retries.ts` still runs first. Audit trail is better, since a skipped follow-up keeps its comment status and retry time and appends a run event. The new `retries.ts` and `service.ts` guards are additive; atomic admission, idempotency keys and budget checks are not touched in the diff.
   - Delayed-dispatch gates for the first repair now run only on seeded state. Whether a first repair is ever delayed in production is not visible.

4. **Escalation or cascade**
   - **MINOR, not visible from the diff:** the `if (decision.kind === "skip" && !finishedRepair) return "skipped"` change means a finished repair is no longer skipped when the decision says skip. A repair that did produce a durable disposition could then be escalated, unless an earlier check in the function catches it first.
   - **MINOR, not visible from the diff:** when the stranded-work sweep sets `retryExhausted` for a follow-up predecessor, the caller might block the card or open a second action. The tests don't assert this.
   - **MINOR, not visible from the diff:** whether a new event wake is handled correctly while a board action is already open. No test covers it.
   - A failed follow-up with a transient error is no longer retried, which is the brief's intent but reduces resilience.

5. **Upstream tests:** none deleted.
   - Second-repair expectations changed, with `// Staple GH-9:` markers.
   - **MINOR:** the accounting assertion on `first` repeats one made earlier in the same test. It no longer proves propagation.
   - **MINOR:** a few `Staple GH-9` comments are stale or contradictory, for example "only the persisted second slot is promoted".
   - Last time I flagged two tests as passing without the change, the `selfWakeOnly` one and the watchdog one. They are now removed. New coverage is better, but no test covers assignment or blockers-resolved wakes, which are not in the reason list.
