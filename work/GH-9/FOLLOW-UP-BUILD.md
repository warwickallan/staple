# GH-9 follow-ups (second slice)

Issue: https://github.com/warwickallan/staple/issues/9. Read AGENTS.md first, then work/GH-9/REPORT.md and CHECK-2.md for what the first slice (PR 34) did. Do only this job.

## Build
1. **The follow-up reason list can't drift.** `app/server/src/automatic-follow-up.ts` lists automatic follow-up reasons by hand. Make a new automatic retry/repair reason impossible to forget: either derive the list from the place the reasons are defined, or add a test that fails when a wake reason exists in the codebase that is neither in the follow-up list nor in an explicit "not a follow-up" list. Prefer the smallest change that keeps us close to upstream Paperclip.
2. **Event wake while a board action is open.** Add a test: with an automatic_follow_up_limit board action already open for an agent and card, a real event (a person comments) still wakes the agent exactly once, and no second board action is created.
3. **Investigate only, don't change:** the repair ledger still allows 2 attempts for a disposition repair. Find where that number lives, what relies on it, and whether lowering it to 1 is safe given the one-follow-up rule. Write your finding in work/GH-9/FOLLOW-UP-REPORT.md with file:line references. No code change for this item.

## Tests
Put new tests beside the existing GH-9 tests (heartbeat-follow-up-limit.test.ts or a new file in the same folder, added to app/staple-tests.txt), in the style of their neighbours. They must fail without your change where there is a change.

You can't run them: dependencies aren't installed and there's no network. Do NOT install anything. GitHub runs them on the PR. Read carefully and check types by eye.

## Finish
Commit on this branch (gh-9-follow-ups) with clear messages. Write work/GH-9/FOLLOW-UP-REPORT.md: what changed, how you know it's right, what you didn't test, and the ledger finding. Don't push.
