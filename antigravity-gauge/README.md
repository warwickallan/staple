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
  - Reset at `250,000` (`resetAt`, banking first if dirty)
  - Cold-compact / reset at `150,000` (`coldCompactAt`) after `10 minutes` idle (`coldIdleMs`), banking first if dirty
  - **No keep-alive pings, ever** (`pings: false` enforced as an invariant)
  - **`isDirty` default:** `isDirty` defaults to `true` until a bank is recorded for the current conversation turn, so cold-run or unbanked evaluations above a reset threshold recommend banking before resetting.
- **Fresh conversation per job:** the only enabled reset path in Part 1 is a seeded `new-conversation` (`--model=gemini-4-neon-high`) from a short brief + banked state. `--reset-method compact` is unproven and explicitly disabled in Part 1.
- **Wake safety:** never wakes when `midTurn` is true, while settling (`< 60s` since last transcript line), when `PAUSED` exists, or when bridge wake caps (`4` in `10m`, `30` in `24h`) are reached.
- **Shared conversations:** when the target `conversationId` changes, the gauge only **proposes** edits to every configured waker file (such as `state-STA.json` and `carbon-buzz/config.json`). Mack applies them; the gauge never edits them.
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
