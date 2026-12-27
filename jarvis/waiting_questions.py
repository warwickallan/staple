"""The questions waiting for Warwick, as the board reader hands them over, made ready for JARVIS's screen (STA-275).

It only reads. A private question is left out altogether, whoever sent it."""
from __future__ import annotations

from typing import Any
from uuid import UUID

PART = "Some of your questions couldn't be read just now. The Staple App has them all."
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


def _approval(raw: Any) -> dict[str, Any] | None:
    """A question asked as a board approval. Shown only when the reader says outright that it isn't private."""
    if not isinstance(raw, dict) or raw.get("private") is not False or not _text(raw.get("asked_by")):
        return None
    card, why, pick = _text(raw.get("card")), _text(raw.get("why")), _text(raw.get("suggested"))
    why = why.removesuffix(f"Card: {card}").rstrip() if card else why   # the screen names the card itself
    if pick and pick != "Say yes or no.":
        why = f"{why}\n\nSuggested: {pick}".strip()
    q = _question({"id": raw.get("id"), "card": card, "asked_by": raw.get("asked_by"), "question": raw.get("title"), "because": why})
    return q and {**q, "approval": True}


def _waiting(answer: Any) -> list[Any] | None:
    return answer["waiting"] if isinstance(answer, dict) and isinstance(answer.get("waiting"), list) else None


def for_screen(approvals: Any, questions: Any) -> dict[str, Any]:
    """What the reader said, as {"ok", "questions", "more", "note"} or {"ok": False, "error"}. "None waiting" is only ever said when the board said so.

    Questions are asked as board approvals today, and as question cards from a later release: until then that second list isn't there, which is no fault."""
    asked, cards = _waiting(approvals), _waiting(questions)
    said = _text(questions)
    # A reader without this tool refuses it by name; a board without the list says 404.
    not_yet = said.startswith("Refused: there is no tool") or said == "The board answered HTTP 404."
    if asked is None and cards is None:
        return {"ok": False, "error": NO_ANSWER}
    shown = [q for q in map(_question, cards or []) if q]
    same = {(q["card"], q["question"].casefold()) for q in shown}
    old = [(_approval(a)) for a in asked or []]
    first = [q for q in old if q and (q["card"], q["question"].casefold()) not in same]
    missing = asked is None or (cards is None and not not_yet)
    return {"ok": True, "questions": first + shown, "more": old.count(None) + len(cards or []) - len(shown), "note": PART if missing else ""}
