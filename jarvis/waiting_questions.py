"""The questions waiting for Warwick, as the board reader hands them over, made ready for JARVIS's screen (STA-275).

A private question is left out altogether, whoever sent it.

`Relay` carries an answer Warwick pressed to the board. The browser signs it with a key that never leaves that browser, so
nothing here, JARVIS included, can make an answer up, change one or read the key. The board decides whether it counts."""
from __future__ import annotations

import json
import re
from typing import Any, Mapping
import urllib.error
import urllib.request
from urllib.parse import urlsplit
from uuid import UUID

NOT_YET = "The board can't list your questions yet. That comes with a later release."
PATHS = {"screen": "/api/phone/screen/pair", "answer": "/api/phone/screen/answer"}   # the only two things ever sent on
SIGNED = ("X-Staple-Device", "X-Staple-Time", "X-Staple-Signature")
MAX_BODY = 8 * 1024
NO_ANSWER = "Couldn't read your questions: the board isn't answering. Try again in a minute."


def _text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


def _question(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict) or raw.get("private") or not _text(raw.get("question")):
        return None
    try:
        qid = str(UUID(str(raw.get("id"))))   # it goes in a link, so it has to be an id and nothing else
    except ValueError:
        return None
    choices = raw.get("choices") if isinstance(raw.get("choices"), list) else []
    wording = _text(raw.get("wording"))
    return {
        "id": qid,
        "card": _text(raw.get("card")),
        "asked_by": _text(raw.get("asked_by")),
        "question": _text(raw.get("question")),
        "because": _text(raw.get("because")),
        "needed_by": _text(raw.get("needed_by")),
        "ordinary": raw.get("ordinary") is True and bool(re.fullmatch(r"[a-f0-9]{64}", wording)),   # its asker said so; the board checks again
        "wording": wording,
        "choices": [
            {"id": _text(c.get("id")), "label": _text(c.get("label")), "detail": _text(c.get("detail")), "pick": c.get("pick") is True}
            for c in choices if isinstance(c, dict) and _text(c.get("label"))
        ],
    }


def for_screen(answer: Any) -> dict[str, Any]:
    """What the reader said, as {"ok", "questions"} or {"ok": False, "error"}. "None waiting" is only ever said when the board said so."""
    if isinstance(answer, dict) and isinstance(answer.get("waiting"), list):
        return {"ok": True, "questions": [q for q in map(_question, answer["waiting"]) if q]}
    said = _text(answer)
    # A reader without this tool refuses it by name; a board without the list says 404.
    not_yet = said.startswith("Refused: there is no tool") or said == "The board answered HTTP 404."
    return {"ok": False, "error": NOT_YET if not_yet else NO_ANSWER}


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args: Any, **kwargs: Any) -> None:
        return None


class Relay:
    """Off unless it's given the board's address. It passes on the browser's own bytes and signature, untouched, to one of two paths."""

    def __init__(self, board: str | None) -> None:
        parts = urlsplit((board or "").strip().rstrip("/"))
        good = parts.scheme in ("http", "https") and parts.hostname and not (parts.username or parts.path or parts.query or parts.fragment)
        self.board = f"{parts.scheme}://{parts.netloc}" if good else ""

    def send(self, what: str, body: bytes, headers: Mapping[str, str]) -> tuple[int, dict[str, Any]]:
        if not self.board or what not in PATHS:
            return 404, {"error": "Saving answers here isn't switched on."}
        if len(body) > MAX_BODY:
            return 413, {"error": "That was too long to send, so nothing was saved."}
        send = {"Content-Type": "application/json"}
        if what == "answer":
            send.update({h: headers.get(h) or "" for h in SIGNED})
        req = urllib.request.Request(self.board + PATHS[what], data=body, headers=send, method="POST")
        try:
            with urllib.request.build_opener(_NoRedirect).open(req, timeout=10) as resp:
                status, raw = resp.status, resp.read(MAX_BODY)
        except urllib.error.HTTPError as err:
            status, raw = err.code, err.read(MAX_BODY)
        except Exception:
            return 502, {"error": "The board didn't reply."}
        try:
            said = json.loads(raw)
        except ValueError:
            said = None
        if not isinstance(said, dict) or 300 <= status < 400:
            return 502, {"error": "The board didn't reply properly."}
        details = said.get("details") if isinstance(said.get("details"), dict) else {}
        kept = {"ok": said.get("ok") is True, "deviceId": _text(said.get("deviceId")), "error": _text(said.get("error")), "code": _text(said.get("code") or details.get("code"))}
        return status, {k: v for k, v in kept.items() if v}
