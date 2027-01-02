#!/usr/bin/env python3
"""Thin private-network HTTP/WS bridge for the JARVIS Look-1 GUI (GH #341).

Reuses Hermes Webapp (127.0.0.1:9120) sign-in & /api/ws, jarvis-board (8461),
jarvis-voice (8463), jarvis-ears (8464), and jarvis-guard (usage.jsonl + dials.json).
Zero new database/index, zero second Hermes loop, loopback/Tailnet only.
"""
from __future__ import annotations

import argparse
import asyncio
from datetime import datetime, timedelta, timezone
import ipaddress
import json
import os
import re
from pathlib import Path
import sqlite3
import sys
import time
from typing import Any, Awaitable, Callable
import urllib.error
import urllib.request
from urllib.parse import quote, unquote, urlsplit

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse, Response, StreamingResponse
import httpx
import uvicorn
from starlette.requests import ClientDisconnect
import websockets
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
from voice_client import first_sentence, next_sentences, speech_after, summarize_for_speech  # noqa: E402
import waiting_questions  # noqa: E402
from gui.crumpet_relay import KEY_MIN, CrumpetRelay  # noqa: E402

# The only two links the screen takes (#404), matched whole: nothing else in an address is ever passed on.
OPEN_LINKS = {"open=talk": "?open=talk", "open=new": "?open=new"}
# What makes it open like an app. Only these are served from this folder.
APP_FILES = {
    "manifest.webmanifest": "application/manifest+json",
    "icon.svg": "image/svg+xml",
    "icon-192.png": "image/png",
    "icon-512.png": "image/png",
    "icon-maskable-512.png": "image/png",
}

# A look for the screen that's kept on this machine and never in the repo: <hermes home>/private-look/look.js
PRIVATE_LOOK_MAX = 512 * 1024

VOICE_TIMES_DAYS = 30

CARD_ID_RE = __import__("re").compile(r"\b([A-Z]{2,6}-\d+)\b")
_RE = __import__("re")
_URL_RE = _RE.compile(r"(?:https?|file)://[^\s)\]>\"']+")
_DATE_RE = _RE.compile(r"\b(\d{4}-\d{2}-\d{2}|\d{1,2}\s+[A-Z][a-z]{2,8}\s+\d{4}|[A-Z][a-z]{2,8}\s+\d{1,2},?\s+\d{4})\b")
_BRAIN_TOOL_RE = _RE.compile(r"^mcp__[a-z0-9_]*brain__ask$")


# When Gemini's sign-in has run out the chat carries on with Claude's subscription: this one route only, and for this chat only (#321).
GEMINI_PROVIDER = "google-ai-ultra"
CLAUDE_MODEL = "claude-sonnet-5-5"
CLAUDE_ROUTE = f"{CLAUDE_MODEL} --provider claude-subscription-directsdk-experimental --session"
MOVED_LINE = "Gemini's sign-in has run out, so I'm on Claude."
NOT_MOVED_LINE = "Gemini's sign-in has run out, and I couldn't move to Claude just now. Please ask me again."
MODEL_MARKER = "[System: The active model for this chat has changed to "
FAILED_TURN = "Your request was not processed. Send it again if you still want me to carry it out."   # Hermes saves this as an answer


def gemini_signed_out(payload: dict[str, Any]) -> bool:
    """Hermes's own word for what went wrong, never the text: a slow, busy or used-up Gemini isn't this."""
    fault = payload.get("error_surface")
    return isinstance(fault, dict) and fault.get("layer") == "auth" and fault.get("provider") == GEMINI_PROVIDER


def is_brain_tool_name(name: str | None) -> bool:
    """True only for read-only Brain ask tools (Staple's, Warwick's, MABEL's)."""
    return bool(_BRAIN_TOOL_RE.match(str(name or "").strip().lower()))


def brain_name_for_tool(tool_name: str | None = None, text: str = "") -> str:
    t = str(tool_name or "").strip().lower()
    if "warwick_brain" in t:
        return "Warwick's Brain"
    if "staple_brain" in t:
        return "Staple's Brain"
    if "mabel_brain" in t:
        return "MABEL's Brain"
    # No Brain in the tool's name: only the Brain's own heading line counts, never a passage that mentions a Brain.
    head = next((ln.strip() for ln in (text or "").splitlines() if ln.startswith("From ")), "")
    return head[5:] if head[5:] in ("Warwick's Brain", "Staple's Brain", "MABEL's Brain") else "Brain"


def combine_brain_names(names: list[str]) -> str:
    distinct = list(dict.fromkeys(n for n in names if n and n != "Brain"))
    if len(distinct) == 1:
        return distinct[0]
    return "Brain"


def step_line(tool_name: str, failed: bool = False, result: Any = None) -> str:
    """One plain line for what JARVIS is doing. Never a tool's own name, what it was asked or what it said."""
    t = str(tool_name or "").strip().lower()
    if is_brain_tool_name(t):
        brain = {"Warwick's Brain": "your Brain", "Brain": "the Brain"}.get(name := brain_name_for_tool(t), name)
        if failed and "No answer:" in str(result)[:400]:
            return f"{brain[0].upper()}{brain[1:]} had no answer"
        return f"Couldn't search {brain}" if failed else f"Searching {brain}"
    if t.startswith("mcp__staple__"):
        return "Couldn't read the board" if failed else "Looking at the board"
    if failed:
        return "One step didn't work"
    if t == "memory":
        return "Checking its memory"
    return "Choosing how to find out" if t.startswith("tool_") else "Working on it"


def aside_line(tool_name: str) -> str:
    """What JARVIS says aloud before a look-up that takes a while. Fixed words: nothing it was asked, nothing it found."""
    t = str(tool_name or "").strip().lower()
    if is_brain_tool_name(t):
        name = brain_name_for_tool(t)
        return f"Let me check {'your Brain' if name.startswith('Warwick') else 'the Brain' if name == 'Brain' else name}."
    return "Let me check the board." if t.startswith("mcp__staple__") else ""


def step_failed(result: Any, is_error: bool = False) -> bool:
    """Hermes sends no failure flag with a finished step, so it's read from the result's own error fields, never from its words."""
    if is_error:
        return True
    if isinstance(result, str):
        s = _RE.sub(r"^<untrusted_tool_result[^>]*>\s*|\s*</untrusted_tool_result>$", "", result.strip())
        if s.startswith("No answer:"):
            return True
        if not s.startswith("{"):
            return False
        try:
            result = json.loads(s)
        except ValueError:
            return False
    if not isinstance(result, dict):
        return False
    if result.get("error") or result.get("isError") or result.get("is_error") or result.get("success") is False:
        return True
    return str(result.get("result") or "").strip().startswith("No answer:")


def unwrap_brain_tool_text(raw_result: Any) -> str:
    """Extract the Brain tool's own text payload from tool.complete or state.db tool content."""
    if isinstance(raw_result, dict):
        if raw_result.get("isError") or raw_result.get("is_error") or raw_result.get("error"):
            return ""
        val = raw_result.get("result")
        if isinstance(val, str):
            return unwrap_brain_tool_text(val)
        txt = raw_result.get("text")
        return txt.strip() if isinstance(txt, str) else ""
    if not isinstance(raw_result, str):
        return ""
    s = raw_result.strip()
    if not s:
        return ""
    if "<untrusted_tool_result" in s:
        s = _RE.sub(r"^<untrusted_tool_result[^>]*>\s*", "", s)
        s = _RE.sub(r"\s*</untrusted_tool_result>\s*$", "", s).strip()
        brace = s.find("{")
        if brace != -1:
            s = s[brace:].strip()
    if s.startswith("{"):
        try:
            obj = json.loads(s)
        except Exception:
            obj = None
        if isinstance(obj, dict):
            if obj.get("isError") or obj.get("is_error") or obj.get("error"):
                return ""
            val = obj.get("result")
            if isinstance(val, str):
                s = val.strip()
            elif isinstance(obj.get("text"), str):
                s = obj["text"].strip()
            else:
                return ""
    if s.startswith("No answer:"):
        return ""
    return s


def _dedupe_brain_sources(sources: list[dict[str, str]]) -> list[dict[str, str]]:
    out: list[dict[str, str]] = []
    by_key: dict[tuple[str, str, str], dict[str, str]] = {}
    for src in sources:
        if not isinstance(src, dict):
            continue
        title = str(src.get("title") or "").strip()
        date = str(src.get("date") or "").strip()
        url = str(src.get("url") or "").strip()
        passage = str(src.get("passage") or "").strip()
        if not title and not url:
            continue
        key = (url.lower(), "", "") if url else (url.lower(), title.lower(), date)
        if key in by_key:
            existing = by_key[key]
            if passage:
                cur_p = existing.get("passage") or ""
                existing_parts = [p.strip() for p in cur_p.split("\n\n") if p.strip()]
                if passage not in existing_parts:
                    existing["passage"] = "\n\n".join([*existing_parts, passage[:1200] + ("…" if len(passage) > 1200 else "")])
            continue
        entry = {
            "title": title or url,
            "date": date,
            "url": url,
            "passage": passage[:1200] + ("…" if len(passage) > 1200 else ""),
        }
        by_key[key] = entry
        out.append(entry)
    return out


def extract_brain_tool_sources(tool_name: str | None, raw_result: Any, *, is_error: bool = False) -> tuple[str, list[dict[str, str]]]:
    """Parse sources returned by a Brain MCP tool's SOURCE / CHUNK TRACE (never from assistant prose)."""
    if is_error or (tool_name is not None and not is_brain_tool_name(tool_name)):
        return "", []
    text = unwrap_brain_tool_text(raw_result)
    if not text:
        return "", []
    brain = brain_name_for_tool(tool_name, text)
    lines = text.splitlines()
    start_idx = None
    for i, ln in enumerate(lines):
        if ln.strip() == "SOURCE / CHUNK TRACE":
            start_idx = i + 1
            break
    if start_idx is None:
        return brain, []

    chunks: list[tuple[str, list[str]]] = []
    cur_bullet: str | None = None
    cur_body: list[str] = []
    for i, ln in enumerate(lines[start_idx:], start_idx + 1):
        stripped = ln.strip()
        if not stripped:
            continue
        if stripped.startswith(("UNCERTAINTY:", "ADVISORY:", "BEFORE YOU ANSWER:")):
            break
        if stripped == "(no supporting source passage returned)":
            continue
        # As the Brain writes a source: its id, or an indented line under it. A bullet inside a passage has neither.
        if ln.startswith("  • ") and (" / " in ln or "".join(lines[i:i + 1]).startswith("    ")):
            if cur_bullet is not None:
                chunks.append((cur_bullet, cur_body))
            cur_bullet = stripped[2:].strip()
            cur_body = []
        elif cur_bullet is not None:
            cur_body.append(stripped)
    if cur_bullet is not None:
        chunks.append((cur_bullet, cur_body))

    parsed: list[dict[str, str]] = []
    for bullet, body in chunks:
        src_ident = bullet.split(" / ", 1)[0].strip()
        cite_line = ""
        if body:
            first = body[0]
            has_url = bool(_URL_RE.search(first))
            has_about = bool(_RE.search(r"\((?:\d{4}-\d{2}-\d{2}|[^)]*(?:saved |version ))[^)]*\)\s*(?::\s*(?:https?|file)://|\Z)", first))
            if has_url or has_about or len(body) >= 2:
                cite_line = first
        if not cite_line:
            passage = "\n".join(body).strip()
            if src_ident and src_ident != "source":
                parsed.append({"title": src_ident, "date": "", "url": "", "passage": passage})
            continue
        passage = "\n".join(body[1:]).strip()
        url = ""
        head = cite_line
        um = _RE.search(r"(?:https?|file)://\S+$", cite_line) or _URL_RE.search(cite_line)   # the Brain's link ends its line, brackets and all
        if um:
            url = um.group(0) if um.end() == len(cite_line) else um.group(0).rstrip(".,;:")
            head = cite_line[:um.start()].rstrip(" :").strip()
        date_str = ""
        title = head
        am = _RE.search(r"\s*\(([^()]+)\)\s*$", head)
        if am:
            about = am.group(1).strip()
            dm = _DATE_RE.search(about)
            if dm:
                date_str = dm.group(1)
            elif about.startswith(("saved ", "version ")):
                date_str = about
            if date_str or about.startswith(("saved ", "version ")):
                title = head[:am.start()].strip()
        if not title and src_ident and src_ident != "source":
            title = src_ident
        parsed.append({"title": title or url or "Source", "date": date_str, "url": url, "passage": passage})
    return brain, _dedupe_brain_sources(parsed)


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


def _read_compaction_target(hermes_home: Path) -> int:
    cfg_path = hermes_home / "config.yaml"
    if not cfg_path.exists():
        return 40000
    try:
        raw = yaml.safe_load(cfg_path.read_text(encoding="utf-8")) or {}
        comp = raw.get("compression") or {}
        if isinstance(comp, dict) and comp.get("threshold_tokens"):
            return int(comp["threshold_tokens"])
    except Exception:
        pass
    return 40000


def _read_brain_connections(hermes_home: Path) -> list[dict[str, Any]]:
    cfg_path = hermes_home / "config.yaml"
    if not cfg_path.exists():
        return []
    try:
        raw = yaml.safe_load(cfg_path.read_text(encoding="utf-8")) or {}
    except Exception:
        return []
    mcp = raw.get("mcp_servers")
    if not isinstance(mcp, dict):
        return []
    labels = {
        "staple_brain": "Staple's Brain",
        "warwick_brain": "Warwick's Brain",
        "mabel_brain": "MABEL's Brain",
    }
    brains: list[dict[str, Any]] = []
    for key in ("staple_brain", "warwick_brain", "mabel_brain"):
        entry = mcp.get(key)
        if isinstance(entry, dict) and entry.get("enabled", True) is not False:
            brains.append({"key": key, "label": labels[key], "read_only": True})
    return brains


def _session_usage_from_jsonl(hermes_home: Path, session_id: str, shortened_at: float = 0.0) -> tuple[int | None, int | None]:
    """Return (latest_context_tokens, session_total_tokens) from usage.jsonl for *session_id*."""
    sid = (session_id or "").strip()
    log_path = hermes_home / "plugin-data" / "jarvis-guard" / "usage.jsonl"
    if not sid or not log_path.exists():
        return None, None
    last_ctx: int | None = None
    total = 0
    seen = False
    for line in log_path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if str(row.get("session_id") or "").strip() != sid:
            continue
        seen = True
        inp = int(row.get("input_tokens") or 0)
        cr = int(row.get("cache_read_tokens") or 0)
        cw = int(row.get("cache_write_tokens") or 0)
        out = int(row.get("output_tokens") or 0)
        call_total = max(0, inp + cr + cw + out)
        total += call_total
        if call_total > 0 and (not shortened_at or float(row.get("ts") or 0) > shortened_at):   # an older call is the size before shortening
            last_ctx = call_total
    return last_ctx, (total if seen and total > 0 else None)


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
    tailnet = ipaddress.ip_network("100.64.0.0/10")
    return ip.is_loopback or ip.is_private or (ip.version == 4 and ip in tailnet)


def _parse_http_origin(raw: str) -> str:
    """Return canonical ``scheme://netloc`` for a valid HTTP(S) origin/URL, else ``""``."""
    val = (raw or "").strip()
    if not val or any(ord(c) <= 32 or ord(c) >= 127 or c in "\\,?#%" for c in val):
        return ""
    try:
        p = urlsplit(val)
    except ValueError:
        return ""
    if p.scheme not in ("http", "https") or not p.hostname or p.username is not None or p.password is not None or p.netloc.endswith(":"):
        return ""
    if p.path not in ("", "/") or p.query or p.fragment:
        return ""
    return f"{p.scheme}://{p.netloc}"


def resolve_hermes_public_origin(hermes_home: Path, explicit: str | None = None) -> str:
    """Return Hermes's own public origin from ``webapp.public_url`` (never guessing loopback)."""
    if explicit is not None:
        origin = _parse_http_origin(explicit)
        if not origin:
            raise ValueError(f"Invalid Hermes public origin {explicit!r}; expected http(s)://host[:port]")
        return origin

    candidates = [hermes_home / "config.yaml"]
    if hermes_home.parent.name == "profiles":
        candidates.append(hermes_home.parent.parent / "config.yaml")

    for cfg_path in candidates:
        if not cfg_path.exists():
            continue
        try:
            raw_cfg = yaml.safe_load(cfg_path.read_text(encoding="utf-8")) or {}
        except Exception as exc:
            raise ValueError(f"Could not read Hermes config {cfg_path}: {exc}") from exc
        if not isinstance(raw_cfg, dict):
            continue
        webapp_cfg = raw_cfg.get("webapp")
        if isinstance(webapp_cfg, dict) and webapp_cfg.get("public_url") is not None:
            raw_url = str(webapp_cfg.get("public_url") or "").strip()
            origin = _parse_http_origin(raw_url)
            if not origin:
                raise ValueError(f"Invalid webapp.public_url {raw_url!r} in {cfg_path}")
            return origin

    raise ValueError(
        "Missing Hermes public origin: set webapp.public_url in Hermes config.yaml "
        "(or pass --hermes-public-origin)."
    )


def is_same_screen_origin(headers: Any, host_header: str, scheme: str) -> bool:
    """Verify Origin (and Sec-Fetch-Site) match this screen's own Host before any proxy rewrite."""
    fetch_site = (headers.get("sec-fetch-site") or "").strip().lower()
    if fetch_site and fetch_site not in ("same-origin", "none"):
        return False

    origin = (headers.get("origin") or "").strip()
    expected_http_scheme = "https" if scheme in ("https", "wss") else "http"
    host = (host_header or "").strip().lower()
    if not origin:
        referer = (headers.get("referer") or "").strip()
        if not referer:
            return True
        try:
            ref_p = urlsplit(referer)
            return bool(ref_p.netloc and host and ref_p.netloc.lower() == host)
        except ValueError:
            return False

    try:
        p = urlsplit(origin)
    except ValueError:
        return False
    if p.scheme not in ("http", "https") or not p.hostname or p.username is not None or p.password is not None or p.path:
        return False
    if not host or p.netloc.lower() != host:
        return False
    return p.scheme == expected_http_scheme


def has_dotdot_path(raw_path: str) -> bool:
    """Detect '..' path segments across raw, single-encoded, or double-encoded URL paths."""
    cur = raw_path or ""
    for _ in range(4):
        norm = cur.replace("\\", "/")
        for seg in norm.split("/"):
            if seg == ".." or ".." in seg:
                return True
        decoded = unquote(cur)
        if decoded == cur:
            break
        cur = decoded
    norm = cur.replace("\\", "/")
    return any(seg == ".." or ".." in seg for seg in norm.split("/"))


def mcp_board_call(
    board_url: str, token: str, tool_name: str, arguments: dict[str, Any] | None = None, *, read: Callable[[str], Any] | None = None,
) -> Any:
    """Call read-only jarvis-board MCP directly (zero local board copy). `read` takes the raw answer in place of the usual reading."""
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
    if read is not None:
        return read(raw)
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


def _format_utc_ts(raw_ts: Any) -> str:
    if raw_ts is None or raw_ts == "":
        return "Not shortened yet"
    try:
        val = float(raw_ts)
    except (TypeError, ValueError):
        return str(raw_ts)
    if val <= 0:
        return "Not shortened yet"
    return datetime.fromtimestamp(val, tz=timezone.utc).strftime("%Y-%m-%d %H:%M UTC")


def _brain_of_model(model: Any) -> str:
    return "Gemini" if "gemini" in str(model or "").lower() else "Claude"


def _infer_brain_from_text(txt: str) -> str:
    """The brain that signed this answer. Empty if it isn't signed: the chat's present brain may not be the one that gave it."""
    low = (txt or "").lstrip().lstrip("*").lower()
    return "Gemini" if low.startswith("gemini:") else "Claude" if low.startswith("claude:") else ""


_MERGED_PRIOR_HEADER = "[PRIOR CONTEXT — for reference only; not a new message]"
_MERGED_SUMMARY_DELIM = "[END OF PRIOR CONTEXT — COMPACTION SUMMARY BELOW]"
_COMPACTION_NOTE_HEADER = "[CONTEXT COMPACTION"
_SUMMARY_END_MARKERS = (
    "--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---",
    "--- END OF CONTEXT SUMMARY ---",
)


def _is_compressed_summary_flag(val: Any) -> bool:
    if val is None or isinstance(val, bool):
        return bool(val)
    if isinstance(val, (int, float)):
        return val != 0
    s = str(val).strip().lower()
    return bool(s) and s not in ("0", "false", "no", "null", "none")


def _unwrap_compressed_summary_text(txt: str, compressed_summary: Any) -> str:
    """Hide Hermes's own hand-over note (_compressed_summary truthy), keeping any real prior/live ask inside a merged carrier."""
    if not _is_compressed_summary_flag(compressed_summary):
        return txt
    # Hermes gives its marker a line to itself. The same words inside Warwick's own sentence are just text.
    def split_at(text: str, markers: tuple[str, ...]) -> tuple[str, str] | None:
        marker = "(?:" + "|".join(map(re.escape, markers)) + ")"
        found = re.search(rf"^[ \t]*{marker}[ \t]*\r?$", text, re.M) or re.search(marker, text)
        return (text[:found.start()].strip(), text[found.end():].strip()) if found else None

    cur = txt.strip()
    for _ in range(8):
        merged = split_at(cur, (_MERGED_SUMMARY_DELIM,))
        if merged is not None and cur.startswith(_MERGED_PRIOR_HEADER):
            cur = merged[0][len(_MERGED_PRIOR_HEADER):].strip()
        else:
            note = split_at(cur, _SUMMARY_END_MARKERS)
            cur = note[1] if note is not None else ""
        if not cur.startswith((_MERGED_PRIOR_HEADER, _COMPACTION_NOTE_HEADER)):
            break   # what's left is what was really said; go round again only for an older note inside this one
    return cur


def _shorten_record_path(hermes_home: Path) -> Path:
    return hermes_home / "plugin-data" / "jarvis-screen" / "last-shortened.json"


def _remember_shortened(hermes_home: Path, active_session_id: str, at: float) -> None:
    """Hermes stores no time for a shortening, so the screen keeps the one it saw finish, with the summary it made."""
    thread = _read_shared_thread(hermes_home, active_session_id=active_session_id)
    if not thread["session_id"]:
        return
    path = _shorten_record_path(hermes_home)
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps({"session_id": thread["session_id"], "summary_id": thread["summary_id"], "at": at}), encoding="utf-8")
        tmp.replace(path)
    except OSError:
        pass   # the page then says the time isn't known


def _note_spoken_line(hermes_home: Path, asked: float, first_s: float | None, total_s: float, result: str) -> None:
    """One record for each spoken line (#457): when it was asked for, how long it took and how it ended. Never its words or its chat."""
    path = hermes_home / "plugin-data" / "jarvis-screen" / "voice-times.jsonl"

    def stamp(at: float) -> str:
        return datetime.fromtimestamp(at, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    def is_kept(line: str) -> bool:
        try:
            return json.loads(line)["at"] >= oldest
        except (ValueError, KeyError, TypeError):
            return False

    def add(to: Path, text: str) -> None:
        with open(os.open(to, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600), "a", encoding="utf-8") as f:
            f.write(text)

    try:
        oldest = stamp(time.time() - VOICE_TIMES_DAYS * 86400)
        path.parent.mkdir(parents=True, exist_ok=True)
        if path.exists():
            with path.open(encoding="utf-8") as f:
                due = not is_kept(f.readline())
            if due:
                tmp = path.with_suffix(".tmp")
                tmp.unlink(missing_ok=True)
                add(tmp, "".join(x for x in path.read_text(encoding="utf-8").splitlines(keepends=True) if is_kept(x)))
                tmp.replace(path)
        cut = False
        if path.exists() and path.stat().st_size:
            with path.open("rb") as f:
                f.seek(-1, os.SEEK_END)
                cut = f.read(1) != b"\n"   # the last record was never finished, so start on a new line
        add(path, ("\n" if cut else "") + json.dumps({"at": stamp(asked), "first_s": first_s, "total_s": total_s, "result": result}) + "\n")
    except (OSError, ValueError):
        pass   # JARVIS speaks with or without the record


class _SpokenLine(StreamingResponse):
    """Tells `ended` when the line is over, however it ended: a page can leave before the first sound, or before the sound is even asked for."""
    ended: Callable[[], None]

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            self.ended()


def _recorded_shortened_at(hermes_home: Path, session_id: str, summary_id: int | None) -> float | None:
    """When the newest shortening finished, if this screen saw it. A later summary means Hermes has shortened the chat again since."""
    try:
        rec = json.loads(_shorten_record_path(hermes_home).read_text(encoding="utf-8"))
        if summary_id is not None and rec["session_id"] == session_id and rec["summary_id"] == summary_id:
            return float(rec["at"])
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return None


def _size_known_from(conn: sqlite3.Connection, session_id: str, summary_id: int | None, not_before: Any, recorded_at: float | None) -> float:
    """The time after which a call certainly measured the shortened chat. Infinity until there has been such a call."""
    if summary_id is None or not_before is None:   # not shortened, or carried on in a new session with only its own calls
        return 0.0
    if recorded_at is not None:
        return recorded_at
    # Hermes shortened it by itself, so no time was kept. The first message later than all the earlier ones came after it.
    row = conn.execute(
        "SELECT role, timestamp FROM messages WHERE session_id = ? AND id > ? AND timestamp > ? ORDER BY id LIMIT 1",
        (session_id, summary_id, not_before),
    ).fetchone()
    if row is None:
        return float("inf")
    return float(row[1]) - (0 if row[0] == "user" else 1)   # an answer is saved a few milliseconds after its own call


def _last_shortened_label(summary_id: int | None, recorded_at: float | None, not_before: Any, carried_on_at: Any) -> str:
    """The time the chat was shortened if anyone recorded it, else that it isn't known. A message's own time is never it."""
    if summary_id is None:
        return _format_utc_ts(carried_on_at)
    if recorded_at is not None:
        return _format_utc_ts(recorded_at)
    if not_before is None:
        return _format_utc_ts(carried_on_at) if carried_on_at else "unknown"
    return f"Time not known, after {_format_utc_ts(not_before)}"


_SHORTEN_DIVIDER_TEXT = "Chat shortened here. JARVIS now works from a summary of what's above."


_NO_TITLE = "Chat with no title"


def _own_chats(conn: sqlite3.Connection) -> list[dict[str, Any]] | None:
    """Warwick's chats on this screen, last used first. None if this state.db doesn't record where a chat began.

    A chat Hermes shortened into a new session is one chat. Hidden or archived anywhere along the way counts for all of it."""
    cols = {r[1] for r in conn.execute("PRAGMA table_info(sessions)").fetchall()}
    want = ("id", "created_source", "parent_session_id", "end_reason", "title", "started_at", "last_activity_at", "hidden", "archived")
    if "created_source" not in cols:
        return None
    rows = {r[0]: dict(zip(want, r)) for r in conn.execute(f"SELECT {', '.join(c if c in cols else 'NULL' for c in want)} FROM sessions")}
    summary = "AND COALESCE(_compressed_summary, 0) = 0" if "_compressed_summary" in {r[1] for r in conn.execute("PRAGMA table_info(messages)")} else ""
    said = {r[0] for r in conn.execute(f"SELECT DISTINCT session_id FROM messages WHERE role = 'user' {summary}")}
    carried_on = {r["parent_session_id"] for r in rows.values() if (rows.get(r["parent_session_id"]) or {}).get("end_reason") == "compression"}
    chats = []
    for tip in rows.values():
        if tip["id"] in carried_on:
            continue
        chain = [tip]
        while (up := rows.get(chain[-1]["parent_session_id"])) and up["end_reason"] == "compression" and up not in chain:
            chain.append(up)
        if chain[-1]["parent_session_id"] or any(r["created_source"] != "desktop" or r["hidden"] or r["archived"] for r in chain):
            continue   # a side chat an agent started from another one, another surface's, or put away
        if not any(r["id"] in said for r in chain):
            continue
        titles = (str(r["title"] or "").strip() for r in chain)
        chats.append({
            "id": tip["id"],
            "title": next((t for t in titles if t and not t.startswith((_COMPACTION_NOTE_HEADER, _MERGED_PRIOR_HEADER))), _NO_TITLE),
            "at": tip["last_activity_at"] or tip["started_at"],
            "ids": [r["id"] for r in chain],
        })
    return sorted(chats, key=lambda c: c["at"] or 0, reverse=True)


def _list_own_chats(hermes_home: Path) -> list[dict[str, Any]]:
    db = hermes_home / "state.db"
    if not db.exists():
        return []
    conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    try:
        return _own_chats(conn) or []
    finally:
        conn.close()


def _chat_is_empty(hermes_home: Path, session_id: str) -> bool:
    """Nothing has been said in this chat yet. Raises sqlite3.Error if the chats can't be read."""
    db = hermes_home / "state.db"
    if not db.exists():
        return True
    conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    try:
        if conn.execute("SELECT 1 FROM sessions WHERE id = ?", (session_id,)).fetchone() is None:
            return True   # not saved yet
    finally:
        conn.close()
    thread = _read_shared_thread(hermes_home, active_session_id=session_id)
    if thread["db_error"]:
        raise sqlite3.OperationalError(thread["db_error"])
    return not thread["messages"]


def _open_own_chat(hermes_home: Path, chat_id: str, limit: int = 40) -> dict[str, Any] | None:
    """One of Warwick's chats and what was said in it, or None if it isn't in his list. Any id the chat has had finds it."""
    chat = next((c for c in _list_own_chats(hermes_home) if chat_id in c["ids"]), None)
    if chat is None:
        return None
    thread = _read_shared_thread(hermes_home, limit, active_session_id=chat["id"])
    return {**chat, "brain": _brain_of_model(thread.get("model")), "messages": thread["messages"]}


def _read_shared_thread(hermes_home: Path, limit: int = 40, *, active_session_id: str = "", shortened_at: float | None = None) -> dict[str, Any]:
    """Read the latest active JARVIS thread from Hermes's existing state.db (read-only)."""
    db = hermes_home / "state.db"
    if not db.exists():
        return {"session_id": "", "messages": [], "last_shortened": "Not shortened yet", "chat_tokens": None, "thread_tokens": None, "db_error": ""}
    conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    try:
        sess_cols = {r[1] for r in conn.execute("PRAGMA table_info(sessions)").fetchall()}
        parent_col = "parent_session_id" if "parent_session_id" in sess_cols else "NULL AS parent_session_id"
        started_col = "started_at" if "started_at" in sess_cols else "NULL AS started_at"
        tok_cols = [c for c in ("input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens") if c in sess_cols]
        tok_expr = " + ".join(f"COALESCE({c}, 0)" for c in tok_cols) if tok_cols else "0"
        row = None
        found_active = False
        if active_session_id:
            row = conn.execute(
                f"SELECT id, model, title, {parent_col}, {started_col}, ({tok_expr}) FROM sessions WHERE id = ? LIMIT 1",
                (active_session_id,),
            ).fetchone()
            found_active = row is not None
            seen_ids = {active_session_id}
            while row is not None and "parent_session_id" in sess_cols and (   # a helper's chat also has a parent, but isn't this one carried on
                "end_reason" not in sess_cols or conn.execute("SELECT end_reason FROM sessions WHERE id = ?", (row[0],)).fetchone()[0] == "compression"
            ):   # shortening can carry the chat on in a new session: follow it
                child = conn.execute(
                    f"SELECT id, model, title, {parent_col}, {started_col}, ({tok_expr}) FROM sessions WHERE parent_session_id = ? ORDER BY started_at DESC LIMIT 1",
                    (row[0],),
                ).fetchone()
                if child is None or child[0] in seen_ids:
                    break
                seen_ids.add(child[0])
                row = child
        own = _own_chats(conn) if row is None else None
        if own:   # nothing open: carry on with the chat used last, never a hidden one or another agent's
            row = conn.execute(f"SELECT id, model, title, {parent_col}, {started_col}, ({tok_expr}) FROM sessions WHERE id = ?", (own[0]["id"],)).fetchone()
        if row is None and own is None:
            row = conn.execute(
                f"SELECT s.id, s.model, s.title, {parent_col.replace('parent_session_id', 's.parent_session_id') if 'parent_session_id' in sess_cols else 'NULL'}, "
                f"{started_col.replace('started_at', 's.started_at') if 'started_at' in sess_cols else 'NULL'}, "
                f"({ ' + '.join(f'COALESCE(s.{c}, 0)' for c in tok_cols) if tok_cols else '0' }) "
                "FROM sessions s "
                "WHERE EXISTS (SELECT 1 FROM messages m WHERE m.session_id = s.id AND m.role IN ('user', 'assistant') AND (COALESCE(m.active, 1) = 1 OR COALESCE(m.compacted, 0) = 1)) "
                "ORDER BY s.started_at DESC LIMIT 1"
            ).fetchone()
        if row is None and own is None:
            row = conn.execute(
                f"SELECT id, model, title, {parent_col}, {started_col}, ({tok_expr}) FROM sessions ORDER BY started_at DESC LIMIT 1"
            ).fetchone()
        if not row:
            return {"session_id": "", "messages": [], "last_shortened": "Not shortened yet", "chat_tokens": None, "thread_tokens": None, "db_error": ""}
        sid, model, title, parent_sid, started_at, sess_tok_sum = row
        msg_cols = {r[1] for r in conn.execute("PRAGMA table_info(messages)").fetchall()}
        tool_col = "tool_name" if "tool_name" in msg_cols else "NULL AS tool_name"
        comp_col = "_compressed_summary" if "_compressed_summary" in msg_cols else "0 AS _compressed_summary"
        active_col = "COALESCE(active, 1)" if "active" in msg_cols else "1"
        compacted_col = "COALESCE(compacted, 0)" if "compacted" in msg_cols else "0"
        uid_col = "message_uid" if "message_uid" in msg_cols else "NULL AS message_uid"
        finish_col = "finish_reason" if "finish_reason" in msg_cols else "NULL AS finish_reason"
        fetch_limit = max(int(limit) * 12, 400)
        msgs = conn.execute(
            f"SELECT role, content, timestamp, {tool_col}, {comp_col}, {active_col}, {compacted_col}, {uid_col}, {finish_col} FROM messages WHERE session_id = ? "
            "AND role IN ('user', 'assistant', 'tool') AND (COALESCE(active, 1) = 1 OR COALESCE(compacted, 0) = 1) "
            "ORDER BY id DESC LIMIT ?",
            (sid, fetch_limit),
        ).fetchall()
        msgs.reverse()
        comp_cond = (
            "(typeof(_compressed_summary) IN ('integer', 'real') AND _compressed_summary != 0) OR "
            "(typeof(_compressed_summary) = 'text' AND length(trim(_compressed_summary)) > 0 AND lower(trim(_compressed_summary)) NOT IN ('0', 'false', 'no'))"
        ) if "_compressed_summary" in msg_cols else "COALESCE(compacted, 0) = 1"
        # Row ids are the order rows were written; times aren't, as shortening copies the kept messages in again with their old ones.
        # So everything written before the newest summary was said before that shortening.
        summary_id = conn.execute(f"SELECT MAX(id) FROM messages WHERE session_id = ? AND ({comp_cond})", (sid,)).fetchone()[0]
        not_before = conn.execute("SELECT MAX(timestamp) FROM messages WHERE session_id = ? AND id < ?", (sid, summary_id)).fetchone()[0] if summary_id is not None else None
        tok_row = conn.execute(
            "SELECT SUM(token_count), COUNT(token_count) FROM messages "
            "WHERE session_id = ? AND COALESCE(active, 1) = 1 AND COALESCE(compacted, 0) = 0",
            (sid,),
        ).fetchone()
        live_uids: set[str] = set()
        live_fallback_keys: set[tuple[str, str, Any]] = set()
        for role, content, ts, _tool_name, compressed_summary, act, cmp, uid, _finish in msgs:
            if role not in ("user", "assistant"):
                continue
            if int(act or 0) == 1 and int(cmp or 0) == 0:
                unwrapped = _unwrap_compressed_summary_text(str(content or "").strip(), compressed_summary)
                if not unwrapped:
                    continue
                uid_str = str(uid or "").strip()
                if uid_str:
                    live_uids.add(uid_str)
                else:
                    live_fallback_keys.add((role, unwrapped, ts))
        items: list[dict[str, Any]] = []   # in the order they were said; Hermes may keep the opening ones live too
        just_moved = False
        in_full: list[bool] = []   # for each item: does JARVIS still have it in full, or only a summary of it?
        seen_msg_keys: set[tuple[Any, ...]] = set()
        seen_tool_keys: set[tuple[Any, ...]] = set()
        pending_brain_sources: list[dict[str, str]] = []
        pending_brain_names: list[str] = []
        turn_answer: dict[str, Any] | None = None   # as on the live screen, a turn's sources go with its last words
        for role, content, ts, tool_name, compressed_summary, act, cmp, uid, finish in msgs:
            raw_txt = str(content or "").strip()
            uid_str = str(uid or "").strip()
            if role == "tool":
                t_key: tuple[Any, ...] = ("uid", uid_str) if uid_str else ("tool", str(tool_name or ""), raw_txt, ts)
                if t_key in seen_tool_keys:
                    continue
                seen_tool_keys.add(t_key)
                if is_brain_tool_name(tool_name):
                    b_name, b_srcs = extract_brain_tool_sources(tool_name, raw_txt)
                    if b_name:
                        pending_brain_names.append(b_name)
                    if b_srcs:
                        pending_brain_sources.extend(b_srcs)
                continue
            txt = _unwrap_compressed_summary_text(raw_txt, compressed_summary)
            if not txt:
                continue
            m_key: tuple[Any, ...] = ("uid", uid_str) if uid_str else ("msg", role, txt, ts)
            if m_key in seen_msg_keys:
                if role == "assistant":
                    pending_brain_sources = []
                    pending_brain_names = []
                continue
            seen_msg_keys.add(m_key)
            in_live = (uid_str in live_uids) if uid_str else ((role, txt, ts) in live_fallback_keys or (int(act or 0) == 1 and int(cmp or 0) == 0))
            if role == "user" and txt.startswith(MODEL_MARKER):   # Hermes's note to the brain, not something Warwick said
                just_moved = True
                continue
            if just_moved and role == "user":   # asked again of Claude when Gemini's sign-in had run out: once is enough to read
                failed = len(items) > 1 and items[-1]["role"] == "assistant" and items[-1]["text"] == FAILED_TURN
                asked = items[-2 if failed else -1] if items else {}
                if asked.get("role") == "user" and asked["text"] == txt:
                    if failed:
                        items.pop()
                        in_full.pop()
                    in_full[-1] = in_full[-1] or in_live   # either asking will do
                    just_moved, turn_answer = False, None
                    continue
            just_moved = False
            in_full.append(in_live)
            if role == "user":
                pending_brain_sources = []
                pending_brain_names = []
                turn_answer = None
                items.append({"role": role, "text": txt, "ts": ts, "sources": [], "brain_sources": []})
                continue
            sources = list(dict.fromkeys(CARD_ID_RE.findall(txt))) if role == "assistant" else []
            brain_sources = _dedupe_brain_sources(pending_brain_sources) if role == "assistant" else []
            brain_source_name = combine_brain_names(pending_brain_names) if (role == "assistant" and brain_sources) else ""
            if turn_answer is not None:
                turn_answer["brain_sources"] = []
                turn_answer.pop("brain_source_name", None)
            item: dict[str, Any] = {"role": role, "text": txt, "ts": ts, "sources": sources, "brain_sources": brain_sources}
            if brain_source_name:
                item["brain_source_name"] = brain_source_name
            if role == "assistant":
                item["brain"] = _infer_brain_from_text(txt)
                if finish == "interrupted":
                    item["stopped"] = True
                turn_answer = item
            items.append(item)
        if False in in_full:   # just after the last message shown that JARVIS only has a summary of
            line_at = len(in_full) - in_full[::-1].index(False)
            items.insert(line_at, {"role": "note", "kind": "shorten", "text": _SHORTEN_DIVIDER_TEXT})
        if len(items) > limit:
            items = items[-limit:]
            if items and items[0].get("kind") == "shorten":
                items = items[1:]
        recorded_at = _recorded_shortened_at(hermes_home, str(sid or ""), summary_id)
        last_short = _last_shortened_label(summary_id, recorded_at, not_before, started_at if parent_sid else None)
        size_from = max(shortened_at or 0.0, _size_known_from(conn, str(sid or ""), summary_id, not_before, recorded_at))
        jsonl_ctx, jsonl_total = _session_usage_from_jsonl(hermes_home, str(sid or ""), size_from)
        db_msg_tokens = int(tok_row[0]) if (tok_row and tok_row[1] and tok_row[0] is not None) else None
        chat_tokens = db_msg_tokens if db_msg_tokens is not None else jsonl_ctx
        db_sess_tokens = int(sess_tok_sum) if (sess_tok_sum is not None and int(sess_tok_sum) > 0) else None
        thread_tokens = db_sess_tokens if db_sess_tokens is not None else jsonl_total   # the live messages' size is another measure
        if active_session_id and not found_active:   # a fresh chat not saved yet: these figures would be the old chat's
            last_short, chat_tokens, thread_tokens = "unknown", None, None
        return {
            "session_id": str(sid or ""),
            "model": str(model or "claude-sonnet-5-5"),
            "title": str(title or ""),
            "last_shortened": last_short,
            "summary_id": summary_id,
            "chat_tokens": chat_tokens,
            "thread_tokens": thread_tokens,
            "db_error": "",
            "messages": items,
        }
    except sqlite3.Error as exc:
        return {
            "session_id": "",
            "messages": [],
            "last_shortened": "unknown",
            "chat_tokens": None,
            "thread_tokens": None,
            "db_error": f"Could not read JARVIS chat history (state.db): {exc}",
        }
    finally:
        conn.close()


def _http_to_ws_url(http_url: str) -> str:
    if http_url.startswith("https://"):
        return "wss://" + http_url[len("https://"):]
    if http_url.startswith("http://"):
        return "ws://" + http_url[len("http://"):]
    return http_url


def _rewrite_set_cookie_for_scheme(val: str, scheme: str) -> str:
    if scheme == "https":
        return val
    parts = [p for p in val.split(";") if p.strip().lower() != "secure"]
    return "; ".join(parts)


class _SharedScreenHub:
    """Shares one live upstream /api/ws session across all open desktop/phone tabs."""

    def __init__(self, upstream_ws_base: str, webapp_url: str) -> None:
        self.upstream_ws_base = upstream_ws_base
        self.webapp_url = webapp_url
        self.clients: set[WebSocket] = set()
        self.upstream: Any = None
        self.upstream_task: asyncio.Task | None = None
        self.connect_lock = asyncio.Lock()
        self.session_lock = asyncio.Lock()
        self.live_session_id: str = ""
        self.stored_session_id: str = ""
        self.execution_generation: int | None = None
        self.revision: int | None = None
        self.pending_rpc: dict[int, tuple[WebSocket, Any]] = {}
        self.submit_rpc_uids: set[int] = set()
        self.interrupt_rpc_uids: set[int] = set()
        self.mutate_rpc_uids: set[int] = set()
        self.shortened_at: float = 0.0
        self.on_shortened: Callable[[str, float], None] | None = None
        self.compress_in_flight: bool = False
        self.compress_state: str = "idle"
        self.compress_message: str = ""
        self.compress_started_at: float = 0.0
        self.compress_rpc_uid: int | None = None
        self.pending_futures: dict[int, asyncio.Future] = {}
        self.next_uid: int = 1
        self.last_prompt_ws: WebSocket | None = None
        self.turn_aside: bool = False   # JARVIS has said it is looking something up, once for each answer
        self.turn_words: str = ""   # the answer so far, since the last look-up
        self.turn_said: str = ""   # how much of that has gone to be spoken
        self.turn_settled: bool = False   # nothing more to say until the answer is finished
        self.turn_in_flight: bool = False
        self.inflight_user_text: str = ""
        self.turn_brain_sources: list[dict[str, str]] = []
        self.turn_brain_names: list[str] = []
        self.turn_stopped: bool = False
        self.turn_asks: list[str] = []   # what has been asked since the last answer
        self.last_ask: str = ""
        self.moving: asyncio.Task | None = None   # Gemini's sign-in has run out, and the chat is on its way to Claude
        self.move_stopped: bool = False
        self.moved: bool = False   # once for each question
        self.event_seq: int = 0
        self.recent_events: list[dict[str, Any]] = []
        self.left_sids: set[str] = set()   # chats this connection has moved on from: their late words go nowhere
        self.rpc_sids: dict[int, str] = {}
        self.open_chat: Callable[[str], dict[str, Any] | None] | None = None
        self.is_empty: Callable[[str], bool] | None = None
        self.crumpet: CrumpetRelay | None = None   # only when its key is set

    def _move_to(self, session_id: str) -> None:
        """Another chat is now the shared one. Nothing known about the last one may be taken for this one's."""
        if self.live_session_id and self.live_session_id != session_id:
            self.left_sids.add(self.live_session_id)
        self.left_sids.discard(session_id)
        self.execution_generation = None
        self.revision = None
        self.turn_in_flight = False
        self.turn_stopped = False
        self.turn_asks, self.last_ask, self.moved = [], "", False
        self.inflight_user_text = ""
        self.turn_brain_sources = []
        self.turn_brain_names = []
        self.shortened_at = 0.0
        if not self.compress_in_flight:
            self.compress_state = "idle"
            self.compress_message = ""

    def _adopt_meta(self, obj: Any) -> None:
        if not isinstance(obj, dict):
            return
        gen = obj.get("execution_generation")
        if isinstance(gen, int) and not isinstance(gen, bool):
            self.execution_generation = gen if self.execution_generation is None else max(self.execution_generation, gen)
        rev = obj.get("revision")
        if isinstance(rev, int) and not isinstance(rev, bool):
            self.revision = rev if self.revision is None else max(self.revision, rev)

    def _record_event(self, evt_type: str, session_id: str, payload: dict[str, Any]) -> int:
        self.event_seq += 1
        seq = self.event_seq
        replay_payload = dict(payload)
        if evt_type == "message.complete":
            replay_payload["speak"] = False
        self.recent_events.append({
            "seq": seq,
            "type": evt_type,
            "session_id": session_id,
            "payload": replay_payload,
        })
        if len(self.recent_events) > 100:
            self.recent_events = self.recent_events[-100:]
        return seq

    async def _say_early(self, payload: dict[str, Any]) -> bool:
        """Something to say before the answer is finished. Only for the device that asked, as with the answer."""
        if self.last_prompt_ws not in self.clients:
            return False
        try:
            await self.last_prompt_ws.send_text(json.dumps({"jsonrpc": "2.0", "method": "event", "params": {
                "type": "jarvis.aside", "session_id": self.live_session_id, "payload": payload}}))
        except Exception:
            pass
        return True

    async def _move_to_claude(self, sid: str, text: str) -> None:
        """Gemini's sign-in has run out: move this chat to Claude, say so, and ask Claude the same question once."""
        ok = False
        try:
            for wait in (0.3, 0.7, 1.5, 0):   # Hermes may still be finishing the turn that failed
                res = (await self.call_upstream("config.set", {"session_id": sid, "key": "model", "value": CLAUDE_ROUTE})).get("result")
                ok = isinstance(res, dict) and res.get("value") == CLAUDE_MODEL and not res.get("confirm_required")
                if ok or self.move_stopped:
                    break
                await asyncio.sleep(wait)
            if ok and not self.move_stopped:
                await self.broadcast_event("jarvis.moved", {"text": MOVED_LINE}, record=True)
                await self._say_early({"text": MOVED_LINE, "must": True})
                self.turn_brain_sources, self.turn_brain_names = [], []
                self.turn_words, self.turn_said, self.turn_settled = "", "", False
                self.turn_aside = True   # that line does instead of the look-up one
                ok = not (await self.call_upstream("prompt.submit", {"session_id": sid, "text": text, "queued": True})).get("error")
        except Exception:
            ok = False
        finally:
            self.moving = None
        if self.upstream is None or self.live_session_id != sid or (ok and not self.move_stopped):
            return
        self.turn_in_flight = self.turn_stopped = False
        self.turn_asks, self.inflight_user_text = [], ""
        if self.move_stopped:
            await self.broadcast_event("message.complete", {"text": "", "status": "interrupted", "speak": False}, record=True)
        else:
            await self.broadcast_event("turn.error", {"message": NOT_MOVED_LINE}, record=True)
        if not self.clients:
            asyncio.create_task(self.close_if_idle())

    async def ensure_upstream(self, target: str, fwd_headers: dict[str, str], offered: list[str]) -> str | None:
        async with self.connect_lock:
            if self.upstream is not None and getattr(self.upstream, "close_code", None) is None:
                return getattr(self.upstream, "subprotocol", None)
            self.upstream = await websockets.connect(
                target,
                additional_headers=fwd_headers,
                subprotocols=[websockets.Subprotocol(p) for p in offered] if offered else None,
                max_size=None,
            )
            self.upstream_task = asyncio.create_task(self._read_upstream_loop(self.upstream))
            return getattr(self.upstream, "subprotocol", None)

    async def _read_upstream_loop(self, upstream: Any) -> None:
        try:
            async for frame in upstream:
                if isinstance(frame, bytes):
                    for ws in list(self.clients):
                        try:
                            await ws.send_bytes(frame)
                        except Exception:
                            pass
                    continue
                try:
                    msg = json.loads(frame)
                except ValueError:
                    await self.broadcast_raw(frame)
                    continue

                uid = msg.get("id")
                if uid is not None and uid in self.pending_futures:
                    fut = self.pending_futures.pop(uid)
                    if not fut.done():
                        fut.set_result(msg)
                    continue
                left = self.rpc_sids.pop(uid, "") in self.left_sids if uid is not None else False
                has_pending = uid is not None and uid in self.pending_rpc
                is_submit = uid is not None and uid in self.submit_rpc_uids
                is_interrupt = uid is not None and uid in self.interrupt_rpc_uids
                is_mutate = uid is not None and uid in self.mutate_rpc_uids
                if has_pending or is_submit or is_interrupt or is_mutate:
                    target_ws, orig_id = self.pending_rpc.pop(uid, (None, None))
                    self.submit_rpc_uids.discard(uid)
                    self.interrupt_rpc_uids.discard(uid)
                    self.mutate_rpc_uids.discard(uid)
                    if is_submit and msg.get("error"):
                        self.turn_in_flight = False
                        self.inflight_user_text = ""
                        self.turn_asks = self.turn_asks[:-1]
                    if is_interrupt and not msg.get("error"):
                        self.turn_stopped = True
                        self.turn_in_flight = False
                    res = msg.get("result")
                    if isinstance(res, dict) and not left:
                        self._adopt_meta(res)
                        if res.get("session_id"):
                            self.live_session_id = str(res["session_id"])
                            if res.get("stored_session_id"):
                                self.stored_session_id = str(res["stored_session_id"])
                    is_compress_reply = (uid == self.compress_rpc_uid) or (is_mutate and self.compress_in_flight and self.compress_rpc_uid is None)
                    if is_mutate and is_compress_reply:
                        self.compress_in_flight = False
                        self.compress_rpc_uid = None
                        if msg.get("error"):
                            err_obj = msg.get("error")
                            err_txt = str(err_obj.get("message") if isinstance(err_obj, dict) else err_obj or "Could not shorten chat")
                            self.compress_state = "error"
                            self.compress_message = err_txt
                            await self.broadcast_event(
                                "session.shorten",
                                {"state": "error", "message": err_txt, "error": err_txt},
                                record=True,
                            )
                        elif isinstance(res, dict) and res.get("status") == "noop":
                            self.compress_state = "noop"
                            self.compress_message = "Nothing to shorten yet"
                            await self.broadcast_event(
                                "session.shorten",
                                {"state": "noop", "message": self.compress_message},
                                record=True,
                            )
                        else:
                            self.shortened_at = datetime.now(timezone.utc).timestamp()
                            if self.on_shortened is not None:
                                self.on_shortened(self.stored_session_id, self.shortened_at)
                            self.compress_state = "done"
                            self.compress_message = _SHORTEN_DIVIDER_TEXT
                            await self.broadcast_event(
                                "session.shorten",
                                {
                                    "state": "done",
                                    "message": _SHORTEN_DIVIDER_TEXT,
                                    "last_shortened": _format_utc_ts(self.shortened_at),
                                    "result": res if isinstance(res, dict) else {},
                                },
                                record=True,
                            )
                    elif is_mutate and isinstance(res, dict) and res.get("status") != "noop":
                        self.shortened_at = datetime.now(timezone.utc).timestamp()
                    if has_pending and target_ws in self.clients:
                        msg["id"] = orig_id
                        try:
                            await target_ws.send_text(json.dumps(msg))
                        except Exception:
                            pass
                    if is_interrupt and not msg.get("error"):
                        await self.broadcast_event("turn.stopped", {}, skip=target_ws)
                    if is_mutate and not has_pending and not self.clients and not self.turn_in_flight:
                        asyncio.create_task(self.close_if_idle())
                    continue

                if msg.get("method") == "event" and isinstance(msg.get("params"), dict):
                    params = msg["params"]
                    evt_type = str(params.get("type") or "")
                    payload = dict(params.get("payload") or {})
                    if str(params.get("session_id") or "") in self.left_sids:
                        continue
                    self._adopt_meta(params)
                    self._adopt_meta(payload)
                    sid = str(params.get("session_id") or self.live_session_id)
                    if evt_type in ("error", "message.complete") and gemini_signed_out(payload):
                        if self.moving is not None or (evt_type == "error" and self.turn_in_flight):
                            continue   # the end of the turn, which follows, decides
                        if evt_type == "error":   # found on opening the chat, before anything was asked
                            payload = {"message": "Gemini's sign-in has run out. Ask me anything and I'll answer on Claude."}
                        elif self.last_ask and not self.moved and not self.turn_stopped:
                            self.moved, self.move_stopped = True, False
                            self.moving = asyncio.create_task(self._move_to_claude(sid, "\n\n".join(self.turn_asks) or self.last_ask))
                            continue
                        elif not self.turn_stopped:
                            evt_type, payload = "turn.error", {"message": NOT_MOVED_LINE}
                            params = {**params, "type": evt_type}
                    if evt_type in ("tool.generating", "tool.start", "message.start"):
                        self.turn_words, self.turn_said, self.turn_settled = "", "", False
                    if evt_type == "message.delta" and not self.turn_settled and not self.turn_stopped:
                        self.turn_words += str(payload.get("text") or payload.get("delta") or "")
                        say = next_sentences(self.turn_words, self.turn_said) if self.turn_said else first_sentence(self.turn_words)
                        if say:
                            self.turn_settled = bool(self.turn_said)
                            self.turn_said = f"{self.turn_said} {say}".strip()
                            self.turn_aside = True   # words of its own before a look-up do instead of the fixed line
                            await self._say_early({"text": say, "said": self.turn_said, "start": True})
                    if evt_type in ("tool.generating", "tool.start") and not self.turn_aside and not self.turn_stopped:   # whichever comes first
                        aside = aside_line(payload.get("name") or payload.get("tool_name") or "")
                        if aside and await self._say_early({"text": aside}):
                            self.turn_aside = True
                    if evt_type in ("tool.start", "tool.complete"):
                        t_name = str(payload.get("name") or payload.get("tool_name") or "")
                        t_result = payload.get("result") if payload.get("result") is not None else payload.get("result_text")
                        t_failed = evt_type == "tool.complete" and step_failed(t_result, bool(payload.get("is_error")))
                        if not self.turn_stopped and (t_failed or evt_type == "tool.start"):
                            await self.broadcast_event("jarvis.step", {"text": step_line(t_name, t_failed, t_result), "failed": t_failed})
                    if evt_type == "tool.complete":
                        if is_brain_tool_name(t_name):
                            b_name, b_srcs = extract_brain_tool_sources(
                                t_name,
                                payload.get("result") if payload.get("result") is not None else payload.get("result_text"),
                                is_error=bool(payload.get("is_error")),
                            )
                            if b_name:
                                self.turn_brain_names.append(b_name)
                            if b_srcs:
                                self.turn_brain_sources.extend(b_srcs)
                    if evt_type in ("message.start", "message.delta"):
                        self.turn_in_flight = True
                    elif evt_type in ("message.complete", "turn.error", "session.reset"):
                        self.turn_in_flight = False
                        self.turn_stopped = False
                        self.turn_aside = self.turn_settled = False
                        self.turn_words = self.turn_said = ""
                        self.inflight_user_text = ""
                        self.turn_asks = []
                    if evt_type == "message.complete":
                        attached_srcs = _dedupe_brain_sources(self.turn_brain_sources)
                        payload["brain_sources"] = attached_srcs
                        if attached_srcs:
                            payload["brain_source_name"] = combine_brain_names(self.turn_brain_names)
                        self.turn_brain_sources = []
                        self.turn_brain_names = []
                    elif evt_type in ("turn.error", "session.reset"):
                        self.turn_brain_sources = []
                        self.turn_brain_names = []
                    seq = None
                    if evt_type in ("message.complete", "turn.error", "session.reset"):
                        seq = self._record_event(evt_type, sid, payload)
                    for ws in list(self.clients):
                        per_payload = dict(payload)
                        if evt_type == "message.complete":
                            per_payload["speak"] = (ws is self.last_prompt_ws) if self.last_prompt_ws is not None else True
                        out_params = {**params, "payload": per_payload}
                        if seq is not None:
                            out_params["seq"] = seq
                        try:
                            await ws.send_text(json.dumps({"jsonrpc": "2.0", "method": "event", "params": out_params}))
                        except Exception:
                            pass
                    if evt_type in ("message.complete", "turn.error", "session.reset") and not self.clients:
                        asyncio.create_task(self.close_if_idle())
                    continue

                await self.broadcast_raw(frame)
        except Exception:
            pass
        finally:
            dropped = self.upstream is upstream
            drop_clients = list(self.clients) if dropped else []
            was_compressing = self.compress_in_flight
            if dropped:
                self.upstream = None
                self.left_sids.clear()
                self.rpc_sids.clear()
                self.live_session_id = ""   # it died with the connection; the next resume gets a new one
                self.execution_generation = None
                self.revision = None
                self.turn_in_flight = False
                self.inflight_user_text = ""
                self.turn_brain_sources = []
                self.turn_brain_names = []
                if was_compressing:
                    self.compress_in_flight = False
                    self.compress_rpc_uid = None
                    self.compress_state = "unknown"
                    self.compress_message = "JARVIS doesn't know yet whether shortening finished because the connection dropped."
            for _, fut in list(self.pending_futures.items()):
                if not fut.done():
                    fut.set_exception(RuntimeError("Upstream WebSocket closed"))
            self.pending_futures.clear()
            for _, (target_ws, orig_id) in list(self.pending_rpc.items()):
                if target_ws in self.clients:
                    try:
                        await target_ws.send_text(json.dumps({
                            "jsonrpc": "2.0",
                            "id": orig_id,
                            "error": {"code": -32000, "message": "Upstream WebSocket disconnected"},
                        }))
                    except Exception:
                        pass
            self.pending_rpc.clear()
            self.submit_rpc_uids.clear()
            self.interrupt_rpc_uids.clear()
            self.mutate_rpc_uids.clear()
            if dropped and was_compressing:
                await self.broadcast_event(
                    "session.shorten",
                    {"state": "unknown", "message": self.compress_message},
                    record=True,
                )
            if dropped:   # each page reconnects and resumes the thread on its next message
                for ws in drop_clients:
                    try:
                        await ws.close(code=1012, reason="Hermes restarted")
                    except Exception:
                        pass

    async def broadcast_raw(self, text: str, *, skip: WebSocket | None = None) -> None:
        for ws in list(self.clients):
            if ws is skip:
                continue
            try:
                await ws.send_text(text)
            except Exception:
                pass

    async def broadcast_event(self, evt_type: str, payload: dict[str, Any], *, skip: WebSocket | None = None, record: bool = False) -> None:
        params: dict[str, Any] = {"type": evt_type, "session_id": self.live_session_id, "payload": payload}
        if record:
            params["seq"] = self._record_event(evt_type, self.live_session_id, payload)
        frame = json.dumps({
            "jsonrpc": "2.0",
            "method": "event",
            "params": params,
        })
        await self.broadcast_raw(frame, skip=skip)

    async def send_event(self, ws: WebSocket | None, evt_type: str, payload: dict[str, Any]) -> None:
        if ws in self.clients:
            try:
                await ws.send_text(json.dumps({"jsonrpc": "2.0", "method": "event", "params": {"type": evt_type, "session_id": self.live_session_id, "payload": payload}}))
            except Exception:
                pass

    async def replay_since(self, client_ws: WebSocket, after_seq: int) -> None:
        for ev in list(self.recent_events):
            if ev["seq"] > after_seq:
                await client_ws.send_text(json.dumps({
                    "jsonrpc": "2.0",
                    "method": "event",
                    "params": {
                        "type": ev["type"],
                        "session_id": ev["session_id"],
                        "seq": ev["seq"],
                        "payload": {**ev["payload"], "replay": True},
                    },
                }))

    async def call_upstream(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        if self.upstream is None or getattr(self.upstream, "close_code", None) is not None:
            raise RuntimeError("Upstream WebSocket is not connected")
        uid = self.next_uid
        self.next_uid += 1
        fut: asyncio.Future = asyncio.get_running_loop().create_future()
        self.pending_futures[uid] = fut
        await self.upstream.send(json.dumps({"jsonrpc": "2.0", "id": uid, "method": method, "params": params}))
        return await asyncio.wait_for(fut, timeout=20.0)

    async def handle_client_text(self, client_ws: WebSocket, raw: str) -> None:
        try:
            msg = json.loads(raw)
        except ValueError:
            if self.upstream is not None:
                await self.upstream.send(raw)
            return

        method = msg.get("method")
        orig_id = msg.get("id")
        if str(method).startswith("crumpet."):   # never passed on to Hermes, whether or not it's set up
            if self.crumpet is None:
                await self.send_event(client_ws, "crumpet.state", {"gone": True})
                why = "Crumpet isn't set up on this screen."
            else:
                why = await self.crumpet.handle(client_ws, method, msg.get("params"))
            await client_ws.send_text(json.dumps({"jsonrpc": "2.0", "id": orig_id, **({"error": {"code": 4090, "message": why}} if why else {"result": {"ok": True}})}))
            return
        params = dict(msg.get("params") or {})

        if method in ("session.create", "session.resume"):
            force_new = bool(params.pop("force_new", False))
            from_link = bool(params.pop("from_link", False))
            after_seq_raw = params.pop("after_seq", None)
            async with self.session_lock:
                chat = None
                if force_new and method == "session.resume":   # carry on from an older chat
                    refuse = ""
                    try:
                        chat = await asyncio.to_thread(self.open_chat, str(params.get("session_id") or "")) if self.open_chat else None
                        refuse = "" if chat else "That chat isn't in the list any more."
                    except sqlite3.Error:
                        refuse = "JARVIS's chats can't be read just now."
                    if chat and self.stored_session_id in chat["ids"] and self.live_session_id:
                        force_new = False   # it is the current one
                    elif self.compress_in_flight:
                        refuse = "JARVIS is still shortening the current chat. Send this when it has finished."
                    elif self.turn_in_flight:
                        refuse = "JARVIS is still answering in the current chat. Send this when it has finished, or press Stop there first."
                    if refuse:
                        await client_ws.send_text(json.dumps({"jsonrpc": "2.0", "id": orig_id, "error": {"code": 4090, "message": refuse}}))
                        return
                    params["session_id"] = chat["id"]
                if from_link and method == "session.create":   # the New chat link (#404): decided here, as a page that has just opened can't be sure what the others are doing
                    refuse = ""
                    try:
                        if self.compress_in_flight:
                            refuse = "JARVIS is still shortening the current chat, so no new chat was started."
                        elif self.turn_in_flight:
                            refuse = "JARVIS is still answering, so no new chat was started."
                        elif self.live_session_id and self.stored_session_id and self.is_empty and await asyncio.to_thread(self.is_empty, self.stored_session_id):
                            force_new = False   # the current one hasn't been used
                    except sqlite3.Error:
                        refuse = "JARVIS's chats can't be read just now, so no new chat was started."
                    if refuse:
                        await client_ws.send_text(json.dumps({"jsonrpc": "2.0", "id": orig_id, "error": {"code": 4090, "message": refuse}}))
                        return
                if self.live_session_id and not force_new:
                    shared_res: dict[str, Any] = {
                        "session_id": self.live_session_id,
                        "stored_session_id": self.stored_session_id,
                        "seq": self.event_seq,
                        "shared": True,
                    }
                    if self.execution_generation is not None:
                        shared_res["execution_generation"] = self.execution_generation
                    if self.revision is not None:
                        shared_res["revision"] = self.revision
                    if chat:
                        shared_res["thread"] = chat
                    await client_ws.send_text(json.dumps({
                        "jsonrpc": "2.0",
                        "id": orig_id,
                        "result": shared_res,
                    }))
                    if isinstance(after_seq_raw, int):
                        await self.replay_since(client_ws, after_seq_raw)
                    return
                if method == "session.resume" and not force_new and self.stored_session_id:
                    params["session_id"] = self.stored_session_id   # a page that slept may still ask for the chat before this one
                up_resp = await self.call_upstream(method, params)
                res = up_resp.get("result")
                if force_new and isinstance(res, dict) and res.get("session_id"):   # only once Hermes has agreed
                    self._move_to(str(res["session_id"]))
                if isinstance(res, dict):
                    self._adopt_meta(res)
                if isinstance(res, dict) and res.get("session_id"):
                    self.live_session_id = str(res["session_id"])
                    if res.get("stored_session_id"):
                        self.stored_session_id = str(res["stored_session_id"])
                    elif method == "session.resume" and params.get("session_id"):
                        self.stored_session_id = str(params["session_id"])
                    res["seq"] = self.event_seq
                    if chat:
                        res["thread"] = chat
                up_resp["id"] = orig_id
                try:
                    await client_ws.send_text(json.dumps(up_resp))
                finally:   # the chat has moved even if the page that asked has gone: the others hear, and so does it when it's back
                    if force_new and isinstance(res, dict) and res.get("session_id"):
                        await self.broadcast_event(
                            "session.reset",
                            {"session_id": self.live_session_id, "stored_session_id": self.stored_session_id, **({"thread": chat} if chat else {})},
                            skip=client_ws,
                            record=True,
                        )
                if not force_new and isinstance(after_seq_raw, int):
                    await self.replay_since(client_ws, after_seq_raw)
                return

        if self.session_lock.locked():   # the chat is being changed: find out which one this is for
            async with self.session_lock:
                pass
        if str(params.get("session_id") or "") in self.left_sids:
            if orig_id is not None:
                await client_ws.send_text(json.dumps({
                    "jsonrpc": "2.0", "id": orig_id,
                    "error": {"code": 4091, "message": "Another chat was opened on your other device, so this wasn't sent."},
                }))
            return

        if method == "prompt.submit" and self.crumpet is not None and self.crumpet.on:   # said on a page that hadn't heard yet
            await client_ws.send_text(json.dumps({"jsonrpc": "2.0", "id": orig_id, "error": {"code": 4090, "message": "The screen is switched to Crumpet, so this wasn't sent to JARVIS."}}))
            return

        if self.live_session_id and method in ("prompt.submit", "session.interrupt", "session.compress", "session.mutate", "session.stats", "session.account_usage"):
            params["session_id"] = self.live_session_id

        if method == "prompt.submit" and self.moving is not None:   # it goes after the question being moved, to Claude as well
            await asyncio.wait([self.moving])
        if method == "session.interrupt":
            self.move_stopped = True
            if self.execution_generation is not None:   # every page's calls pass here, so this is never older than the page's own
                params["execution_generation"] = self.execution_generation

        if method == "session.mutate":
            is_compress = params.get("operation") == "compress"
            if is_compress and self.compress_in_flight:
                if orig_id is not None:
                    await client_ws.send_text(json.dumps({
                        "jsonrpc": "2.0",
                        "id": orig_id,
                        "result": {"status": "working", "already_working": True},
                    }))
                return
            if self.revision is not None:
                params["expected_revision"] = self.revision
            if is_compress and self.execution_generation is not None:
                params["expected_generation"] = self.execution_generation

        if method == "prompt.submit":
            if self.turn_stopped or not self.turn_in_flight:   # a stopped answer's sources never carry over to this one
                self.turn_brain_sources = []
                self.turn_brain_names = []
                self.turn_stopped = False
                self.turn_aside = self.turn_settled = False
                self.turn_words = self.turn_said = ""
            self.last_prompt_ws = client_ws
            await self.broadcast_event(
                "user.message",
                {"text": str(params.get("text") or ""), "session_id": self.live_session_id},
                skip=client_ws,
                record=True,
            )

        if self.upstream is None or getattr(self.upstream, "close_code", None) is not None:
            await client_ws.send_text(json.dumps({
                "jsonrpc": "2.0",
                "id": orig_id,
                "error": {"code": -32000, "message": "Upstream WebSocket is not connected"},
            }))
            return

        uid = self.next_uid
        self.next_uid += 1
        self.rpc_sids[uid] = self.live_session_id
        if orig_id is not None:
            self.pending_rpc[uid] = (client_ws, orig_id)
        if method == "prompt.submit":
            self.submit_rpc_uids.add(uid)
            self.turn_in_flight = True
            self.inflight_user_text = self.last_ask = str(params.get("text") or "")
            self.turn_asks.append(self.last_ask)
            self.moved = False
        elif method == "session.interrupt":
            self.interrupt_rpc_uids.add(uid)
        elif method == "session.mutate":
            self.mutate_rpc_uids.add(uid)
            if params.get("operation") == "compress":
                self.compress_in_flight = True
                self.compress_rpc_uid = uid
                self.compress_state = "working"
                self.compress_message = "Shortening chat…"
                self.compress_started_at = datetime.now(timezone.utc).timestamp()
                await self.broadcast_event(
                    "session.shorten",
                    {"state": "working", "message": self.compress_message},
                    skip=client_ws,
                    record=False,
                )
        try:
            await self.upstream.send(json.dumps({"jsonrpc": "2.0", "id": uid, "method": method, "params": params}))
        except Exception:
            if method == "prompt.submit":
                self.submit_rpc_uids.discard(uid)
                self.turn_in_flight = False
                self.inflight_user_text = ""
            elif method == "session.interrupt":
                self.interrupt_rpc_uids.discard(uid)
            elif method == "session.mutate":
                self.mutate_rpc_uids.discard(uid)
                if uid == self.compress_rpc_uid:
                    self.compress_in_flight = False
                    self.compress_rpc_uid = None
                    self.compress_state = "unknown"
                    self.compress_message = "JARVIS doesn't know yet whether shortening finished."
            raise

    async def close_if_idle(self) -> None:
        async with self.connect_lock:
            if self.clients or self.turn_in_flight or self.compress_in_flight:
                return
            up = self.upstream
            task = self.upstream_task
            self.upstream = None
            self.upstream_task = None
            self.left_sids.clear()
            self.rpc_sids.clear()
            self.live_session_id = ""
            self.execution_generation = None
            self.revision = None
            self.inflight_user_text = ""
            self.turn_brain_sources = []
            self.turn_brain_names = []
            if up is not None:
                try:
                    await up.close()
                except Exception:
                    pass
            if task is not None and task is not asyncio.current_task():
                task.cancel()

    async def remove_client(self, ws: WebSocket) -> None:
        self.clients.discard(ws)
        if self.last_prompt_ws is ws:
            self.last_prompt_ws = None
        for uid, (target_ws, _) in list(self.pending_rpc.items()):
            if target_ws is ws:
                self.pending_rpc.pop(uid, None)
        if not self.clients and not self.turn_in_flight and not self.compress_in_flight:
            await self.close_if_idle()


# What the voice and ears take on the graphics card, in MiB, rounded up (5,911 and 736 when measured, 29 Dec 2026).
VOICE_MIB, EARS_MIB = 6000, 800
# A moment of silence as a sound file: the ears load for the first thing they're given.
SILENCE = b"RIFF" + (36 + 12800).to_bytes(4, "little") + b"WAVEfmt " + bytes((16, 0, 0, 0, 1, 0, 1, 0, 0x80, 0x3E, 0, 0, 0, 0x7D, 0, 0, 2, 0, 16, 0)) + b"data" + (12800).to_bytes(4, "little") + bytes(12800)


def _card_has_room(card: Any, need: int) -> bool:
    """May the voice and ears load before they're needed? Only when nothing else has the card or is asking for it, and they'd leave spare what
    the gate keeps spare. Anything unclear is a no: they then load when JARVIS speaks, as they always did."""
    if not isinstance(card, dict) or card.get("state") not in ("ready", "resting"):
        return False
    if any(card.get(k, True) for k in ("game_started", "turn", "waiting")):
        return False
    free, spare = card.get("free_mib"), card.get("spare_mib")
    return isinstance(free, (int, float)) and isinstance(spare, (int, float)) and free >= need + spare


def _read_private_look(home: Path) -> bytes:
    """The private look, or nothing if it's missing, unreadable, empty, too big or a link to somewhere else."""
    try:
        folder = home.resolve() / "private-look"
        path = (folder / "look.js").resolve(strict=True)
        if not path.is_relative_to(folder) or not path.is_file():
            return b""
        with path.open("rb") as f:
            code = f.read(PRIVATE_LOOK_MAX + 1)
    except (OSError, RuntimeError):
        return b""
    return code if len(code) <= PRIVATE_LOOK_MAX else b""


def create_app(
    *,
    hermes_home: Path | None = None,
    webapp_url: str = "http://127.0.0.1:9120",
    hermes_public_origin: str | None = None,
    ws_upstream_url: str | None = None,
    board_url: str = "http://127.0.0.1:8461/mcp",
    voice_url: str = "http://127.0.0.1:8463/v1",
    ears_url: str = "http://127.0.0.1:8464/v1",
    card_url: str | None = None,
    relay_key: str | None = None,
    board_caller: Callable[[str, dict[str, Any]], Any] | None = None,
    auth_checker: Callable[[Request], bool | Awaitable[bool]] | None = None,
    answers_board: str | None = None,
) -> FastAPI:
    home = Path(hermes_home or os.environ.get("JARVIS_HERMES_HOME") or (Path.home() / ".hermes" / "profiles" / "jarvis"))
    hermes_origin = resolve_hermes_public_origin(home, explicit=hermes_public_origin)
    env_map = _load_env_map(home)
    board_token = env_map.get("STAPLE_READ_TOKEN") or os.environ.get("STAPLE_READ_TOKEN", "")
    relay = waiting_questions.Relay(answers_board or env_map.get("JARVIS_ANSWERS_BOARD") or os.environ.get("JARVIS_ANSWERS_BOARD"))
    card_url = card_url if card_url is not None else os.environ.get("JARVIS_CARD_URL") or env_map.get("JARVIS_CARD_URL", "")
    dials_path = home / "plugin-data" / "jarvis-guard" / "dials.json"
    upstream_ws_base = (ws_upstream_url or _http_to_ws_url(webapp_url)).rstrip("/")
    hub = _SharedScreenHub(upstream_ws_base, webapp_url)
    hub.open_chat = lambda chat_id: _open_own_chat(home, chat_id)
    hub.is_empty = lambda chat_id: _chat_is_empty(home, chat_id)
    hub.on_shortened = lambda stored_id, at: _remember_shortened(home, stored_id, at)

    relay_key = (relay_key if relay_key is not None else env_map.get("JARVIS_RELAY_KEY") or os.environ.get("JARVIS_RELAY_KEY", "")).strip()
    if len(relay_key) >= KEY_MIN:
        hub.crumpet = CrumpetRelay(relay_key, hub)

    def call_board(tool_name: str, args: dict[str, Any] | None = None, read: Callable[[str], Any] | None = None) -> Any:
        if board_caller is not None:
            return board_caller(tool_name, args or {})
        return mcp_board_call(board_url, board_token, tool_name, args, read=read)

    def require_same_origin_http(req: Request) -> None:
        if req.method == "POST":
            if not is_same_screen_origin(req.headers, req.headers.get("host", ""), req.url.scheme):
                raise HTTPException(status_code=403, detail="Cross-origin POST refused")

    async def is_authenticated(req: Request) -> bool:
        if hub.crumpet is not None and hub.crumpet.opens(req.headers):   # Crumpet's key is no sign-in, and isn't shown to Hermes to find out
            return False
        if auth_checker is not None:
            res = auth_checker(req)
            if asyncio.iscoroutine(res):
                return bool(await res)
            return bool(res)
        fwd: dict[str, str] = {}
        for h in ("cookie", "authorization", "x-hermes-session-token"):
            val = req.headers.get(h)
            if val:
                fwd[h] = val
        if not fwd:
            return False
        try:
            async with httpx.AsyncClient(timeout=5.0) as client:
                r = await client.get(f"{webapp_url}/api/sessions?profile=jarvis", headers=fwd)
            return r.status_code == 200
        except Exception:
            return False

    async def require_api_auth(req: Request) -> None:
        require_same_origin_http(req)
        if not await is_authenticated(req):
            raise HTTPException(
                status_code=401,
                detail="Sign in through Hermes first",
                headers={"X-Hermes-Login-Url": "/login"},
            )

    app = FastAPI(title="JARVIS GUI", docs_url=None, redoc_url=None)

    @app.middleware("http")
    async def reject_dotdot_middleware(req: Request, call_next) -> Response:
        raw_path = (req.scope.get("raw_path") or b"").decode("latin-1")
        if has_dotdot_path(raw_path) or has_dotdot_path(req.url.path):
            return JSONResponse({"detail": "Invalid path"}, status_code=400)
        return await call_next(req)

    if hub.crumpet is not None:
        hub.crumpet.add_routes(app)

    @app.get("/", response_model=None)
    async def serve_index(req: Request) -> Response:
        if not await is_authenticated(req):
            link = OPEN_LINKS.get(req.url.query, "")
            return RedirectResponse(url="/login?next=/" + quote(link, safe=""), status_code=302)
        html = (GUI_DIR / "index.html").read_text(encoding="utf-8")
        return HTMLResponse(html, headers={"Cache-Control": "no-store"})

    # Open to anyone, like the sign-in page: a browser asks for the manifest without its sign-in, and there's nothing private in these.
    def serve_app_file(name: str, media_type: str) -> Callable[[], Response]:
        return lambda: Response((GUI_DIR / name).read_bytes(), media_type=media_type, headers={"Cache-Control": "no-cache"})

    for name, media_type in APP_FILES.items():
        app.add_api_route(f"/{name}", serve_app_file(name, media_type), methods=["GET"], response_model=None)

    @app.get("/jarvis-api/look.js")
    async def private_look(req: Request) -> Response:
        await require_api_auth(req)
        code = await asyncio.to_thread(_read_private_look, home)
        headers = {"Cache-Control": "no-store", "Cross-Origin-Resource-Policy": "same-origin"}
        return Response(code, media_type="text/javascript", headers=headers) if code else Response(status_code=204, headers=headers)

    @app.get("/jarvis-api/health")
    async def health() -> JSONResponse:
        services: dict[str, Any] = {}
        try:
            await asyncio.to_thread(call_board, "waiting_approvals", {})
            services["jarvis_board"] = {"ok": True, "status": 200}
        except Exception as exc:
            services["jarvis_board"] = {"ok": False, "error": type(exc).__name__}

        def _probe(url: str) -> dict[str, Any]:
            with urllib.request.urlopen(url, timeout=2) as r:
                return {"ok": r.status < 400, "status": r.status}

        for name, url in (
            ("jarvis_voice", voice_url.replace("/v1", "/health")),
            ("jarvis_ears", ears_url.replace("/v1", "/health")),
            ("hermes_webapp", f"{webapp_url}/api/health"),
        ):
            try:
                services[name] = await asyncio.to_thread(_probe, url)
            except Exception as exc:
                services[name] = {"ok": False, "error": type(exc).__name__}
        brains = _read_brain_connections(home)
        return JSONResponse({
            "ok": True,
            "private_network_only": True,
            "brain_connected": bool(brains),
            "brains": brains,
            "services": services,
        })

    @app.get("/jarvis-api/chats")
    async def past_chats(req: Request) -> JSONResponse:
        await require_api_auth(req)
        try:
            chats = await asyncio.to_thread(_list_own_chats, home)
        except sqlite3.Error as exc:
            return JSONResponse({"chats": [], "error": f"Could not read JARVIS chat history (state.db): {exc}"})
        now = next((c for c in chats if hub.stored_session_id in c["ids"]), None) if hub.stored_session_id else next(iter(chats), None)
        return JSONResponse({"chats": [{**{k: c[k] for k in ("id", "title", "at")}, "current": c is now} for c in chats], "error": ""})

    @app.get("/jarvis-api/chats/{chat_id}")
    async def past_chat(chat_id: str, req: Request) -> JSONResponse:
        """One older chat to look at. It only reads: nothing is sent to Hermes, so the chat that's open is not touched."""
        await require_api_auth(req)
        try:
            chat = await asyncio.to_thread(_open_own_chat, home, chat_id, 2000)   # all of it: it's drawn once, not at every word
        except sqlite3.Error as exc:
            raise HTTPException(status_code=503, detail=f"Could not read JARVIS chat history (state.db): {exc}")
        if chat is None:
            raise HTTPException(status_code=404, detail="That chat isn't in the list any more.")
        return JSONResponse(chat)

    @app.get("/jarvis-api/state")
    async def gui_state(req: Request) -> JSONResponse:
        await require_api_auth(req)
        rep = build_daily_report(home)
        dials_state = load_character_state(dials_path)
        thread = _read_shared_thread(home, active_session_id=hub.stored_session_id, shortened_at=hub.shortened_at)
        brains = _read_brain_connections(home)
        compaction_target = _read_compaction_target(home)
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
        return JSONResponse({
            "active_brain": _brain_of_model(thread.get("model")),
            "active_model": thread.get("model") or "claude-sonnet-5-5",
            "voice": "Jarvis Voice 1 (local)",
            "available_brains": [
                {"key": b.key, "name": b.label, "model": b.model, "plan": "Subscription" if b.key == "claude" else "Google Ultra"}
                for b in ALLOWED_BRAINS
            ],
            "dials": dials_state["dials"],
            "honesty": "fixed",
            "brain_connected": bool(brains),
            "brains": brains,
            "shorten": {
                "in_flight": hub.compress_in_flight,
                "state": hub.compress_state,
                "message": hub.compress_message,
                "started_at": hub.compress_started_at,
                "seq": hub.event_seq,   # a page that loads now has seen everything up to here
            },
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
                "compaction_target": compaction_target,
                "chat_tokens": thread.get("chat_tokens"),
                "thread_tokens": thread.get("thread_tokens"),
                "last_shortened": thread.get("last_shortened") or "unknown",
                "claude_allowance_left": "unknown",
                "gemini_reset_time": "unknown",
                "paid_fallback": "Off (stops at limit)",
            },
            "thread": {
                **thread,
                "turn_in_flight": hub.turn_in_flight,
                "messages": (
                    list(thread.get("messages") or [])
                    + ([{"role": "user", "text": hub.inflight_user_text}]
                       if hub.turn_in_flight and hub.inflight_user_text
                       and (not thread.get("messages") or thread["messages"][-1].get("text") != hub.inflight_user_text)
                       else [])
                ),
            },
        })

    @app.post("/jarvis-api/dials")
    async def update_dials(req: Request) -> JSONResponse:
        await require_api_auth(req)
        body = await req.json()
        dial = str(body.get("dial") or "").strip()
        value = body.get("value")
        ok, dials, msg = set_dial(dials_path, dial, value)
        if ok:
            await hub.broadcast_event("dials.updated", {"dials": dials})
        return JSONResponse({"ok": ok, "dials": dials, "honesty": "fixed", "message": msg}, status_code=200 if ok else 400)

    @app.post("/jarvis-api/check-switch")
    async def check_switch(req: Request) -> JSONResponse:
        await require_api_auth(req)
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
    async def board_summary(req: Request) -> JSONResponse:
        await require_api_auth(req)
        try:
            waiting, in_prog, in_rev = await asyncio.gather(
                asyncio.to_thread(call_board, "waiting_approvals", {}),
                asyncio.to_thread(call_board, "list_cards", {"status": "in_progress"}),
                asyncio.to_thread(call_board, "list_cards", {"status": "in_review"}),
            )
            return JSONResponse({
                "ok": True,
                "read_only": True,
                "waiting_approvals": waiting,
                "in_progress": in_prog,
                "in_review": in_rev,
            })
        except Exception as exc:
            return JSONResponse({"ok": False, "error": str(exc)}, status_code=502)

    @app.get("/jarvis-api/questions")
    async def questions_waiting(req: Request) -> JSONResponse:
        """The questions waiting for Warwick. Reading only."""
        await require_api_auth(req)
        asked, cards = await asyncio.gather(
            asyncio.to_thread(call_board, "waiting_approvals", {}, waiting_questions.read_result),
            asyncio.to_thread(call_board, "waiting_questions", {}, waiting_questions.read_result),
            return_exceptions=True,
        )
        return JSONResponse({"read_only": not relay.board, **waiting_questions.for_screen(asked, cards)})

    @app.post("/jarvis-api/questions/{what}")
    async def pass_on_answer(req: Request, what: str) -> JSONResponse:
        """Carries what the browser signed to the board, and the board's reply back. Nothing here can sign."""
        await require_api_auth(req)
        body = b""
        async for part in req.stream():
            body += part
            if len(body) > waiting_questions.MAX_BODY:
                break
        status, said = await asyncio.to_thread(relay.send, what, body, req.headers)
        # A 401 from the board is about this screen's key. The page takes a plain 401 to mean signed out of JARVIS.
        return JSONResponse(said if status != 401 else {**said, "code": "screen_not_accepted"}, status_code=403 if status == 401 else status)

    @app.get("/jarvis-api/card/{card_id}")
    async def read_board_card(req: Request, card_id: str) -> JSONResponse:
        await require_api_auth(req)
        clean = card_id.strip().upper()
        if not CARD_ID_RE.fullmatch(clean):
            raise HTTPException(400, "Invalid card ID")
        try:
            card = await asyncio.to_thread(call_board, "read_card", {"card": clean})
            return JSONResponse({"ok": True, "read_only": True, "card": card})
        except Exception as exc:
            return JSONResponse({"ok": False, "error": str(exc)}, status_code=502)

    @app.get("/jarvis-api/brain")
    async def brain_status(req: Request) -> JSONResponse:
        await require_api_auth(req)
        brains = _read_brain_connections(home)
        return JSONResponse({
            "connected": bool(brains),
            "brains": brains,
            "local_index": False,
            "local_copy": False,
            "read_only": True,
            "reason": "Reads directly from configured Brain MCP tools; no local copy or index kept.",
        })

    waking: set[asyncio.Task] = set()

    @app.post("/jarvis-api/voice/wake")
    async def voice_wake(req: Request) -> JSONResponse:
        """Load the voice and ears before they're needed, if the card has room. Answers at once: the load goes on by itself.
        "again" is for a no that may soon be a yes: the card is loading or not known, or something didn't answer. Never for a game, a job or a full card."""
        await require_api_auth(req)
        if waking:
            return JSONResponse({"woken": True})
        voice, ears = voice_url.removesuffix("/v1"), ears_url.removesuffix("/v1")
        again = bool(card_url)
        try:
            async with httpx.AsyncClient(timeout=3.0) as client:
                card, v, e = [r.raise_for_status().json() for r in await asyncio.gather(*(client.get(u) for u in (card_url, f"{voice}/health", f"{ears}/health")))]
            room = _card_has_room(card, (0 if v["loaded"] else VOICE_MIB) + (0 if e["loaded"] else EARS_MIB))
            again = card["state"] in ("loading", "unknown")
        except Exception:
            room = False
        if room and not waking:
            async def load() -> None:   # asked even when loaded: it starts their idle time again
                async with httpx.AsyncClient(timeout=60.0) as client:
                    await asyncio.gather(
                        client.post(f"{voice}/warm"),
                        client.post(f"{ears_url}/audio/transcriptions", files={"file": ("wake.wav", SILENCE, "audio/wav")}, data={"model": "jarvis-ears", "language": "en"}),
                        return_exceptions=True,
                    )
            task = asyncio.create_task(load())
            waking.add(task)
            task.add_done_callback(waking.discard)
        return JSONResponse({"woken": room, "again": again and not room})

    @app.post("/jarvis-api/voice/stt")
    async def voice_stt(req: Request) -> JSONResponse:
        await require_api_auth(req)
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
        await require_api_auth(req)
        body = await req.json()
        text = str(body.get("text") or "").strip()
        if not text:
            raise HTTPException(400, "Missing text")
        spoken, remaining = summarize_for_speech(text, max_sentences=3, max_chars=240)
        return JSONResponse({"spoken": spoken, "remaining": remaining, "has_more": bool(remaining)})

    @app.post("/jarvis-api/voice/tts")
    async def voice_tts(req: Request) -> Response:
        asked, began = time.time(), time.monotonic()
        await require_api_auth(req)
        try:
            body = await req.json()
        except ClientDisconnect:   # stopped while the sign-in was being checked
            _note_spoken_line(home, asked, None, round(time.monotonic() - began, 3), "stopped")
            raise
        text = str(body.get("text") or "").strip()
        if not text:
            raise HTTPException(400, "Missing text")
        if body.get("full"):
            spoken, remaining = text, ""
        else:
            spoken, remaining = speech_after(text, str(body.get("said") or ""))
        if not spoken:   # its first sentence was all there was to say
            return Response(b"", media_type="application/octet-stream", headers={
                "X-Jarvis-Has-More": "true" if remaining else "false", "X-Jarvis-Spoken-Chars": "0"})

        first_s: float | None = None
        result = "stopped"   # unless the sound gets to its own end

        def since() -> float:
            return round(time.monotonic() - began, 3)

        async def _stream():
            nonlocal first_s, result
            size = 0
            try:
                async with httpx.AsyncClient(timeout=30.0) as client:
                    async with client.stream(
                        "POST",
                        f"{voice_url}/audio/speech",
                        json={"model": "kokoro", "voice": "jarvis", "input": spoken, "response_format": "pcm"},
                    ) as r:
                        async for chunk in r.aiter_bytes(chunk_size=4096):
                            if await req.is_disconnected():
                                return
                            if first_s is None and r.status_code < 400:
                                first_s = since()
                            size += len(chunk)
                            yield chunk
                # Too little sound for the words means it was cut short: the page's own rule, at 24,000 two-byte samples a second.
                short = size / 48000 < sum(c.isalnum() for c in spoken) / 35
                result = "failed" if r.status_code >= 400 or short else "ok"
            except Exception:
                result = "failed"
                raise

        line = _SpokenLine(
            _stream(),
            media_type="application/octet-stream",
            headers={
                "X-Jarvis-Has-More": "true" if remaining else "false",
                "X-Jarvis-Spoken-Chars": str(len(spoken)),
            },
        )
        line.ended = lambda: _note_spoken_line(home, asked, first_s, since(), result)
        return line

    @app.websocket("/api/ws")
    async def proxy_hermes_ws(ws: WebSocket) -> None:
        """Shared bidirectional WebSocket hub to Hermes Webapp's /api/ws."""
        raw_path = (ws.scope.get("raw_path") or b"").decode("latin-1")
        if has_dotdot_path(raw_path) or has_dotdot_path(ws.url.path):
            await ws.close(code=1008, reason="Invalid path")
            return
        if not is_same_screen_origin(ws.headers, ws.headers.get("host", ""), ws.url.scheme):
            await ws.close(code=4403, reason="Cross-origin WebSocket refused")
            return

        qs = ws.url.query
        target = f"{upstream_ws_base}/api/ws" + (f"?{qs}" if qs else "")
        dummy_req = Request({**ws.scope, "type": "http", "method": "GET"})
        if not await is_authenticated(dummy_req):
            await ws.close(code=4401, reason="Unauthenticated")
            return

        offered = list(ws.scope.get("subprotocols") or [])
        accepted_sub = "hermes-gateway-v1" if "hermes-gateway-v1" in offered else (offered[0] if offered else None)

        fwd_headers: dict[str, str] = {"Origin": hermes_origin}
        for h in ("cookie", "authorization", "x-hermes-session-token"):
            val = ws.headers.get(h)
            if val:
                fwd_headers[h] = val

        try:
            hub.clients.add(ws)   # before connecting, so a page that is leaving doesn't close the shared connection
            sub = await hub.ensure_upstream(target, fwd_headers, offered)
            await ws.accept(subprotocol=sub or accepted_sub)
            if hub.crumpet is not None:
                await hub.send_event(ws, "crumpet.state", hub.crumpet.state())
            while True:
                msg = await ws.receive()
                mtype = msg.get("type")
                if mtype == "websocket.disconnect":
                    break
                if msg.get("text") is not None:
                    await hub.handle_client_text(ws, msg["text"])
                elif msg.get("bytes") is not None and hub.upstream is not None:
                    await hub.upstream.send(msg["bytes"])
        except websockets.InvalidStatus as exc:
            code = 4401 if getattr(exc.response, "status_code", 0) in (401, 403) else 1011
            await ws.close(code=code, reason=f"Upstream rejected WS ({getattr(exc.response, 'status_code', '')})")
        except WebSocketDisconnect:
            pass
        except Exception as exc:
            try:
                await ws.close(code=1011, reason=str(exc)[:100])
            except Exception:
                pass
        finally:
            await hub.remove_client(ws)

    async def _forward_http(req: Request, target: str, *, rewrite_origin: bool = False) -> Response:
        require_same_origin_http(req)
        headers: dict[str, str] = {}
        for k, v in req.headers.items():
            kl = k.lower()
            if kl in ("host", "content-length"):
                continue
            if rewrite_origin and kl in ("origin", "referer", "sec-fetch-site"):
                continue
            headers[k] = v
        if rewrite_origin:
            headers["origin"] = hermes_origin
            headers["referer"] = f"{hermes_origin}{req.url.path}"
        body = await req.body()
        async with httpx.AsyncClient(timeout=30.0, follow_redirects=False) as client:
            r = await client.request(req.method, target, headers=headers, content=body)
        resp = Response(content=r.content, status_code=r.status_code, media_type=r.headers.get("content-type"))
        for k, v in r.headers.multi_items():
            kl = k.lower()
            if kl == "set-cookie":
                resp.headers.append("set-cookie", _rewrite_set_cookie_for_scheme(v, req.url.scheme))
            elif kl in ("location", "cache-control"):
                resp.headers[k] = v
        return resp

    @app.api_route("/login", methods=["GET", "POST"])
    async def proxy_login(req: Request) -> Response:
        qs = req.url.query
        return await _forward_http(req, f"{webapp_url}/login" + (f"?{qs}" if qs else ""), rewrite_origin=True)

    @app.api_route("/auth/{path:path}", methods=["GET", "POST"])
    async def proxy_auth(req: Request, path: str) -> Response:
        qs = req.url.query
        return await _forward_http(req, f"{webapp_url}/auth/{path}" + (f"?{qs}" if qs else ""), rewrite_origin=True)

    @app.api_route("/assets/{path:path}", methods=["GET"])
    async def proxy_assets(req: Request, path: str) -> Response:
        qs = req.url.query
        return await _forward_http(req, f"{webapp_url}/assets/{path}" + (f"?{qs}" if qs else ""))

    @app.api_route("/ds-assets/{path:path}", methods=["GET"])
    async def proxy_ds_assets(req: Request, path: str) -> Response:
        qs = req.url.query
        return await _forward_http(req, f"{webapp_url}/ds-assets/{path}" + (f"?{qs}" if qs else ""))

    @app.api_route("/api/{path:path}", methods=["GET", "POST"])
    async def proxy_hermes_webapp(req: Request, path: str) -> Response:
        """Forward authenticated REST calls to Hermes's own Webapp (127.0.0.1:9120)."""
        await require_api_auth(req)
        qs = req.url.query
        return await _forward_http(
            req,
            f"{webapp_url}/api/{path}" + (f"?{qs}" if qs else ""),
            rewrite_origin=True,
        )

    return app


def main() -> int:
    ap = argparse.ArgumentParser(description="Run JARVIS GUI bridge on private network only.")
    ap.add_argument("--host", default="127.0.0.1", help="Private bind host (127.0.0.1 or Tailnet IP)")
    ap.add_argument("--port", type=int, default=8465)
    ap.add_argument("--hermes-home", default=None)
    ap.add_argument("--hermes-public-origin", default=None, help="Hermes webapp.public_url origin override")
    args = ap.parse_args()

    if not is_private_bind_host(args.host):
        raise SystemExit(f"Refusing non-private bind host {args.host!r}; private network only.")

    try:
        app = create_app(
            hermes_home=Path(args.hermes_home) if args.hermes_home else None,
            hermes_public_origin=args.hermes_public_origin,
        )
    except ValueError as exc:
        raise SystemExit(str(exc)) from exc
    uvicorn.run(app, host=args.host, port=args.port, log_level="warning")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
