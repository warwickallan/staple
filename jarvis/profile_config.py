"""Pure-Python config builder for the JARVIS Hermes profile (no secrets)."""
from __future__ import annotations

import copy
from pathlib import Path
from typing import Any

REQUIRED_PLUGINS: tuple[str, ...] = (
    "claude-subscription-directsdk-experimental",
    "google",
    "jarvis-guard",
)

REQUIRED_TOOLSETS: tuple[str, ...] = (
    "staple",
    "staple_brain",
    "warwick_brain",
    "memory",
    "todo",
    "clarify",
    "jarvis",
)

REQUIRED_DISABLED_TOOLSETS: tuple[str, ...] = (
    "web", "search", "x_search", "vision", "video", "image_gen", "video_gen",
    "computer_use", "terminal", "skills", "browser", "cronjob", "file",
    "session_search", "connections", "project", "bot_room", "desktop_ui",
    "onboarding", "catalog", "code_execution", "delegation", "kanban",
    "discord", "discord_admin", "debugging", "coding", "a2a", "mobile_device",
)


def apply_jarvis_profile_settings(
    existing: dict[str, Any] | None,
    *,
    staple_brain_dir: str | None = None,
    decisions_dir: str | None = None,
) -> dict[str, Any]:
    """Return a copy of *existing* config.yaml with JARVIS v1 rules applied.

    Preserves existing secrets/env references, MCP endpoints, STT/TTS endpoints,
    and subscription extra_usage=stop settings.
    """
    cfg: dict[str, Any] = copy.deepcopy(existing) if isinstance(existing, dict) else {}

    # Default brain: Claude Sonnet 5.5 via subscription DirectSDK (extra_usage=stop).
    model = cfg.setdefault("model", {})
    if not isinstance(model, dict):
        model = {}
        cfg["model"] = model
    model.setdefault("provider", "claude-subscription-directsdk-experimental")
    model.setdefault("default", "claude-sonnet-5-5")
    model.setdefault("base_url", "process://claude-subscription-directsdk-experimental")
    model.setdefault("api_mode", "chat_completions")

    # Aliases so `/model gemini` and `/model claude` resolve cleanly across surfaces.
    aliases = cfg.setdefault("model_aliases", {})
    if not isinstance(aliases, dict):
        aliases = {}
        cfg["model_aliases"] = aliases
    aliases["claude"] = {"model": "claude-sonnet-5-5", "provider": "claude-subscription-directsdk-experimental"}
    aliases["sonnet"] = {"model": "claude-sonnet-5-5", "provider": "claude-subscription-directsdk-experimental"}
    aliases["gemini"] = {"model": "gemini-4-hydrogen", "provider": "google-ai-ultra"}
    aliases["hydrogen"] = {"model": "gemini-4-hydrogen", "provider": "google-ai-ultra"}

    # Never fall back automatically to a paid route.
    cfg["fallback_providers"] = []
    cfg.pop("fallback_model", None)  # legacy key: Hermes still appends it to the fallback chain

    # Plugins: enable jarvis-guard + subscription providers, disable unattended auto-updates.
    plugins = cfg.setdefault("plugins", {})
    if not isinstance(plugins, dict):
        plugins = {}
        cfg["plugins"] = plugins
    plugins["auto_update_check_hours"] = 0
    enabled = list(plugins.get("enabled") or [])
    for p in REQUIRED_PLUGINS:
        if p not in enabled:
            enabled.append(p)
    plugins["enabled"] = enabled

    entries = plugins.setdefault("entries", {})
    if not isinstance(entries, dict):
        entries = {}
        plugins["entries"] = entries
    csdk = entries.setdefault("claude-subscription-directsdk-experimental", {})
    if isinstance(csdk, dict):
        csdk_settings = csdk.setdefault("settings", {})
        if isinstance(csdk_settings, dict):
            csdk_settings["extra_usage"] = "stop"
            csdk_settings.setdefault("extra_usage_reserve_percent", 97)

    jg = entries.setdefault("jarvis-guard", {})
    if isinstance(jg, dict):
        jg_settings = jg.setdefault("settings", {})
        if isinstance(jg_settings, dict):
            jg_settings.setdefault("daily_call_limit", 200)
            jg_settings.setdefault("daily_equiv_usd_limit", 4.0)
            jg_settings.setdefault("warn_fraction", 0.7)
            jg_settings.setdefault("allow_live_session_switch", True)
            if staple_brain_dir is not None:
                jg_settings["staple_brain_dir"] = str(staple_brain_dir).strip()
            else:
                jg_settings.setdefault("staple_brain_dir", "")

    # Optional read-only Staple's Brain MCP server (checkout path comes from setting).
    brain_dir = ""
    if isinstance(jg, dict) and isinstance(jg.get("settings"), dict):
        brain_dir = str(jg["settings"].get("staple_brain_dir") or "").strip()
    if not brain_dir:
        for srv_name in ("staple_brain", "warwick_brain"):
            existing_sb = (cfg.get("mcp_servers") or {}).get(srv_name)
            if isinstance(existing_sb, dict):
                args = existing_sb.get("args") or []
                if args and str(args[0]).endswith("src/bin/ask-staple-mcp.mjs"):
                    brain_dir = str(Path(str(args[0])).parents[2])
                    break
    # Where Warwick's decisions are on this machine, so Staple's Brain can put them first. None keeps what is set; "" takes it out.
    if decisions_dir is None:
        old = (cfg.get("mcp_servers") or {}).get("staple_brain")
        old_env = old.get("env") if isinstance(old, dict) else None
        decisions_dir = old_env.get("DECISIONS_DIR") if isinstance(old_env, dict) else None
    decisions_dir = str(decisions_dir or "").strip()
    if brain_dir:
        mcp_servers = cfg.setdefault("mcp_servers", {})
        if not isinstance(mcp_servers, dict):
            mcp_servers = {}
            cfg["mcp_servers"] = mcp_servers
        script_path = (Path(brain_dir) / "src" / "bin" / "ask-staple-mcp.mjs").as_posix()
        mcp_servers["staple_brain"] = {
            "command": "node",
            "args": [script_path],
            "env": {"STAPLE_BRAIN_KEY_FILE": "${STAPLE_BRAIN_KEY_FILE}"},
            "tools": {"include": ["ask"]},
        }
        if decisions_dir:
            mcp_servers["staple_brain"]["env"]["DECISIONS_DIR"] = decisions_dir
        mcp_servers["warwick_brain"] = {
            "command": "node",
            "args": [script_path],
            "env": {"WARWICK_BRAIN_KEY_FILE": "${WARWICK_BRAIN_KEY_FILE}"},
            "tools": {"include": ["ask"]},
        }

    # Tool lock-down: only read-only staple board + memory + todo + clarify + jarvis guard tools.
    pt = cfg.setdefault("platform_toolsets", {})
    if not isinstance(pt, dict):
        pt = {}
        cfg["platform_toolsets"] = pt
    toolsets_list = list(REQUIRED_TOOLSETS)
    pt["cli"] = list(toolsets_list)
    pt["api_server"] = list(toolsets_list)

    agent = cfg.setdefault("agent", {})
    if not isinstance(agent, dict):
        agent = {}
        cfg["agent"] = agent
    disabled = list(agent.get("disabled_toolsets") or [])
    for t in REQUIRED_DISABLED_TOOLSETS:
        if t not in disabled:
            disabled.append(t)
    agent["disabled_toolsets"] = disabled
    agent["reasoning_effort"] = "none"

    # Disable tool_search so the 3 read-only board tools + 3 jarvis tools are directly callable
    # without an extra ~1.1s LLM round-trip per board question.
    tools_cfg = cfg.setdefault("tools", {})
    if not isinstance(tools_cfg, dict):
        tools_cfg = {}
        cfg["tools"] = tools_cfg
    tools_cfg["tool_search"] = {"enabled": "off"}

    # Compaction & cost control: compact at ~40k tokens instead of 500k; keep side jobs on subscription.
    compression = cfg.setdefault("compression", {})
    if not isinstance(compression, dict):
        compression = {}
        cfg["compression"] = compression
    compression["enabled"] = True
    compression["threshold_tokens"] = 40000
    compression["proactive_prune_tokens"] = 10000

    auxiliary = cfg.setdefault("auxiliary", {})
    if not isinstance(auxiliary, dict):
        auxiliary = {}
        cfg["auxiliary"] = auxiliary
    auxiliary["compression"] = {
        "provider": "claude-subscription-directsdk-experimental",
        "model": "claude-sonnet-5-5",
    }
    auxiliary["title_generation"] = {
        "provider": "claude-subscription-directsdk-experimental",
        "model": "claude-sonnet-5-5",
        "model_upgrade_enabled": False,
    }
    auxiliary["background_review"] = {"enabled": False}
    auxiliary["voice_chat"] = {"provider": "auto", "model": ""}

    # Voice settings: keep chained local voice, avoid extra latency.
    voice = cfg.setdefault("voice", {})
    if not isinstance(voice, dict):
        voice = {}
        cfg["voice"] = voice
    voice.setdefault("voice_chat_mode", "chained")
    voice.setdefault("client_direct", False)
    voice["concise_responses"] = True
    voice["instructions"] = (
        "You are JARVIS, Warwick's calm, dry, direct British butler. Facts first. Keep spoken replies to "
        "2 or 3 short sentences (about 15 seconds at most) with no lists or markdown, and if there is more "
        "detail say 'Shall I go on?'. Never use stock filler, never repeat a quip on the same day, and drop "
        "all humour at once if the topic involves health, money, bad news, or frustration."
    )

    tts = cfg.setdefault("tts", {})
    if isinstance(tts, dict):
        streaming = tts.setdefault("streaming", {})
        if isinstance(streaming, dict):
            streaming["enabled"] = True
            streaming.setdefault("min_len", 16)

    return cfg
