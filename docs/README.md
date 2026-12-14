# Staple Knowledge Index

Durable Markdown lives here in git; live status and coordination stay in records (#39, #20). Never copy card state, issue status, or open-item lists into files.

## Live records (query via tools, never mirror in Markdown)
- **Staple map (`#6`):** agreed product plan, decisions, and Tier 1–4 build order (`gh issue view 6 -R warwickallan/staple`).
- **GitHub issues (`#<n>`):** job scope and acceptance criteria (`gh issue view <n> -R warwickallan/staple`).
- **Paperclip cards (`STA-*`):** live owner, status, and next step (one parent card per issue, sub-cards per job).
- **Pull requests (`.github/pull_request_template.md`):** what changed, how it was proved, what wasn't tested, cross-family check, `Decision:`, and `Lesson:`.
- **Trace (#18):** `node scripts/trace.mjs 44` (or `STA-74`, `--pr 108`, `--json`) prints an issue's PRs with their `Decision:`/`Lesson:`/`Built by:` lines, checker verdicts (STALE if not at head) and CI, read live, no files written. `GITHUB_TOKEN` is optional; `STA-n` needs `STAPLE_BOARD_KEY`.

## Repo Markdown (durable, versioned)
- [`../AGENTS.md`](../AGENTS.md): worker boot and routing map (kept under one page).
- [`../MARLEY-CONTRACT.md`](../MARLEY-CONTRACT.md): standing five engineering rules and working agreement.
- [`lessons.md`](lessons.md): one-line-per-lesson log; update in the same PR as the `Lesson:` line.
- [`gen3-agent.md`](gen3-agent.md): Gen 3 agent definition and the read-only reference check (`node scripts/gen3-check.mjs`).
- [`memory-routine.md`](memory-routine.md): per-machine memory check that posts count-only lines to home cards (`node scripts/memory-routine.mjs`).
- [`staple-test-install.md`](staple-test-install.md): installer backup contents, validation, and restore layout.
- [`staple-restore-drill.md`](staple-restore-drill.md): scripted restore drill into scratch (touches nothing live); live rollback stays manual.
- [`staple-rollback-runbook.md`](staple-rollback-runbook.md): hand-run checklist for the test copy: prove the archive, roll back, roll forward (#23 steps 7-8, needs Warwick's yes).
- `../work/` (git-ignored): local working notes and staged drafts, never committed.

## Dated background (9–10 Dec 2026 — historical, not live plan)
- [`../START-HERE.md`](../START-HERE.md): early continuity brief kept by GPT.
- [`../2026-12-09-CARBON-TECHNICAL-BASELINE.md`](../2026-12-09-CARBON-TECHNICAL-BASELINE.md) and `../AntiGravity/`: early technical proposals and audits.

Superseded on live plan and workflow by `#6` and `../AGENTS.md`.

## Fresh-session start
1. Read `AGENTS.md`, `MARLEY-CONTRACT.md`, this index, and `docs/lessons.md`.
2. If a live record or `gh` won't answer, see Retrieval gaps below.
3. Query `#6`, the target issue, recent PRs, and your Paperclip card via CLI/tools before acting.
4. When you start a job, add its Buzz thread link to the card (#4): `node scripts/buzz-thread-link.mjs <card> --link <buzz://message link>` checks first (dry run), then `--live` posts it once (`--run-id` is optional for seats with `tasks:write_without_run`; pass `--runless` to ignore `PAPERCLIP_RUN_ID` unless `--run-id` is given explicitly). To promote a Buzz thread into a new unassigned card (#17), use `--create --title "<title>" [--parent <card>] [--description "<text>"]` (also dry-run by default and idempotent).

## Retrieval gaps
- Seats without a board key can't read live cards (Mack is fixing that).
- When `gh` isn't installed or isn't signed in, fall back to the GitHub web pages, or the GitHub API without sign-in (limited to 60 requests an hour). Sign in where you can.

## What shipped on 14 Dec 2026
History only: pull requests merged on 14 Dec 2026 (UTC), grouped by issue, most important first. Live status stays in the records.

**Release and delivery**
- [#36](https://github.com/warwickallan/staple/issues/36) Delivery pipeline (tested package, test copy, then live on Warwick's yes)
  - The test installer now takes a private backup before switching versions ([PR 100](https://github.com/warwickallan/staple/pull/100)).
  - It checks there is enough free disk space first and keeps only the newest few backups ([PR 125](https://github.com/warwickallan/staple/pull/125)).
- [#6](https://github.com/warwickallan/staple/issues/6) Staple map
  - One automatic gate check now runs on every change to main; making it a required check comes later ([PR 106](https://github.com/warwickallan/staple/pull/106)).
  - A test that cannot work on Windows is skipped there, and still runs on the real checks ([PR 118](https://github.com/warwickallan/staple/pull/118)).
- [#32](https://github.com/warwickallan/staple/issues/32) Release watcher
  - The release trial's pass or fail now comes from GitHub's own record, so the code being tested cannot change its own result ([PR 105](https://github.com/warwickallan/staple/pull/105)).

**Security and permissions**
- [#8](https://github.com/warwickallan/staple/issues/8) Separate agent authority from roles and human approval
  - Company settings and importing or exporting a company now need an explicit permission, not just a senior job title ([PR 89](https://github.com/warwickallan/staple/pull/89)).
  - Changing an agent's permissions now checks the person making the change actually holds that permission ([PR 104](https://github.com/warwickallan/staple/pull/104)).
  - Importing a company can now remove an agent's hiring permission, but only when the package explicitly says so ([PR 135](https://github.com/warwickallan/staple/pull/135)).
  - The import record now lists only permissions that really changed ([PR 138](https://github.com/warwickallan/staple/pull/138)).
- [#49](https://github.com/warwickallan/staple/issues/49) Let pre-authorised agents start another agent's run
  - An agent that has been given permission can now comment on and update cards without a live run ([PR 92](https://github.com/warwickallan/staple/pull/92)).
  - Extra checks confirm that such updates wake nobody by accident ([PR 115](https://github.com/warwickallan/staple/pull/115)).
- [#44](https://github.com/warwickallan/staple/issues/44) Keep cards in step with GitHub issues
  - Added a demo kit that proves card syncing and permissions on the test copy ([PR 108](https://github.com/warwickallan/staple/pull/108)).

**Bug fix**
- [#120](https://github.com/warwickallan/staple/issues/120) Closing a backlog card wakes its assignee
  - Closing a card straight from the backlog no longer wakes the person or agent it was assigned to ([PR 121](https://github.com/warwickallan/staple/pull/121)).

**Agent messaging reliability**
- [#22](https://github.com/warwickallan/staple/issues/22) Bridge delivery reliability
  - When a waiting message is replaced by a newer one and dropped, its sender is told once and when to resend ([PR 112](https://github.com/warwickallan/staple/pull/112)).
  - A message that arrives while the limit is reached is no longer lost; the newest one is sent when a slot frees ([PR 107](https://github.com/warwickallan/staple/pull/107)).
- [#21](https://github.com/warwickallan/staple/issues/21) Persistent agent integrations and notifications
  - Wakes that nobody answers are now logged and reported ([PR 103](https://github.com/warwickallan/staple/pull/103)).
  - Warwick's assistant is told once when a card stalls at his level ([PR 119](https://github.com/warwickallan/staple/pull/119)).

**Teams, projects and company setup**
- [#15](https://github.com/warwickallan/staple/issues/15) Real teams and responsibilities
  - Companies can now have real teams with a lead, members and a shared specialist ([PR 95](https://github.com/warwickallan/staple/pull/95)).
  - Teams can own responsibilities, and the team view shows their health ([PR 133](https://github.com/warwickallan/staple/pull/133)).
- [#14](https://github.com/warwickallan/staple/issues/14) Project leads and human ownership
  - Restored editing of project leads, goal links and who owns a project ([PR 97](https://github.com/warwickallan/staple/pull/97)).
- [#16](https://github.com/warwickallan/staple/issues/16) Human-led organizations
  - A company can now be set up with no AI chief executive; the founding human decides and holds the budget ([PR 102](https://github.com/warwickallan/staple/pull/102)).
- [#13](https://github.com/warwickallan/staple/issues/13) Show agent-created work and restore navigation
  - Approvals now appears in the phone navigation ([PR 94](https://github.com/warwickallan/staple/pull/94)).
  - A safety test confirms agent-created work shows for a brand-new user ([PR 113](https://github.com/warwickallan/staple/pull/113)).

**Buzz chat and work**
- [#17](https://github.com/warwickallan/staple/issues/17) Link Buzz conversations to work
  - A chat thread can be linked to a card, or promoted into a new card, without repeating itself ([PR 117](https://github.com/warwickallan/staple/pull/117)).
  - A half-failed promotion no longer leaves duplicate cards when run again ([PR 132](https://github.com/warwickallan/staple/pull/132)).
- [#4](https://github.com/warwickallan/staple/issues/4) Where does Buzz chat show up?
  - A card now shows its Buzz thread beside it, read-only ([PR 114](https://github.com/warwickallan/staple/pull/114)).

**Traceability and build progress**
- [#18](https://github.com/warwickallan/staple/issues/18) Trace decisions, delivery and evidence
  - One command now traces a card, issue or change to its decision, checks and test results ([PR 122](https://github.com/warwickallan/staple/pull/122)).
  - The build page gained a Trace section showing that chain ([PR 126](https://github.com/warwickallan/staple/pull/126)).
  - Trace links are now limited to GitHub and cope better with bad input and failures ([PR 128](https://github.com/warwickallan/staple/pull/128), [PR 130](https://github.com/warwickallan/staple/pull/130)).
  - Lessons from recently merged changes were written up ([PR 109](https://github.com/warwickallan/staple/pull/109), [PR 131](https://github.com/warwickallan/staple/pull/131)).
- [#19](https://github.com/warwickallan/staple/issues/19) Build progress (also [#2](https://github.com/warwickallan/staple/issues/2))
  - New build progress page for each piece of work ([PR 111](https://github.com/warwickallan/staple/pull/111)).

**Team memory and usage tracking**
- [#71](https://github.com/warwickallan/staple/issues/71) Executor routine
  - A checker warns when agent memory notes hold live status that belongs in the records ([PR 99](https://github.com/warwickallan/staple/pull/99)).
  - It now ignores plain dates, so it raises far fewer false alarms ([PR 136](https://github.com/warwickallan/staple/pull/136)).
  - It also flags "waiting on" and TODO, and skips quoted text ([PR 137](https://github.com/warwickallan/staple/pull/137)).
  - A per-machine routine (scheduled by Mack) runs the check and posts only counts to each agent's home card ([PR 134](https://github.com/warwickallan/staple/pull/134)).
- [#10](https://github.com/warwickallan/staple/issues/10) Model-aware capacity accounting
  - The usage snapshot now tells shared allowances from separately metered ones ([PR 98](https://github.com/warwickallan/staple/pull/98)).
  - Each reading is also saved to a local history ([PR 129](https://github.com/warwickallan/staple/pull/129)).
- [#52](https://github.com/warwickallan/staple/issues/52) Resource awareness
  - A fallback usage reader covers the case where the main one is unavailable ([PR 93](https://github.com/warwickallan/staple/pull/93)).
- [#73](https://github.com/warwickallan/staple/issues/73) Gen 3 agent definition
  - A written definition of a Gen 3 agent, with a read-only check for each agent ([PR 124](https://github.com/warwickallan/staple/pull/124)).
- [#74](https://github.com/warwickallan/staple/issues/74) Agents Benchmark
  - A read-only benchmark compares agents over real Staple changes ([PR 123](https://github.com/warwickallan/staple/pull/123)).
- [#20](https://github.com/warwickallan/staple/issues/20) Durable product knowledge
  - This index now covers what to do when a live record cannot be read ([PR 110](https://github.com/warwickallan/staple/pull/110)).
