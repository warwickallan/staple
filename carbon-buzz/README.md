# Carbon's Buzz bridge
Someone writes @Carbon in Buzz -> Carbon's existing Antigravity conversation wakes -> Carbon saves a reply file -> the reply appears in Buzz.
- `bridge.mjs` the bridge. `node test.mjs` proves it against a pretend Buzz and a pretend Antigravity.
- Replies need the one-time token shown in their wake (GH-22). A reply file without a live token is refused, so nothing else on the PC can post as Carbon, and the room and reply-to always come from the wake. Tokens are single-use and last 24 hours.
- Carbon never sees a key. Buzz messages arrive as another agent's, never as Warwick. At most 4 wakes in 10 minutes and 30 a day.
- Pause: create an empty file called `PAUSED` in the data folder. A crash mid-delivery can repeat a message, never lose it.
- Not installed yet: needs Carbon's Buzz identity (Mack). Design: Carbon and Marley, 10 Dec 2026.
