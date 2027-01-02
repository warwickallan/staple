"""The questions waiting for Warwick, as the board reader hands them over, made ready for JARVIS's screen (STA-275).

It only reads. A question is named only when the reader says outright that it may be; any other is only counted.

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

PATHS = {"screen": "/api/phone/screen/pair", "answer": "/api/phone/screen/answer"}   # the only two things ever sent on
SIGNED = ("X-Staple-Device", "X-Staple-Time", "X-Staple-Signature")
MAX_BODY = 8 * 1024
PART = "Some of your questions couldn't be read just now. The Staple App has them all."
NO_ANSWER = "Couldn't read your questions: the board isn't answering. Try again in a minute."


def _text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


def _once(pairs: list[tuple[str, Any]]) -> dict[str, Any] | None:
    """A JSON object that gives the same key twice says two things at once, so it's left out."""
    said = dict(pairs)
    return said if len(said) == len(pairs) else None


def read_result(raw: str) -> Any:
    """What a board tool answered. An answer marked as an error is a failed read, whatever else it says."""
    line = next((x[6:] for x in raw.splitlines() if x.startswith("data: ")), raw)
    answer = json.loads(line, object_pairs_hook=_once)
    result = answer.get("result") if isinstance(answer, dict) and "error" not in answer else None
    if not isinstance(result, dict) or result.get("isError", False) is not False:
        raise ValueError("the board reader reported an error")
    content = result.get("content")
    if not isinstance(content, list) or len(content) != 1 or not isinstance(content[0], dict):
        raise ValueError("the board reader's answer can't be read")
    return json.loads(content[0].get("text"), object_pairs_hook=_once)


def _named(raw: Any) -> bool:
    """Only when it says outright that it isn't private, who asked, that it wasn't Crumpet, and that its card is there and open."""
    return (
        isinstance(raw, dict)
        and raw.get("private") is False
        and raw.get("card_open") is True
        and bool(_text(raw.get("card")))
        and bool(_text(raw.get("asked_by")))
        and "crumpet" not in _text(raw.get("asked_by")).casefold()
    )


def _id(raw: Any) -> str:
    try:
        return str(UUID(raw["id"]))   # it goes in a link, so it has to be an id and nothing else
    except (AttributeError, KeyError, TypeError, ValueError):
        return ""


def _question(raw: Any) -> dict[str, Any] | None:
    choices = (raw.get("choices") or []) if isinstance(raw, dict) else []
    if not _named(raw) or not _id(raw) or not _text(raw.get("question")) or not isinstance(choices, list):
        return None
    if not all(isinstance(c, dict) and _text(c.get("label")) for c in choices):
        return None   # a question shown without one of its choices would be a different question
    shown = {
        "id": _id(raw),
        "card": _text(raw.get("card")),
        "asked_by": _text(raw.get("asked_by")),
        "question": _text(raw.get("question")),
        "because": _text(raw.get("because")),
        "needed_by": _text(raw.get("needed_by")),
        "choices": [{"label": _text(c.get("label")), "detail": _text(c.get("detail")), "pick": c.get("pick") is True} for c in choices],
    }
    # What saving an answer here needs, and only on a question its asker marked ordinary. The board checks again.
    wording, ids = _text(raw.get("wording")), [_text(c.get("id")) for c in choices]
    if raw.get("ordinary") is True and re.fullmatch(r"[a-f0-9]{64}", wording) and all(ids) and len(set(ids)) == len(ids) > 0:
        shown.update(ordinary=True, wording=wording, choices=[{"id": i, **c} for i, c in zip(ids, shown["choices"])])
    return shown


def _approval(raw: Any) -> dict[str, Any] | None:
    """A question asked as a board approval."""
    if not isinstance(raw, dict):
        return None
    card, why, pick = _text(raw.get("card")), _text(raw.get("why")), _text(raw.get("suggested"))
    why = why.removesuffix(f"Card: {card}").rstrip() if card else why   # the screen names the card itself
    if pick and pick != "Say yes or no.":
        why = f"{why}\n\nSuggested: {pick}".strip()
    q = _question({**raw, "question": raw.get("title"), "because": why, "needed_by": None, "choices": None, "ordinary": None})
    return q and {**q, "approval": True}


def _waiting(answer: Any) -> list[Any] | None:
    return answer["waiting"] if isinstance(answer, dict) and isinstance(answer.get("waiting"), list) else None


def _uncounted(answer: Any) -> int:
    """How many the reader left out itself. A number that makes no sense still means there are some."""
    more = answer.get("more", 0) if isinstance(answer, dict) else 0
    return more if type(more) is int and more >= 0 else 1


def _same(rows: list[tuple[Any, dict[str, Any] | None]]) -> list[list[tuple[Any, dict[str, Any] | None]]]:
    """Rows put together when they're one question: the same id, or the same words on the same card."""
    groups: list[tuple[set[Any], list[Any]]] = []
    for raw, shown in rows:
        said = raw if isinstance(raw, dict) else {}
        words = _text(said.get("question") or said.get("title")).casefold()
        keys = {k for k in (_id(raw), (_text(said.get("card")), words) if words and _text(said.get("card")) else "") if k}
        mine = [g for g in groups if g[0] & keys]
        groups = [g for g in groups if not g[0] & keys]
        groups.append((keys.union(*(g[0] for g in mine)), [r for g in mine for r in g[1]] + [(raw, shown)]))
    return [rows for _, rows in groups]


def for_screen(approvals: Any, questions: Any) -> dict[str, Any]:
    """What the reader said, as {"ok", "questions", "more", "note"} or {"ok": False, "error"}. "None waiting" is only ever said when the board said so.

    A question may be asked as a board approval, as a question card, or as both, and is then shown once, as the card."""
    asked, cards = _waiting(approvals), _waiting(questions)
    if asked is None and cards is None:
        return {"ok": False, "error": NO_ANSWER}
    first, then, more = [], [], _uncounted(approvals) + _uncounted(questions)
    for rows in _same([(a, _approval(a)) for a in asked or []] + [(c, _question(c)) for c in cards or []]):
        shown = [q for _, q in rows]
        # Copies that disagree, about being private or anything else, are one question that can only be counted.
        if None in shown or len({(q["card"], q["question"].casefold()) for q in shown}) > 1:
            more += 1
            continue
        as_cards = [q for q in shown if not q.get("approval")]
        kept = list({json.dumps(q): q for q in as_cards or shown}.values())
        if len({q["id"] for q in kept}) < len(kept):
            more += 1
        else:
            (then if as_cards else first).extend(kept)
    return {"ok": True, "questions": first + then, "more": more, "note": PART if asked is None or cards is None else ""}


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
