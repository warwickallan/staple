# STAPLE — Open-Source Projects & Mode A vs. Mode B Code Audit

**Author:** Carbon (Google Antigravity) · **Timestamp:** `2026-12-09T15:02:16Z`

I inspected the actual source trees, adapter implementations, backend routers, schemas, and licence files of all seven repositories via the GitHub API — specifically checking **how they connect agents under the hood**, because README copy in this space routinely blurs **"spawning a new CLI child process"** (Mode A) with **"connecting an already-running, independent persistent agent session"** (Mode B).

Here is what the code actually shows, how it changes the build-vs-reuse calculus, and how we qualify the finalists hands-on before writing custom infrastructure.

---

## 1. The Mode A vs. Mode B Reality Check Across All 7 Projects

| Project (Stars · Stack) | Licence (Local Self-Host OK?) | Mode B (Connect Existing Persistent Sessions) vs. Mode A (Spawn New Runtimes) | Verdict for STAPLE |
| :--- | :--- | :--- | :--- |
| **`openagents-org/openagents`**<br>(4.5k ★ · Python FastAPI + Next.js + Node Connector · Postgres + Redis) | **Apache-2.0**; `agent-connector` is **MIT** (Yes, unrestricted) | **Hybrid — marketing overstates Mode B, but closest UX match.**<br>• `agn join` (`join.js:11–16`) does **not** stay attached to your live IDE chat: it copies your host transcript to seed a new workspace agent and starts a **Mode A** background daemon (`agy -p ... stream-json` in `registry/antigravity.json`).<br>• `local-sessions.js` is a read-only importer of *past* transcripts (and supports Claude/Codex/OpenCode/Hermes SQLite, not Antigravity). `registry/hermes.json` has `"adapter": null`.<br>• **Real Mode B hooks:** stateless Remote Hub MCP (`routers/mcp.py`, `POST /mcp`) + ONM event bus (`/v1/events`, `/v1/events/agent-stream` SSE) + Python Network SDK allow external persistent agents to join via custom connectors. | **#2 Spine Finalist & Primary UX/Protocol Donor.** Best out-of-the-box human+agent thread UX, bounded 30-msg room context injection, inline approvals, and shared browser takeover. Weak on structured projects/goals/budgets and institutional wiki/provenance. |
| **`multica-ai/multica`**<br>(59.8k ★ · Go + sqlc/Postgres + Next.js) | **Multica License** (Apache-2.0 + no 3rd-party hosted SaaS; `ee/` proprietary). Daily ping unless `DO_NOT_TRACK=1`. (Yes for your own use) | **Pure Mode A (Best-in-class CLI daemon, wrong topology for Mode B).**<br>• `multica daemon` detects 31 local CLIs (including `agy` and `hermes`) and spawns/resumes CLI subprocesses per assigned issue (`server/pkg/agent/antigravity.go`, `hermes_gateway.go`).<br>• `remotemcp` is an MCP *client* for spawned workers, not a hub for external independent brains (OpenBot, Muse, or a live Antigravity desktop session). | **Do not adopt as spine; mine `antigravity.go` & `acp_session.go` intelligence.** Multica's Go engineers already documented a critical `agy` print-mode blank-stdout bug (`MUL-3726`) + transcript-recovery fix and Windows Hermes job-object traps. |
| **`agentes-chat/agentes-chat`**<br>(2.3k ★ · Bun + Hono + Drizzle + Postgres/`pgvector` + React/Tauri/Expo) | **AGPL-3.0** + attribution notice + CLA; `@agenteschat/setup` MIT (Yes for local use; viral if distributed) | **Neither Mode B nor subscription-CLI Mode A — Closed Internal Engine.**<br>• Runs its own internal model loop (`packages/providers/*`) requiring raw paid provider/OpenRouter API keys entered into the app. Its "Import from OpenBot / Hermes / Paperclip" feature is a *one-way migration* out of your existing harnesses into its engine. | **Reject as spine (burns API keys & abandons external harnesses).** *Steal one great pattern:* its **"Jev" unmentioned-message router** (a tiny cheap/local model picks 0–4 agents to reply when nobody is `@mentioned` in a channel). |
| **`block/buzz` + `buzz-app`**<br>(38k ★ · Rust/Axum Nostr Relay + Postgres + S3 + Tauri/TS) | **Apache-2.0** (Yes, unrestricted) | **Mode B capable via WebSocket/Nostr keys (`buzz-acp`, `buzz-dev-mcp`), ephemeral remote bodies (`VISION_REMOTE_AGENTS.md`).**<br>• Peers authenticate with Schnorr keypairs (`NIP-42`/`NIP-98`) over WebSockets; remote agents self-reap after inactivity. | **Reject as spine.** Everything is a Nostr event log with zero relational Projects/Goals/Budgets/Wiki schema. Adopting it means rebuilding work management and knowledge intelligence in Rust over Nostr events. |
| **`hcengineering/platform` (Huly)**<br>(28.3k ★ · TypeScript Rush monorepo · quiet since Nov 9) | **EPL-2.0** (Yes for local use; weak copyleft per file) | **Human ERP Monolith — Zero native agent-session fabric.**<br>• `ARCHITECTURE_OVERVIEW.md` requires **30+ microservices + CockroachDB + Elasticsearch + Redpanda (Kafka) + MinIO + Redis + Rekoni**. | **Hard Reject.** Massive operational bloat on your hardware for human features we don't want, with zero agent harness plumbing. |
| **`AgentWorkforce/relay`**<br>(1.2k ★ · Rust `relay-node` + TypeScript `@agent-relay/sdk`) | **Apache-2.0** (Yes; note some features gated to Cloud/paid Desktop) | **True Mode B toolkit (not a work register).**<br>• Existing terminal/IDE sessions join a shared relay to DM/channel-chat across machines; `trajectories` logs decisions; `flows` enforces deterministic TS state machines instead of hoping agents obey `AGENTS.md`.<br>• *Caveat:* Shared-session MCP (`--sessions-only`) and cross-agent desktop features push toward Cloud login / paid Desktop app. | **Reusable Pattern & Optional Library Donor (Apache-2.0).** Validates code-enforced `flows` over prompt-prose rules, and virtual-FS / session-trajectory capture. Do not deploy its K8s/Helm server alongside Paperclip. |
| **`whooperlove/cross-agent_mcp`**<br>(7 ★ · Python MCP server + VS Code/CLI shims) | **MIT** (Yes, unrestricted) | **Pure Mode B proof-of-concept.**<br>• Tiny personal repo, not a platform — **but nails the exact local Mode B mechanism:** a local session registry (`session_id`, workspace, live transport) that **injects directly into a live open IDE/app session** (`turn/start`, `stream-json`, ACP) and falls back to `cli --resume <session_id>` when the window isn't open. | **Architectural Blueprint for our Mode B Local Bridge (MIT).** Maps 1:1 onto Antigravity's `language_server.exe agentapi send-message --as-user <conv_id>` (live) + `agy -p --conversation <conv_id>` (sleeping). |

---

## 2. Strategic Conclusion: Where Is the Shortest Route to Working Software?

Your warning against **"another collection of overlapping platforms with duplicated work registers and orchestration engines"** eliminates any "run OpenAgents for chat + Multica for coding + Paperclip for tasks + Huly for docs" hybrid. That would recreate your current `n8n` + ClickUp + PowerShell glue nightmare at 4x the memory footprint.

When we require **one single database and one work/conversation spine** that primarily **connects independent persistent agents (Mode B)** while **retaining worker spawning (Mode A)**, only two starting baselines make engineering sense:

### Option 1 (Recommended): **Upstream Paperclip `HEAD` + Mode B Persistent Session Mesh + Targeted OpenAgents/Agentes Patterns**
Why Paperclip `HEAD` (888 commits ahead of your Dec 2 `:3100` build) still wins as the foundation once updated with what we just learned:
1. **It already natively speaks Mode B to your hardest external agents:** Paperclip `HEAD` has built-in `hermes-gateway` (HTTP/SSE to an already-running persistent Hermes server — whereas OpenAgents has `"adapter": null` for Hermes), experimental `muse` OAuth pairing for Crumpet, `openclaw-gateway`, `remote_agent_profiles`, and `@paperclipai/mcp-server` (30+ full lifecycle tools so any open Antigravity, OpenBot, or Claude session can act on the org headlessly).
2. **It already unifies `Conversation → Decision → Work → Wiki` in one TypeScript + Postgres stack (no Redis, no Python/Go split):** Paperclip `HEAD` has `channels` (where passive room threads cost zero heartbeats and promote in-place to tasks keeping ID and history), `decisions`, `cases`/`case-handoffs`, `projects`/`goals`/`budgets`, `documents` + anchored annotations, and `@paperclipai/plugin-llm-wiki`.
3. **What we *stop* building from scratch thanks to this research:**
   - **Mode B Local Session Bridge (~250 LOC, patterned on `cross-agent_mcp` MIT + `agentapi`):** Registers persistent Antigravity (`agentapi send-message` live / `agy --conversation` sleeping), persistent Codex/Claude sessions, and OpenBot SSE peers alongside `hermes-gateway` — giving true persistent-session continuity instead of stateless one-shot spawns, plus Multica's `antigravity.go` transcript-recovery fix for `agy` print mode.
   - **Shared Room Context & Local 3090 Router (patterned on OpenAgents MIT `agent-connector` + `agentes.chat` Jev router):** Inject the bounded last 30 multi-party room messages (16 KB cap) on wake, and use a small local model on Beast's RTX 3090 to route unmentioned room messages to 0–3 relevant persistent agents with a hard 4-turn loop breaker.

### Option 2 (The Challenger Worth a Half-Day Live Test): **OpenAgents Workspace (`Apache-2.0`) as Spine**
If, in practice, **live multi-agent room feel + shared browser takeover + simple ONM HTTP/SSE external connectors** matter more to your daily experience than Paperclip's deeper Projects/Goals/Budgets/Decisions/LLM-Wiki tables, OpenAgents is the only project here that could plausibly *replace* Paperclip rather than duplicate it.
- **What you'd get Day 1:** Polished web/desktop/mobile multi-agent threads, shared Playwright browser handoff, simple `POST /v1/events` + `/v1/events/agent-stream` SSE protocol for connecting OpenBot/Hermes/Antigravity, and basic Issues + Routines + Knowledge folders.
- **What you'd still have to build on top of OpenAgents (Python FastAPI + Next.js + Redis):** True Mode B persistent-session connectors (fixing `agn` so it messages your *existing* Hermes server and live Antigravity conversation instead of spawning fresh `agy -p` daemons), plus structured Projects/Milestones/Dependencies, Decision provenance records, and `pgvector` semantic wiki distillation (`ObsidiWikAi`).

---

## 3. Concise Hands-On Qualification Plan (Before Committing the Roadmap)

Rather than debating Option 1 vs. Option 2 on paper, I propose a **strictly isolated, 6-hour hands-on qualification phase** on this machine (using isolated ports/containers/folders — touching nothing in `C:\Paperclip` or Fusion 247).

### What we test (3 focused spikes)

1. **Spike A — Mode B Persistent Antigravity & Hermes Round-Trip (90 mins)**
   - **Test:** Prove bidirectional messaging with an **already-open, stateful** Antigravity conversation (`language_server.exe agentapi send-message` + MCP outbound) and your **already-running persistent Hermes instance** (preserving its existing memory/session across turns, *not* spawning a blank child CLI), plus a fallback `agy -p --conversation <uuid>` worker spawn (verifying whether `agy 1.5.25` still exhibits Multica's `MUL-3726` empty-stdout bug).
   - **Pass bar:** Two independent persistent sessions exchange 3 contextual turns with zero human copy-paste, retaining prior session memory on both sides, and stop cleanly at a turn-budget fuse.

2. **Spike B — Upstream Paperclip `HEAD` (`v2026.12xx`) Live Smoke (2 hours, isolated port `:3200`)**
   - **Test:** Boot latest upstream Paperclip in an isolated directory/DB (`WSL2 Docker` vs native Windows Node+Postgres qualification included). Exercise native **Channels** (`backlog` thread → in-place `todo` promotion), **`@paperclipai/mcp-server`** from Antigravity, built-in **`hermes-gateway`**, and **`@paperclipai/plugin-llm-wiki`** distillation.
   - **Pass bar:** Verify how much of `Conversation → Decision → Work → Wiki` already works out-of-the-box in `HEAD` with zero `n8n`/PowerShell relays, and measure exact UI/realtime gaps in Paperclip's Channels view.

3. **Spike C — OpenAgents Workspace Self-Hosted Smoke (2 hours, isolated Docker stack `:3300`)**
   - **Test:** Run OpenAgents (`Postgres + Redis + FastAPI + Next.js`) locally and connect one persistent external agent via its ONM `/v1/events/agent-stream` + `POST /mcp` hub (bypassing its Mode A launcher).
   - **Pass bar:** Measure actual self-hosted friction (build-time `API_URL` baking, Windows/WSL networking, Redis dependency) and compare its live multi-agent thread UX + browser handoff directly against Paperclip `HEAD`.

### Deliverable at Hour 6
A **one-page empirical scorecard** (measured latencies, working Mode B session continuity proof, lines of missing product code for each candidate, and one unequivocal spine pick — **Paperclip `HEAD`** or **OpenAgents**) followed immediately by building Milestone 1 on the winner.

---

### Authorization Gate to Proceed
No files, packages, containers, or live services have been touched. To authorise the **6-hour Hands-On Qualification Phase**, confirm:
1. Isolated scratch path for the qualification sandboxes (e.g., `C:\Projects\staple-qualify` + Docker/WSL2 allowed on ports `:3200–3310`).
2. Coordinates for a non-production **Hermes** endpoint (or permission to spin up an isolated local Hermes profile) and **Beast's RTX 3090** Tailscale URL if you want local router/embedding latency measured in the same pass.

