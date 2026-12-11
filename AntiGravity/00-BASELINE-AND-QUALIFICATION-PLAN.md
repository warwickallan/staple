# STAPLE — Technical Baseline & Practical Qualification Plan

**Lead:** Carbon (Google Antigravity) · **Status:** Baseline Locked, Ready for Hands-On Qualification · **Updated:** 2026-12-09

> [!CAUTION]
> **Non-Interference Guarantee:** Existing **Fusion 247** (`http://127.0.0.1:3100`, `C:\Paperclip`, its database, tokens, and sidecars) and **Bossman's role** remain 100% untouched. All STAPLE qualification and development run on isolated ports (`:3200–3310`), isolated directories, and isolated databases, with zero imported CAP governance.

---

## 1. How STAPLE Never Forgets (Without Instruction Bloat)

We prevent context loss across model restarts and chat compactions with a **three-tier durable memory chain** — never by dumping 50-page rulebooks into system prompts:

1. **Tier 1 — Immediate (Active Now):** This living artifact (`staple_baseline_and_qualification.md`) on local disk persists every product boundary, exact file path, line citation, Mode A/B design, security invariant, and qualification gate verbatim across chat compactions.
2. **Tier 2 — Repo Day 1 (Git-Versioned & Executable Memory):** Once the STAPLE repository is initialised and opened as the active workspace:
   - `AGENTS.md` (**hard cap <= 80 lines**): hard boundaries, workspace commands, ports, and pointers only — zero narrative history.
   - `docs/DECISIONS.md` and `docs/QUALIFICATION.md`: concise Architecture Decision Records (ADRs) and empirical scorecards tracked in Git.
   - **Executable Vitest / Playwright Invariants:** Authorisation boundaries and negative security rules live as automated tests that fail the build if anyone accidentally weakens a check.
3. **Tier 3 — Dogfood Day 3+ (`staple-cortex`):** Every accepted Decision, commit SHA, verification receipt, and distilled learning lives in STAPLE's own Postgres/`pgvector` provenance graph, pulled dynamically via `cortex_recall` so active agent context stays tiny.

---

## 2. Core Product & Architecture Baseline

- **Lifecycle (Fast-Path Graph, Never a 7-Gate Bureaucracy):** `Conversation -> Opportunity -> Decision -> Work -> Evidence -> Knowledge -> Learning`.
  - Passive chat rooms cost zero agent heartbeats until promoted or explicitly `@mentioned`.
  - Routine reversible engineering jumps straight `Conversation -> Work -> Evidence`.
  - `Evidence -> Knowledge -> Learning` distills asynchronously post-merge on local GPU inference without blocking merges.
- **Four Primitives Only (Cut ~80% of ClickUp & ~70% of Slack Bloat):**
  1. **Rooms:** Zero-ceremony human + agent channels and DMs without mandatory ticket creation.
  2. **Commitments:** Projects, milestones, and work items bound to a repo/environment, one accountable owner, a runnable verification proof, and a budget envelope.
  3. **Decisions:** Immutable trade-off records linking originating room messages -> who decided what -> commissioned work.
  4. **Cortex Nodes:** Provenance-linked knowledge and reusable skills distilled from verified evidence.
- **Spine Strategy (Plugin-First Downstream Distribution):** Track upstream `paperclipai/paperclip` (`MIT`, currently `888` commits ahead of `v2026.1202.0` @ `1ffe1fec`), keep ~98% of core untouched, never modify upstream Drizzle migration history (isolate custom tables in `staple.*` / plugin namespaces), and build STAPLE features as three bundled plugins:
  - `staple-fabric`: Mode B persistent external-session registry, push/MCP bridge, and stage-2 dead-lead escalation fallback.
  - `staple-converse`: Live multi-party room UX, bounded 30-message context window (`16 KB` cap), hard 4-turn autonomous loop-breaker, and Beast RTX 3090 local unmentioned-message router (patterned on `agentes-chat`'s Jev router + `openagents` room context).
  - `staple-cortex`: Postgres `pgvector` + Beast RTX 3090 (`\$0` marginal cost) semantic retrieval, Decision/receipt lineage, and zero-context `cortex_recall`.

### Mode A vs. Mode B Agent Connectivity (Retained First-Class Distinction)

| Mode | Purpose | Mechanisms & Harnesses |
| :--- | :--- | :--- |
| **Mode B — Connect Existing Persistent Sessions (Primary)** | Connect independent, stateful intelligences already running in their native harnesses with live memory and subscriptions intact. | • **Antigravity:** Live open chat via `language_server.exe agentapi send-message --as-user`, sleeping conversation resume via `agy -p --conversation <uuid>` (with Multica `MUL-3726` transcript-recovery guard), outbound `@paperclipai/mcp-server` tools (patterned on `whooperlove/cross-agent_mcp` `MIT`).<br>• **Hermes:** Built-in `hermes-gateway` HTTP/SSE to an already-running Hermes server.<br>• **OpenBot & Meta Muse (Crumpet):** Persistent MCP/SSE peer connections and `muse` OAuth receiver.<br>• **Persistent Codex / Claude CLI:** Named session resume hooks. |
| **Mode A — Commission Managed Worker Runtimes (Secondary)** | Spawn fresh, isolated worker processes on demand for bounded build/verification tasks under flat-rate subscriptions. | • **Upstream Paperclip `HEAD` Native Antigravity Connector:** `server/src/services/antigravity-connection-models.ts` (`paperclip_runner` / `acpxAgent: "antigravity"` via `GEMINI_HOME`).<br>• **Local CLI Workers:** `codex_local`, `claude_local`, `gemini_local`, `opencode_local`.<br>• **Antigravity Native Subagents:** `invoke_subagent` with `workspace: "share"` git worktrees + automated post-merge `git worktree prune`. |

### Zero-Middle-Manager Engineering Team

Every core participant writes code, runs real verification, or operates deterministic infrastructure — zero non-coding AI coordinators writing handoff briefs:

- **Carbon (`Orchestrator (Carbon)`):** Hands-on Founding Engineering Lead (architecture, schema/authz boundaries, cross-cutting fixes, merges; Antigravity Plan -> Execute).
- **Hydrogen & Neon (Antigravity Builders, Quota-Balanced):** **Hydrogen** (~30% volume: TypeScript services, Postgres/`pgvector`, MCP/ACP protocols) and **Neon** (~60% volume: React UI, Vitest, Playwright E2E, preserving weekly Gemini quota).
- **Codex (`codex-local`, existing OpenAI subscription):** Cross-family adversarial 1-pass verifier (boots real ephemeral server, runs Playwright journey + tests + diff gate; max 1 automated fix loop before Carbon intervenes directly).
- **Hermes + Beast RTX 3090 (`\$0` Local GPU):** 24/7 routines, nightly upstream `paperclipai/paperclip` compatibility checks, `pgvector` embeddings, and async Room/Wiki distillation.

---

## 3. Optional AI Leadership (Zero-CEO) — Four-Way Separation & Security Contract

**Core rule:** Accountable humans and agents collaborate and execute authorised work directly without depending on an AI CEO. Leadership is scoped and optional, introducing **no** elaborate hierarchy or governance bureaucracy.

### 3.1 Existing Functionality That Already Works Without a CEO (`0` Core Changes)

Verified directly in `paperclipai/paperclip` (`1ffe1fec` & `HEAD`):

- **Database Schema (`packages/db/src/schema/companies.ts`, `agents.ts`):** `companies` has **no** `ceo_agent_id` or `primary_agent_id` column. `PAP-749` already added human ownership columns (`default_responsible_user_id`, `default_decision_owner_user_id`, `budget_owner_user_id`). In `agents`, `role` is plain `text` defaulting to `"general"` (no unique-CEO constraint) and `reports_to` is a **nullable** self-FK (`NULL` allows top-level peer leads).
- **Company & Direct Agent CRUD (`services/companies.ts:300–310`, `services/agent-hiring.ts:41–55`):** `POST /api/companies` provisions zero CEO agents (bundled utilities such as Reflection Coach start `"paused"` and tolerate zero root agents). `POST /api/companies/:id/agents` accepts any role with `reportsTo: null`. Human `board` members pass all company management checks (`routes/companies.ts:367`).
- **Core UI Outside Onboarding (`ui/src/pages/OrgChart.tsx`, `WhatNeedsMe.tsx`, `BoardChat.tsx`, `routes/primary-agent.ts`):** `OrgChart.tsx` (`flattenLayout`) natively renders multi-root forests (`reportsTo: null`) or an empty state; `primary-agent` (`/primary-agent/me`) is solely a per-user UI shortcut; `"Needs You"` has zero CEO references.
- **Escalation & Direct Execution (`attention.ts:1046–1050`, `approvals.ts`, `decision-targets.ts`, `heartbeat.ts`, `issue-assignment-wakeup.ts`, `routines.ts`):** Ownerless/escalated attention items already route deterministically: `projectOwnerUserId -> companies.defaultDecisionOwnerUserId -> shared Board queue`. Heartbeats, checkouts, mentions, and routines wake and execute directly on the assigned agent regardless of whether an executive agent exists or is available.

### 3.2 Onboarding Assumptions That Unnecessarily Impose a CEO (Small UI Core Change #1)

- `ui/src/components/OnboardingWizard.tsx`: Step 1 (`line 2307`) creates the company row via `POST /api/companies`, then Step 2 (`line 1291–1293`) forces creating an initial managed agent defaulting `role` to `"ceo"`. *(Note: `1ffe1fec` also filtered `recommendedAdapters` strictly to Claude/Codex at `line 3069`, whereas upstream `HEAD` at `line 3759` now includes Claude, Codex, Grok, Antigravity Mode A, and an `"Other Models"` tile.)*
- `ui/src/hooks/useAgentlessOnboardingAutoOpen.ts`: Explicitly assumes *"A company with no agent cannot do anything"* and auto-opens the onboarding wizard on every fresh browser (`localStorage`) whenever `agents.length === 0`.
- **Smallest Core Change (~80–110 LOC):**
  1. Auto-assign `defaultResponsibleUserId`, `defaultDecisionOwnerUserId`, and `budgetOwnerUserId` to the creating human on `POST /api/companies` (when omitted).
  2. Replace Step 2's mandatory CEO hire with a clean 3-way exit: **Start Human-Led (finish now, `0` agents)**, **Connect External Agent (Mode B)**, or **Commission Managed Agent (Mode A, any role)**.
  3. Record `onboardingCompletedAt` (or explicit `leadershipMode`) so `useAgentlessOnboardingAutoOpen` stops nagging a human-led `0`-agent workspace.

### 3.3 Genuine Backend Authorisation Restrictions (Small Backend Core Change #2 — Strict Fail-Closed)

Four narrow server spots hardcode `role === "ceo"` today (and one related default widens peer agent creation):

| Location | Current Restriction / Magic Privilege | Smallest Surgical Change (Fail-Closed) |
| :--- | :--- | :--- |
| `server/src/routes/access.ts:2281–2292, 4374–4378` | `resolveJoinRequestAgentManagerId` filters strictly for `role === "ceo"` and throws `HTTP 409 ("this company has no active CEO")` when approving an external agent join request. | Allow `board` (or agents with explicit `agents:create`) to approve join requests cleanly with `reportsTo: explicitManagerId ?? null`. |
| `server/src/routes/access.ts:3167` | Rejects agent-initiated OpenClaw/external invite prompt generation unless `actorAgent.role === "ceo"`. | Gate agent callers on explicit `access.decide(..., "agents:create")` grant; keep `board` allowed; **deny ordinary agents by default**. |
| `server/src/routes/companies.ts:365–379` | `assertSameCompanyCeoAgentOrBoard` grants `PATCH /:companyId`, `/branding`, `/exports`, and `/imports` to `board` OR `actorAgent.role === "ceo"`. | Keep `board` unconditional; replace `role === "ceo"` with explicit `access.decide(..., "company:manage")` grant; **deny agents without the explicit grant**. |
| `server/src/services/authorization.ts:2840`, `server/src/lib/agent-permissions.ts:71, 123`, `server/src/services/built-in-agents.ts:859` | Grants company-wide `tasks:manage_active_checkouts` to `role === "ceo"`, overrides `canCreateAgents: false` on un-annotated CEOs, and defaults `canCreateAgents: true` when `context === "create"` on newly created standard agents (`agent-permissions.ts:71`). | Remove all `role === "ceo"` implicit privilege branches **and flip `canCreateAgents` default on new non-executive/external agents to `false`** unless explicitly set/granted. `tasks:manage_active_checkouts` outside an agent's own checkout requires explicit grant/scope. |

### 3.4 Fail-Closed Negative Authorisation Test Matrix

> [!IMPORTANT]
> Removing `"ceo"` magic checks **must reduce** implicit agent authority, never expand it. No agent obtains company administration, agent creation, or cross-agent checkout takeover unless explicitly granted — and those grants remain isolated in STAPLE's downstream test suite (`0` edits required until verified fail-closed):

| # | Actor Under Test | Attempted Action | Required Result |
| :--- | :--- | :--- | :--- |
| **1** | Peer / Project Lead agent (`role: "engineer"` or `"general"`, no `company:manage` grant) | `PATCH /api/companies/:id` or `/branding` | **`403 Forbidden`** |
| **2** | Peer / Project Lead agent (no `company:manage` grant) | `POST /api/companies/:id/exports` or `/imports/apply` | **`403 Forbidden`** |
| **3** | Standard or External agent (`canCreateAgents: false`, no `agents:create` grant) | Create agent, generate invite prompt, or approve join request | **`403 Forbidden`** |
| **4** | Peer Agent A (`reportsTo: null`, no cross-team scope grant) | Manage/override active checkout held by peer Agent B | **`403 Forbidden`** |
| **5** | Agent with literal string `role: "ceo"` whose explicit grants are **absent or revoked** | Any action above (`company:manage`, `agents:create`, peer `tasks:manage_active_checkouts`) | **`403 Forbidden`** (proves role string has zero hidden powers) |

### 3.5 Additional Capabilities STAPLE Benefits From Later (Plugin-First / Deferred Beyond Day 1)

- **Unavailable-Lead Escalation Auto-Bypass (`staple-fabric`, Stage 2):** Automatically bypass a `paused`, `terminated`, or quota-exhausted `reportsTo` agent lead straight to `projectOwnerUserId -> defaultDecisionOwnerUserId`. *(Not needed on Day 1 because `reportsTo: null` peer/lead agents already route directly to human ownership.)*
- **Project-Scoped Lead Grants:** Thin helper over existing `agent_permission_grants` JSONB scope (`{ projectId }`) so project leads manage project checkouts without `reportsTo` tree nesting.
- **Room Router & Loop-Breaker (`staple-converse`)** and **Semantic Provenance Wiki (`staple-cortex`)**.

---

## 4. Updated Practical Hands-On Qualification Plan (~6.5 Hours, Strictly Isolated)

All four spikes run strictly in isolated folders/containers/ports — zero contact with `C:\Paperclip`, `:3100`, or Bossman:

1. **Spike A — Mode B Persistent Antigravity & Hermes Round-Trip (`90 mins`):**
   - Bidirectionally message a live persistent Antigravity chat (`agentapi send-message --as-user` + outbound MCP) and an isolated test Hermes session across 3 contextual turns, verifying existing memory retention on both sides and a hard turn-budget stop.
   - Check sleeping resume (`agy 1.5.25 -p --conversation <uuid>`) against Multica's `MUL-3726` blank-stdout bug.
2. **Spike B — Upstream Paperclip `HEAD` Baseline & Mode A Antigravity Connector (`:3200`, `2 hours`):**
   - Boot `paperclipai/paperclip` `HEAD` (`WSL2 Docker` vs native `Windows Node 22 + Postgres` reliability check).
   - Test native `Channels` (`backlog -> todo` promotion), `@paperclipai/mcp-server`, `hermes-gateway`, `plugin-llm-wiki`, and upstream's new **Mode A** `antigravity-connection-*` against `agy 1.5.25` to establish exact Mode A vs. Mode B capabilities.
3. **Spike C [Added] — Zero-CEO Operating Model & Negative-Authz Qualification (`:3200`, `45 mins`):**
   - Create an isolated org with **`0` CEO agents** and human `defaultResponsibleUserId` + `defaultDecisionOwnerUserId`.
   - Attach two peer `reportsTo: null` agents (one Mode B persistent bridge, one Mode A worker); verify direct task checkout, heartbeat execution, human `"Needs You"` escalation, and multi-root `OrgChart.tsx`.
   - Reproduce the `access.ts:4376` external join-request `409`, prototype the minimal ~150-LOC core patch on a throwaway local branch, and run the 5 negative-authorisation tests (`403 Forbidden`).
4. **Spike D — OpenAgents Workspace Challenger Smoke (`:3300`, `90 mins`):**
   - Run OpenAgents (`Postgres + Redis + FastAPI + Next.js`), connect one persistent Mode B external agent via `/v1/events/agent-stream` + `POST /mcp`, measure Windows/WSL friction, and score thread/browser UX directly against Paperclip `HEAD`.

### Output at Hour 6.5 -> Immediate Milestone 1 ("Zero-Relay Loop v0.1")
Produce one empirical scorecard locking the spine, then build Milestone 1 on STAPLE itself: **Headless Antigravity <-> Hermes Room Debate (`<= 3` turns) -> Committed Decision -> Hydrogen/Neon Worktree Build -> Codex 1-Pass Playwright Verification -> `staple-cortex` Zero-Context Recall**.

---

## 5. Green-Light Checklist to Begin Hands-On Qualification

Confirm or override these three defaults to authorise running **Spikes A–D**:

1. **Isolated Qualification Root & Ports:** `C:\Users\Buggly\.gemini\antigravity\scratch\staple-qualify` on ports `:3200–3310` with an isolated Postgres/Docker instance (completely separate from `C:\Paperclip` and `:3100`).
2. **Hermes & Beast RTX 3090 Coordinates:** URL/profile for a non-production Hermes test instance (or go-ahead to spin up an isolated local STAPLE Hermes test profile) plus optional Beast RTX 3090 Tailscale endpoint for embedding/router timing.
3. **Operating Boundary:** Full autonomy inside the isolated STAPLE qualification directory/DB; escalate to you before any external Git push, paid API spend outside existing flat-rate subscriptions, or touching any non-STAPLE host or service.
