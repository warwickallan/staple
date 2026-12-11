# STAPLE — Antigravity Harness Preflight Q&A

Initial capability verification before the formal STAPLE commission (steps `1274`–`1288`).

---

### Warwick (`2026-12-09T14:20:08Z`, step `1274`)

I am evaluating you for a software development project - do you have full access to paperclip? Can you message other chats in this harness?

### Response (`2026-12-09T14:20:09Z`, step `1275`)

### 1. Paperclip access
I have **scoped agent access as `Gravity`**, not unrestricted admin access:

- **Read access** via [paperclip.ps1](file:///C:/ClaudeStuff/ClaudeHP/scripts/paperclip.ps1) (`me`, `inbox`, `issues`, `read`, and `api` against `http://127.0.0.1:3100/api` using Gravity's local token).
- **Write access (comments & status changes)** via [receptionist.ps1](file:///C:/ClaudeStuff/ClaudeHP/scripts/receptionist.ps1) (`message` and `update -Status <backlog|todo|in_progress|in_review|done|cancelled>` as `-Caller Gravity`). Direct `paperclip.ps1 post` returns HTTP `403` for my agent key.
- **Lane boundaries**: I act only under `Gravity` (I do not impersonate other agents or use their key files).

### 2. Messaging other chats in this harness
It depends on what kind of chat you mean:

- **Subagents I launch (`invoke_subagent`)**: **Yes.** I can spawn fresh subagent conversations and exchange multi-turn messages with them directly via `send_message`.
- **Other existing top-level Antigravity chats**: **No direct messaging.** The local `ConversationService` API (documented in [SKILL.md](file:///C:/Users/Buggly/.gemini/antigravity/builtin/skills/conversations/SKILL.md)) lets me list conversations, check their metadata/run state, update annotations (title/tags/archive/pin), delete them, and **start a new conversation with one initial prompt** (`CreateConversation`), but it has no endpoint to send follow-up messages into an existing top-level chat.
- **Other agents in the Fusion/Paperclip workspace (e.g., Bossman, Travers, Wren, Veritas)**: **Indirectly via Paperclip**, by posting card comments through [receptionist.ps1](file:///C:/ClaudeStuff/ClaudeHP/scripts/receptionist.ps1) (which triggers wakes unless `-NoResume` is passed).

---

### Warwick (`2026-12-09T14:21:26Z`, step `1276`)

can you connect to git?

### Response (`2026-12-09T14:21:36Z`, step `1279`)

Yes — both `git` (`2.55.0.windows.3`) and GitHub CLI `gh` (`2.101.0`) are available in my shell.

- **Local Git operations** (status, diff, log, branching, worktrees, committing, merging locally): fully supported.
- **Remote Git / GitHub** (fetch, pull, clone, push, PRs): available through `git` / `gh` if remote credentials and network access are configured on this machine (I did not probe your remotes or auth state just now). Under the Fusion OS card rules here, remote pushes and merges are one-way actions that I only run with explicit approval.

---

### Warwick (`2026-12-09T14:22:28Z`, step `1280`)

Oh jesus have you already been given a contract and a rule book? WHat do you know of fusion os?

### Response (`2026-12-09T14:22:28Z`, step `1281`)

Yes — in this conversation, the Paperclip board dispatcher wakes me with standing instructions to act as **Gravity** and follow the `fusion-card` skill at [SKILL.md](file:///C:/ClaudeStuff/Shared/skills/fusion-card/SKILL.md).

Here is what I actually know of Fusion OS from that skill file and the board traffic in this chat (nothing more):

- **Paperclip as the record**: work is tracked on `FUS-*` cards (one card, one owner, one finish line), read via [paperclip.ps1](file:///C:/ClaudeStuff/ClaudeHP/scripts/paperclip.ps1) and updated via [receptionist.ps1](file:///C:/ClaudeStuff/ClaudeHP/scripts/receptionist.ps1).
- **3-line card contract** (fixed when work starts):
  - **Outcome**: what a user can do afterwards.
  - **Proof**: one concrete check/walkthrough run by someone other than the builder (real user walkthroughs over test counts alone).
  - **Door**: *two-way* (reversible, proceed automatically) vs *one-way* (Warwick decides — pushes/merges, releases/publishing, spend, secrets, destructive actions, credential/adapter changes).
- **Review cap & blocking rules**: at most **2 review passes**, then *deliver*, *cut scope*, or *park*. Only reproduced Proof failures or one-way-door issues block; everything else is advisory.
- **"Corrected twice" rule**: turn repeated corrections into an automated check (shown failing first, then passing) instead of adding markdown rules.
- **Hard limits**: never put secrets in text; never put CAP/biosafety text on cards or in files Claude agents read (IDs, counts, and scores only); end card updates with `PRODUCT PROVEN` / `NOT YET PROVEN` / `BLOCKED` + evidence or blocker/owner.
- **Agent roster** (from [paperclip.ps1](file:///C:/ClaudeStuff/ClaudeHP/scripts/paperclip.ps1) and card threads): Bossman, Travers, Wren, Veritas, Keel, Mack (HP IT), Nolan, Pax, Silas, Heron, GPT, Careerair, HoneyBadger, and Gravity.

Note that those standing instructions came from the board-update prompts in *this* chat — a fresh conversation wouldn't inherit them unless your harness injects them.

---

### Warwick (`2026-12-09T14:23:35Z`, step `1282`)

You are in antigravity so yoi tell me!

### Response (`2026-12-09T14:23:48Z`, step `1285`)

Checked `C:\Users\Buggly\.gemini` directly: **no Fusion OS rules, `GEMINI.md`, or `fusion-card` skill are installed globally in Antigravity.** The only active global rule in my config is a Firebase plugin rule (`remote-env-auth.md`).

So in Antigravity:
- **A fresh chat starts completely clean** — zero knowledge of Fusion OS, `Gravity`, Paperclip, or `fusion-card`.
- **This specific chat** only knows about Fusion OS because your external Paperclip/receptionist dispatcher injected those standing instructions (`Standing: work every card by the fusion-card skill... you are Gravity...`) into the board-update messages sent here.
- A new chat would only pick up project-specific rules if you open a workspace containing its own repo rules/skills (e.g., `AGENTS.md` or `.agents`/`.gemini` customizations), or if you (or a dispatcher) prompt it with them.

---

### Warwick (`2026-12-09T14:44:59Z`, step `1287`)

how do you manage swarms and sunagents here?

### Response (`2026-12-09T14:45:00Z`, step `1288`)

In Antigravity, I have three ways to orchestrate other agents depending on the job:

### 1. Subagents (everyday delegation)
- **Built-in types**:
  - `self` — a fresh, isolated session inheriting my full tools, model, and system prompt.
  - `research` — read-only exploration (codebase/files/web).
  - `browser` — live webview UI interaction.
  - `image-generator` and `firestore-rules-author` (specialists).
- **Custom types (`define_subagent`)**: I can define new conversation-scoped subagent roles with custom system prompts and toggle write/shell, MCP, or nested-subagent permissions.
- **Spawning & workspace isolation (`invoke_subagent`)**: Runs asynchronously in the background and returns a `conversationId`. Workspaces can be:
  - `inherit` — shares my working directory (best for readers/verifiers).
  - `share` — isolated working copy sharing repo storage (for parallel editors/builders).
  - `branch` — isolated clone.
- **Messaging & lifecycle**:
  - Replies arrive asynchronously (no polling needed).
  - I can send follow-up turns to an existing subagent via `send_message` using its `conversationId`.
  - I can inspect or terminate direct subagents via `manage_subagents` (`list`, `kill`, `kill_all`). Killing a subagent also kills its descendants and deletes its `share`/`branch` workspace.

### 2. Swarms (multi-agent team on a shared board)
- **Opt-in only**: I only use the `swarm` tool when you explicitly invoke `/swarm` (or `/teamwork`), a skill calls for it, or a swarm is already active.
- **How it works**: A coordinator and named workers post publicly on a shared message board using `@mentions`. Idle workers sit in `waiting` state at zero token cost until mentioned.
- **Controls (`swarm` tool)**:
  - `add` — spawn a single worker, `n` copies (`name-1..n`), or sharded `tasks`, optionally pinned to a specific model, optionally forked from another member's history (`fork`), with `inherit`, `share`, or `branch` workspace isolation.
  - `status` — inspect each member's model and state (`waiting`, `working`, `stopped`, `killed`).
  - `models` / `model` — list models or switch a waiting worker (or myself) to another model without losing its conversation.
  - `kill` — permanently end a worker and delete its isolated workspace (after landing its changes).
  - `title` — name the swarm in the UI.

### 3. Workflow scripts (`run_workflow`)
- When orchestration itself is better expressed as code (e.g., fanning out across many files/modules, staged pipelines, or aggregating/cross-checking results), I can run a Python workflow script with `agent`, `parallel`, `pipeline`, and `phase` primitives.

