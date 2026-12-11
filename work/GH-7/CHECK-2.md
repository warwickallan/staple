PASS

The listed bypasses look closed, and I found nothing likely to hurt agents without the setting. I only had the diff to go on.

- **Smuggled card ids:** `commentId`, `wakeCommentId(s)` and nested payload or context can't get through. An authorized self-wake rebuilds the context from four allowlisted keys and sets `payload = {}` before enrichment. It then forces `issueId` and `taskKey` to null. `failedRunId` is rejected in both the route and `wakeup`.
- **Forged `selfWakeOnly`:** the marker is stripped from the context, the payload, the deferred context and the coalesced context. It is set only by the server on an authorized self-wake. Claim time cancels any run for these agents that lacks the marker, so other requeue paths fail closed.
- **Recovery, retry, timer and sweeps:** the diff covers these. Two quick wakes don't coalesce, so they shouldn't deadlock.

Remaining risks, worst first:

1. **Possible crash on ordinary wakes.** The new unconditional `delete (payload[DEFERRED_WAKE_CONTEXT_KEY] as …).selfWakeOnly` throws if that key is absent. It throws for every agent, not only self-wake ones. Passing Postgres tests suggest enrichment always sets the key, but guard it with `?.` or an `if`.
2. **Unclear early return in `run-lifecycle` (~line 1665).** I can't tell which function it is. If it also does budget or cleanup work, the early return could skip it for these agents.
3. **Mismatch on a string `"true"`.** The SQL sweep exclusion matches the string `"true"`, but the JS helper requires boolean `true`. Reject non-boolean values on write.
4. **Skipped chat requests.** User chat messages and durable chat requests for these agents are silently skipped. That matches the spec, but make sure nothing is left pending.
