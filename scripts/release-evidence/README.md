# Release evidence scripts

Demo scripts for Mack to run against a **test copy** of the board (default `http://localhost:3200`) to prove
release behaviour. Every script defaults to **dry-run** (reads only, prints what it would write) and only writes
with `--live`. Each prints `PASS <step>` or `FAIL <step>: reason` and exits 0 only if every step passes.
Keys come from env vars and are never printed. Node 22, no install needed.

Common env: `STAPLE_URL` (default `http://localhost:3200`), `STAPLE_BOARD_KEY` (an unscoped board key; a scoped
one cannot create agent keys).

Run the unit tests (mocked fetch, no server): `node --test "scripts/release-evidence/*.test.mjs"`

## gh44-card-sync-demo.mjs (issue #44, STA-74)
Proves the GitHub card sync: dry-run writes nothing; a card is matched to an issue by its link only if it has no
parent and is not cancelled; a missing card is created once and a second run creates none; closed `not_planned`
gives a cancelled card, other closed gives done; the heartbeat run count does not change. Issues come from a
fixture (`fixtures/gh44-issues.json`: open, not_planned, completed, plus issues 9004/9005 used to prove a sub-card
and a cancelled card are not matched), so GitHub is never called. `--live` seeds one sub-card and one cancelled card.
Env: `STAPLE_COMPANY_ID`, `STAPLE_BOARD_KEY` (or `STAPLE_AGENT_KEY`).
```
STAPLE_COMPANY_ID=<id> STAPLE_BOARD_KEY=... node scripts/release-evidence/gh44-card-sync-demo.mjs          # dry-run
STAPLE_COMPANY_ID=<id> STAPLE_BOARD_KEY=... node scripts/release-evidence/gh44-card-sync-demo.mjs --live
```
Options: `--issues file.json`, `--repo owner/name`, `--label demo`, `--project ID`.

## gh49-runless-write-demo.mjs (issue #49, STA-72)
Needs **PR 92 (branch gh-49-chat-writes) merged and deployed** to the test copy. Proves an agent key with no run:
without the `tasks:write_without_run` grant a comment is 403 `cross_issue_influence_run_context_required`; with the
grant it succeeds and the activity row is actorType agent, runId null; the write past 60 in 10 minutes is 429
`cross_issue_influence_cap_exceeded` (scope burst); no new heartbeat runs. `--live` grants and revokes the
permission and uses up the agent's 10-minute runless burst budget, so use a throwaway agent.
Env: `STAPLE_COMPANY_ID`, `STAPLE_AGENT_ID`, `STAPLE_AGENT_KEY`, `STAPLE_BOARD_KEY`.
```
node scripts/release-evidence/gh49-runless-write-demo.mjs          # dry-run
node scripts/release-evidence/gh49-runless-write-demo.mjs --live
```

## gh7-accept.mjs (issue #7)
Proves `selfWakeOnly`: assigning and commenting start no runs; another agent cannot wake it; a runless write is
refused; the agent wakes itself, posts a closing comment carrying the PR link and marks the card done; the comment
is read back from the card and must contain the link; other cards are left alone; the 20-writes-per-run limit holds.
Builds and archives a throwaway company. Env: `STAPLE_BOARD_KEY`.
```
node scripts/release-evidence/gh7-accept.mjs --pr-url https://github.com/OWNER/REPO/pull/N            # dry-run
node scripts/release-evidence/gh7-accept.mjs --pr-url https://github.com/OWNER/REPO/pull/N --live
```
Options: `--mode self|normal` (default self; `normal` is an expected-FAIL baseline contrast showing today's wakeOnDemand behaviour), `--watch 150` (seconds to watch for stray runs).

## gh9-repro.mjs (issue #9)
Counts heartbeat runs per board action for an ordinary agent and asserts: create assigned = 1, person comment = 1,
title-only edit = 0, unassigned edit = 0, blocked card created = 0, unassigned blocker X of a blocked card done <= 1, total <= 3, and no repeated wake
reason inside a step. The Worker is a stub that comments on and parks each card it is assigned (a silent `/bin/true` agent would itself raise `missing_issue_comment` and `issue_disposition_repair_retry` wakes); no wake reason is excluded from the counts. Builds and archives a throwaway company. Env: `STAPLE_BOARD_KEY`.
```
node scripts/release-evidence/gh9-repro.mjs          # dry-run
node scripts/release-evidence/gh9-repro.mjs --live --wait 45
```

`lib.mjs` and `mock-fetch.mjs` are shared helpers (the latter is for the tests).
