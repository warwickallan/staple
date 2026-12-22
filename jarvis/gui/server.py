#!/usr/bin/env python3
"""Thin private-network HTTP bridge for the JARVIS Look-1 GUI (GH #341).

Reuses Hermes Webapp (127.0.0.1:9120), jarvis-board (8461), jarvis-voice (8463),
jarvis-ears (8464), and jarvis-guard (usage.jsonl + dials.json).
Zero new database/index, zero second Hermes loop, loopback/Tailnet only.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timedelta, timezone
import ipaddress
import json
import os
from pathlib import Path
import sqlite3
import sys
import time
from typing import Any, Callable
import urllib.error
import urllib.request

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, Response, StreamingResponse
import httpx
import uvicorn
import yaml

GUI_DIR = Path(__file__).resolve().parent
JARVIS_DIR = GUI_DIR.parent
PLUGIN_DIR = JARVIS_DIR / "plugins" / "jarvis-guard"
for _p in (str(JARVIS_DIR), str(PLUGIN_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from brain_control import ALLOWED_BRAINS, parse_switch_intent, resolve_brain, unknown_brain_refusal  # noqa: E402
from character import load_character_state, set_dial  # noqa: E402
from usage_report import build_daily_report  # noqa: E402
from voice_client import summarize_for_speech  # noqa: E402

CARD_ID_RE = __import__("re").compile(r"\b([A-Z]{2,6}-\d+)\b")


def compute_daily_reset_info(now: datetime | None = None) -> tuple[str, str]:
    """Return (reset_at_utc_iso, human_reset_label) for the daily UTC cap reset."""
    cur = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    nxt = (cur + timedelta(days=1)).replace(hour=0, minute=0, second=0, microsecond=0)
    rem_sec = max(0, int((nxt - cur).total_seconds()))
    hours, rem = divmod(rem_sec, 3600)
    mins = rem // 60
    return nxt.strftime("%Y-%m-%dT%H:%M:%SZ"), f"00:00 UTC (in {hours}h {mins}m)"


def _read_guard_limits(hermes_home: Path) -> tuple[int, float]:
    cfg_path = hermes_home / "config.yaml"
    calls_limit, usd_limit = 200, 4.0
    if not cfg_path.exists():
        return calls_limit, usd_limit
    try:
        raw = yaml.safe_load(cfg_path.read_text(encoding="utf-8")) or {}
        jg = (((raw.get("plugins") or {}).get("entries") or {}).get("jarvis-guard") or {}).get("settings") or {}
        calls_limit = int(jg.get("daily_call_limit", 200) or 200)
        usd_limit = float(jg.get("daily_equiv_usd_limit", 4.0) or 4.0)
    except Exception:
        pass
    return calls_limit, usd_limit


def _load_env_map(hermes_home: Path) -> dict[str, str]:
    out: dict[str, str] = {}
    env_path = hermes_home / ".env"
    if not env_path.exists():
        return out
    for line in env_path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        out[k.strip()] = v.strip().strip('"').strip("'")
    return out


def is_private_bind_host(host: str) -> bool:
    """Only allow loopback or private/Tailnet RFC1918/CGNAT hosts — never 0.0.0.0."""
    h = (host or "").strip().lower()
    if h in ("127.0.0.1", "localhost", "::1"):
        return True
    try:
        ip = ipaddress.ip_address(h)
    except ValueError:
        return False
    if ip.is_unspecified or ip.is_multicast:
        return False
    # Tailscale CGNAT (100.64.0.0/10) or RFC1918 private or loopback
    tailnet = ipaddress.ip_network("100.64.0.0/10")
    return ip.is_loopback or ip.is_private or (ip.version == 4 and ip in tailnet)


def mcp_board_call(board_url: str, token: str, tool_name: str, arguments: dict[str, Any] | None = None) -> Any:
    """Call read-only jarvis-board MCP directly (zero local board copy)."""
    if not token:
        raise RuntimeError("STAPLE_READ_TOKEN missing")
    body = json.dumps({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {"name": tool_name, "arguments": arguments or {}},
    }).encode("utf-8")
    req = urllib.request.Request(
        board_url,
        data=body,
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "Authorization": f"Bearer {token}",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=8) as resp:
        raw = resp.read().decode("utf-8", errors="replace")
    payload = None
    for line in raw.splitlines():
        if line.startswith("data: "):
            payload = json.loads(line[6:])
            break
    if payload is None and raw.strip():
        payload = json.loads(raw)
    text = (((payload or {}).get("result") or {}).get("content") or [{}])[0].get("text", "")
    try:
        return json.loads(text)
    except ValueError:
        return text


def _read_shared_thread(hermes_home: Path, limit: int = 30) -> dict[str, Any]:
    """Read the latest active JARVIS thread from Hermes's existing state.db (read-only)."""
    db = hermes_home / "state.db"
    if not db.exists():
        return {"session_id": "", "messages": [], "last_shortened": "unknown"}
    conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    try:
        row = conn.execute(
            "SELECT id, model, title, last_compacted_at FROM sessions ORDER BY started_at DESC LIMIT 1"
        ).fetchone()
        if not row:
            return {"session_id": "", "messages": [], "last_shortened": "unknown"}
        sid, model, title, compacted_at = row
        msgs = conn.execute(
            "SELECT role, content, timestamp FROM messages WHERE session_id = ? "
            "AND role IN ('user', 'assistant') ORDER BY id DESC LIMIT ?",
            (sid, limit),
        ).fetchall()
        msgs.reverse()
        items = []
        for role, content, ts in msgs:
            txt = str(content or "").strip()
            if not txt:
                continue
            sources = list(dict.fromkeys(CARD_ID_RE.findall(txt))) if role == "assistant" else []
            items.append({"role": role, "text": txt, "ts": ts, "sources": sources})
        last_short = "Not shortened yet" if not compacted_at else str(compacted_at)
        return {
            "session_id": str(sid or ""),
            "model": str(model or "claude-sonnet-5-5"),
            "title": str(title or ""),
            "last_shortened": last_short,
            "messages": items,
        }
    except sqlite3.Error:
        return {"session_id": "", "messages": [], "last_shortened": "unknown"}
    finally:
        conn.close()


def create_app(
    *,
    hermes_home: Path | None = None,
    webapp_url: str = "http://127.0.0.1:9120",
    board_url: str = "http://127.0.0.1:8461/mcp",
    voice_url: str = "http://127.0.0.1:8463/v1",
    ears_url: str = "http://127.0.0.1:8464/v1",
    board_caller: Callable[[str, dict[str, Any]], Any] | None = None,
) -> FastAPI:
    home = Path(hermes_home or os.environ.get("HERMES_HOME") or (Path.home() / ".hermes" / "profiles" / "jarvis"))
    env_map = _load_env_map(home)
    board_token = env_map.get("STAPLE_READ_TOKEN") or os.environ.get("STAPLE_READ_TOKEN", "")
    dials_path = home / "plugin-data" / "jarvis-guard" / "dials.json"

    def call_board(tool_name: str, args: dict[str, Any] | None = None) -> Any:
        if board_caller is not None:
            return board_caller(tool_name, args or {})
        return mcp_board_call(board_url, board_token, tool_name, args)

    app = FastAPI(title="JARVIS GUI", docs_url=None, redoc_url=None)

    @app.get("/", response_class=HTMLResponse)
    def serve_index() -> HTMLResponse:
        html = (GUI_DIR / "index.html").read_text(encoding="utf-8")
        return HTMLResponse(html, headers={"Cache-Control": "no-store"})

    @app.get("/jarvis-api/health")
    def health() -> JSONResponse:
        services: dict[str, Any] = {}
        try:
            call_board("waiting_approvals", {})
            services["jarvis_board"] = {"ok": True, "status": 200}
        except Exception as exc:
            services["jarvis_board"] = {"ok": False, "error": type(exc).__name__}
        for name, url in (
            ("jarvis_voice", voice_url.replace("/v1", "/health")),
            ("jarvis_ears", ears_url.replace("/v1", "/health")),
            ("hermes_webapp", f"{webapp_url}/api/health"),
        ):
            try:
                with urllib.request.urlopen(url, timeout=2) as r:
                    services[name] = {"ok": r.status < 400, "status": r.status}
            except Exception as exc:
                services[name] = {"ok": False, "error": type(exc).__name__}
        return JSONResponse({
            "ok": True,
            "private_network_only": True,
            "brain_connected": False,
            "brain_note": "Brain is unwired until #321 Brain PR is accepted.",
            "services": services,
        })

    @app.get("/jarvis-api/state")
    def gui_state() -> JSONResponse:
        rep = build_daily_report(home)
        dials_state = load_character_state(dials_path)
        thread = _read_shared_thread(home)
        daily_call_limit, daily_usd_limit = _read_guard_limits(home)
        calls_today = int(rep["calls"])
        equiv_today = float(rep["pay_per_use_equiv_usd"])
        limit_reached = calls_today >= daily_call_limit or equiv_today >= daily_usd_limit
        reset_iso, reset_label = compute_daily_reset_info()
        limit_message = ""
        if limit_reached:
            limit_message = (
                f"Daily limit reached ({calls_today} of {daily_call_limit} calls today). "
                f"JARVIS stopped instead of moving to a paid route. Resets at {reset_label}."
            )
        # Never invent allowance numbers when the provider doesn't report them.
        return JSONResponse({
            "active_brain": "Gemini" if "gemini" in thread.get("model", "").lower() else "Claude",
            "active_model": thread.get("model") or "claude-sonnet-5-5",
            "voice": "Jarvis Voice 1 (local)",
            "available_brains": [
                {"key": b.key, "name": b.label, "model": b.model, "plan": "Subscription" if b.key == "claude" else "Google Ultra"}
                for b in ALLOWED_BRAINS
            ],
            "dials": dials_state["dials"],
            "honesty": "fixed",
            "brain_connected": False,
            "usage": {
                "day_utc": rep["day_utc"],
                "calls": calls_today,
                "daily_call_limit": daily_call_limit,
                "daily_equiv_usd_limit": daily_usd_limit,
                "limit_reached": limit_reached,
                "limit_message": limit_message,
                "reset_at_utc": reset_iso,
                "reset_label": reset_label,
                "input_tokens": rep["input_tokens"],
                "cache_read_tokens": rep["cache_read_tokens"],
                "cache_write_tokens": rep["cache_write_tokens"],
                "output_tokens": rep["output_tokens"],
                "cache_reuse_pct": rep["cache_reuse_pct"],
                "equiv_usd": equiv_today,
                "billed_extra_usd": 0.0,
                "compaction_target": 40000,
                "last_shortened": thread.get("last_shortened") or "unknown",
                "claude_allowance_left": "unknown",
                "gemini_reset_time": "unknown",
                "paid_fallback": "Off (stops at limit)",
            },
            "thread": thread,
        })

    @app.post("/jarvis-api/dials")
    async def update_dials(req: Request) -> JSONResponse:
        body = await req.json()
        dial = str(body.get("dial") or "").strip()
        value = body.get("value")
        ok, dials, msg = set_dial(dials_path, dial, value)
        return JSONResponse({"ok": ok, "dials": dials, "honesty": "fixed", "message": msg}, status_code=200 if ok else 400)

    @app.post("/jarvis-api/check-switch")
    async def check_switch(req: Request) -> JSONResponse:
        body = await req.json()
        text = str(body.get("text") or "")
        intent = parse_switch_intent(text)
        if not intent.requested:
            return JSONResponse({"switch_requested": False})
        if intent.brain is None:
            return JSONResponse({
                "switch_requested": True,
                "allowed": False,
                "message": unknown_brain_refusal(intent.raw_target, str(body.get("current") or "Claude")),
            })
        return JSONResponse({
            "switch_requested": True,
            "allowed": True,
            "brain": intent.brain.key,
            "label": intent.brain.label,
            "model": intent.brain.model,
            "trailing_text": intent.trailing_text,
        })

    @app.get("/jarvis-api/board")
    def board_summary() -> JSONResponse:
        try:
            waiting = call_board("waiting_approvals", {})
            in_prog = call_board("list_cards", {"status": "in_progress"})
            in_rev = call_board("list_cards", {"status": "in_review"})
            return JSONResponse({
                "ok": True,
                "read_only": True,
                "waiting_approvals": waiting,
                "in_progress": in_prog,
                "in_review": in_rev,
            })
        except Exception as exc:
            return JSONResponse({"ok": False, "error": str(exc)}, status_code=502)

    @app.get("/jarvis-api/card/{card_id}")
    def read_board_card(card_id: str) -> JSONResponse:
        clean = card_id.strip().upper()
        if not CARD_ID_RE.fullmatch(clean):
            raise HTTPException(400, "Invalid card ID")
        try:
            card = call_board("read_card", {"card": clean})
            return JSONResponse({"ok": True, "read_only": True, "card": card})
        except Exception as exc:
            return JSONResponse({"ok": False, "error": str(exc)}, status_code=502)

    @app.get("/jarvis-api/brain")
    def brain_status() -> JSONResponse:
        return JSONResponse({
            "connected": False,
            "local_index": False,
            "reason": "Brain stays unwired until #321 Brain PR is accepted; no local copy or index kept.",
        })

    @app.post("/jarvis-api/voice/stt")
    async def voice_stt(req: Request) -> JSONResponse:
        t0 = time.monotonic()
        form = await req.form()
        file = form.get("file")
        if file is None:
            raise HTTPException(400, "Missing audio file")
        data = await file.read()
        async with httpx.AsyncClient(timeout=20.0) as client:
            resp = await client.post(
                f"{ears_url}/audio/transcriptions",
                files={"file": (getattr(file, "filename", "turn.wav"), data, "audio/wav")},
                data={"model": "jarvis-ears", "language": "en"},
            )
        if resp.status_code >= 400:
            raise HTTPException(resp.status_code, resp.text)
        payload = resp.json()
        return JSONResponse({
            "transcript": payload.get("text", ""),
            "stt_s": round(time.monotonic() - t0, 3),
        })

    @app.post("/jarvis-api/voice/tts-plan")
    async def voice_tts_plan(req: Request) -> JSONResponse:
        body = await req.json()
        text = str(body.get("text") or "").strip()
        if not text:
            raise HTTPException(400, "Missing text")
        spoken, remaining = summarize_for_speech(text, max_sentences=3, max_chars=240)
        return JSONResponse({"spoken": spoken, "remaining": remaining, "has_more": bool(remaining)})

    @app.post("/jarvis-api/voice/tts")
    async def voice_tts(req: Request) -> StreamingResponse:
        body = await req.json()
        text = str(body.get("text") or "").strip()
        if not text:
            raise HTTPException(400, "Missing text")
        if body.get("full"):
            spoken, remaining = text, ""
        else:
            spoken, remaining = summarize_for_speech(text, max_sentences=3, max_chars=240)

        async def _stream():
            async with httpx.AsyncClient(timeout=30.0) as client:
                async with client.stream(
                    "POST",
                    f"{voice_url}/audio/speech",
                    json={"model": "kokoro", "voice": "jarvis", "input": spoken, "response_format": "pcm"},
                ) as r:
                    async for chunk in r.aiter_bytes(chunk_size=4096):
                        if await req.is_disconnected():
                            break
                        yield chunk

        return StreamingResponse(
            _stream(),
            media_type="application/octet-stream",
            headers={
                "X-Jarvis-Has-More": "true" if remaining else "false",
                "X-Jarvis-Spoken-Chars": str(len(spoken)),
            },
        )

    @app.api_route("/api/{path:path}", methods=["GET", "POST"])
    async def proxy_hermes_webapp(req: Request, path: str) -> Response:
        """Forward authenticated REST calls to Hermes's own Webapp (127.0.0.1:9120)."""
        qs = req.url.query
        target = f"{webapp_url}/api/{path}" + (f"?{qs}" if qs else "")
        headers = {k: v for k, v in req.headers.items() if k.lower() not in ("host", "content-length")}
        body = await req.body()
        async with httpx.AsyncClient(timeout=30.0) as client:
            r = await client.request(req.method, target, headers=headers, content=body)
        return Response(content=r.content, status_code=r.status_code, media_type=r.headers.get("content-type"))

    return app


def main() -> int:
    ap = argparse.ArgumentParser(description="Run JARVIS GUI bridge on private network only.")
    ap.add_argument("--host", default="127.0.0.1", help="Private bind host (127.0.0.1 or Tailnet IP)")
    ap.add_argument("--port", type=int, default=8465)
    ap.add_argument("--hermes-home", default=None)
    args = ap.parse_args()

    if not is_private_bind_host(args.host):
        raise SystemExit(f"Refusing non-private bind host {args.host!r}; private network only.")

    app = create_app(hermes_home=Path(args.hermes_home) if args.hermes_home else None)
    uvicorn.run(app, host=args.host, port=args.port, log_level="warning")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
