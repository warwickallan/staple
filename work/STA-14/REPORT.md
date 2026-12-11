# STA-14 — STAPLE Screen (v1)

## What works

A read-only local server (`server.mjs`) running on **`http://127.0.0.1:3210/`** serves a mobile-friendly, auto-refreshing (15s) single-page view of the Staple Paperclip board with three main sections plus an expandable open-cards list:

1. **Needs you:** pending approvals, `Warwick:` / waiting-on-Warwick asks (clearing resolved asks after newer human board replies and ignoring `**Limits:**` boilerplate), `in_review` cards, blocked cards (including `displayStatus: blocked`), paused/failing agents, and `in_progress` cards quiet for >30m, with age/out-of-date labels.
2. **Who's on what:** every Staple agent (`Codex`, `Rook`, `Gravity`, `Marley`), real status (`Working`, `Idle`, `Paused`, `Error`), active `in_progress` cards (excluding auto-blocked ones), other assigned cards, and latest activity across heartbeats, activity events, and comments.
3. **Recently finished:** `done` cards newest-first with the latest substantive comment (plus follow-up status note if a receptionist status log came after it).
4. **Honest failure & partial-data handling:** returns HTTP `503` with clear offline error + cached last-complete `live` snapshot when Paperclip is unreachable; shows `Partial data` warnings and `?` / `0+` / `"Comments could not be loaded."` / `"Card status unavailable right now."` rather than claiming zero or empty when endpoints fail or comment fetches are capped.

## Security & limits

- Binds **`127.0.0.1` only** (refuses non-loopback host options). Reachable on this PC only; opening it to Warwick's phone needs Warwick's approval and Mack.
- Strictly **read-only**: rejects non-`GET`/`HEAD` requests (`405`), only makes `GET` requests to Paperclip, enforces `STAPLE_COMPANY_ID` (`e77fd69d-582d-4f49-9d45-6561b1b704a6`), and sets `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and CSP headers.
- Key handling: `C:\Paperclip\Agents\Carbon` holds only `buzz-identity.txt`, so the server reads Staple via this Antigravity desk's existing Staple key (`C:\Paperclip\Agents\Gravity-STA\claim-response.json` by default, configurable via `--key-file` or `STAPLE_KEY_FILE`) in memory without copying, storing, or exposing tokens or key paths (including scrubbing synthetic tokens and Windows/POSIX key paths from errors and board text).

## Files in `C:\Staple\work\STA-14`

- `server.mjs` — localhost HTTP server + `/health` + `/api/screen`
- `lib/paperclip-client.mjs` — read-only Paperclip fetcher, company lock, token/path redactor
- `lib/board-view.mjs` — pure board-to-view aggregation & ask/staleness/comment helpers
- `public/index.html` — self-contained responsive UI (desktop & 375px phone)
- `start.ps1` — helper to launch `server.mjs` on port `3210`
- `test/board-view.test.mjs`, `test/server.test.mjs` — Node test suite (`npm test`)
- `test/browser-verify.py` — Playwright live (1280x800 + 375x812) and offline (375x812) verification
- `evidence/` — Playwright screenshots (`live-desktop.png`, `live-mobile.png`, `offline-mobile.png`), `board-truth.json`, and Codex reviews (`codex-review.md`..`codex-review-4.md`)

## How it was proved

- **Node unit & server integration tests (`node --test test\board-view.test.mjs test\server.test.mjs`):** `12 passed, 0 failed, 0 skipped` (covering live, degraded, partial availability, 51-card capped comments, offline fallback, malformed URL `400`, `405` method guard, company isolation, and token/key-path redaction).
- **Playwright real browser checks (`python test\browser-verify.py http://127.0.0.1:3210`):** `PLAYWRIGHT_VERIFY_OK` — verified desktop (`1280x800`) and phone (`375x812`) viewports with zero console/page errors, zero horizontal overflow, real board content, and an unreachable-Paperclip offline error state.
- **Independent non-Antigravity model check (`codex exec -m gpt-6-astra -s read-only`):** 4 passes total; passes 1–3 caught real security/truthfulness/edge-case issues that were fixed and covered by tests; final pass (`evidence/codex-review-4.md`) returned **Verdict: PASS** with 0 remaining findings (`12/12` tests passing, 51-card capped-comment check passing in actual `index.html` DOM harness, live `/health` and `/api/screen` matched all 14 cards and 4 agents in `evidence/board-truth.json`, `405` guard verified).

## What was not tested / open items

- Not exposed on Tailscale / phone yet (kept `127.0.0.1:3210` only per card limits; needs Warwick's yes + Mack).
- Does not yet auto-recover if the background daemon process stops after session exit; Mack can wrap `start.ps1` / `node C:\Staple\work\STA-14\server.mjs` as a persistent Windows/PM2 service if desired.
- Did not post on Paperclip via `receptionist.ps1` per Marley's Buzz instruction; reporting completion in the Buzz `STA-14` thread for Marley to close on the board.
