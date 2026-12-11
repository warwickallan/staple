# STAPLE — Paperclip Six-Layer Zero-CEO Dependency Audit

**Author:** Carbon (Google Antigravity) · **Timestamp:** `2026-12-09T15:14:10Z`

Your instinct is right. Requiring an AI CEO is not an architectural necessity — it is a **consumer-demo product assumption** baked into Paperclip’s onboarding flow (*"sit on the Board and watch an AI company run itself"*).

In a real operating organisation, a compulsory AI CEO manufactures the exact failure mode you spent ten months fighting in Fusion 247: an expensive, context-poor managerial bottleneck playing telephone between you and the builders. **Every workspace needs clear ownership; no workspace needs a synthetic chief executive.**

I audited `paperclipai/paperclip` across both your live deployment (`v2026.1202.0` @ `1ffe1fec`, 2 Dec 2026) and current upstream `HEAD` (`888` commits ahead, 9 Dec 2026) across all six layers.

Here is what is actually going on — including a surprise upstream finding on your subscription-provider issue and one genuine backend trap that would have bitten us later if we hadn't checked the code.

---

## 1. Why You Hit Both Walls When Creating `Gravity`

1. **Why only Claude and OpenAI subscriptions appeared:**
   - On your live `v2026.1202.0` build (`1ffe1fec`), `ui/src/components/OnboardingWizard.tsx` (lines `1218–1228`, `3069`) filters the onboarding tiles (`recommendedAdapters`) strictly to `claude_local` and `codex_local`.
   - **Upstream `HEAD` discovery:** In the `888` commits over the past week, upstream Paperclip has **already added Google Antigravity subscription & API-key support** (`server/src/services/antigravity-connection-models.ts`, `antigravity-connection-probe.ts`, and `OnboardingWizard.tsx:3759` — *"Claude, Codex, Grok, and Antigravity"* plus an `"Other Models"` tile).
   - **Important caveat:** Upstream’s new Antigravity connector runs through `paperclip_runner` / `acpx` (**Mode A**: Paperclip spawns new isolated Antigravity subprocesses using `GEMINI_HOME`). It fixes subscription-backed worker spawning, **not** connecting to an already-running persistent Antigravity/Hermes/OpenBot session (**Mode B**), which still requires our `staple-fabric` bridge.
2. **What actually happened to your `Gravity` org in Postgres:**
   - Step 1 of `OnboardingWizard.tsx` (`line 2307`) **already called `POST /api/companies`** and committed the `companies` row before asking you to create a CEO. Step 2 then hardcoded `agentRole = "ceo"` and tried to force a managed runner login (`line 1291`).

---

## 2. Six-Layer Audit: How Deeply Does Paperclip Require a CEO?

The short version: **the database, task execution engine, escalation router, and org chart do not require a CEO at all.** The requirement lives in **two UI onboarding components** and **three narrow backend `role === "ceo"` checks** (one of which blocks external-agent invite approvals).

| Layer | CEO Required? | Empirical Finding in `paperclipai/paperclip` (`1ffe1fec` & `HEAD`) |
| :--- | :--- | :--- |
| **1. Database** | **No (`0%`)** | `packages/db/src/schema/companies.ts` has **no** `ceo_agent_id` or `primary_agent_id` column. Instead, `PAP-749` added human ownership columns directly on `companies`: `default_responsible_user_id`, `default_decision_owner_user_id`, and `budget_owner_user_id`. In `agents.ts`, `role` defaults to `"general"` (plain `text`, no unique-CEO constraint) and `reports_to` is a **nullable** self-FK (`reports_to = NULL` is first-class). |
| **2. UI** | **Onboarding only** | `OnboardingWizard.tsx` hardcodes the initial hire to `role: "ceo"` with no *"Human-led / Skip"* or *"External MCP/Webhook agent"* path. Worse, `ui/src/hooks/useAgentlessOnboardingAutoOpen.ts` assumes *"A company with no agent cannot do anything"* and auto-opens the wizard once per browser (`localStorage`) whenever `agents.length === 0`. **Every other core view works with zero CEO:** `OrgChart.tsx` (`flattenLayout(nodes: LayoutNode[])`) natively renders a multi-root forest (`reportsTo: null` peer leads) or an empty state; `WhatNeedsMe.tsx` and `BoardChat.tsx` have zero `ceo` coupling; and `primary-agent` (`routes/primary-agent.ts`) is strictly a per-user personal shortcut (`/primary-agent/me`), not a company executive. |
| **3. API** | **Mostly No — 1 real blocker** | `POST /api/companies` (`services/companies.ts:300–310`) creates a company with **zero CEO agents** (bundled helpers like Reflection Coach spawn `paused` and tolerate no root agent). `POST /api/companies/:id/agents` (`agent-hiring.ts:41–55`) creates any role with `reportsTo: null`. **However, `server/src/routes/access.ts:2281–2292, 4374–4378` is a genuine landmine:** approving an external agent **join request** (`resolveJoinRequestAgentManagerId`) filters strictly for `role === "ceo"` and throws `HTTP 409: "Join request cannot be approved because this company has no active CEO"`, and line `3167` blocks non-CEO agents from generating OpenClaw invite prompts. |
| **4. Permissions** | **Human: No / Agent: 3 legacy fallbacks** | Human `board` members hold full company authority directly without an agent proxy (`routes/companies.ts:367`). Newly created standard-trust agents (`lib/agent-permissions.ts:4–27`) receive `canCreateAgents: true`, `tasks:assign`, `tasks:manage_active_checkouts`, and `tasks:assign_scope` (`{ subtreeRootAgentId: agentId }`) regardless of role. Only **three** legacy `role === "ceo"` shortcuts exist: (a) `assertSameCompanyCeoAgentOrBoard` on agent-initiated company settings/export/import (`routes/companies.ts:365`), (b) company-wide `tasks:manage_active_checkouts` outside an agent's own `reportsTo` subtree (`services/authorization.ts:2840`), and (c) legacy stored `canCreateAgents` fallback + root change grants (`agent-permissions.ts:71`, `built-in-agents.ts:859`). |
| **5. Delegation & Escalation** | **No (`0%` in `HEAD`)** | Zero occurrences of `role === "ceo"` in `attention.ts`, `approvals.ts`, `decision-targets.ts`, or `agent-interaction-permissions.ts`. In `attention.ts:1046–1050`, ownerless/escalated attention items route deterministically to: `projectOwnerUserId` → `companies.defaultDecisionOwnerUserId` → the shared human Board `"Needs You"` queue. When an agent has `reportsTo = null`, escalation routes straight to human ownership without error. |
| **6. Execution** | **No (`0%`)** | `heartbeat.ts`, `issue-assignment-wakeup.ts`, `issue-comment-wakeup.ts`, and `routines.ts` have **zero** dependency on a CEO agent. Work assigned to an internal or external agent wakes and executes directly on that agent’s adapter/harness, completely unaffected by whether an executive agent exists, is paused, or is out of quota. |

*(Practical note for your live `:3100` instance right now: if `Gravity` was created in Step 1, you can dismiss/close the wizard, delete any half-created `needs_setup` draft CEO on the Agents page, and add peer agents or project leads directly via **Agents → New Agent** with `Reports To: None`.)*

---

## 3. Product Design for STAPLE: Ownership Without Compulsory Management

We should reject Paperclip’s implicit **"Passive Human Board + Mandatory AI Executive Pyramid"** model and replace it with **Scoped Ownership + Configurable Topology**.

The rule in STAPLE should be simple:
> **Every Company, Project, Team, and Decision Queue must resolve to an accountable Principal (`User` or authorised Lead `Agent`), never to a mandatory global AI CEO.**

How this cleanly supports every topology you listed while preserving strict accountability:

1. **Human-led organisations (Zero AI CEO):**
   - Creating a workspace sets the founding human as `defaultResponsibleUserId`, `defaultDecisionOwnerUserId`, and `budgetOwnerUserId` automatically.
   - The workspace starts immediately ready with `0` agents — humans can converse, create projects/tasks, and connect external agents on demand without an onboarding wizard insisting the workspace is "unfinished."
2. **Hybrid human & agent leadership + direct project/team leads:**
   - Humans and agents occupy peer leadership slots at the scope that matters (**Project Lead** or **Team/Responsibility Lead**), with `reportsTo = null`.
   - Instead of forcing all authority through a single `reportsTo` tree (`subtreeRootAgentId`), STAPLE scopes lead permissions (`tasks:assign_scope`, `tasks:manage_active_checkouts`, triage, review) to **`projectId` or `teamId`** as well as optional `reportsTo` subtrees. You can appoint Hermes or Carbon as Lead on Project A while you personally lead Project B.
3. **Autonomous AI-led organisations (opt-in, not mandatory):**
   - Where you genuinely want an autonomous venture or night-shift software factory led by an executive agent, you appoint a Workspace Lead agent with explicit `company:manage` / `agents:create` grants and a hard monthly budget ceiling — escalating only boundary crossings (spend, external publishing, security/schema gates) to `defaultDecisionOwnerUserId`.
4. **Independent external agents in native harnesses & non-hierarchical collaboration:**
   - External persistent sessions (Antigravity, Hermes, OpenBot, Codex) register as first-class peer principals (`reportsTo = null` or scoped to a project) via `staple-fabric` (MCP / webhook / AgentAPI push) without needing a CEO to approve their join request or proxy their messages.
   - Agents collaborate peer-to-peer in channels and issue threads under explicit turn/budget circuit breakers rather than routing requests up and down an org chart.
5. **Executive-independent execution & dead-manager bypass:**
   - Authorised work executes directly between assignee and verifier.
   - **Reliability improvement over stock Paperclip:** If an agent *does* report to an agent team lead (`reportsTo != null`), and that lead is `paused`, `terminated`, unreachable, or quota-exhausted, escalations and blockers must **auto-bypass** immediately to `projectOwnerUserId → defaultDecisionOwnerUserId → Board queue` rather than waiting on a dead manager.

---

## 4. Configuration/Extension vs Core Change: Exact Verdict

**Can we achieve this purely through configuration and Paperclip plugins?**
- **80% yes at runtime, 20% no.** Paperclip’s plugin SDK (`packages/plugins/sdk`) cannot override core Express authorization guards (`access.ts`, `companies.ts`) or replace the global React `OnboardingWizard` / `useAgentlessOnboardingAutoOpen` hook.

However, it does **not** require rewriting Paperclip’s organisational data model. Because `companies` and `agents` in Postgres are already CEO-free and `PAP-749` already landed human decision/budget ownership columns, it requires **four surgical changes (~180–250 lines total)** in our STAPLE downstream distribution:

1. **Topology-first workspace onboarding (`OnboardingWizard.tsx` + `useAgentlessOnboardingAutoOpen.ts`):**
   - Make Step 1 create the workspace with human ownership defaults set to the creator, followed by an explicit 3-way choice:
     1. **Start human-led** *(finish immediately, 0 agents required)*
     2. **Connect existing external agent** *(MCP / Webhook / persistent harness)*
     3. **Commission managed agent** *(any role — Project Lead, Engineer, or Executive — not hardcoded `"ceo"`)*
   - Persist `onboardingCompletedAt` (or `leadershipMode`) on `companies` so `useAgentlessOnboardingAutoOpen` never nags a human-led workspace on new browsers.
2. **Remove the CEO hard-block on external join requests (`server/src/routes/access.ts:2281, 3167, 4374`):**
   - Allow human Board users (and any agent granted `agents:create`) to generate agent invites and approve external join requests with `reportsTo: requestedManagerId ?? null` instead of throwing `409 Conflict` when no `role === "ceo"` row exists.
3. **Replace hardcoded `role === "ceo"` checks with explicit permission grants (`routes/companies.ts:365`, `authorization.ts:2840`, `agent-permissions.ts:71`):**
   - Replace `actorAgent.role === "ceo"` checks with explicit `agent_permission_grants` (`company:manage`, and project/team-scoped `tasks:assign_scope` + `tasks:manage_active_checkouts`). Any agent *explicitly granted* executive authority keeps it; the magic string `"ceo"` stops carrying hidden powers.
4. **Dead-lead escalation bypass (`server/src/services/attention.ts`):**
   - When resolving escalation targets along `reportsTo`, skip any agent whose status is `paused`, `terminated`, or quota-blocked and fall straight through to `projectOwnerUserId → defaultDecisionOwnerUserId`.

---

## 5. Addition to Technical Qualification Plan

Before writing any distribution patches, we should add a **20-minute Spike B.4 ("Zero-CEO & Upstream Antigravity Connector Qualification")** to the 6-hour hands-on qualification phase:

1. **Zero-CEO lifecycle proof on upstream `HEAD`:** Provision a company via API with `0` CEO agents, set `defaultResponsibleUserId` + `defaultDecisionOwnerUserId` to your user, register two peer `reportsTo: null` agents (one external HTTP/MCP bridge, one local runner), execute an assigned task + blocker escalation end-to-end, and confirm zero regressions across Dashboard, `"Needs You"`, Approvals, and Multi-Root Org Chart.
2. **Reproduce & bound the `access.ts` join-request `409`:** Trigger an external-agent invite/join-request on a zero-CEO company to confirm `access.ts:4376` is the sole external-registration blocker.
3. **Qualify upstream `HEAD`’s new `antigravity-connection-*` service:** Test Paperclip `HEAD`’s brand-new native Google Antigravity connection flow against local `agy 1.5.25` so we know exactly what upstream gives us for **Mode A** (commissioned worker runs) versus what `staple-fabric` handles for **Mode B** (your persistent live Antigravity, Hermes, and OpenBot sessions).

