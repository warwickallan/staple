# STA-15: STAPLE phone app, version 1 (see and answer)

Build a small web app Warwick can add to an Android home screen. It shows Paperclip's Staple cards and lets Warwick reply. It should feel like GitHub Projects on a phone: dark, dense, calm, board columns, coloured status dots, small label pills. Do not use GitHub's name or logo. Name: STAPLE.

You can only read and write files in this folder. You cannot run commands; someone else runs the tests. Zero dependencies, Node 22 ES modules, plain HTML/CSS/JS, no build step. Keep it small.

## Files
- server.mjs: exports createApp(options), starts only when run directly. Config from env with defaults: PORT 3211, HOST 127.0.0.1, PAPERCLIP http://127.0.0.1:3100, COMPANY e77fd69d-582d-4f49-9d45-6561b1b704a6, PUBLIC_ORIGINS (comma list, default http://127.0.0.1:3211,http://localhost:3211), PAPERCLIP_WEB (link base shown to the user, default http://127.0.0.1:3100).
- public/: index.html, app.js, app.css, site.webmanifest, sw.js, icon.svg
- test/server.test.mjs and test/view.test.mjs, run with `node --test test/`. Put pure view logic (grouping, needs-you, relative time, escaping) in public/logic.mjs so it can be tested.
- README.md: ten lines.

## Security (this matters most)
The server holds NO keys. It passes only Warwick's own Cookie header to Paperclip, so every reply is truly theirs. Never log cookies or bodies.
Allow only these, 404/405 for everything else:
- GET static files, GET /healthz, GET /config.json ({paperclipWeb})
- GET /api/board -> Paperclip GET /api/companies/{COMPANY}/issues and /agents
- GET /api/cards/{id} -> GET /api/issues/{id} and /api/issues/{id}/comments
- POST /api/cards/{id}/comments with JSON {body, clientId} -> POST /api/issues/{id}/comments {body}
Rules:
- {id} must be a UUID. Before returning or posting, fetch the issue and require issue.companyId === COMPANY, else 404.
- POST requires: Origin exactly in PUBLIC_ORIGINS, header X-Staple: 1, content-type application/json, body 1 to 8000 characters, request under 32 KB. Else 403/400/413.
- Reject a request whose Host is not the host of one of PUBLIC_ORIGINS (stops DNS rebinding).
- To Paperclip: send Cookie and, for POST, Origin: PAPERCLIP's origin. No other client headers. 10 s timeout covering the body. Never follow redirects. Never forward Set-Cookie.
- Paperclip 401/403 -> 401 {error:"signin"}. Unreachable/timeout/5xx -> 502 {error:"offline"}. If a POST times out, return 504 {error:"unknown"}: the reply may have been saved, so the app must say "Check the card before sending again" and never auto-retry.
- Trim responses to the fields the app uses. Agents: id, name, status, pauseReason, lastHeartbeatAt only.
- Headers: strict CSP (self only, no inline), nosniff, no-referrer, frame-ancestors none, Cache-Control no-store on /api.
- Render card text as text, never HTML. Links only for http/https, rel noopener.

## Paperclip data
issue: id, companyId, identifier ("STA-13"), title, description, status (backlog todo in_progress in_review done blocked cancelled), priority (critical high medium low), assigneeAgentId, createdAt, updatedAt, lastActivityAt, completedAt.
comment: id, body, authorAgentId, authorUserId, authorType, createdAt, deletedAt (skip if set).
Both list endpoints return arrays. Lists may be up to 500 cards.

## Screens
1. Board. Top: STAPLE, "updated 10s ago", refresh. Two tabs: **Needs you** (default if not empty) and **Board**.
   - Needs you: cards blocked or in_review, newest activity first. If none: "Nothing needs you."
   - Board: sideways-swiping columns that snap on a phone and sit side by side on a wide screen: Backlog, To do, Working, Review, Blocked, Done (latest 20). Hide cancelled. Each shows a count. Cards: status dot, STA-n, title, owner pill, priority only if high or critical, time.
   - A filter box: title, number or owner. Refresh every 20 s while visible, keeping scroll position and any open card.
2. Card: opens full screen on a phone, right-hand panel on wide. Number, title, status, owner, description, comments oldest first with names (agent name, "You" for authorUserId, else "Paperclip"), reply box fixed at the bottom. Android back closes it (use the URL hash). Link "Open in Paperclip".
   - On a done card, warn above the box: "Replying reopens this card."
   - Reply: Send disabled while sending; keep the text if it fails; clear only on success; drafts kept per card in memory.
   - The refresh must never wipe typing or move focus.
3. Not signed in: "Sign in to Paperclip" button linking to PAPERCLIP_WEB + "/auth", and "Try again". Offline: banner, keep last data on screen, marked old.
Old data must never look current. Plain British English, short. Touch targets 44px, text 16px in inputs, visible focus, labels for screen readers, works at 360px wide with no sideways page scroll.
sw.js: cache only the static shell (network first); never cache /api.

## Tests (use a fake Paperclip on a random port)
Cover each security rule, especially: cookie passed but not other headers; wrong Origin, missing X-Staple, wrong Host, other company's card, non-UUID id, unknown routes, wrong methods, oversized body, upstream 401, redirect, hang and 500; no Set-Cookie passed back; and the view logic.

Then write REPORT.md: what you built, anything you guessed, what is untested.
