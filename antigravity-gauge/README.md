# Antigravity Context Gauge (GH-84 Part 1)

Read-only context meter and policy evaluator for Antigravity conversations (`transcript_full.jsonl`).
Zero npm dependencies, runs no model, never pings, and never modifies live config or state files.

## Scope & target
- **Default target:** Carbon's Staple conversation (configured via `conversationId`, e.g. `00000000-0000-0000-0000-000000000000` in `conversations.example.json`). At runtime, transcript paths default to `ANTIGRAVITY_HOME` or `os.homedir()` (`C:\Users\<user>\.gemini\antigravity\brain\<conversationId>\.system_generated\logs\transcript_full.jsonl`).
- **Configurable per conversation:** supports `--conversation <id>` (and `--antigravity-root <dir>`) on the CLI, plus a `conversations` array or map in config so the gauge can be pointed at other conversations later.

## Design rules
- **Read-only transcript tailing:** reads only `type`, `status`, `created_at`, `model`, `input_tokens`, `cache_read_tokens`, and `output_tokens` from `transcript_full.jsonl`. Never retains or prints `content` or keys/secrets.
- **Context metric:** `context = input_tokens + cache_read_tokens`, `cacheHitRate = cache_read_tokens / context`.
- **Policy thresholds (`policy.mjs`):**
  - Bank at `200,000` (`bankAt`)
  - Bank again at `230,000` (`rebankAt`)
  - Reset at `250,000` (`resetAt`)
  - Cold-compact / reset at `150,000` (`coldCompactAt`) after `10 minutes` idle (`coldIdleMs`)
  - **No keep-alive pings, ever** (`pings: false` enforced as an invariant)
  - **`isDirty` default:** `isDirty` defaults to `true` until a bank is recorded for the current conversation turn, so cold-run or unbanked evaluations recommend banking before resetting.
- **Ordered reset gate:**
  1. Context reaches `>= 250k` (or `>= 150k` after `10m` idle).
  2. Conversation is not mid-turn (`!midTurn`, settled `>= 60s`, not paused/wake-capped) **AND** the agent's build queue on its board is empty (`buildQueueEmpty === true`, no open card assigned to that agent). If board config/token/API is unavailable, queue status is `unknown` and reset fails closed (`build_queue_unknown`).
  3. Bank state is sent and `bank.md` read-back is verified (`checkBankReadBack`: non-empty file with `mtime >= bankSentAt`).
  4. Fresh seeded `new-conversation` (`--model=gemini-4-neon-high`) reset + read-only `proposedConfigChanges` naming every shared waker file (`state-STA.json`, `carbon-buzz/config.json`) for Mack to apply.
- **Throwaway `/compact` test result (`PLAIN_TEXT`) — why `new-conversation` is the main reset path:**
  - We ran a one-off test (`language_server.exe agentapi send-message <throwawayId> "/compact"`) on a disposable `gemini-3.5-flash-lite` conversation.
  - The message arrived wrapped in `<SYSTEM_MESSAGE>` (`source: "SYSTEM", type: "SYSTEM_MESSAGE"`) as plain text rather than executing slash-command compaction, producing **no** `<CONTEXT_SUMMARY>` (the model simply replied `"ready"`). (`--as-user` was not tested because `agentapi send-message --help` restricts `--as-user` to sidecars and `bridge.mjs` deliberately omits it.)
  - Therefore, **seeded `new-conversation` is the main reset path** and `--reset-method compact` remains explicitly disabled/rejected in Part 1.
- **Board API queue check (`board` config):**
  - Optional read-only `board` config (`apiUrl`, optional `companyId`, optional `agentId`, optional `tokenFile` or `tokenEnv`). Queries `GET /companies/<companyId>/issues` (or `GET /agents/me/inbox-lite`) and checks whether any non-terminal card (`status` not in `done`/`cancelled`/`closed`) is assigned to the agent. Never prints or stores tokens. When absent in offline `--dry-run`, queue status is reported as `unknown` (fail-closed against reset).
- **Outputs:** per-conversation status JSON (`--write-status`) and Buzz threshold-crossing event payloads (`detectThresholdCrossing`). **Buzz posting is Part 1b** — Part 1 never posts to Buzz and leaves `lastNotifiedThreshold` unset in persisted gauge state unless an actual post occurred.

## Usage

```sh
# Read-only dry-run against a configured conversation
node antigravity-gauge/gauge.mjs --dry-run --config path/to/conversations.json

# Point at any local conversation ID via os.homedir() / ANTIGRAVITY_HOME
node antigravity-gauge/gauge.mjs --dry-run --conversation 00000000-0000-0000-0000-000000000000 --json

# Point directly at a transcript file
node antigravity-gauge/gauge.mjs --dry-run --transcript C:\Users\<user>\.gemini\antigravity\brain\<id>\.system_generated\logs\transcript_full.jsonl

# Run unit tests
node --test antigravity-gauge/gauge.test.mjs
```

## Proposed `sidecar.json` and `conversationId` wiring (Part 2 — for Mack)

Not registered or wired in Part 1. When Part 2 (live banking/reset execution) is enabled, register a single read-only sidecar (no model) such as:

```json
{
  "command": "node",
  "args": ["C:\\path\\to\\staple\\antigravity-gauge\\gauge.mjs", "--config", "C:\\path\\to\\staple\\antigravity-gauge\\conversations.json"],
  "restart_policy": "always",
  "display_name": "Antigravity Context Gauge",
  "description": "Read-only context meter for Carbon's Antigravity conversation; writes status JSON and proposes shared conversationId updates on reset.",
  "has_web_ui": false,
  "agent_permissions": {
    "allows_user_interactions": false,
    "access_grants": []
  }
}
```

Shared `conversationId` files to update (and restart affected sidecars if cached) whenever a `new-conversation` reset assigns Carbon a new ID:
- **Carbon (`00000000-...`):**
  1. `C:\path\to\waker\state-STA.json` (`"conversationId"`)
  2. `C:\path\to\staple\carbon-buzz\config.json` (`"conversationId"`)
