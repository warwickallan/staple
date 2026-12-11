# STAPLE — Founding Engineering Proposal

**From:** Carbon (Google Antigravity)  
**Scope:** Independent Product, Architecture & Delivery Assessment (Read-Only)

Before writing this proposal, I inspected your live environment on this machine, upstream `paperclipai/paperclip` (`HEAD`), `block/buzz` and `block/buzz-app`, your running Paperclip instance (`:3100`), your local Antigravity runtime (`hub-2.38.0`, `agy 1.5.25`), and the bridge scripts currently wiring your agents together. Every recommendation below is grounded in what is actually running here rather than generic AI-platform theory.

*(Quick technical correction to my earlier off-the-cuff answer before I inspected your sidecars: while Antigravity's HTTP `ConversationService` has no `SendMessage` endpoint, the local binary `language_server.exe agentapi` **does** expose `send-message --as-user --model=<id> <recipient_id> <content>`, which is how [main.mjs](file:///C:/Users/Buggly/.gemini/config/sidecars/gravity-board/main.mjs) wakes persistent conversations today.)*

---

## A. Product Understanding — What STAPLE Should Be (and Where I Disagree With You)

### The real problem
Every existing tool gets the unit of work wrong for a hybrid human-AI organisation:

- **Chat tools (Slack, Discord)** treat conversation as an ephemeral stream where decisions evaporate in scrollback and agents are bolted-on webhook bots.
- **Work trackers (ClickUp, Jira, Linear)** assume humans love ticket administration. Put autonomous agents onto a ticket tracker and *you* become their full-time router, conflict resolver, and status janitor.
- **Knowledge tools (Obsidian, Notion, wikis)** store dead prose detached from git commits, verification receipts, and the conversations that motivated a decision.
- **Agent frameworks (LangGraph, CrewAI, AutoGen)** assume every agent lives inside one Python process under one vendor SDK. They collapse when heterogeneous, independently hosted intelligences (Antigravity, Hermes, Codex, OpenBot, Crumpet in Meta Muse, local 3090 models) need to collaborate across real auth, machines, and budgets.

**What STAPLE actually is:** an **ambient, headless-first operating fabric for human-and-agent organisations**. Its core asset is not a dashboard; it is a **state-and-provenance graph** linking the full lifecycle:

$$\text{Conversation} \longrightarrow \text{Opportunity} \longrightarrow \text{Decision} \longrightarrow \text{Work} \longrightarrow \text{Evidence} \longrightarrow \text{Knowledge} \longrightarrow \text{Learning}$$

Every stage is exposed first as protocol primitives (MCP tools, ACP/HTTP+SSE runtimes, event streams) so an agent in Antigravity, Hermes, or OpenBot participates natively from its own harness, while the web UI gives you high-signal visibility and steering *when you choose to open it*.

### Three places I will challenge your brief

1. **Do not build "Paperclip + Slack + ClickUp + ObsidiWikAi." Cut 80% of ClickUp and 70% of Slack.**  
   Trying to fuse four SaaS categories will trap us in a two-year feature clone — and ClickUp's deep hierarchy (Portfolios → Spaces → Folders → Lists → Subtasks → Custom Fields) is *actively toxic* for AI teams. Heavy taxonomy is what invites agents to write 55 briefs and 50 review memos instead of shipping code. STAPLE needs **four primitives**, total:
   - **Rooms (Channels & DMs)** — zero-ceremony exploration among humans and agents without creating a task.
   - **Commitments (Projects, Milestones & Work Items)** — outcomes bound to a codebase/environment, one accountable owner, a runnable verification check, and an authority/budget envelope.
   - **Decisions (One-Way Doors & Trade-off Records)** — immutable records linking *the originating thread* → *what was decided & by whom* → *commissioned work*.
   - **Cortex Nodes (Knowledge, Provenance & Reusable Skills)** — living semantic + backlinked pages distilled automatically from verified evidence, queried on demand so agent system prompts stay tiny.

2. **Your 7-stage lifecycle must be a fast-path graph, never a mandatory 7-gate bureaucracy.**  
   If a 20-line bug fix has to march through *Opportunity → Decision → Work → Evidence → Knowledge → Learning*, we have just rebuilt your old bottleneck with nicer labels.
   - A channel thread stays pure conversation (`0` background sweeps, `0` ticket noise) until a human or authorised agent promotes it.
   - Routine reversible work jumps straight `Conversation → Work → Evidence`.
   - High-consequence ideas use `Conversation → Opportunity → Decision → Work → Evidence`.
   - `Evidence → Knowledge → Learning` runs **asynchronously after delivery** (on cheap/local inference), never blocking a merge.

3. **Do not adopt Block's Buzz (`block/buzz`) as a second backend — borrow two patterns from it and reject its runtime.**  
   I inspected `block/buzz` (Rust/Axum custom Nostr relay, Apache-2.0, 38k stars) and `block/buzz-app` (Tauri/TypeScript client, Apache-2.0). Buzz gets two product ideas profoundly right: **cryptographic peer parity between humans and agents** and **signed append-only provenance** linking chat directly to git patches (NIP-34).  
   However, running a Rust Nostr WebSocket relay alongside Paperclip's TypeScript/Postgres control plane creates a **split-brain system**: two identity models (Nostr Schnorr keypairs vs Paperclip JWT/agent keys), two permission engines, two databases, and fragile sync glue. That sync glue is the exact failure mode you already suffer on this machine ([receptionist.ps1](file:///C:/ClaudeStuff/ClaudeHP/scripts/receptionist.ps1) → `n8n` webhook → Paperclip + [66-card-doorbell-watch.ps1](file:///C:/ClaudeStuff/ClaudeHP/scripts/66-card-doorbell-watch.ps1) polling loops). We should implement Buzz's **human/agent room parity + `@mention` wakeups + signed provenance** natively inside STAPLE's Postgres spine.

---

## B. Technical Strategy — What Paperclip Already Has (That Your Live Instance Doesn't)

### Empirical findings from inspecting `:3100` vs upstream `paperclipai/paperclip`
1. **Extreme upstream velocity:** Your live Paperclip server (`:3100`, commit `1ffe1fec`, `v2026.1202.0` from **2 Dec 2026**) is only 7 days old — yet upstream `paperclipai/paperclip` (`120.6k` stars, MIT) is **888 commits ahead** (~125 commits/day).
2. **Upstream Paperclip already ships major pieces of what you were patching around with ~160 PowerShell/n8n scripts:**
   - **Native MCP Server (`packages/mcp-server`, `public-mcp.ts`, `native-run-mcp.ts`):** 30+ MCP tools covering issues, comments, checkouts, documents, revisions, projects, goals, approvals, and workspace services — eliminating the `paperclip.ps1` `X-Paperclip-Run-Id` HTTP `403` workaround that forced you to build `receptionist.ps1` + `n8n`.
   - **Headless Channels & Queues (`doc/CHANNELS-AND-QUEUES.md`, `channels.ts`, `chat_channels.ts`):** Slash-path channels (`general`, `build/auth`, `product/ideas`) where passive posts (`scope='channel'`, `status='backlog'`) trigger **zero** heartbeats/watchdogs and promote in-place to `todo` tasks preserving ID and full comment history.
   - **External Harness Adapters (`packages/adapters/*`):** Built-in `hermes` and `hermes-gateway` (HTTP/SSE), `openclaw-gateway`, `codex-local`, `claude-local`, `gemini-local`, **ACP (`doc/acp-run-lifecycle.md`)**, plus an experimental **Meta Muse personal-agent OAuth receiver (`doc/muse-personal-agent.md`, `routes/muse.ts`)** directly relevant to Crumpet.
   - **Structured Lifecycle Tables (`packages/db/src/schema/*`):** `projects`, `goals`, `responsibilities`, `routines`, `cases` + `case-handoffs`, `decisions` + `decision_queues`, `documents` + `document_revisions` + `document_annotation_threads`, budgets, and workload identities.
   - **Alpha LLM Wiki Plugin (`packages/plugins/plugin-llm-wiki`) & Distribution Catalog (`doc/plugins/DISTRIBUTION-PLUGINS.md`):** A standalone plugin-DB-namespaced + local-markdown wiki with backlinks, stale-hash protection, and opt-in issue/comment/document distillation, plus an official mechanism for downstream distributions to bundle prebuilt digest-verified plugins without editing Paperclip's core catalog.
3. **Where Paperclip's Plugin SDK falls short (`doc/plugins/PLUGIN_SPEC.md`):**
   - Plugins can declare Postgres migrations in their own namespace, worker RPCs, event/job/webhook handlers, agent tools, JSON routes under `/api/plugins/:pluginId/api/*`, and same-origin React UI slots.
   - Plugins **cannot** cleanly add new first-class CLI/ACP runtime adapters, real-time WebSocket/SSE room streaming, or cross-entity provenance promotion where core routes lack hooks.

### Recommended Architecture: **Upstream-Tracking Downstream Distribution + First-Party STAPLE Plugins**

- **Why a diverging hard fork fails:** At ~888 upstream commits/week, modifying Paperclip's core Drizzle tables and routes directly will put us in permanent rebase hell within a month and cut us off from upstream security fixes and adapter upgrades.
- **Why a separate companion app fails:** Two databases + synchronization webhooks = brittle glue and split permissions.
- **The winning route (the Brave/Chromium & Cursor/VS Code model):**
  Maintain `staple` as a **clean downstream Git distribution** tracking `paperclipai/paperclip` weekly, keeping **98% of Paperclip core untouched**:
  1. **Surgical Core Seam (`< 5` isolated files, zero edits to existing core DB migrations):** Add a first-class `@staple/adapter-antigravity` adapter and any minimal event/SSE emission hook that `PLUGIN_SPEC` doesn't yet expose (structured so `git rebase upstream/master` is near-automatic).
  2. **Separate Postgres Schema (`staple.*` / plugin namespaces):** All STAPLE tables live in their own Postgres schema referencing core Paperclip UUIDs loosely — upstream Paperclip migrations never collide with ours.
  3. **Three First-Party Bundled Distribution Plugins (`distribution/catalog.json`):**
     - **`staple-converse` (Collaborative Rooms & Lifecycle Promotion):** Real-time Slack-style channels/DMs UI + SSE stream over Paperclip's `channels`, multi-agent `@mention` wakeups with **hard loop-breakers** (max $N$ autonomous agent turns without state transition or human input), and one-call promotion (`Thread → Opportunity / Decision / Task`) with immutable message-range provenance.
     - **`staple-cortex` (Institutional Intelligence Engine):** Extends `plugin-llm-wiki` with Postgres `pgvector` semantic search (embeddings computed locally on your RTX 3090 at \$0 API cost), bidirectional provenance graph (`Thread ↔ Decision ↔ Task ↔ Commit/Receipt ↔ Wiki Page ↔ Skill`), and async post-task learning distillation.
     - **`staple-fabric` (Universal Harness Mesh):** One unified MCP + HTTP/SSE endpoint exposing rooms, decisions, tasks, evidence receipts, and `cortex_recall` to Antigravity, Hermes, OpenBot, Codex, and Muse — so opening the STAPLE web UI is genuinely optional.

---

## C. Antigravity Audit & Dedicated Engineering Team

### What Antigravity can actually do on this machine (verified vs documented)

| Capability | Live Status Here | Engineering Implication for STAPLE |
| :--- | :--- | :--- |
| **`agy` CLI (`1.5.25`)** | **Verified working** | Supports `--print`, multi-turn `stream-json` (`--conversation <id>`), `--json-schema`, `--effort`, `--mode`, and **`agy acp` (Agent Client Protocol stdio server)**. |
| **Internal `agentapi` IPC** | **Verified working** | `language_server.exe agentapi` supports `new-conversation` and `send-message --as-user --model=<id> <conv_id> <text>` from background sidecars. |
| **Always-on Sidecars & Cron** | **Verified working** | `~/.gemini/config/sidecars/` runs persistent Node daemons (`restart_policy: "always"`) and `builtin: "schedule"` cron jobs with scoped `agent_permissions`. |
| **Models & Quota (`agy models` / `agy usage`)** | **Verified working** | Live tiers: **Orchestrator (Carbon / Neon / Argon)** + **Gemini 4 Carbon, Hydrogen, Neon** (Low→XHigh). Gemini weekly quota is at **56% remaining** (5h: **71%**); Claude 5.5 pool in AGY is at **100%**. |
| **Subagents & Git Worktrees** | **Verified working** | `invoke_subagent` supports `workspace: "share"` (isolated working tree sharing git objects) and `run_workflow` Python fan-out, plus native two-phase **Plan (Carbon) → Execute (fast model)**. |
| **Python SDK (`google-antigravity`)** | **Not installed — and avoid for cloud calls** | Skill docs confirm `LocalAgentConfig` bills a separate **`GEMINI_API_KEY` / Vertex AI account**, *not* your flat-rate Antigravity subscription (except `LocalOpenAIAgentConfig`/`LiteRTAgentConfig` for local models). Use `agy` CLI / `agentapi` for subscription-covered Gemini work. |
| **Built-in `webview_browser` in headless wakes** | **Fails without open GUI window** | Fails with `"conversation is not open in any Hub window"` during headless sidecar runs. Use **headless Playwright Chrome** (verified working on this host) + Chrome DevTools MCP for automated UI verification. |
| **Local GPU on this host (`warwick-engine`)** | **Absent locally (lives on `Beast`)** | No `nvidia-smi` or `ollama` on HP; `:3100` is relayed via `tailscaled.exe`, and the RTX 3090 runs remotely on **Beast** over Tailscale. |

### Proposed Team Structure — Zero Non-Coding Managers

Your old model failed because when you give an LLM a "Coordinator" or "Product Administrator" persona, it proves its value by generating briefs, gating work, and waiting for human sign-off.

**Core rule for STAPLE Engineering: every agent in the core loop writes code, executes real user-journey verification, or runs deterministic ops. Nobody's job is writing briefs for other agents.**

```mermaid
flowchart LR
    W["Warwick (Founder)\nParticipates via Chat / Muse / Optional UI"] <-->|"Rooms, Decisions &\nOne-Way Doors"| S["STAPLE Spine\n(Paperclip Core + Converse + Cortex + Fabric MCP)"]
    S <-->|"ACP / agentapi"| C["Carbon (AGY Orchestrator)\nFounding Tech Lead: Architecture, Hard Code & Rebases"]
    C -->|"Native Plan->Execute &\n'share' Worktree Subagents"| HN["Hydrogen & Neon Builders (AGY)\nHydrogen: Backend/DB/Protocols\nNeon: React UI, Tests, Refactors"]
    S <-->|"codex-local"| X["Codex (Independent Verifier)\n1-Pass Adversarial E2E Playwright + Diff Gate"]
    S <-->|"hermes-gateway"| H["Hermes (24/7 Ops & Upstream Daemon)\nNightly Upstream Sync, Watchdog, Routine Runner"]
    S <-->|"Tailscale OpenAI-compat"| G["Beast RTX 3090 ($0 Local GPU)\npgvector Embeddings, Thread/Wiki Distillation, Triage"]
    S <-.->|"MCP / OAuth"| O["OpenBot (Exploration Rooms) &\nCrumpet / Muse (Personal Assistant)"]
```

1. **Carbon (`Orchestrator (Carbon)` / `Gemini 4 Carbon High` in Antigravity) — Founding Engineering Lead (Hands-On):**
   - Owns system architecture, schema/protocol boundaries, tricky cross-cutting code, and final merge decisions.
   - Uses Antigravity's native **Carbon Plan → Fast Execute** handoff (`exit_plan_mode`) for single-stream features, and spawns 2–3 `workspace: "share"` subagents *only* when modules are genuinely independent (e.g., DB/API worker vs React UI slot). Never spawns a swarm for a one-engineer job.
2. **Hydrogen & Neon Builders (Antigravity subscription, quota-balanced):**
   - **Hydrogen (`High`/`XHigh`)** (~30% of turns): deep TypeScript backend services, Postgres/pgvector queries, adapter/MCP protocol code, migration safety.
   - **Neon (`Medium`/`High`)** (~60% of turns): React UI components, Vitest suites, Playwright journey scripts, CSS/UX polish, boilerplate. Keeping 60% of volume on Neon preserves your weekly Gemini quota (currently 56%).
3. **Codex (`codex-local` adapter, existing OpenAI subscription) — Uncorrelated Verifier:**
   - A different model family checks Gemini's work so blind spots don't correlate.
   - **Strict 1-pass rule:** Codex boots the real app on an ephemeral port, executes the actual user journey via Playwright + runs tests/security diff, and posts **PASS** (auto-eligible to merge locally) or **FAIL** with exact reproducer. **Maximum one automated fix-and-recheck.** If still failing after pass 1, Carbon steps in directly and fixes or cuts scope — zero multi-round review ping-pong.
4. **Hermes (`hermes-gateway`) + Beast RTX 3090 (\$0 Local Inference) — Always-On Factory Engine:**
   - **Hermes** provides true 24/7 persistence independent of your Windows desktop GUI: owns scheduled routines, lease recovery, and nightly upstream `paperclipai/paperclip` compatibility checks.
   - **Beast RTX 3090** handles all background token-heavy work at **\$0 marginal cost**: `pgvector` embeddings, summarizing finished room threads, distilling `staple-cortex` wiki pages, and classifying daily upstream Paperclip commits.
5. **OpenBot & Crumpet (Meta Muse) — Specialist Participants, Not Pipeline Bottlenecks:**
   - **OpenBot** connects to STAPLE rooms via `staple-fabric` MCP for open-ended multi-agent brainstorming before work is chartered.
   - **Crumpet (Muse)** connects via Paperclip's `muse` receiver so you can drop an idea on the move or get a concise daily digest without opening STAPLE.

---

## D. Development Approach — Building the Software Factory

### Clean-room rule (Day 0)
STAPLE runs as a **completely separate instance, port, repository, and Postgres database** from your existing Fusion 247 `:3100` setup. Zero shared agent tokens, zero shared folders, zero imported CAP rules, and zero `n8n` / PowerShell bridges. Automated post-merge `git worktree prune` is wired in on Day 1 so worktree sprawl never fills `C:` to 97% again.

### Progressive rollout (3 stages, dogfooded immediately)
1. **Stage 1 — Clean Upstream Spine & Harness Mesh (Days 1–5):**
   - Clone upstream `paperclipai/paperclip` (`stable`/`beta` tag, catching up the 888 commits of native Channels, MCP, Hermes, and LLM-Wiki improvements).
   - Stand up `@staple/adapter-antigravity` (`agy acp` / `agentapi`), enable `@paperclipai/mcp-server`, and connect **Antigravity + Hermes + Codex** directly. From Day 3 onward, **all STAPLE development tasks and reviews run inside STAPLE itself**.
2. **Stage 2 — `staple-converse` & `staple-cortex` (Days 6–14):**
   - Ship live human+agent Rooms UI/SSE + `@mention` routing + loop-breaker + 1-call `Thread → Decision → Task` promotion (`staple-converse`).
   - Upgrade `plugin-llm-wiki` into `staple-cortex` backed by Postgres `pgvector` + RTX 3090 local embeddings + provenance graph links + automatic post-task distillation.
3. **Stage 3 — Lean Delivery Views & Autonomous Upstream Radar (Days 15–21):**
   - Add clean Milestone / Dependency / Portfolio ownership views over Paperclip's `projects`, `goals`, and `responsibilities` (replacing ClickUp without its bloat).
   - Enable the **Upstream Paperclip Factory Routine**: Hermes fetches `paperclipai/paperclip` nightly, Beast's 3090 + Neon classify security fixes/migrations/API changes, an ephemeral test branch rebases STAPLE and runs the full Vitest + Playwright suite, and posts one green upgrade receipt for approval.

### Top technical risks & how we contain them
- **Upstream schema churn (888 commits/week):** Never edit Paperclip's core Drizzle migration files; isolate STAPLE tables in `staple.*` / plugin namespaces and pin upstream rebases to weekly `beta`/`stable` tags (`doc/CHANNELS.md`), not hourly `canary`.
- **Infinite agent-to-agent chatter in Rooms:** Protocol-enforced turn budget in `staple-converse` (max 4 autonomous turns per thread without a state transition or human message, plus per-thread token/cooldown fuse).
- **Beast (RTX 3090) offline or busy:** Queue embedding and wiki-distillation jobs durably in Postgres; core chat, task execution, and keyword/backlink search work 100% without GPU availability and catch up asynchronously when Beast is online.
- **Prompt/knowledge bloat:** Never dump project history into `AGENTS.md`. Keep standing instructions under ~120 lines and pull task-relevant decisions/skills dynamically via `cortex_recall`.

---

## E. First Working Milestone — "Zero-Relay Loop v0.1" (Target: 5–7 Days)

Your proposed milestone direction — **an end-to-end collaborative journey across independently hosted agents from conversation to verified work and retained knowledge with zero human relay** — is the exact right test. Building a standalone chat UI or wiki first would let us hide behind components without proving cross-harness autonomy.

I would only tighten it in two ways: **(1) make STAPLE itself the codebase being modified** (real dogfooding, no toy "hello world" repo), and **(2) prove headless recall from a fresh zero-context session at the end**.

### The Milestone 1 Acceptance Proof
1. **Headless Spark (UI closed):** From an Antigravity or Hermes chat, you say in plain English: *"Talk with Hermes in `#staple-product` and agree on adding a live Upstream-Sync Health badge to STAPLE's sidebar, then get it built and verified."*
2. **Cross-Harness Room Collaboration (`Conversation → Decision`):** Antigravity posts to `#staple-product` via MCP and `@mentions` **Hermes** (hosted independently). Hermes wakes via `hermes-gateway`, challenges/refines the scope in-thread (≤3 turns, zero human copy-paste), and commits a **Decision** record linked to the exact room messages.
3. **Autonomous Build (`Decision → Work`):** The Decision spawns a Work Item with an automated proof contract, claimed by an Antigravity builder (`Hydrogen`/`Neon` in an isolated worktree), which implements the badge on STAPLE's own codebase.
4. **Independent Verification (`Work → Evidence`):** Moving to review automatically wakes **Codex** (`codex-local`), which starts an ephemeral STAPLE instance, verifies the live badge in headless Playwright Chrome, and attaches the pass receipt + commit SHA + screenshot artifact.
5. **Distillation & Zero-Context Recall (`Evidence → Knowledge → Learning`):** Completion triggers **`staple-cortex`** (via Beast's 3090 embeddings) to link the room thread, Decision, commit SHA, and receipt into a Cortex node. **Final gate:** from a brand-new, zero-history session on another harness, asking *"Why did we add the upstream-sync badge and how was it verified?"* returns the exact rationale, thread link, Decision ID, and Codex proof via `cortex_recall` — and opening STAPLE's web UI renders the entire clickable chain.

---

## F. Practical Requirements to Begin

### 1. What I genuinely need from you (4 decisions/inputs)
1. **Clean isolation path & port:** Confirm a dedicated workspace root on this machine (e.g., `C:\Projects\staple` or a dedicated WSL2 path) and local port range (e.g., `:3200–3210`) completely separate from `C:\Paperclip` and Fusion 247.
2. **Git remote policy:** Confirm whether Milestone 1 stays purely local Git (+ optional mirror to Beast) or uses a new private GitHub repository under an isolated org/account.
3. **Endpoints for your existing harnesses:** The host/URL coordinates for:
   - Your **Hermes** server (and approval to spin up a separate STAPLE agent profile/instance on it so Fusion 247 isn't touched),
   - **Beast's RTX 3090** inference/embedding server over Tailscale (Ollama / vLLM / LiteRT endpoint + currently loaded models),
   - **OpenBot** and **Meta Muse (Crumpet)** when we wire them in Stage 2.
4. **Standing authority boundary:** Confirm our simple 4-line one-way-door rule — *full autonomy inside the isolated STAPLE repo, worktrees, and local STAPLE DB; ask you first only for external Git pushes/releases, any paid API spend outside existing flat-rate subscriptions, touching non-STAPLE hosts/services, or destructive production state.*

### 2. What I will resolve independently (zero action needed from you)
- Cloning upstream `paperclipai/paperclip`, auditing the 888-commit delta from `v2026.1202.0`, and scaffolding the upstream-tracking STAPLE repository + `staple.*` Postgres schema + `distribution/catalog.json`.
- Implementing `@staple/adapter-antigravity`, configuring `@paperclipai/mcp-server`, building the room loop-breaker, Playwright journey harness, and automated worktree garbage collection.

### 3. Capabilities requiring a 48-hour practical qualification spike before we bet the roadmap on them
1. **Windows vs WSL2 runtime host for STAPLE on `warwick-engine`:** Upstream Paperclip assumes POSIX process groups (`process-settlement.ts`) and embedded/Docker Postgres, whereas your HP previously hit stale WSL localhost relay drops (`FUS-19`). Day 1 includes a 1-hour qualification test comparing WSL2 (with mirrored/Tailscale binding) vs native Windows Node 22 + Postgres.
2. **`agy acp` vs `agentapi` sidecar under Paperclip's ACP Run Coordinator:** Both exist on this machine today; a 2-hour spike will measure multi-turn session continuity, cancellation cleanup, and quota-tier switching (`Carbon`/`Hydrogen`/`Neon`) to pick the primary transport for `@staple/adapter-antigravity`.
3. **Live `hermes-gateway` & `muse` handshake latency/reliability:** Upstream Paperclip marks `hermes-gateway` built-in and `muse` experimental (`doc/muse-personal-agent.md`); we will run a live 15-minute smoke handshake against your actual Hermes (and later Muse/OpenBot) versions on Day 1–2 before locking Milestone 1's exact second harness.
4. **Beast RTX 3090 Tailscale wake/throughput:** Measure actual embedding + summarization latency over Tailscale and verify offline queue-and-drain behavior when Beast is asleep or under heavy local GPU load.

---

If this matches the engineering standard and commercial candour you want leading STAPLE, give me the four answers in **Section F.1** and authorise **Phase 0 + the 48-hour qualification spike**, and we will have running software this week.
