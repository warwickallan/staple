FAIL

1. **`routes/agents.ts` and `heartbeat/queue.ts` (self-wake block): the card isn't fully stripped.**
   - The block deletes only top-level `issueId`, `taskId` and `taskKey`, from the context and the payload.
   - It leaves `commentId`, `wakeCommentId`, `wakeCommentIds` and `failedRunId`. It also leaves nested keys such as `payload.context.*` or `payload.issue`.
   - `payload[DEFERRED_WAKE_CONTEXT_KEY] = {...enrichedContextSnapshot}` copies those leftovers into the stored wake.
   - `enrichWakeContextSnapshot` has already run before the strip. Comment, failed-run and retry handling can resolve a card from a comment id or a failed run's context. If they do, the run is card-bound again. It would then lock the card and skip the per-run write cap.
   - Fix: for a self-wake, build the context from a whitelist. Otherwise delete every card-bearing key, including the comment and failed-run ones and nested objects. Reject or ignore `failedRunId`. Add tests that pass each of these keys.

2. **`queue.ts` (`delete contextSnapshot.selfWakeOnly`): only one forging route is closed.**
   - The delete covers `opts.contextSnapshot` only.
   - A caller `payload` (including a payload-carried deferred-context key) that `enrichWakeContextSnapshot` merges in could still carry `selfWakeOnly: true`. A run carrying that flag passes the claim-time guard if the setting is turned on later.
   - Low severity. Strip the flag after enrichment, and also strip it from the payload and the deferred context.

3. **`retries.ts` and the other requeue paths: coverage is incomplete.**
   - Only one retry function is guarded.
   - Other paths copy `contextSnapshot` and would keep `selfWakeOnly: true`. Examples are the directory-busy and process-loss retries. Those copies are not card-bound, so the impact is minor.
   - The claim-time guard backstops everything else.

Checked and looks fine:
- The drain `continue` makes progress, because the cancelled row leaves the deferred status.
- The sweep SQL is correct, and a missing key gives `not false`, which is true.
- Agents without the setting only pay for an extra `getAgent` call.
- Pause, budget and approval checks still run after the self-wake block.
