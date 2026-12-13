# Antigravity Context Gauge (GH-84 Part 1)

Read-only context meter and policy evaluator for Antigravity conversations (`transcript_full.jsonl`).
Zero npm dependencies, runs no model, never pings, and never modifies live config or state files.

## Scope & target
- **Default target:** Carbon's Staple conversation (`da175b7c-0d96-41de-97e7-f764c1cbd121`) in `conversations.example.json`.
- **Configurable per conversation:** supports `--conversation <id>` on the CLI and a `conversations` array or map in config so the gauge can be pointed at other conversations later.

## Design rules
- **Read-only transcript tailing:** reads only `type`, `status`, `created_at`, `model`, `input_tokens`, `cache_read_tokens`, and `output_tokens` from `transcript_full.jsonl`. Never retains or prints `content` or keys/secrets.
- **Context metric:** `context = input_tokens + cache_read_tokens`, `cacheHitRate = cache_read_tokens / context`.
- **Policy thresholds (`policy.mjs`):**
  - Bank at `200,000` (`bankAt`)
  - Bank again at `230,000` (`rebankAt`)
  - Reset / compact at `250,000` (`resetAt`, banking first if dirty)
  - Cold-compact / reset at `150,000` (`coldCompactAt`) after `10 minutes` idle (`coldIdleMs`), banking first if dirty
  - **No keep-alive pings, ever** (`pings: false` enforced as an invariant)
- **Fresh conversation per job:** main reset path is a seeded `new-conversation` (`--model=gemini-4-neon-high`) from a short brief + banked state. `/compact` via `send-message` is not used by default.
- **Wake safety:** never wakes when `midTurn` is true, while settling (`< 60s` since last transcript line), when `PAUSED` exists, or when bridge wake caps (`4` in `10m`, `30` in `24h`) are reached.
- **Shared conversations:** when Carbon's `conversationId` changes, the gauge only **proposes** edits to `C:\ClaudeStuff\ClaudeHP\logs\gravity\state-STA.json` and `C:\Staple\carbon-buzz\config.json` (and any other configured wakers). Mack applies them; the gauge never edits them.
- **Outputs:** per-conversation status JSON (`--write-status`) and Buzz threshold-crossing edge events (`detectThresholdCrossing`).

## Usage

```sh
# Read-only dry-run against Carbon's default conversation (da175b7c)
node antigravity-gauge/gauge.mjs --dry-run

# Point at a specific conversation ID or alias, JSON output
node antigravity-gauge/gauge.mjs --dry-run --conversation da175b7c --json

# Run unit tests
node --test antigravity-gauge/gauge.test.mjs
```

## Proposed `sidecar.json` and `conversationId` wiring (Part 2 — for Mack)

Not registered or wired in Part 1. When Part 2 (live banking/reset execution) is enabled, register a single read-only sidecar (no model) such as:

```json
{
  "command": "node",
  "args": ["C:\\Staple\\antigravity-gauge\\gauge.mjs", "--config", "C:\\Staple\\antigravity-gauge\\conversations.json"],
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
- **Carbon (`da175b7c-0d96-41de-97e7-f764c1cbd121`):**
  1. `C:\ClaudeStuff\ClaudeHP\logs\gravity\state-STA.json` (`"conversationId"`)
  2. `C:\Staple\carbon-buzz\config.json` (`"conversationId"`)
