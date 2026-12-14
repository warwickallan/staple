# Antigravity Context Gauge (GH-84 Part 1)

Read-only context meter, policy evaluator, and bank-and-alert notifier for Antigravity conversations (`transcript_full.jsonl`).
Zero new npm dependencies, runs no model, never pings, has **no reset path**, and never modifies live waker config or state files.

## Scope & target
- **Configurable conversations (`conversations.example.json`):** includes placeholder entries for Carbon (`00000000-0000-0000-0000-000000000000`) and Gravity (`11111111-1111-1111-1111-111111111111`) with identical threshold and alert settings. Paths support `~/` expansion via `os.homedir()` and default transcripts to `ANTIGRAVITY_HOME` / `os.homedir()` (`C:\Users\<user>\.gemini\antigravity\brain\<conversationId>\.system_generated\logs\transcript_full.jsonl`).
- **CLI selection:** supports `--conversation <id>` (and `--antigravity-root <dir>`) as well as `conversations` array or map config.

## Why there is no reset path (throwaway `--as-user "/compact"` proof)
- We ran two throwaway tests on disposable Antigravity conversations:
  1. `language_server.exe agentapi send-message <id> "/compact"` arrived wrapped inside a `<SYSTEM_MESSAGE>` (`source: "SYSTEM", type: "SYSTEM_MESSAGE"`) as plain text, with no compaction.
  2. With `ANTIGRAVITY_SOURCE_METADATA='{"sidecar":{"sidecarId":"gh84-throwaway-test"}}'`, `language_server.exe agentapi send-message --as-user <id> "/compact"` exited `0` and delivered `/compact` as `USER_INPUT` (`source: "USER_EXPLICIT"`, `<USER_REQUEST>\n/compact\n</USER_REQUEST>`). **However, compaction still did not run:** `HAS_CONTEXT_SUMMARY=False`, the model replied `"Since I cannot execute the slash command directly on your behalf, please type /compact in your chat input to run it!"`, and `input_tokens + cache_read_tokens` increased from `20,796` -> `20,861` -> `20,968` (`/compact` is handled client-side in the UI, not by `LanguageServerService`).
- Per Warwick's decision, the gauge has **no reset path at all** — at `250k`, it only **banks and alerts** (`bank_and_alert`) so a human or operator can run `/compact` manually in the UI.

## Design rules
- **Read-only transcript tailing (`transcript.mjs`):** reads only `type`, `status`, `created_at`, `model`, `input_tokens`, `cache_read_tokens`, and `output_tokens` from `transcript_full.jsonl`. Never retains or prints `content` or keys/secrets.
- **Context metric:** `context = input_tokens + cache_read_tokens`, `cacheHitRate = cache_read_tokens / context`.
- **Policy thresholds (`policy.mjs`):**
  - `200,000` (`bankAt`): `action: 'bank'` (bank only; no Buzz DM, no JSONL alert)
  - `230,000` (`rebankAt`): `action: 'bank'` (re-bank only; no Buzz DM, no JSONL alert)
  - `250,000` (`alertAt`): `action: 'bank_and_alert'` (bank + Buzz DM alert + `alerts.jsonl` alert; no reset)
  - `150,000` (`coldBankAt`) after `10 minutes` idle (`coldIdleMs`): `action: 'bank'` (cold-idle bank only; no pings, no auto-compact, no Buzz DM)
  - **No keep-alive pings, ever** (`pings: false` enforced as an invariant)
  - **`isDirty` default:** `isDirty` defaults to `true` until a bank is recorded for the current conversation turn.
- **Safety & board-queue gate (`evaluateWakeSafety`):** holds BOTH banking and alerting when `midTurn`, `< 60s` settle, `PAUSED` sentinel, bridge wake caps (`4` in `10m`, `30` in `24h`), or when a configured board API reports open assigned cards (`board_queue_not_empty`) or is unreachable/unknown (`board_queue_unknown`, fail-closed). When no `board` config is present (`boardConfigured: false`), offline standalone runs are not blocked. Also checks `bank.md` read-back (`checkBankReadBack`) as status metadata.
- **Buzz DM + JSONL alerts (`buzz.mjs`, `250k` ONLY):** The DM sender itself now lives in `../lib/buzz-dm.mjs` (shared with `scripts/stall-watch.mjs --notify-buzz`); `buzz.mjs` re-exports it.
  - Only `250k` (`threshold_250k`) fires a signed NIP-17 / NIP-59 `kind: 1059` **Buzz DM** (`wrapDmNow` from `buzzDir/lib.mjs`, waiting for relay `['OK', eventId, true]`) and appends to `alerts.jsonl`.
  - Gated behind explicit `--notify-buzz` and `--write-status` flags. **`--dry-run` never sends Buzz DMs and never writes JSONL or status files.**
  - `lastLoggedAlertThreshold` (JSONL deduplication) and `lastNotifiedThreshold` (Buzz DM delivery) are tracked separately in `<id>.gauge-state.json`: `alerts.jsonl` receives at most one line per `250k` crossing across repeated `--write-status` runs, while `lastNotifiedThreshold` is updated **only** when a live Buzz alert DM succeeds (`ok: true`). Both reset to `null` when context drops below `250k` or `conversationId` changes.

## Usage

```sh
# Read-only dry-run (never sends Buzz DMs or writes files)
node antigravity-gauge/gauge.mjs --dry-run --config path/to/conversations.json

# Point at any local conversation ID via os.homedir() / ANTIGRAVITY_HOME
node antigravity-gauge/gauge.mjs --dry-run --conversation 00000000-0000-0000-0000-000000000000 --json

# Live write + Buzz DM alert (when configured)
node antigravity-gauge/gauge.mjs --config path/to/conversations.json --write-status --notify-buzz

# Run unit tests
node --test antigravity-gauge/gauge.test.mjs
```

## Proposed `sidecar.json` (Part 2 — for Mack)

Not registered or wired in Part 1. When live alerting is enabled, register a read-only sidecar (no model) such as:

```json
{
  "command": "node",
  "args": ["C:\\path\\to\\staple\\antigravity-gauge\\gauge.mjs", "--config", "C:\\path\\to\\staple\\antigravity-gauge\\conversations.json", "--write-status", "--notify-buzz"],
  "restart_policy": "always",
  "display_name": "Antigravity Context Gauge",
  "description": "Read-only context meter for Antigravity conversations; banks and sends Buzz DM + JSONL alerts at thresholds.",
  "has_web_ui": false,
  "agent_permissions": {
    "allows_user_interactions": false,
    "access_grants": []
  }
}
```
