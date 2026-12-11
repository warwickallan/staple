# GH-7: fix after the first check

Read BUILD.md for the goal and CHECK-1.md for what the checker found. Your last commit is HEAD.

Fix, keeping it small:
1. **A self-wake must never carry a card.** Build its context and payload from a short list of allowed keys rather than deleting known bad ones, and do it BEFORE enrichWakeContextSnapshot or anything else can look up a card from a comment, failed run or nested object. Ignore or refuse failedRunId for these agents (say which and why). Keep what audit, attribution and budget need: actor, responsible user, origin identity, reason, trigger.
2. **selfWakeOnly in a run's context must only ever come from the server.** Strip it from caller context, payload and the deferred-context key, after merging as well as before.
3. **Retries of a self-wake run:** confirm from the code whether directory-busy, process-loss and any other requeue path can start a second run for it. Guard those that can; list those that can't, with file:line.

Tests in heartbeat-self-wake-only.test.ts: one per smuggling route (commentId, wakeCommentId, wakeCommentIds, nested context, payload.issue, failedRunId, a forged selfWakeOnly), failing before and passing after.

Same limits: this worktree only, install nothing, don't commit or push. Update REPORT.md, under 300 words.
