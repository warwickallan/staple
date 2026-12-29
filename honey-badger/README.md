# Honey Badger

Gives one small coding job at a time to a local model, and keeps the result only if its tests pass (FUS-76, #350). He is the process: a ticket, a throwaway copy of the code, a test that must pass, and a receipt. The model, the coding tool and the computer are choices on the ticket.

## How a job runs
1. Give a card to Honey Badger with status `todo`. `hb-dispatch.mjs` takes the oldest one from every board in `settings.json`: one queue, one job at a time.
2. `hb-pack.mjs` bundles the code at `base` with no history. The runner (`runner/hb_runner.py`, on the computer with the graphics card) runs the tool on a fresh copy, puts back anything changed outside `scope`, and runs the tests.
3. `hb-apply.mjs` puts the patch on a local branch, `hb/<card>`. Nothing is pushed or merged. The receipt goes on the card. A job that stopped early, changed nothing or failed its tests has failed, and the receipt says why, whatever the tool says.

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
| `expect_change` | optional. `no` if the job may rightly change nothing. Otherwise a job that changes nothing has failed |

`choices.json` is the short list of models and tools; computers are named in `settings.json`. A choice must be on the list and there now, or the card says why and no job starts. `hermes` is refused on a computer where its box isn't set up or fails its check.

**Staple's rules.** `programme.mjs dispatch` must clear the issue before the job starts. The owner reads the branch, opens the PR with the `Built by:` line from the receipt, and runs `programme.mjs ready`, which picks the checker.

## Setting up
- **Dispatcher:** copy `settings.example.json` to `settings.json` (git-ignored) and fill it in, or point `HB_SETTINGS` at one. `home` is where `state.json` and `jobs/` live. Mark a repo `publicRef` only if anyone can read it.
- **Runner:** keep `choices.json` in the folder above `runner/`. Set `HB_BIND_IP` (it listens only to its own machine otherwise) and `HB_SENTINELS`, the live files a job must never change. `/health` says how many it watches: 0 means that check does nothing. `HB_TOOL` is the tool a job gets when it names none: `aider` unless you set it, and either can always be asked for by name. `run-runner.ps1` starts it and restarts it.
- **Hermes:** copy `runner/hermes.example.json` to `hermes.json` in the runner's folder (`HB_HOME`) and fill it in. `python hb_runner.py --check-box` tries every limit and says which held. Nothing is installed in Hermes's Linux, which needs Python 3.12. `room` is how many tokens Ollama really gives the model (`ollama ps`); a request that wouldn't fit is refused rather than cut off, and a job that fills it anyway fails. The receipt has `too_long` (refused requests) and `most_tokens` (the fullest it got). Trust the tests, not Hermes's own summary: it has said "all fixed" with half the work undone.
- **Install the runner first.** An older runner still takes plain tickets from this dispatcher, and any choice is refused.

## The graphics card
**A model kept ready (GH-457).** One local model can stay on the card and leave by itself for JARVIS or for a job. The rule is in one place, `runner/card.mjs`, and runs inside the Ollama gate (`runner/ollama-gate.mjs`), because every call through the gate can be held or cut off there. The gate takes a turn for each caller. A job here asks it for one when `HB_CARD_URL` names the gate, and must have it set before a ready model is.

- **What the card is doing, and why:** `GET /card` on the gate. `GET /card/log?day=2026-12-27` lists that day's loads, unloads and when a model was working.
- **Settings:** each file has an `.example.json`. `ready-model.json` names the model. Its own settings (layers on the card, working space) must be built into it, because `/v1` calls can't carry any.
- **If the gate stops,** nobody renews the ready model's lease and Ollama drops it within 2 minutes.
- **Way back:** empty `model` in `ready-model.json`. It is unloaded, and everything below is as it was.
- **Small models** (`small_mib` or less on the card, by the most this gate has seen them take, or their file's size if that is more; the first call after a restart takes a turn) may stay beside others while there is room.
- **Room for a bigger model** (`job_free_mib`): it isn't loaded until this much of the card is free, so JARVIS's voice and ears go first (2 quiet minutes). If the room never comes, a call is refused after 10 minutes, with the reason. Leave it out, or 0, for no wait. 22,500 suits the Beast's 24 GB card: about 23,300 is free with nothing loaded.
- **Left over:** any other model in the way that nobody asked the gate for is unloaded after 2 minutes unused, or 5 minutes in all. A program that calls Ollama directly for longer must ask for a turn, or it is unloaded between its answers.
- **Can't tell:** if the card, Ollama or `ready-model.json` can't be read, calls are refused after 5 seconds, with the reason. A blank `ready-model.json` means off.
- **Not covered:** a program that calls Ollama directly. The ready model leaves when it sees a big one loaded, but for a moment both can be there. The gate refuses calls from another computer, and from Windows apps unless `allow_local` is set, so those programs do call Ollama directly.

The game guard (`runner/game-guard.ps1`) is for a PC somebody plays on, which has no gate. The Beast has no guard.

`runner/card.py` and `test_card.py` are the first version, replaced by `card.mjs`. Nothing runs them.

Tests: `node --test scripts/ready-model.test.mjs`. `runner/card-watch.mjs` measures a normal day. It only reads. For the days before this gate was in, give it a log of what was loaded with `--log`. A day passes only if the gate, voice and ears were seen answering all through it.

Nothing stays loaded: when a job ends, however it ends, the runner unloads its model and the receipt says `card_freed`. A job waits only for what ends: work on the card, another service using the same model, or a model Ollama would have to push off to make room. Its card says which, once, says so again after an hour, and the job starts at the first check after. It doesn't wait for something that stays on the card for good, such as JARVIS's voice: if the whole model won't fit beside it, the runner puts as many of its layers on the card as there is room for, and the rest run in ordinary memory, more slowly. The receipt has what was free (`card_free_before`) and the number (`layers_on_card`, empty when all of it fitted). To compare tools or models fairly, set `HB_LAYERS`: every job then gets that number, whatever is free. Left to itself, Ollama put all of it on the card and Windows moved the overflow: jobs took about as long, but the voice was at times slow to answer (3.7 s at worst, against 1.3 s with the layers set).

## Hermes's box
Hermes skips its own approval prompts when it runs one job, so `runner/hermes_box.py` is the protection. Each job gets a throwaway box in Hermes's Linux:

| Limit | How |
|---|---|
| No internet | an empty network of its own. The one way out is a door that only allows chatting with this job's model; Ollama's `pull`, `push` and the rest are refused, because Ollama can reach the internet |
| No writing outside the job | everything it can see is read-only except the job's copy, a temporary folder and its own home, and those two go when it ends |
| No keys | the real home folders aren't there, only the code folders named in `show` |
| No memory | its home starts empty every time, so there are no sessions, skills or notes |
| No Windows | no drives, programs or virtual sockets |
| Nothing left running | the whole box dies when the job ends or is stopped |

Before every Hermes job, a probe inside the box really tries to break each limit, twice in a row so the second can look for what the first left. If one gives way, there is no job and the card says which. The job's tests run in a box too, because they run code Hermes wrote. Only files in `scope` are copied back.

## Tests
`node --test scripts/honey-badger.test.mjs` runs the real dispatcher and runner with stand-ins for the board, the tool and Ollama. `runner/test_kill_abort.py` needs Windows and something answering at `SKY_EMBED_URL`.
