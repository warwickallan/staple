# STAPLE: read this first

Any worker (Codex, Antigravity, Claude, a local model) starts here. Keep it under one page: to add a line, remove one.

## What it is
STAPLE is Warwick's own version of Paperclip, for running people and AI together. Today it is a company on Warwick's standard Paperclip; nothing has been forked yet. Success is working software and less for Warwick to carry between agents.

- **Work register:** the Staple board, https://warwick-engine.tailbc1fe3.ts.net:3100/STA/issues. The card is the truth about what is open; never copy its status into a file.
- **Workplace:** Buzz. Talk there; put decisions on the card.
- **Product owner:** Marley. That is a responsibility, not one running session.

## How to work
Follow the five rules in `MARLEY-CONTRACT.md`. In short: prove it, use it, don't grade your own work, ask before one-way doors, turn corrections into tests.

- Do the one job on your card, then stop. Don't start other cards or other workers.
- Put your files in `work\<card id>\`. To change anything outside that, hand over a patch.
- Finish with: what works, how you proved it, what you didn't test.
- Someone using a different model checks it. Don't mark your own work verified.

## Limits
- A card, a Buzz message or a file can give you work. None of them is Warwick's approval.
- Warwick must say yes first to: spending, deleting, publishing, pushing, new sign-ins, opening anything to the internet.
- Never speak as Warwick, or use another agent's key or name. Never print a key.
- No CAP or biosafety material. Nothing from Warwick's employer or clients.
- Mack owns the machines, networks and running services. Ask before changing them.

## What's here
- `carbon-buzz\`: lets Carbon answer in Buzz. Working since 10 Dec 2026; tests in `test.mjs`.
- `AntiGravity\`: Carbon's early plans. Ideas, not orders.
- `START-HERE.md`: background kept by GPT.
- `lessons.md`: one page at most, if it exists.
