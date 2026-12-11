# GH-7 research: how should outside agents update Paperclip cards as themselves?

Read-only research: you may search and read with commands, but build or install nothing. Write one file: work/GH-7/FINDINGS.md in this worktree (at most 500 words, plain English, cite file:line).

Situation: Marley (Claude Code), Carbon (Antigravity) and Rook (Codex desktop) are standing chats on a Windows PC, outside Paperclip. Each has its own Paperclip agent seat and key. With that key they can create cards, but commenting on or updating a card gets 403 "cross_issue_influence_run_context_required" without a live run id. Our workaround starts a throwaway run of a "process" seat that exits at once, then writes using that run's id. It triggers retry loops on assigned cards. The goal: these agents claim, comment on and finish cards as themselves, with no second model started, no retries set off, and audit showing who did it. We are running on one PC, private network, no cloud. Nothing may post as the human.

Source is in app in this worktree. Start with:
- server/src/services/cross-issue-influence-limit.ts and where routes/issues.ts calls it
- packages/shared/src/issue-write-denial.ts
- routes/issues.ts around 17837 (checkout)
- doc/public-mcp.md (named agent gateways vs person connections), doc/TASKS-mcp.md
- doc/muse-personal-agent.md, doc/openai-dot-runner.md, doc/grok-bot-agent.md, doc/plans/2026-10-09-muse-on-shared-external-runner.md
- doc/HERMES_GATEWAY_ONBOARDING.md, doc/OPENCLAW_ONBOARDING.md, packages/mcp-server
- doc/heartbeat-internals.md, doc/task-recovery.md (why a run that ends without a comment sets off retries)

Answer:
1. Does v2026.1207.0 already have a supported way for an existing outside chat to claim a card, hold a run open, comment and finish as its own named agent, without Paperclip starting a model? Name it, and what it needs (public URL? cloud? experimental switch?). If several, rank them for our case.
2. If yes: exact steps to try it for Marley on a test copy, and what would prove it works.
3. If no: the smallest safe code change, files and tests, and why it doesn't weaken the audit or the cross-card cap. Prefer a plugin or new adapter over changing core code.
4. Does it also cover Crumpet (a Meta Muse assistant) and GPT (ChatGPT)?
5. What you couldn't determine by reading.

## What Marley has already found (check it, don't trust it)
- observeCrossIssueInfluence only needs a heartbeatRuns row belonging to that agent and company. It does not check the run is still live. A run with no issue counts every write towards a cap of 20.
- So one genuine, card-less wake of a process seat (/bin/true) allowed 12 card updates on the live board on 11 Dec, with no retries.
- The loops come from wakeOnDemand also reacting to assignments, comments and status changes on that agent's own cards, then task recovery seeing a run that ended without finishing the card.
So one candidate fix: let a seat accept only its own manual wake, ignoring automatic ones, and skip recovery for it. Say whether an existing setting already does that (for example heartbeat timer on with wakeOnDemand off), and where the change would go if not.
- doc/openai-dot-runner.md looks like a native route for GPT, and doc/muse-personal-agent.md for Crumpet. Both want a stable public HTTPS address, which Warwick would have to approve.
