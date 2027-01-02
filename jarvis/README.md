# JARVIS v1 (`GH #321` / `STA-143`)

Code, setup, usage reporting, and verification harness for the Beast `jarvis` Hermes profile.
Machine-specific settings, tokens, and `.env` stay on the Beast (never committed here).

## Contents
- `persona.md` — JARVIS character & read-and-talk-only instructions (`SOUL.md` template).
- `plugins/jarvis-guard/` — Hermes plugin enforcing:
  - Approved subscription brains only (`claude-sonnet-5-5`, `gemini-4-hydrogen`), spoken/slash switching on the same thread, brain name prefixing, and deterministic refusal of unknown brains.
  - Strict read-and-talk-only tool allowlist (`mcp__staple__list_cards`, `read_card`, `waiting_approvals`, `waiting_questions`, `sitrep`, `memory`, `todo_list`, `clarify`, `jarvis_*`).
  - Saving an answer from the screen is off unless `JARVIS_ANSWERS_BOARD` holds the board's address. The browser signs each answer with its own key, which a person lets in on the board. JARVIS never has that key.
  - Looking back in the same chat, read-only, for what the user said before Hermes shortened it (`thread_recall.py`).
  - Daily usage tracking, cap enforcement, and hard refusal of any paid/non-subscription fallback route.
- `profile_config.py` & `setup.py` — idempotent configurator that installs `jarvis-guard` and safe defaults (`model_aliases`, `compression.threshold_tokens: 40000`, `tools.tool_search.enabled: "off"`, `plugins.auto_update_check_hours: 0`, `fallback_providers: []`) without overwriting secrets or endpoints.
- `usage_report.py` — daily usage and hypothetical pay-per-use equivalent report from `state.db` + `usage.jsonl`.
- `voice_client.py` & `verify.py` — spoken-audio pipeline (`faster-whisper` -> `jarvis` -> `jarvis-voice` streaming PCM + barge-in) and 5-point verification suite.

## Setup & Verification on the Beast
```bash
python3 jarvis/setup.py --hermes-home ~/.hermes/profiles/jarvis --write-soul
HERMES_HOME=~/.hermes/profiles/jarvis python3 jarvis/verify.py --points 1,2,3,4,5
HERMES_HOME=~/.hermes/profiles/jarvis python3 jarvis/usage_report.py
```

Restart `hermes-gateway` after installing `jarvis-guard` so the live Webapp/gateway process loads the plugin.

## The sitrep, as JARVIS may see it
`sitrep.mjs` runs `scripts/sitrep.mjs` for JARVIS's board service, which gives it to JARVIS as the read-only tool `sitrep`. JARVIS never holds the board key.

- A card that isn't open to all is only counted. A card is as private as its project, its channel and every card above it. So is a question on one, one from Crumpet, and one whose asker isn't known.
- A card Crumpet holds, made, talks on or is waited on for is only counted too, without its number, and so is any card under it. What Crumpet wrote on an open card isn't quoted. An agent the board doesn't name counts as Crumpet.
- Every board read goes through `guarded()`, the cockpit's reader included. The board service's `list_cards`, `read_card`, `waiting_approvals` and `waiting_questions` keep the same rule in its own `server.py`, which isn't in this repo: change both together.
- Limit: private matters written by somebody else on an open card can't be told apart by code. Those need a private card.
- Only our public repos are read, without a key. What merged, and whether it is live, comes from a copy of the public code kept in `JS_STORE`, so each merge is fetched once. Private repos are named as not read.
- What can't be read is said to be unknown.

Settings: `JB_DIR` (holds `board.key`), `JB_BOARD`, `JS_COCKPIT` (the cockpit's reader files, which are private and never committed here) and `JS_STORE` (a folder it may write in). It needs `git`, and a `node` the service's own account can run.

## Talk to Crumpet
A switch on the screen. While it's on, what's typed or said goes to Crumpet instead of JARVIS's brain, and Crumpet's lines are shown marked "Crumpet" and said in JARVIS's voice on the device that asked. That device first says "I've passed that to Crumpet." Crumpet can only call out, so it asks for the words and sends lines back. It can only answer: it can't start a conversation.

Set `JARVIS_RELAY_KEY` (32 characters or more, in the environment or the Hermes home's `.env`) and restart the screen. Without it there are no routes and no switch: that's also the way back. The key opens these two routes and nothing else, and a Hermes sign-in doesn't open them:
```bash
curl -H "Authorization: Bearer $JARVIS_RELAY_KEY" "https://<screen>/jarvis-relay/next?after=0&wait=25"
curl -X POST -H "Authorization: Bearer $JARVIS_RELAY_KEY" -H "Content-Type: application/json" -d '{"reply_to": <id>, "text": "Hello.", "done": true}' "https://<screen>/jarvis-relay/say"
```
- `next` gives `{"on": true, "message": {"id", "text", "at"}, "thread": [...]}` as soon as there is a message newer than `after`, or `"message": null` and no thread after `wait` seconds (25 at most), or at once when the switch is off. Either hold calls open, or call every 10 seconds or so with `wait=0`: if calls stop for more than 30 seconds, new words are held and he hears "Crumpet isn't picking up just now. I'll hold that for a few minutes." The next call collects them, up to 5 minutes later; if none does, he hears "Crumpet didn't pick that up. Your words are in the box." After 5 minutes without a call, new words are refused: Crumpet isn't connected.
- The same message comes back until it's answered, unless `after` is its id. So if whoever took it dies, another can.
- `thread` is what was said before the message since the switch went on, oldest first, for an answerer that remembers nothing: `{"who": "warwick" or "crumpet", "text"}`, the last 12 turns and 8,000 characters at most. Several lines of one answer are one turn. It never holds anything from JARVIS's chat, or a message stopped before it was answered, and is cleared when the switch goes off.
- `say` takes 1 to 2,000 characters of plain text. For several lines, send `"done": false` on all but the last. It gets 409 when the switch is off, or the message was answered, stopped, replaced by a newer one, left 180 seconds without a line after it was collected, or never collected within 5 minutes.
- The switch is off after a restart, and goes off by itself after 30 minutes without a message. It can't be turned on while JARVIS is answering.
- If the page that asked loses its connection, as a phone's does when it sleeps, the answer's last 20 lines are kept for it and said when it comes back. They go when he asks something else, presses Stop or turns the switch off. `say` answers 200 once a line is accepted: that doesn't mean he has heard it.
- If words said with Talk are refused, he hears "That didn't go to Crumpet. Your words are in the box."
- The words are kept in memory only. They never reach Hermes, JARVIS's saved chat or a log, so reloading the page can lose them, and JARVIS doesn't know what was said. The voice and ears on the Beast do handle the sound, as they do for JARVIS.

## When Gemini's sign-in runs out
If an answer fails because Gemini's sign-in has run out, the screen moves that chat to Claude, shows and says "Gemini's sign-in has run out, so I'm on Claude.", and asks Claude the same question once. Stop cancels it.
- Only Hermes's own sign-in fault for `google-ai-ultra` starts it. A slow, busy or used-up Gemini doesn't.
- The only place it can move to is the Claude subscription, fixed in `CLAUDE_ROUTE` in `gui/server.py`. `fallback_providers` stays empty, and the guard still checks every question.
- It changes that chat only, not the profile's settings. If Claude can't be reached either, it says so and stops.
- To get Gemini back, sign in again on the Beast (`hermes auth add google-ai-ultra`), then pick Gemini.

Way back: `gemini_signed_out` returning `False`.

## A private look for the screen
The screen draws a globe. To draw something else on this machine only, put one file at `<hermes home>/private-look/look.js` (live: `~/.hermes/profiles/jarvis/private-look/look.js`) and reload the page. **It is never committed here.** Take it away and reload to get the globe back. It runs inside the signed-in page, so only put our own code there.

`GET /jarvis-api/look.js` serves it to a signed-in page. A file that is missing, unreadable, empty, over 512 KB or a link out of that folder gives 204, and the globe stays. The globe also comes back, for the rest of that page's life, if the look lacks a function or throws.

The file is a plain script that sets `window.jarvisLook = ({ canvas, orb, still }) => look`. `canvas` arrives blank and is for 2D drawing only (the globe has already used it), `orb.clientWidth` is the size to fill, and `still()` is true when reduced motion is on. `look` has all five of:
- `fps(state)`: pictures wanted a second now; 0 when there is nothing left to draw. States: `idle`, `listening`, `thinking`, `speaking`, `interrupted`.
- `enter(state)`: the state changed, or the same one needs drawing again. With reduced motion, draw one still picture here: `draw` is never called.
- `draw(state, level, seconds)`: one picture. `level` (0 to 1) is the voice, so use it only when listening or speaking. `seconds` since the last picture is never more than 0.1.
- `fit()`: called before the first `enter` and when the window changes. Set the canvas's size and place, and draw again if that cleared it.
- `down()`: true while a stopped picture is still settling back. The caption waits for it to be false before it says Ready.

The page's own clock calls these, so a look has no timers or listeners. The look also draws the name JARVIS: while it's in, the page sets `canvas.dataset.name = "on"` and hides its own name and state signs. They come back with the globe. The caption and brain label stay the page's.

## Waking the voice early
The voice and ears leave the graphics card when idle, and take many seconds to load again. So the page asks for them when it's opened or looked at again, and at Talk or a message, at most once in 5 minutes. The screen loads them only if all of these hold, and otherwise they load when JARVIS first speaks, as before:
- `JARVIS_CARD_URL` names the model gate's `GET /card` (in the environment, or the Hermes home's `.env`). Without it, nothing is loaded early: that's also the way back.
- The gate says `ready` or `resting`, with no game started, no job on the card and nobody waiting. A game or a job is never made to share.
- They fit in what's free, and still leave the gate's `spare_mib`. So the model kept ready isn't pushed off.

If the gate says `loading` or `unknown`, or something doesn't answer, the page asks again by itself after 10, 20, 40 and 80 seconds, then stops. It doesn't for a game, a job or a full card.

## The voice and ears stay loaded
`voices/live/server.py` (`jarvis-voice`) and `voices/stt/server.py` (`jarvis-ears`) are the two programs. They're installed by copying each to `/srv/voices/live/` and `/srv/voices/stt/` on the Beast, then restarting its service.
- While the gate's `/card` says `ready`, `resting` or `loading`, they stay on the card however long they're idle.
- When the gate says a job has the card, they leave 2 quiet minutes after they were last asked for (`VOICE_JOB_IDLE_SECONDS`, `EARS_JOB_IDLE_SECONDS`), so a conversation carries on and a job waits 2 minutes at most.
- In any other state, or with no answer, they leave after 15 (`VOICE_IDLE_SECONDS`, `EARS_IDLE_SECONDS`). Never in the middle of a line or a clip.
- Once they've left, or after a restart, they load again by themselves when the screen's room check passes. The voice waits for room for both.
- Ears that had to load on the processor keep the 15 minutes, so their next load can be on the card.

Way back: put the previous `server.py` back in both folders and restart both services.

## How long each spoken line took
When an answer needs the Brain or the board, JARVIS says so aloud first ("Let me check your Brain."), once an answer and only on the device that asked. The words are fixed in `aside_line` in `gui/server.py`, and never appear in the chat. The answer waits for that line to end, and Stop ends both. Way back: `aside_line` returning `""`.

JARVIS starts speaking at its first finished sentence, while the rest is still being written, again only on the device that asked. A long answer goes on to its second and third sentences as soon as they're there, and "Shall I go on?" waits until the answer is finished. The screen's server picks the sentences (`first_sentence` and `next_sentences` in `voice_client.py`); the finished answer then says only what's left. If the early part wasn't heard properly, the answer is said from the top. Way back: `first_sentence` returning `""`.

The screen adds one record for each line it is asked to speak: `{"at": "2026-12-27T09:14:02Z", "first_s": 0.71, "total_s": 2.3, "result": "ok"}`. Times and result only: no words, chat names or ids. It's `voice-times.jsonl` in the screen's own `plugin-data` folder, under the Hermes home the screen is started with (`--hermes-home` or `JARVIS_HERMES_HOME`).
- `at`: when the line was asked for (UTC). `first_s`: seconds from then to the first sound leaving the Beast, or `null` if there was none. `total_s`: seconds until it ended.
- `result`: `ok`; `failed` (the voice refused, broke or was cut short); or `stopped` (the page left first: Stop, a newer line, or a browser holding its sound back). A line stopped before any sound is still written.

Records over 30 days old go when the next line is spoken. If a record can't be written, JARVIS still speaks.
