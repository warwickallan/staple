FAIL

**Job items**
1. **Failed delivery retried: met.** `wake` returns false on error (51-52). A missing conversation ID now throws (45). Seen state, `lastWake` and `lastComment` are written only when `delivered` is true (108-115). Trigger files move to `done` only after a delivered FUS wake (130-131). The files are the ones read at 127, so later drops survive.
2. **Comment during cooldown: met.** The cooldown `continue` at line 80 leaves `seen` untouched and runs before the comment fetch. After cooldown the newest comment is fetched fresh and delivered.
3. **No overlap: met, but fragile.** The `ticking` guard with `finally` is at 124-135.
4. **Keep: met.** Warwick disclaimer (105) and `JSON.stringify(cards)` (106) are intact.

**Faults**
- **High:** `fetch` has no timeout or abort (65, 72, 85). A trickled or stalled response never resolves, so `finally` never runs and `ticking` stays true. The bridge then goes dead silently while the heartbeat (139) keeps running. Use `AbortSignal.timeout` and a watchdog.
- **High:** A poison batch now retries forever. An oversized argv, an unparseable `agentapi` reply, or a hung `send-message` (300 s timeout) repeats every tick with no backoff or cap. Since `execFileSync` blocks the loop, one failing board starves the later ones. Before, such a batch was dropped.
- **Medium:** `tick()` has no `catch`, so any throw becomes an unhandled rejection and crashes the process. Examples are corrupt state JSON, a `renameSync` failure, or a `saveState` failure at 117. A throw also skips the remaining boards. If `saveState` fails after a successful wake, the same wake repeats every tick.
- **Medium:** A reply that creates a conversation but lacks the ID, or a timeout after the message was already delivered, produces duplicate conversations or wakes on retry (at-least-once).
- **Low:** If the comment fetch fails (98), the card is still marked seen and that comment is lost. This was already the case before the patch.
- **Low:** A missing key or inbox error on FUS keeps trigger files pending, and `no-key-yet` is logged every tick.
