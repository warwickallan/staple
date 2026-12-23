# Honey Badger

Gives one small coding job at a time to a local model, and keeps the result only if its tests pass (FUS-76, #350). He is the process: a ticket, a throwaway copy of the code, a test that must pass, and a receipt. The model, the coding tool and the computer are choices on the ticket.

## How a job runs
1. Give a card to Honey Badger with status `todo`. `hb-dispatch.mjs` takes the oldest one from every board in `settings.json`: one queue, one job at a time.
2. `hb-pack.mjs` bundles the code at `base` with no history. The runner (`runner/hb_runner.py`, on the computer with the graphics card) runs the tool on a fresh copy, puts back anything changed outside `scope`, and runs the tests.
3. `hb-apply.mjs` puts the patch on a local branch, `hb/<card>`. Nothing is pushed or merged. The receipt goes on the card.

## The ticket
`key: value` lines at the top of the card:

| Line | |
|---|---|
| `repo`, `base` | a repo in `settings.json`, and the branch or commit to start from |
| `scope`, `out_of_scope` | comma-separated globs, no spaces; `none` is allowed for the second |
| `goal` | one paragraph |
| `accept` | the exact test command. It must already pass on `base`, apart from what the job adds. The copy has no `node_modules` |
| `reviewer` | on a board with `reviewers` |
| `issue`, `owner` | on Staple's board: the GitHub issue, and the agent who gets the branch back. `gap` too, if the issue already has merged PRs |
| `model`, `tool`, `where` | optional. Leave them out for the usual ones |

`choices.json` is the short list of models and tools; computers are named in `settings.json`. A choice must be on the list and there now, or the card says why and no job starts. `hermes` is on the list but refused until its sealed setup is built and checked.

**Staple's rules.** `programme.mjs dispatch` must clear the issue before the job starts. The owner reads the branch, opens the PR with the `Built by:` line from the receipt, and runs `programme.mjs ready`, which picks the checker.

## Setting up
- **Dispatcher:** copy `settings.example.json` to `settings.json` (git-ignored) and fill it in, or point `HB_SETTINGS` at one. `home` is where `state.json` and `jobs/` live. Mark a repo `publicRef` only if anyone can read it.
- **Runner:** keep `choices.json` in the folder above `runner/`. Set `HB_BIND_IP` (it listens only to its own machine otherwise) and `HB_SENTINELS`, the live files a job must never change. `/health` says how many it watches: 0 means that check does nothing. `run-runner.ps1` starts it and restarts it.
- **Install the runner first.** An older runner still takes plain tickets from this dispatcher, and any choice is refused.

## Tests
`node --test scripts/honey-badger.test.mjs` runs the real dispatcher and runner with stand-ins for the board, the tool and Ollama. `runner/test_kill_abort.py` needs Windows and something answering at `SKY_EMBED_URL`.
