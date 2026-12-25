# JARVIS v1 (`GH #321` / `STA-143`)

Code, setup, usage reporting, and verification harness for the Beast `jarvis` Hermes profile.
Machine-specific settings, tokens, and `.env` stay on the Beast (never committed here).

## Contents
- `persona.md` — JARVIS character & read-and-talk-only instructions (`SOUL.md` template).
- `plugins/jarvis-guard/` — Hermes plugin enforcing:
  - Approved subscription brains only (`claude-sonnet-5-5`, `gemini-4-hydrogen`), spoken/slash switching on the same thread, brain name prefixing, and deterministic refusal of unknown brains.
  - Strict read-and-talk-only tool allowlist (`mcp__staple__list_cards`, `read_card`, `waiting_approvals`, `memory`, `todo_list`, `clarify`, `jarvis_*`).
  - Daily usage tracking, cap enforcement, and hard refusal of any paid/non-subscription fallback route.
- `profile_config.py` & `setup.py` — idempotent configurator that installs `jarvis-guard` and safe defaults (`model_aliases`, `compression.threshold_tokens: 40000`, `tools.tool_search.enabled: "off"`, `plugins.auto_update_check_hours: 0`, `fallback_providers: []`) without overwriting secrets or endpoints.
- `usage_report.py` — daily usage and hypothetical pay-per-use equivalent report from `state.db` + `usage.jsonl`.
- `voice_client.py` & `verify.py` — spoken-audio pipeline (`faster-whisper` -> `jarvis` -> `jarvis-voice` streaming PCM + barge-in) and 5-point verification suite.

## Setup & Verification on the Beast
```bash
python3 jarvis/setup.py --hermes-home ~/.hermes/profiles/jarvis --write-soul
HERMES_HOME=~/.hermes/profiles/jarvis python3 jarvis/verify.py --points 1,2,3,4,5
HERMES_HOME=~/.hermes/profiles/jarvis python3 jarvis/usage_report.py
```

Restart `hermes-gateway` after installing `jarvis-guard` so the live Webapp/gateway process loads the plugin.
