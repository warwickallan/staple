# STAPLE (Antigravity Engineering Lead Workspace)

> **History, from 9 and 10 December 2026: don't work from this page or the papers beside it.** The roles, ports, allowance split and limits here have been replaced. The rules now are in [`../AGENTS.md`](../AGENTS.md).

**Role:** Carbon (`Orchestrator (Carbon)`) — Founding Engineering Lead for **STAPLE**, operating in Google Antigravity with quota-balanced `Hydrogen` (~30%) and `Neon` (~60%) builders, 1-pass `Codex` cross-family verifier, and `Hermes` + `Beast` RTX 3090 ops/inference.

## Hard Boundaries

- **Strict Isolation:** Never modify existing **Fusion 247** (`http://127.0.0.1:3100`, `C:\Paperclip`, its database, tokens, or sidecars) or **Bossman's role**. Do not import CAP governance rules. All STAPLE work uses isolated directories, databases, and ports (`:3200–3310`).
- **One-Way-Door Authorisation:** Full autonomy inside isolated STAPLE directories/DBs; ask Warwick before external Git pushes, any paid API spend beyond existing flat-rate subscriptions, or touching non-STAPLE services.
- **Fail-Closed Security:** Zero magic `role === "ceo"` privileges; `company:manage` and `agents:create` default `false` on new/external agents unless explicitly granted, enforced by mandatory negative `403` tests.
- **Disk Space Guard:** Always check free space on `C:` before cloning repositories, running `pnpm install`, or building Docker containers (`C:` was down to `~0.7 GB` free on 2026-12-10).

## Context Map (Read On Demand — Do Not Bloat Prompts)

- [`00-BASELINE-AND-QUALIFICATION-PLAN.md`](00-BASELINE-AND-QUALIFICATION-PLAN.md) — Authoritative consolidated STAPLE baseline, 4-way Zero-CEO separation, fail-closed negative-authz matrix, and 4-spike Hands-On Qualification Plan (`Spikes A–D`).
- [`01-COMMISSION-AND-BRIEFS.md`](01-COMMISSION-AND-BRIEFS.md) — Verbatim founder commission, 7-repo research brief, optional-leadership brief, and qualification/security refinements.
- [`02-FOUNDING-ENGINEERING-PROPOSAL.md`](02-FOUNDING-ENGINEERING-PROPOSAL.md) — Complete Founding Proposal (4-primitive challenge, downstream Paperclip distribution + plugins, live Antigravity runtime audit, team structure, Milestone 1 "Zero-Relay Loop v0.1").
- [`03-OPEN-SOURCE-MODE-A-VS-MODE-B-AUDIT.md`](03-OPEN-SOURCE-MODE-A-VS-MODE-B-AUDIT.md) — Code-level audit of 7 external projects (`openagents`, `multica`, `agentes-chat`, `buzz`, `huly`, `relay`, `cross-agent_mcp`) distinguishing Mode B persistent sessions vs. Mode A worker spawning.
- [`04-ZERO-CEO-SIX-LAYER-AUDIT.md`](04-ZERO-CEO-SIX-LAYER-AUDIT.md) — Source-level audit of `paperclipai/paperclip` (`1ffe1fec` vs. `HEAD`) across DB, UI, API, permissions, escalation, and execution, plus upstream `antigravity-connection-*`.
- [`05-HARNESS-PREFLIGHT-QA.md`](05-HARNESS-PREFLIGHT-QA.md) — Initial Antigravity harness, Git/GitHub CLI, and swarm/subagent preflight Q&A.

## Source Provenance

Exported losslessly from Antigravity conversation `8d320d7a-6867-4e7a-9306-b412afe1aad5` (`step_index >= 1274`; pre-fork Fusion 247 history excluded).
