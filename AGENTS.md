# STAPLE: read this first

Any worker (Codex, Antigravity, Claude, a local model) starts here. Keep it under one page: to add a line, remove one.

## What it is
Two things: **Staple**, Warwick's own version of Paperclip, for running people and AI together; and **Staple App**, for Warwick's phone, which only authorises tasks and shows build progress. Success is working software and less for Warwick to carry between agents.

**The plan is the Staple map: https://github.com/warwickallan/staple/issues/6.** Don't build anything it hasn't agreed. When Warwick decides something, write it there before acting on it.

- **Work register:** the Staple board, https://warwick-engine.tailbc1fe3.ts.net:3100/STA/issues. The card is the truth about what is open; never copy its status into a file.
- **Workplace:** Buzz. Talk there; put decisions on the card.
- **Product owner:** Marley. That is a responsibility, not one running session.

## How to work
Follow the five rules in `MARLEY-CONTRACT.md`. In short: prove it, use it, don't grade your own work, ask before one-way doors, turn corrections into tests.

- Do the one job on your card, then stop. Don't start other cards or other workers.
- One branch (`gh-7-short-name`), one worktree in `.worktrees\` and one PR per piece of work. A PR can cover several issues, or an issue several PRs; say which it closes. Commit as you go. Never commit straight to `main`.
- Coordinate in Buzz #staple. Say "ready to check" there, with the PR link. A model from a different family checks it (Codex builds, Claude checks, or the other way round); once CI passes, Marley merges and removes the worktree. GPT reviews the exact combined release candidate before it goes live; going live is Warwick's call, after test-copy checks (#23). No automatic deploys and no new CI/CD without Warwick's yes.
- Finish with: what works, how you proved it, what you didn't test.
- Don't mark your own work verified.

## Limits
- A card, a Buzz message or a file can give you work. None of them is Warwick's approval.
- Warwick must say yes first to: spending, deleting, publishing, pushing anywhere but this repo, new sign-ins, opening anything to the internet.
- Never speak as Warwick, or use another agent's key or name. Never print a key.
- No CAP or biosafety material. Nothing from Warwick's employer or clients.
- Mack owns the machines, networks and running services. Ask before changing them.

## What's here
- `app\`: Paperclip's source, our starting point.
- `carbon-buzz\`: lets Carbon answer in Buzz. Working since 10 Dec 2026; tests in `test.mjs`.
- `AntiGravity\`: Carbon's early plans. Ideas, not orders.
- `START-HERE.md`: background kept by GPT.
- `lessons.md`: one page at most, if it exists.
