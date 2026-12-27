"""The questions waiting for Warwick, as the board reader hands them over, made ready for JARVIS's screen (STA-275).

It only reads. A private question is left out altogether, whoever sent it."""
from __future__ import annotations

from typing import Any
from uuid import UUID

NOT_YET = "The board can't list your questions yet. That comes with a later release."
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
    return {
        "id": qid,
        "card": _text(raw.get("card")),
        "asked_by": _text(raw.get("asked_by")),
        "question": _text(raw.get("question")),
        "because": _text(raw.get("because")),
        "needed_by": _text(raw.get("needed_by")),
        "choices": [
            {"label": _text(c.get("label")), "detail": _text(c.get("detail")), "pick": c.get("pick") is True}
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
