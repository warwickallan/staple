# STA-6: the Gravity board bridge must not speak as Warwick

Read `C:\Staple\AGENTS.md` first. Work only in `C:\Staple\work\STA-6`.

**Problem.** `original\main.mjs` is a copy of a live Antigravity sidecar (Mack's). When a Paperclip card changes, it wakes a conversation with `agentapi send-message --as-user --model=pro <conversation> <text>`. `--as-user` makes text from a card look as if Warwick typed it, so anyone who can write on a card could appear to give Warwick's approval.

**Outcome.** A fixed copy at `fixed\main.mjs` that wakes the conversation as an ordinary agent message.
- Usage: `agentapi send-message [--title=...] [--as-user [--model=...]] <conversation> <text>`. `--model` only works with `--as-user`, so it goes too; say what that changes.
- The wake text must say plainly that it comes from the board, is not typed by Warwick, and is not Warwick's approval.
- Card text must not be able to fake the end of the quoted section (JSON-quote it, as `C:\Staple\carbon-buzz\bridge.mjs` does), or be read as an option.
- Change nothing else. Keep the diff small.
- Report, don't fix, any other serious fault you see.

**Proof.** `test.mjs`, run with `node test.mjs`, no network, no real agentapi, no keys. It must FAIL on `original\main.mjs` and PASS on `fixed\main.mjs`, running the actual file rather than only searching its text. Run both and keep the output in `evidence.txt`.

Don't touch the live folder under `.gemini`. Don't read any key file. Finish with: what works, how you proved it, what you didn't test.
