# GH-9 FIX-2: three upstream tests fail on CI

CI on the current head (bd0da3ea) passes 449 tests and fails 3, all upstream Paperclip tests. Excerpts are in work/GH-9/CI-FAILS.txt.

1. `heartbeat-comment-wake-batching.test.ts` › "queues exactly one follow-up run when an issue-bound run exits without a comment" (around line 3074): expects the retry run's `issueCommentStatus` to be `retry_exhausted`; we now give `not_applicable`. Upstream's audit status must stay. Record our skip reason some other way.
2. Same file › "ignores mentions during another agent run without deferring work" (around line 2870): times out waiting for a condition. Find what our change stops from happening. Ignoring mentions during another agent's run must work exactly as upstream does.
3. `heartbeat-issue-liveness-escalation.test.ts` › "runs exactly one bounded review-path recovery with pathless disposition" (around line 481): expects the card `blocked` after the one bounded recovery; we leave it `in_review`. Keep upstream's result: when the single allowed recovery is used up, the card becomes blocked as upstream does. Our "don't block" rule applied only to repeated escalations from disposition repair, not to upstream's own bounded recovery outcome.

Rule for this fix: these three tests must pass **without editing them**. Change our code, not upstream's tests. Keep everything FIX-1 achieved, and keep our own tests passing.

Same limits: no installs, no network, no commits, this worktree only. Add a short "FIX-2" section to work/GH-9/REPORT.md: the cause of each failure and the change.
