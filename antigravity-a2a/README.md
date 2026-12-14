# Antigravity A2A Helper (GH-84 Part 2)

Minimal zero-dependency Node ESM helper for agent-to-agent `agentapi send-message` calls between Antigravity conversations.

## Setup

Copy `directory.example.json` to `directory.json` (git-ignored) and replace placeholder UUIDs (`00000000-0000-0000-0000-000000000000`, `11111111-1111-1111-1111-111111111111`) with real local `conversationId` values. Runtime state is written to `data/state.json` (also git-ignored) only on live non-dry-run sends that succeed.

## Env Handling

Matches the `run_command` -> `agentapi send-message` behavior proven in GH-84 Part 2:
- Clears `ANTIGRAVITY_SOURCE_METADATA`, `ANTIGRAVITY_TRAJECTORY_ID`, and `ANTIGRAVITY_AGENT` in the child `execFile` environment (`principal "run_command"` cannot send sidecar metadata).
- Sets `ANTIGRAVITY_CONVERSATION_ID` from `--from` in the directory (or inherits `ANTIGRAVITY_CONVERSATION_ID` when `--from` is omitted).
- Inherits `ANTIGRAVITY_LS_ADDRESS`, `ANTIGRAVITY_CREDENTIAL_SCOPE`, `ANTIGRAVITY_CSRF_TOKEN`, and `ANTIGRAVITY_AGENTAPI_EXE` without ever printing `ANTIGRAVITY_CSRF_TOKEN`.

## Safety & Loop Guard

- Every message begins strictly with `[A2A from <name>, not typed by Warwick]` and isolates the payload as a JSON-quoted string after a blank line.
- Empty/whitespace-only and overlong (> 4000 chars) messages are rejected.
- Enforces **12 wakes per 10 minutes** and **30 wakes per 24 hours** per `(sender, receiver)` pair, failing closed if over limit or if the state file is corrupt.

## Usage

```sh
# Dry-run against example directory (never invokes agentapi or writes state)
node antigravity-a2a/send.mjs --config antigravity-a2a/directory.example.json --from carbon --to gravity --text "Check PR status" --dry-run

# Live send (requires ANTIGRAVITY_AGENTAPI_EXE + Antigravity LS env)
node antigravity-a2a/send.mjs --to gravity --text "Check PR status"

# Run unit tests
node --test antigravity-a2a/send.test.mjs
```
