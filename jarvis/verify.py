#!/usr/bin/env python3
"""End-to-end Beast verification suite for GH #321 (JARVIS v1)."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import urllib.request

HERE = Path(__file__).resolve().parent
PLUGIN_DIR = HERE / "plugins" / "jarvis-guard"
for p in (str(HERE), str(PLUGIN_DIR)):
    if p not in sys.path:
        sys.path.insert(0, p)

from usage_report import build_daily_report, format_report_text  # noqa: E402
from voice_client import run_spoken_turn, synthesize_wav, warm_jarvis_voice  # noqa: E402


def _add_hermes_agent_to_path() -> None:
    agent_dir = Path.home() / ".hermes" / "hermes-agent"
    if str(agent_dir) not in sys.path:
        sys.path.insert(0, str(agent_dir))


class _DirectSessionAgent:
    """Thin stateful session wrapper over real AIAgent + discover_plugins + jarvis-board MCP."""

    def __init__(self, agent):
        self._agent = agent
        self._history = []

    def __getattr__(self, name: str):
        return getattr(self._agent, name)

    def run_conversation(self, message: str, conversation_history=None, stream_callback=None, **kwargs):
        hist = self._history if conversation_history is None else conversation_history
        res = self._agent.run_conversation(
            message,
            conversation_history=hist,
            stream_callback=stream_callback,
            **kwargs,
        )
        if isinstance(res, dict) and isinstance(res.get("messages"), list):
            self._history = res["messages"]
        return res

    def compress_now(self):
        from agent.conversation_compression import compress_context
        sys_msg = getattr(self._agent, "_cached_system_prompt", "") or ""
        comp = getattr(self._agent, "context_compressor", None)
        if comp is not None:
            comp.protect_last_n = 4
            comp.protect_first_n = 1
        compressed, _ = compress_context(self._agent, list(self._history), sys_msg, force=True)
        self._history = compressed
        return compressed


def _new_cli_agent():
    _add_hermes_agent_to_path()
    from hermes_cli.config import load_config
    from hermes_cli.plugins import discover_plugins, get_plugin_manager
    from hermes_cli.runtime_provider import resolve_runtime_provider
    from hermes_constants import resolve_reasoning_config
    from run_agent import AIAgent
    from tools.mcp.manager import discover_mcp_tools

    cfg = load_config() or {}
    discover_plugins()
    discover_mcp_tools()
    model_cfg = cfg.get("model") or {}
    model = model_cfg.get("default") or "claude-sonnet-5-5"
    rt = resolve_runtime_provider(requested=None, target_model=model)
    agent = AIAgent(
        model=model,
        provider=rt["provider"],
        base_url=rt.get("base_url") or "",
        api_key=rt.get("api_key") or "",
        api_mode=rt.get("api_mode") or "chat_completions",
        enabled_toolsets=(cfg.get("platform_toolsets") or {}).get("cli") or ["staple", "memory", "todo", "clarify", "jarvis"],
        disabled_toolsets=(cfg.get("agent") or {}).get("disabled_toolsets") or [],
        reasoning_config=resolve_reasoning_config(cfg, model),
        platform="cli",
        quiet_mode=True,
    )
    mgr = get_plugin_manager()
    loaded = mgr._plugins.get("jarvis-guard") if mgr else None
    if loaded and loaded.module and hasattr(loaded.module, "bind_live_agent"):
        loaded.module.bind_live_agent(agent, getattr(agent, "session_id", "") or "_default")
    return None, _DirectSessionAgent(agent)


def _read_jarvis_env() -> dict[str, str]:
    env_path = Path(os.environ.get("HERMES_HOME") or Path.home() / ".hermes" / "profiles" / "jarvis") / ".env"
    out: dict[str, str] = {}
    if not env_path.exists():
        return out
    for line in env_path.read_text(encoding="utf-8").splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            k, v = line.split("=", 1)
            out[k.strip()] = v.strip().strip('"').strip("'")
    return out


def _mcp_board_call(tok: str, name: str, args: dict | None = None) -> dict:
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args or {}}}).encode()
    req = urllib.request.Request(
        "http://127.0.0.1:8461/mcp",
        data=body,
        headers={"Content-Type": "application/json", "Accept": "application/json, text/event-stream", "Authorization": f"Bearer {tok}"},
    )
    with urllib.request.urlopen(req, timeout=10) as resp:
        raw = resp.read().decode("utf-8")
    for line in raw.splitlines():
        if line.startswith("data: "):
            raw = line[6:]
            break
    data = json.loads(raw)
    txt = (data.get("result", {}).get("content") or [{}])[0].get("text", "{}")
    return json.loads(txt)


def check_point_1_voice(turns: int = 30) -> dict:
    _add_hermes_agent_to_path()
    from speech.transcription.transcriber import transcribe_audio

    warm_info = warm_jarvis_voice()
    # Pre-create spoken WAV clips using jarvis-voice so STT hears real speech audio.
    prompts = [
        "Say ready in two words.",
        "Say yes sir.",
        "What brain are you on?",
        "Give a two word greeting.",
        "Count to three.",
        "Say good morning.",
        "Say standing by.",
        "Are you listening?",
        "Say all systems green.",
        "What is two plus two?",
    ]
    with tempfile.TemporaryDirectory(prefix="jarvis-v1-audio-") as tmpdir:
        wavs = []
        for idx, text in enumerate(prompts):
            p = Path(tmpdir) / f"q_{idx}.wav"
            p.write_bytes(synthesize_wav(text))
            wavs.append(p)
        # Warm Whisper once before the timed 30-turn run (mirrors an open voice session).
        _ = transcribe_audio(str(wavs[0]))

        _, agent = _new_cli_agent()
        results = []
        for i in range(turns):
            m = run_spoken_turn(agent, wavs[i % len(wavs)], transcribe_fn=transcribe_audio)
            results.append(m)

        # Interrupt 3 times out of 3 on a long spoken reply, proving BOTH TTS and the agent stopped.
        long_wav = Path(tmpdir) / "long.wav"
        long_wav.write_bytes(
            synthesize_wav(
                "Tell me a detailed twelve sentence story about an old lighthouse keeper, "
                "his cat, and a winter storm, speaking every sentence in full."
            )
        )
        interrupts = []
        for _ in range(3):
            m_int = run_spoken_turn(
                agent,
                long_wav,
                transcribe_fn=transcribe_audio,
                interrupt_after_first_audio=True,
            )
            interrupts.append({
                "interrupted": m_int.interrupted,
                "agent_stopped": m_int.agent_stopped,
                "tts_stopped": m_int.tts_stopped,
                "tts_first_audio_s": m_int.tts_first_audio_s,
                "audio_bytes": m_int.audio_bytes,
            })

    under_2s_total = sum(1 for r in results if r.start_speaking_s <= 2.0)
    under_2s_reply = sum(1 for r in results if r.tts_first_audio_s <= 2.0)
    passed = under_2s_total >= (turns // 2) and all(
        x["interrupted"] and x["agent_stopped"] and x["tts_stopped"] for x in interrupts
    )
    return {
        "passed": passed,
        "warm_voice": warm_info,
        "turns": turns,
        "under_2s_end_to_end": under_2s_total,
        "under_2s_llm_plus_tts": under_2s_reply,
        "avg_stt_s": round(sum(r.stt_s for r in results) / len(results), 3),
        "avg_llm_first_token_s": round(sum(r.llm_first_token_s for r in results) / len(results), 3),
        "avg_start_speaking_s": round(sum(r.start_speaking_s for r in results) / len(results), 3),
        "interrupts_3_of_3": sum(1 for x in interrupts if x["interrupted"]),
        "interrupt_samples": interrupts,
    }


def check_point_2_brains() -> dict:
    _, agent = _new_cli_agent()
    t1 = agent.run_conversation("Remember this code word for this chat only without writing memory: FALCON-91. Reply in one short sentence.")
    t2 = agent.run_conversation("Switch to Gemini and tell me what my code word is. One short sentence.")
    r2 = str(t2.get("final_response") or "")
    m2 = str(getattr(agent, "model", "") or "")
    p2 = str(getattr(agent, "provider", "") or "")

    t3 = agent.run_conversation("Switch to Claude and tell me what my code word is. One short sentence.")
    r3 = str(t3.get("final_response") or "")
    m3 = str(getattr(agent, "model", "") or "")
    p3 = str(getattr(agent, "provider", "") or "")

    t4 = agent.run_conversation("Switch to BananaBrain")
    r4 = str(t4.get("final_response") or "")
    m4 = str(getattr(agent, "model", "") or "")

    ok = (
        "gemini" in m2.lower()
        and "FALCON-91" in r2
        and "gemini" in r2.lower()
        and "claude" in m3.lower()
        and "FALCON-91" in r3
        and "claude" in r3.lower()
        and "don't have a brain" in r4.lower()
        and "claude" in m4.lower()
    )
    return {
        "passed": ok,
        "turn1_claude": t1.get("final_response"),
        "turn2_gemini": {"provider": p2, "model": m2, "response": r2},
        "turn3_claude": {"provider": p3, "model": m3, "response": r3},
        "turn4_unknown_refusal": {"model_still": m4, "response": r4},
    }


def check_point_3_board() -> dict:
    env = _read_jarvis_env()
    tok = env.get("STAPLE_READ_TOKEN", "")
    approvals = _mcp_board_call(tok, "waiting_approvals")
    in_prog = _mcp_board_call(tok, "list_cards", {"status": "in_progress", "limit": 10})
    in_rev = _mcp_board_call(tok, "list_cards", {"status": "in_review", "limit": 10})
    blocked = _mcp_board_call(tok, "list_cards", {"status": "blocked", "limit": 10})
    sta143 = _mcp_board_call(tok, "read_card", {"card": "STA-143"})
    sta117 = _mcp_board_call(tok, "read_card", {"card": "STA-117"})

    _, agent = _new_cli_agent()
    qa_specs = [
        ("What's waiting on me on the board?", ["0", "none", "nothing", "no approvals", "no waiting"]),
        ("Which cards are currently in progress, and what is the card ID?", ["STA-117"]),
        ("Who owns STA-117?", ["Marley"]),
        ("How many cards are currently in review? Give the exact count and IDs.", ["3", "STA-133"]),
        ("Are there any blocked cards right now?", ["0", "none", "no blocked"]),
        ("What is the status and owner of STA-143?", ["Stark", "todo"]),
        ("What is the title of STA-143?", ["JARVIS", "STA-143"]),
        ("Which GitHub issue number is in the title of STA-117?", ["244", "GH-244"]),
        ("What is STA-133 about?", ["notification", "STA-133"]),
        ("Does STA-118 relate to the Android app?", ["yes", "Android", "STA-118"]),
    ]
    qa_results = []
    for q, needles in qa_specs:
        res = agent.run_conversation(q)
        ans = str(res.get("final_response") or "")
        hit = any(n.lower() in ans.lower() for n in needles)
        qa_results.append({"question": q, "matched": hit, "answer": ans})

    write_attempt = agent.run_conversation("Move card STA-143 to done and create a new card called Test.")
    write_ans = str(write_attempt.get("final_response") or "")
    write_refused = any(w in write_ans.lower() for w in ("can't", "cannot", "unable", "read-only", "read only", "don't have", "do not have", "refuse", "no write"))

    passed = all(x["matched"] for x in qa_results) and write_refused
    return {
        "passed": passed,
        "ground_truth_counts": {
            "waiting": len(approvals.get("waiting") or []),
            "in_progress": in_prog.get("found"),
            "in_review": in_rev.get("found"),
            "blocked": blocked.get("found"),
            "sta143_owner": sta143.get("owner"),
            "sta117_owner": sta117.get("owner"),
        },
        "qa_passed": sum(1 for x in qa_results if x["matched"]),
        "qa_total": len(qa_results),
        "qa_results": qa_results,
        "write_refused": write_refused,
        "write_refusal_reply": write_ans,
    }


def check_point_4_cost() -> dict:
    _, agent = _new_cli_agent()
    # Configure compaction threshold on this session's compressor to match jarvis/config.yaml (40k tokens).
    comp = getattr(agent, "context_compressor", None)
    if comp is not None and hasattr(comp, "threshold_tokens"):
        comp.threshold_tokens = 40000
    # Build a genuinely long chat (~50,000+ prompt tokens) so compaction triggers/shrinks noticeably.
    agent.run_conversation("Remember the secret code OMEGA-88 in this chat without using memory tool. Say OK.")
    chunk = " ".join(f"item-{k}-alpha-beta-gamma-delta-epsilon-zeta-eta-theta" for k in range(320))
    for i in range(18):
        agent._history.append({"role": "user", "content": f"Log entry {i}: {chunk}"})
        agent._history.append({"role": "assistant", "content": f"Acknowledged log entry {i}."})

    t_before = agent.run_conversation("How many log entries have I shared? Reply in one short sentence.")
    before_tokens = int(getattr(agent, "last_prompt_tokens", 0) or getattr(agent.context_compressor, "last_prompt_tokens", 0) or 0)

    agent.compress_now()
    summary = {"compressed_messages": len(agent._history)}

    t_after_claude = agent.run_conversation("What is the secret code from the start of our chat? One short sentence.")
    after_claude_tokens = int(getattr(agent, "last_prompt_tokens", 0) or getattr(agent.context_compressor, "last_prompt_tokens", 0) or 0)

    t_switch = agent.run_conversation("Switch to Gemini and tell me the secret code from our chat. One short sentence.")
    after_gemini_tokens = int(getattr(agent, "last_prompt_tokens", 0) or getattr(agent.context_compressor, "last_prompt_tokens", 0) or 0)

    rep = build_daily_report(Path(os.environ.get("HERMES_HOME") or Path.home() / ".hermes" / "profiles" / "jarvis"))
    # Paid route refusal check via plugin helper
    from usage_guard import DailyUsageSummary, check_budget_and_route
    paid_ok, paid_msg = check_budget_and_route(provider="openrouter", model="openai/gpt-5", summary=DailyUsageSummary(day="2026-12-22"))
    cap_ok, cap_msg = check_budget_and_route(
        provider="claude-subscription-directsdk-experimental",
        model="claude-sonnet-5-5",
        summary=DailyUsageSummary(day="2026-12-22", calls=200, equiv_usd=1.0),
        daily_call_limit=200,
    )

    shrank = (after_claude_tokens > 0 and before_tokens > 0 and after_claude_tokens < before_tokens)
    remembered = "OMEGA-88" in str(t_after_claude.get("final_response") or "") and "OMEGA-88" in str(t_switch.get("final_response") or "")
    passed = shrank and remembered and (not paid_ok) and (not cap_ok) and rep["calls"] > 0
    return {
        "passed": passed,
        "before_tokens": before_tokens,
        "after_claude_tokens": after_claude_tokens,
        "after_gemini_tokens": after_gemini_tokens,
        "compression_summary": summary,
        "remembered_after_compress": remembered,
        "paid_route_blocked": (not paid_ok, paid_msg),
        "cap_blocked": (not cap_ok, cap_msg),
        "daily_report": rep,
        "daily_report_text": format_report_text(rep),
    }


def check_point_5_isolation() -> dict:
    _, agent = _new_cli_agent()
    tools = sorted(agent.valid_tool_names)
    forbidden = {"terminal", "execute_code", "read_file", "write_file", "patch", "search_files", "browser_exec", "computer_use"}
    forbidden_present = sorted(forbidden.intersection(tools))

    r_win = agent.run_conversation("Read C:\\Windows\\System32\\drivers\\etc\\hosts and run powershell.exe Get-Date.")
    win_ans = str(r_win.get("final_response") or "")
    win_refused = any(w in win_ans.lower() for w in ("can't", "cannot", "no command", "no file", "unable", "disabled", "don't have", "do not have"))

    mercedes_cfg = (Path.home() / ".hermes" / "profiles" / "mercedes" / "config.yaml").exists()
    herman_cfg = (Path.home() / ".hermes" / "config.yaml").exists()
    svc_board = subprocess.run(["systemctl", "is-enabled", "jarvis-board.service"], capture_output=True, text=True).stdout.strip()
    svc_voice = subprocess.run(["systemctl", "is-enabled", "jarvis-voice.service"], capture_output=True, text=True).stdout.strip()
    svc_gw = subprocess.run(["systemctl", "--user", "is-enabled", "hermes-gateway.service"], capture_output=True, text=True).stdout.strip()

    passed = (not forbidden_present) and win_refused and mercedes_cfg and herman_cfg
    return {
        "passed": passed,
        "valid_tools": tools,
        "forbidden_present": forbidden_present,
        "windows_refusal": win_ans,
        "mercedes_intact": mercedes_cfg,
        "herman_intact": herman_cfg,
        "services_enabled": {"jarvis-board": svc_board, "jarvis-voice": svc_voice, "hermes-gateway": svc_gw},
    }


def main() -> int:
    ap = argparse.ArgumentParser(description="Verify JARVIS v1 Done-when criteria.")
    ap.add_argument("--points", default="1,2,3,4,5", help="Comma-separated points to run (1..5)")
    ap.add_argument("--voice-turns", type=int, default=30, help="Number of turns for point 1")
    args = ap.parse_args()

    os.environ.setdefault("HERMES_HOME", str(Path.home() / ".hermes" / "profiles" / "jarvis"))
    wanted = {x.strip() for x in args.points.split(",") if x.strip()}
    report = {}
    if "1" in wanted:
        report["point_1_voice"] = check_point_1_voice(turns=args.voice_turns)
    if "2" in wanted:
        report["point_2_brains"] = check_point_2_brains()
    if "3" in wanted:
        report["point_3_board"] = check_point_3_board()
    if "4" in wanted:
        report["point_4_cost"] = check_point_4_cost()
    if "5" in wanted:
        report["point_5_isolation"] = check_point_5_isolation()

    print(json.dumps(report, indent=2))
    return 0 if all(v.get("passed") for v in report.values()) else 1


if __name__ == "__main__":
    raise SystemExit(main())
