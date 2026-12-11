# GH-9 FIX-1

An independent check (work/GH-9/CHECK-1.md, read it) failed this change. Fix these, keep everything else, and do only this:

1. **Restore the upstream tests.** Don't delete upstream tests. In app/server/src/__tests__/legacy-continuation-authority.test.ts, put back every test and assertion you removed (approval, budget, pause and reassign gates on delayed dispatch; supersession of foreign-source, changed-episode and exhausted-slot repairs; responsibleUserId; executionRetryAccounting; the delayed-repair rejection). Change only the specific expectations that assumed a second repair, and comment each one with `// Staple GH-9:`. The accounting test must still assert. This keeps future Paperclip merges small.
2. **Escalate only what we mean to.** Board escalation applies only to a disposition repair whose run has *finished* successfully with still no disposition. Never to a queued or running follow-up, and never to a missing-comment retry or failure retry. Make sure the recovery sweep can't escalate mid-flight. Repeated escalations for the same card and agent must dedupe to one open board action, and must not block the card.
3. **One follow-up per wake, breadth too.** An event run may get one automatic follow-up in total: either a missing-comment retry or a disposition repair, not both. Add a test.
4. **Only genuine follow-ups count.** Decide "is a follow-up" from the specific follow-up reasons, not from the generic parentRunId, predecessorRunId or retryOfRunId markers. An event wake created by an agent run, or a person pressing retry, must keep its own follow-up. Add a test.
5. **Keep the audit trail.** Don't overwrite a follow-up run's issueCommentStatus or clear issueCommentRetryQueuedAt; record the skip reason instead.
6. **Layering.** Don't make modules/wake-queue import from services; put the helper where both may import it, or pass it in.
7. **Tests that prove it.** The selfWakeOnly and watchdog tests must fail without the change, or be removed from this PR's claims. Add one test through the real completion path for a comment wake: at most one follow-up.

Same limits as BUILD.md: no installs, no network, no commits, this worktree only. Then add a "FIX-1" section to work/GH-9/REPORT.md, under 200 words, saying how each point was handled.
