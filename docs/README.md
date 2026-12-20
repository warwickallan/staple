# Staple Knowledge Index

Durable Markdown lives here in git; live status and coordination stay in records (#39, #20). Never copy card state, issue status, or open-item lists into files.

## Live records (query via tools, never mirror in Markdown)
- **Staple map (`#6`):** agreed product plan, decisions, and Tier 1–4 build order (`gh issue view 6 -R warwickallan/staple`).
- **GitHub issues (`#<n>`):** job scope and acceptance criteria (`gh issue view <n> -R warwickallan/staple`).
- **Paperclip cards (`STA-*`):** live owner, status, and next step (one parent card per issue, sub-cards per job).
- **Pull requests (`.github/pull_request_template.md`):** what changed, how it was proved, what wasn't tested, cross-family check, `Decision:`, and `Lesson:`.
- **Trace (#18):** `node scripts/trace.mjs 44` (or `STA-74`, `--pr 108`, `--json`) prints an issue's PRs with their `Decision:`/`Lesson:`/`Built by:` lines, checker verdicts (STALE if not at head) and CI, read live, no files written. Set `GITHUB_TOKEN` for the run (e.g. `GITHUB_TOKEN=$(gh auth token) node scripts/trace.mjs 44`); without it GitHub allows 60 requests an hour and a trace soon fails with exit 2. `STA-n` needs `STAPLE_BOARD_KEY`. Never print either.

## Repo Markdown (durable, versioned)
- [`../AGENTS.md`](../AGENTS.md): worker boot and routing map (kept under one page).
- [`../MARLEY-CONTRACT.md`](../MARLEY-CONTRACT.md): standing five engineering rules and working agreement.
- [`lessons.md`](lessons.md): one-line-per-lesson log; update in the same PR as the `Lesson:` line.
- [`gen3-agent.md`](gen3-agent.md): Gen 3 agent definition and the read-only reference check (`node scripts/gen3-check.mjs`).
- [`../skills/research/SKILL.md`](../skills/research/SKILL.md): the research skill; any agent can run a bounded Pax-style assessment by reading it and supplying a commission (#72).
- [`memory-routine.md`](memory-routine.md): per-machine memory check that posts count-only lines to home cards (`node scripts/memory-routine.mjs`).
- [`staple-test-install.md`](staple-test-install.md): installer backup contents, validation, and restore layout.
- [`staple-restore-drill.md`](staple-restore-drill.md): scripted restore drill into scratch (touches nothing live); live rollback stays manual.
- [`staple-rollback-runbook.md`](staple-rollback-runbook.md): hand-run checklist for the test copy: prove the archive, roll back, roll forward (#23 steps 7-8, needs Warwick's yes).
- [`paperclip-upgrade.md`](paperclip-upgrade.md): how to bring an upstream Paperclip release into `app/` (#32).
- [`docs-wiki-qualification.md`](docs-wiki-qualification.md): what core documents and the LLM Wiki plugin already do against #31, the smallest extension, and how docs relate to the vault and the Brain.
- `../work/` (git-ignored): local working notes and staged drafts, never committed.

## Dated background (9–10 Dec 2026 — historical, not live plan)
- [`../START-HERE.md`](../START-HERE.md): early continuity brief kept by GPT.
- [`../2026-12-09-CARBON-TECHNICAL-BASELINE.md`](../2026-12-09-CARBON-TECHNICAL-BASELINE.md) and `../AntiGravity/`: early technical proposals and audits.

Superseded on live plan and workflow by `#6` and `../AGENTS.md`.

## Fresh-session start
1. Pull main before reading anything (`git fetch origin` then `git merge --ff-only origin/main`): a stale checkout gives stale answers (one fresh session was 75 commits behind).
2. Read `AGENTS.md`, `MARLEY-CONTRACT.md`, this index, and `docs/lessons.md`.
3. If a live record or `gh` won't answer, see Retrieval gaps below.
4. Query `#6`, the target issue, recent PRs, and your Paperclip card via CLI/tools before acting.
5. When you start a job, add its Buzz thread link to the card (#4): `node scripts/buzz-thread-link.mjs <card> --link <buzz://message link>` checks first (dry run), then `--live` posts it once (`--run-id` is optional for seats with `tasks:write_without_run`; pass `--runless` to ignore `PAPERCLIP_RUN_ID` unless `--run-id` is given explicitly). To promote a Buzz thread into a new unassigned card (#17), use `--create --title "<title>" [--parent <card>] [--description "<text>"]` (also dry-run by default and idempotent).

## Retrieval gaps
- Seats without a board key can't read live cards (Mack is fixing that).
- When `gh` isn't installed or isn't signed in, fall back to the GitHub web pages, or the GitHub API without sign-in (limited to 60 requests an hour). Sign in where you can.

## What shipped
Not listed here: merged PRs hold it, by issue (`gh pr list -R warwickallan/staple --state merged`, or `node scripts/trace.mjs <issue>`), and their lessons are in [`lessons.md`](lessons.md).
