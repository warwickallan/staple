# GH-9 (first slice): one event, one run, at most one follow-up

Issue: https://github.com/warwickallan/staple/issues/9. Read AGENTS.md first. `app/` is Paperclip v2026.1207.0 plus our GH-7 change (`selfWakeOnly`). Do only this job.

## What happens today (reproduced 11 Dec on our test copy, v2026.1207.0)
`work/GH-9/repro.mjs` makes an ordinary agent whose runs end without doing anything (process adapter `/bin/true`, wakeOnDemand on, timer off), then waits 40 s after each step:
```
 2 runs  create one card assigned to the agent  ["missing_issue_comment","issue_assigned"]
 3 runs  a person comments on it                ["issue_disposition_repair","issue_disposition_repair","issue_commented"]
 0 runs  a person edits its title only
 0 runs  a person edits an unassigned card
 0 runs  a card blocked by A is created and assigned
 3 runs  A is marked done                       ["issue_disposition_repair","issue_disposition_repair","issue_blockers_resolved"]
```
So one comment gives three runs, and two of them are the same disposition repair for the same card.

## Build
1. **No duplicates.** One event must never queue two disposition repairs (or two of any follow-up) for the same agent and card. Find why it happens twice; fix the cause, not the symptom.
2. **At most one automatic follow-up per wake.** A run started by an event (assignment, comment, blockers resolved, ...) may get one automatic follow-up (missing-comment retry or disposition repair), not a chain. A follow-up never gets its own follow-up.
3. Expected afterwards from repro.mjs: at most 2 runs for each of the three steps that wake today, no repeated reason in a step, and still 0 for the three that don't.

Don't weaken: real work being started by assignments, comments and resolved blockers; the watchdog for genuinely stuck runs; who may wake whom; atomic checkout and dedupe; audit trail; budgets; `selfWakeOnly`. Keep the change small and in as few core files as possible, so we can still take Paperclip's updates. One shared helper beats scattered checks.

## Where to look
Search first; don't read long files whole. Likely: app/server/src/modules/wake-queue/ (disposition repair), app/server/src/services/heartbeat/run-lifecycle.ts (missing_issue_comment), app/server/src/services/heartbeat/queue.ts, app/server/src/services/heartbeat/retries.ts, app/server/src/routes/issues.ts.

## Tests
New file app/server/src/__tests__/heartbeat-follow-up-limit.test.ts in the style of its neighbours (embedded Postgres where they use it), and add it to app/staple-tests.txt. Tests must fail without the change. Cover: one comment queues one disposition repair, not two; a follow-up run gets no follow-up; a real event still wakes the agent; the watchdog still flags a stuck run; selfWakeOnly agents unchanged.

You can't run them: dependencies aren't installed, the disk is nearly full, and there's no network. Do NOT install anything. GitHub runs them on the PR. Read carefully and check types by eye.

## Limits
Work only in this worktree. Don't commit, push, or touch any running Paperclip.

## Finish
Write work/GH-9/REPORT.md, under 300 words: the cause of the duplicate, what changed, every follow-up path you found and how each is handled, and what isn't covered.
