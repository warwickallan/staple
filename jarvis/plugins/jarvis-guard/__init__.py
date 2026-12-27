"""JARVIS guard plugin: brain switching, unknown-brain refusal, read-only wall, and cost/route guard."""
from __future__ import annotations

import json
import logging
import os
from pathlib import Path
import sys
import time
from typing import Any, Optional

from .brain_control import (
    ALLOWED_BRAINS,
    ALLOWED_PROVIDERS,
    BrainSpec,
    brain_label_for,
    ensure_brain_prefix,
    parse_switch_intent,
    resolve_brain,
    unknown_brain_refusal,
)
from .character import (
    build_character_directive,
    is_serious_context,
    load_character_state,
    parse_dial_command,
    pick_fresh_line,
    set_dial,
)
from .policy import check_tool_allowed
from .usage_guard import (
    append_usage_event,
    check_budget_and_route,
    daily_usage,
    estimate_equiv_usd,
    utc_day_str,
)

logger = logging.getLogger("jarvis-guard")

_LAST_BRAIN_BY_SESSION: dict[str, tuple[str, str]] = {}
_LIVE_AGENTS_BY_SESSION: dict[str, Any] = {}


def bind_live_agent(agent: Any, session_id: str = "") -> None:
    """Register an in-process AIAgent handle for direct/standalone callers."""
    sid = str(session_id or getattr(agent, "session_id", "") or "_default")
    _LIVE_AGENTS_BY_SESSION[sid] = agent
    _LIVE_AGENTS_BY_SESSION["_default"] = agent


def _hermes_home() -> Path:
    try:
        from hermes_constants import get_hermes_home
        return Path(get_hermes_home())
    except Exception:
        return Path(os.environ.get("HERMES_HOME") or Path.home() / ".hermes")


def _usage_log_path() -> Path:
    return _hermes_home() / "plugin-data" / "jarvis-guard" / "usage.jsonl"


def _dials_path() -> Path:
    return _hermes_home() / "plugin-data" / "jarvis-guard" / "dials.json"


def _load_persona_text() -> str:
    local = Path(__file__).with_name("persona.md")
    if local.exists():
        return local.read_text(encoding="utf-8").strip()
    return (
        "You are JARVIS. Calm, dry, direct butler. Facts first. "
        "Start every reply with the active brain name ('Claude:' or 'Gemini:'). "
        "Read and talk only."
    )


def _strip_voice_notes(user_message: Any) -> str:
    if isinstance(user_message, list):
        parts = []
        for item in user_message:
            if isinstance(item, dict) and item.get("type") == "text":
                parts.append(str(item.get("text") or ""))
            elif isinstance(item, str):
                parts.append(item)
        text = "\n".join(parts)
    else:
        text = str(user_message or "")
    # Remove any leading bracketed Hermes voice framing lines before parsing intent.
    lines = [
        ln for ln in text.splitlines()
        if not (ln.strip().startswith("[") and ln.strip().endswith("]") and (
            "Voice:" in ln or "JARVIS runtime:" in ln or "Voice instructions" in ln or "interrupted" in ln.lower()
        ))
    ]
    return "\n".join(lines).strip()


def _live_runtime_agent_and_session(ctx: Any, session_id: str = ""):
    """Best-effort handle to the active (agent, tui_session, cli_ref) when running in-process."""
    cli_ref = getattr(getattr(ctx, "_manager", None), "_cli_ref", None)
    if cli_ref is not None:
        return getattr(cli_ref, "agent", None), None, cli_ref
    tui_srv = sys.modules.get("tui_gateway.server")
    if tui_srv is not None:
        rec_var = getattr(tui_srv, "_current_runtime_session_record", None)
        if rec_var is not None:
            session = rec_var.get()
            if isinstance(session, dict):
                return session.get("agent"), session, None
    if session_id and session_id in _LIVE_AGENTS_BY_SESSION:
        return _LIVE_AGENTS_BY_SESSION[session_id], None, None
    if "_default" in _LIVE_AGENTS_BY_SESSION:
        return _LIVE_AGENTS_BY_SESSION["_default"], None, None
    return None, None, None


def _switch_live_brain(ctx: Any, target: BrainSpec, session_id: str = "") -> tuple[bool, str]:
    """Switch the active session/agent to *target* in-place without losing conversation history."""
    agent, session, cli_ref = _live_runtime_agent_and_session(ctx, session_id)
    if agent is None:
        return False, "No live session handle in this context; use /model to switch."
    try:
        from hermes_cli.config import get_compatible_custom_providers, load_config
        from hermes_cli.model_switch import switch_model
        cfg = load_config() or {}
        res = switch_model(
            raw_input=target.model,
            current_provider=getattr(agent, "provider", "") or "",
            current_model=getattr(agent, "model", "") or "",
            current_base_url=getattr(agent, "base_url", "") or "",
            current_api_key=getattr(agent, "api_key", "") or "",
            explicit_provider=target.provider,
            user_providers=cfg.get("providers"),
            custom_providers=get_compatible_custom_providers(cfg),
        )
        if not res.success:
            return False, res.error_message or "model switch failed"
        agent.switch_model(
            new_model=res.new_model,
            new_provider=res.target_provider,
            api_key=res.api_key or "",
            base_url=res.base_url or "",
            api_mode=res.api_mode or "",
            capabilities=getattr(res, "runtime_capabilities", None),
        )
        if session is not None:
            session["model_override"] = {
                "model": res.new_model,
                "provider": res.target_provider,
                "base_url": res.base_url,
                "api_key": res.api_key,
                "api_mode": res.api_mode,
            }
            tui_srv = sys.modules.get("tui_gateway.server")
            if tui_srv is not None:
                persist_rt = getattr(tui_srv, "_persist_live_session_runtime", None)
                emit_info = getattr(tui_srv, "_emit_session_info", None)
                sessions_map = getattr(tui_srv, "_sessions", None)
                sid = ""
                if isinstance(sessions_map, dict):
                    sid = next((k for k, v in list(sessions_map.items()) if v is session), "")
                if callable(persist_rt):
                    try:
                        persist_rt(session)
                    except Exception:
                        pass
                if callable(emit_info) and sid:
                    try:
                        emit_info(sid, session)
                    except Exception:
                        pass
        return True, f"Switched to {target.label} ({res.new_model})."
    except Exception as exc:
        logger.warning("Live brain switch to %s failed: %s", target.key, exc)
        return False, str(exc)


def _current_provider_and_model(ctx: Any, session_id: str, model_hint: str) -> tuple[str, str]:
    agent, session, _ = _live_runtime_agent_and_session(ctx, session_id)
    if agent is not None:
        prov = str(getattr(agent, "provider", "") or "")
        mod = str(getattr(agent, "model", "") or model_hint or "")
        if prov or mod:
            return prov, mod
    if session and isinstance(session.get("model_override"), dict):
        ov = session["model_override"]
        return str(ov.get("provider") or ""), str(ov.get("model") or model_hint or "")
    if session_id and session_id in _LAST_BRAIN_BY_SESSION:
        return _LAST_BRAIN_BY_SESSION[session_id]
    try:
        from hermes_cli.config import load_config_readonly
        cfg = load_config_readonly() or {}
        m = cfg.get("model") or {}
        if isinstance(m, dict):
            return str(m.get("provider") or ""), str(model_hint or m.get("default") or "")
    except Exception:
        pass
    return "", str(model_hint or "")


def register(ctx) -> None:
    ctx.register_system_prompt_section(
        "jarvis_persona",
        lambda _info: _load_persona_text(),
        position="after_memory",
        max_chars=2500,
    )

    def _limits() -> tuple[int, float, float, bool]:
        calls = int(ctx.get_config("daily_call_limit", 200) or 200)
        usd = float(ctx.get_config("daily_equiv_usd_limit", 4.0) or 4.0)
        warn = float(ctx.get_config("warn_fraction", 0.7) or 0.7)
        live_sw = bool(ctx.get_config("allow_live_session_switch", True))
        return calls, usd, warn, live_sw

    def on_pre_llm_call(
        *,
        session_id: str = "",
        user_message: Any = "",
        model: str = "",
        **_: Any,
    ) -> dict[str, Any] | None:
        provider, active_model = _current_provider_and_model(ctx, session_id, model)
        active_label = brain_label_for(provider, active_model)
        if session_id:
            _LAST_BRAIN_BY_SESSION[session_id] = (provider, active_model)

        daily_calls, daily_usd, warn_frac, allow_live_switch = _limits()
        summary = daily_usage(_usage_log_path())
        allowed, budget_msg = check_budget_and_route(
            provider=provider,
            model=active_model,
            summary=summary,
            daily_call_limit=daily_calls,
            daily_equiv_usd_limit=daily_usd,
            warn_fraction=warn_frac,
        )
        if not allowed:
            return {"action": "block", "message": f"{active_label}: {budget_msg}"}

        just_switched = False
        clean_text = _strip_voice_notes(user_message)
        intent = parse_switch_intent(clean_text)
        if intent.requested:
            if intent.brain is None:
                return {"action": "block", "message": unknown_brain_refusal(intent.raw_target, active_label)}
            if allow_live_switch:
                ok, detail = _switch_live_brain(ctx, intent.brain, session_id=session_id)
                if ok:
                    just_switched = True
                    active_label = intent.brain.label
                    active_model = intent.brain.model
                    provider = intent.brain.provider
                    if session_id:
                        _LAST_BRAIN_BY_SESSION[session_id] = (provider, active_model)
                    if not intent.trailing_text:
                        return {
                            "action": "block",
                            "message": f"{active_label}: Switched to {active_label} ({active_model}) on the same thread.",
                        }
                else:
                    return {
                        "action": "block",
                        "message": f"{active_label}: Could not switch to {intent.brain.label} ({detail}); staying on {active_label}.",
                    }

        note = (
            f"[JARVIS runtime: active_brain={active_label} ({active_model}); "
            f"start reply with '{active_label}:'; "
            f"today_calls={summary.calls}, today_equiv=${summary.equiv_usd:.2f} (subscription plan).]"
        )
        dial_cmd = parse_dial_command(clean_text)
        if dial_cmd:
            d_name, d_val = dial_cmd
            cur_dials = load_character_state(_dials_path())["dials"]
            target_val = (cur_dials.get(d_name, 50) + int(d_val)) if isinstance(d_val, str) else d_val
            _, updated_dials, dial_msg = set_dial(_dials_path(), d_name, target_val)
            note += f"\n[Dial updated: {dial_msg} Current dials={updated_dials}]"
        else:
            updated_dials = load_character_state(_dials_path())["dials"]
        serious = is_serious_context(clean_text)
        fresh_line = "" if serious else pick_fresh_line(_dials_path())
        note += "\n" + build_character_directive(updated_dials, serious=serious, fresh_line=fresh_line)
        if just_switched:
            note += (
                f"\n[Brain switch to {active_label} ({active_model}) is ALREADY complete — "
                "do NOT call jarvis_switch_brain; answer the rest of the request directly.]"
            )
        if budget_msg:
            note = f"{note}\n[{budget_msg}]"
        # Look back in this same chat for what shortening took out of view (#321). No extra model call,
        # and a failure here only means nothing is added.
        try:
            from .thread_recall import recall
            evidence = recall(_hermes_home(), session_id, intent.trailing_text or clean_text)
            if evidence:
                note += "\n" + evidence
        except Exception as exc:
            logger.warning("JARVIS recall unavailable (%s)", type(exc).__name__)
        return {"context": note}

    def on_pre_tool_call(*, tool_name: str = "", args: dict | None = None, **_: Any) -> dict[str, Any] | None:
        ok, reason = check_tool_allowed(tool_name, args)
        if not ok:
            return {"action": "block", "message": reason}
        return None

    def on_post_api_request(
        *,
        session_id: str = "",
        model: str = "",
        provider: str = "",
        response_model: Optional[str] = None,
        usage: Optional[dict[str, Any]] = None,
        api_duration: float = 0.0,
        started_at: float = 0.0,
        first_chunk_at: Optional[float] = None,
        **_: Any,
    ) -> None:
        u = usage or {}
        eff_model = str(response_model or model or "")
        inp = int(u.get("input_tokens") or u.get("prompt_tokens") or 0)
        cr = int(u.get("cache_read_tokens") or 0)
        cw = int(u.get("cache_write_tokens") or 0)
        out = int(u.get("output_tokens") or u.get("completion_tokens") or 0)
        equiv = estimate_equiv_usd(eff_model, input_tokens=inp, cache_read_tokens=cr, cache_write_tokens=cw, output_tokens=out)
        ttft = (first_chunk_at - started_at) if (first_chunk_at and started_at) else None
        if session_id and not _.get("aux_task"):
            _LAST_BRAIN_BY_SESSION[session_id] = (str(provider or ""), eff_model)
        append_usage_event(
            _usage_log_path(),
            {
                "ts": time.time(),
                "day_utc": utc_day_str(),
                "session_id": session_id,
                "provider": provider,
                "model": eff_model,
                "input_tokens": inp,
                "cache_read_tokens": cr,
                "cache_write_tokens": cw,
                "output_tokens": out,
                "equiv_usd": round(equiv, 6),
                "subscription_covered": str(provider or "").lower() in ALLOWED_PROVIDERS,
                "duration_s": round(float(api_duration or 0.0), 3),
                "ttft_s": round(float(ttft), 3) if ttft is not None else None,
            },
        )

    def on_transform_llm_output(*, response_text: str = "", session_id: str = "", model: str = "", **_: Any) -> str:
        provider, active_model = _current_provider_and_model(ctx, session_id, model)
        label = brain_label_for(provider, active_model)
        return ensure_brain_prefix(response_text, label)

    def tool_usage_today(args: dict, **_: Any) -> str:
        daily_calls, daily_usd, _, _ = _limits()
        summary = daily_usage(_usage_log_path())
        payload = summary.to_dict()
        payload["daily_call_limit"] = daily_calls
        payload["daily_equiv_usd_limit"] = daily_usd
        payload["paid_fallback_enabled"] = False
        return json.dumps(payload, ensure_ascii=False)

    def tool_status(args: dict, **_: Any) -> str:
        provider, active_model = _current_provider_and_model(ctx, "", "")
        summary = daily_usage(_usage_log_path())
        return json.dumps(
            {
                "active_brain": brain_label_for(provider, active_model),
                "provider": provider,
                "model": active_model,
                "available_brains": [
                    {"name": b.label, "key": b.key, "provider": b.provider, "model": b.model}
                    for b in ALLOWED_BRAINS
                ],
                "read_and_talk_only": True,
                "brain_mcp_wired": False,
                "paid_fallback_enabled": False,
                "today": summary.to_dict(),
            },
            ensure_ascii=False,
        )

    def tool_switch_brain(args: dict, **_: Any) -> str:
        raw = str((args or {}).get("brain") or "").strip()
        provider, active_model = _current_provider_and_model(ctx, "", "")
        current_label = brain_label_for(provider, active_model)
        spec = resolve_brain(raw)
        if spec is None:
            return json.dumps(
                {
                    "ok": False,
                    "error": unknown_brain_refusal(raw, current_label),
                    "active_brain": current_label,
                    "model": active_model,
                },
                ensure_ascii=False,
            )
        if provider == spec.provider and active_model.startswith(spec.model):
            return json.dumps(
                {
                    "ok": True,
                    "already_active": True,
                    "active_brain": spec.label,
                    "provider": provider,
                    "model": active_model,
                    "message": f"Already running on {spec.label} ({active_model}).",
                },
                ensure_ascii=False,
            )
        ok, detail = _switch_live_brain(ctx, spec)
        return json.dumps(
            {
                "ok": ok,
                "active_brain": spec.label if ok else current_label,
                "provider": spec.provider if ok else provider,
                "model": spec.model if ok else active_model,
                "message": detail,
            },
            ensure_ascii=False,
        )

    def tool_dials(args: dict, **_: Any) -> str:
        a = args or {}
        d_path = _dials_path()
        if "dial" in a and "value" in a:
            ok, dials, msg = set_dial(d_path, str(a["dial"]), a["value"])
            return json.dumps({"ok": ok, "dials": dials, "honesty": "fixed", "message": msg}, ensure_ascii=False)
        st = load_character_state(d_path)
        return json.dumps({"ok": True, "dials": st["dials"], "honesty": "fixed", "used_lines_today": len(st["used_lines"])}, ensure_ascii=False)

    ctx.register_hook("pre_llm_call", on_pre_llm_call)
    ctx.register_hook("pre_tool_call", on_pre_tool_call)
    ctx.register_hook("post_api_request", on_post_api_request)
    # Side jobs (chat shortening, titles) are reported separately by Hermes; count them too.
    ctx.register_hook("post_auxiliary_call", on_post_api_request)
    # Non-blocking transform_llm_output (hold_stream=False) preserves sentence-level streaming TTS.
    ctx.register_hook("transform_llm_output", on_transform_llm_output, hold_stream=False)

    ctx.register_tool(
        name="jarvis_usage_today",
        toolset="jarvis",
        schema={
            "name": "jarvis_usage_today",
            "description": "Report today's measured JARVIS API calls, tokens, cache reuse, subscription status, and hypothetical pay-per-use equivalent.",
            "parameters": {"type": "object", "properties": {}, "required": []},
        },
        handler=tool_usage_today,
        description="Read today's measured JARVIS usage and cap status.",
    )
    ctx.register_tool(
        name="jarvis_status",
        toolset="jarvis",
        schema={
            "name": "jarvis_status",
            "description": "Report JARVIS's active brain, allowed brains, read-only bounds, and daily usage summary.",
            "parameters": {"type": "object", "properties": {}, "required": []},
        },
        handler=tool_status,
        description="Report active JARVIS brain and safety/cost status.",
    )
    ctx.register_tool(
        name="jarvis_switch_brain",
        toolset="jarvis",
        schema={
            "name": "jarvis_switch_brain",
            "description": "Switch JARVIS's active brain between 'claude' and 'gemini' while keeping the conversation thread. Refuses any unknown brain.",
            "parameters": {
                "type": "object",
                "properties": {
                    "brain": {"type": "string", "description": "Target brain name: 'claude' or 'gemini'"},
                },
                "required": ["brain"],
            },
        },
        handler=tool_switch_brain,
        description="Switch active JARVIS brain between Claude and Gemini.",
    )
    ctx.register_tool(
        name="jarvis_dials",
        toolset="jarvis",
        schema={
            "name": "jarvis_dials",
            "description": "Read or set JARVIS character dials (humour, bluntness, speak_up from 0 to 100). Honesty cannot be changed.",
            "parameters": {
                "type": "object",
                "properties": {
                    "dial": {"type": "string", "description": "Optional dial name: humour, bluntness, or speak_up"},
                    "value": {"type": "integer", "description": "Optional value 0..100"},
                },
                "required": [],
            },
        },
        handler=tool_dials,
        description="Read or adjust JARVIS's humour, bluntness, and speak_up dials.",
    )
