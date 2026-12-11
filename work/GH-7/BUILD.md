# GH-7: let outside agents update cards as themselves

Issue: https://github.com/warwickallan/staple/issues/7

## Why
Marley, Carbon and Rook are standing chats outside Paperclip. Each has its own seat (process adapter running /bin/true, so no model starts) and key. Commenting on or updating a card needs a run id belonging to that agent (cross-issue-influence-limit.ts; it need not still be running). They can start one with POST /agents/:id/wakeup, but only if heartbeat.wakeOnDemand is on, and that also starts them whenever anyone assigns them a card, comments or changes a status. Those runs end without doing anything, so Paperclip retries and then marks the card blocked.

## Build
Add a per-agent setting: `runtimeConfig.heartbeat.selfWakeOnly` (boolean, default false, no behaviour change when absent). When true:
1. That agent may start its own run through POST /agents/:id/wakeup. Nothing else starts one: not assignments, comments, mentions, status changes, dependencies, timers, recovery or a board user's automatic wake. Skips are recorded as `heartbeat.selfWakeOnly`, like `heartbeat.wakeOnDemand.disabled` is. It works even when wakeOnDemand is false.
2. The run it starts has no card: drop any issueId/taskId/taskKey from payload and context, so every write counts towards the existing cap of 20 and the run can't own or lock a card.
3. No recovery for it: missing-comment retries, disposition repair, assigned-work sweeps, continuation and blocker-stall wakes leave its cards alone, and never set them to blocked. It owns its cards until it or a person changes them.
4. Two wakes close together give two separate runs, or a clearly reused one. Never a deadlock.

Don't weaken: who may wake whom, the 20-write cap, the audit trail, pause and approval checks, budgets, or the rule that a run id must belong to the agent using it. Agents must not be able to turn selfWakeOnly on for OTHER agents beyond whatever they can already configure.

## Where to look (checked 11 Dec)
- app/server/src/services/heartbeat/queue.ts ~3477: the gate. Note some wakes are inserted straight into the database and never reach it.
- app/server/src/services/heartbeat-policy.ts, heartbeat/timer-policy.ts (parseHeartbeatPolicy and heartbeatTimerPolicyIsWellFormed)
- app/server/src/routes/agents.ts ~6633: /agents/:id/wakeup and handleWakeupRoute
- app/server/src/routes/issues.ts ~1497: known skip reasons
- app/server/src/services/heartbeat/run-lifecycle.ts ~2560: missing_issue_comment retry
- app/server/src/services/recovery/assigned-work-sweep.ts ~700, recovery/blocker-stall-wakeups.ts ~309
- app/server/src/modules/wake-queue/ (disposition repair), modules/run-dispatch/
Keep the change small and in as few core files as you can, so we can still take Paperclip's updates. One helper, used everywhere, beats scattered checks.

## Tests
New: app/server/src/__tests__/heartbeat-self-wake-only.test.ts, in the style of the tests beside it (embedded Postgres where they use it). They must fail without the change. Cover: each automatic source is skipped; self wake works with wakeOnDemand false; another agent can't wake it; payload issueId is dropped; a comment and a status change using that run id succeed and show the right agent; the 21st write is refused; a finished self-wake run triggers no retry; an assigned in_progress card is left alone by the sweep; absent or false setting changes nothing.

You can't run them here: dependencies aren't installed and the disk is nearly full, so do NOT install anything. GitHub runs them on the PR. Read carefully and type-check by eye.

## Limits
Work only in this worktree. Don't commit, push, or touch the live Paperclip. Search before reading; don't read long files whole.

## Finish
Write work/GH-7/REPORT.md, under 300 words: what changed and why, every automatic wake path you found and how each is handled, anything left uncovered.

## Already reproduced (test copy, v2026.1207.0)
work/GH-7/accept.mjs creates a throwaway company and drives the real API. Before the change, `normal` mode (wakeOnDemand on) starts six runs from one assignment and one comment, and `self` mode's wake is skipped. After the change, `self` must pass every check. You can't run it; Marley will.
