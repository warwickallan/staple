# Carbon's Buzz bridge
Someone writes @Carbon in Buzz -> Carbon's existing Antigravity conversation wakes -> Carbon saves a reply file -> the reply appears in Buzz.
- `bridge.mjs` the bridge. `node test.mjs` proves it against a pretend Buzz and a pretend Antigravity.
- Replies need the one-time token shown in their wake (GH-22). A reply file without a live token is refused, so nothing else on the PC can post as Carbon, and the room and reply-to always come from the wake. Tokens are single-use and last 24 hours.
- Carbon never sees a key. Buzz messages arrive as another agent's, never as Warwick. At most 4 wakes in 10 minutes and 30 a day.
- Pause: create an empty file called `PAUSED` in the data folder. A crash mid-delivery can repeat a message, never lose it.
- One bridge per data folder (GH-22). The bridge holds `bridge.lock` (its pid) there. A second bridge on the same folder refuses to start, and a lock left by a crashed bridge is taken over, one bridge at a time, through `bridge.lock.takeover`. An unreadable lock is treated as stale only after 3 seconds. If a reused pid ever blocks a start, delete `bridge.lock` by hand.
- `listening` in `log.jsonl` means the relay confirmed the room subscription. `not-listening` means the relay refused it, with the reason. A subscription nobody answers for 30 seconds (`confirmMs`) is logged as `disconnected` with that reason, and the bridge reconnects. After a refusal the Buzz library reconnects in about 15 seconds; if it doesn't, the bridge does after 5 minutes (`refusedRetryMs`).
- Each start prints and logs the queue: `started (pid …): queued N, pending M`.
- **Before rolling back** to a bridge older than PR 161, wait until the start line shows `queued 0`, or drain the queue first. Older bridges don't read `st.queued`, so anything still queued would never be delivered. `node --test lock-rollback.test.mjs` pins this, and covers the lock.
- Tests: run them from inside `carbon-buzz/`. `node test.mjs` needs the real Buzz library: it uses `BUZZ_BELL_DIR`, and on the HP the default `C:/ClaudeStuff/ClaudeHP/buzz-bell`. The `*.test.mjs` suites use a pretend library and run anywhere.
- Not installed yet: needs Carbon's Buzz identity (Mack). Design: Carbon and Marley, 10 Dec 2026.

## Fresh chat instead of compaction (GH-84)
Off unless the config has a `rollover` block: `{ "model": "<the agent's current model>", "agentsFile": "C:\\Staple\\AGENTS.md" }`, plus optional `turns` (40), `tokens` (150000), `idleHours` (4), `noteWaitMinutes` (5), `busyMinutes` (10). `model` has to be written down because Antigravity's metadata doesn't report it.
- Before the next Buzz message, never mid-turn, the chat moves on if it has had `turns` wakes, or `tokens` context tokens if Antigravity ever reports a count (it reports none today), or no message for `idleHours`.
- The old chat is asked for a handover of 300 words or fewer, written as `{"token":"...","handover":"..."}` in the outbox. It's never posted. After `noteWaitMinutes` with no note, the new chat starts without one.
- The new chat starts in the old chat's project with a fixed preamble plus the note. Every later message goes to it, and the active chat is kept in `state.json` across restarts. Changing `conversationId` in the config re-seeds it.
- The old chat stays as it is: agentapi has no archive command, and nothing here deletes a chat. `node --test rollover.test.mjs` covers both triggers, the missing note, restarts and the mid-turn rule.
