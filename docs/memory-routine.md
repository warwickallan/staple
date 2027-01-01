# Memory routine

Source: #71. `node scripts/memory-routine.mjs [--live] [--force] [--agents A,B]`. No model calls; Node built-ins only.

## What it does
For each agent in the local agents file it runs `memory-check.mjs` on that agent's memory folder, writes the full report locally, and posts one count-only line to the agent's home card.

## Local file
The same untracked file as `gen3-check.mjs --local`: `STAPLE_AGENTS_LOCAL`, default `~/.staple/agents-local.json`.
`{"<name>": {"bank": "<file>", "memory": "<MEMORY.md or its folder>", "card": "STA-n"}}`. `card` is optional; an agent without one, or without `memory`, is skipped with a reason. Beside this file the routine writes `memory-routine-state.json` (folder hash and last posted line, written atomically) and `memory-reports/<agent>-<UTC date>.txt` (mode 600, folder mode 700 where the OS allows).

## Run
- **Dry-run is the default.** It prints each line and `would post to STA-n`, posts nothing and records no state. `--live` posts; it needs `STAPLE_BOARD_KEY` (exit 2 without it) and uses `STAPLE_URL`.
- An unchanged folder (file names, sizes, mtimes) is skipped as "unchanged"; `--force` overrides.
- A comment is posted only when the result or per-rule counts differ from the last line posted for that agent. The one exception is a failure that stays (below). The last-posted record is saved only after a 2xx.
- **A failure still there on a later day** is re-checked even if the folder is unchanged, posted again (once a day) as `... | <name>: still failing since <date>`, and printed as `STILL-FAILING <name> since <date>` so the wrapper that runs the routine can tell that agent. No @mention: a mention can wake a seat.
- **Indexes and archives:** `INDEX*.md` files that `MEMORY.md` links to (directly or through another index) count as indexes. Folders named `archive*` are not checked; a link into one still resolves.
- **A done or cancelled home card is never commented on**, because a comment reopens it: the row says `skipped: home card done` and the run continues.
- Routes: `GET /api/issues/<STA-n>` (card id and status), `POST /api/issues/<id>/comments` with `{body}` (`app/server/src/routes/issues.ts`).
- Each agent is isolated. A missing card or board refusal affects that row; an unreadable memory folder, or one with no `MEMORY.md` ("no MEMORY.md here"), counts as FAIL for that agent.
- Exit 0: all checked agents PASS or WARN. 3: any FAIL. 2: config, auth or board error.

## Privacy split
The card line is public-safe: `memory-check WARN: 0 errors, 3 warnings (index 2, link 1) — 2026-12-14`. Counts per rule only: no file names, paths, values, link targets or matched words. The full `formatReport` output stays in the local report.

## Scheduling
Mack schedules it per machine (for example daily, `--live`). Nothing here runs by itself.

## Out of scope
A model pass over memory content; auto-fix; promoting lessons; a recall baseline; an after-bank hook; the routine's final name.
