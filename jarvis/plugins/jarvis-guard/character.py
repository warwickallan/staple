"""Pax character dials, serious mode, and non-repeating fresh lines for JARVIS."""
from __future__ import annotations

from datetime import datetime, timezone
import json
from pathlib import Path
import re
from typing import Any

DEFAULT_DIALS: dict[str, int] = {
    "humour": 40,
    "bluntness": 65,
    "speak_up": 30,
}

# Dry, concise British-butler lines — rotated so none repeats within a UTC day.
FRESH_LINES: tuple[str, ...] = (
    "Still upright and keeping score.",
    "At your service, with minimal theatricality.",
    "Quietly watching the board so you don't have to.",
    "Standing by, tea optional.",
    "No alarms yet, which counts as a good start.",
    "All ears and no terminal access, as arranged.",
    "Ready when you are; the board isn't going anywhere.",
    "Keeping things brief unless you ask for the long version.",
    "Present, attentive, and strictly read-only.",
    "Same thread, fresh patience.",
    "Nothing on fire at my end.",
    "Waiting on your word, not the other way around.",
)

_SERIOUS_RE = re.compile(
    r"\b("
    r"health|hospital|doctor|sick|pain|injury|diagnosis|medication|symptom|emergency|ambulance|"
    r"money|debt|overdraft|bank|invoice|tax|billing|broke|afford|fraud|scam|"
    r"died|death|funeral|grief|bad news|fired|redundan|crash|crisis|"
    r"frustrated|annoyed|fed up|doing my head in|sick of|useless|broken|not working|furious|angry"
    r")\b",
    re.IGNORECASE,
)

_DIAL_SET_RE = re.compile(
    r"\b(?:set|dial|put|change|adjust|turn)\s+(?:your\s+)?(humour|humor|bluntness|speak[\s_-]?up)\s+(?:to|at)\s+(\d{1,3})\b",
    re.IGNORECASE,
)
_DIAL_NUDGE_RE = re.compile(
    r"\b(more|less|up|down|raise|lower)\s+(humour|humor|bluntness|speak[\s_-]?up)\b|"
    r"\bturn\s+(up|down)\s+(?:your\s+)?(humour|humor|bluntness|speak[\s_-]?up)\b",
    re.IGNORECASE,
)


def _utc_day() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d")


def _clamp_dial(val: Any, default: int) -> int:
    try:
        n = int(val)
    except (TypeError, ValueError):
        return default
    return max(0, min(100, n))


def _norm_dial_name(raw: str) -> str:
    low = re.sub(r"[\s_-]+", "_", raw.strip().lower())
    if low == "humor":
        return "humour"
    if low in ("humour", "bluntness", "speak_up"):
        return low
    return ""


def load_character_state(path: Path) -> dict[str, Any]:
    state: dict[str, Any] = {
        "dials": dict(DEFAULT_DIALS),
        "honesty": "fixed",
        "day_utc": _utc_day(),
        "used_lines": [],
    }
    if not path.exists():
        return state
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return state
    if isinstance(raw, dict):
        d = raw.get("dials") or {}
        if isinstance(d, dict):
            for k, dv in DEFAULT_DIALS.items():
                state["dials"][k] = _clamp_dial(d.get(k), dv)
        if raw.get("day_utc") == _utc_day() and isinstance(raw.get("used_lines"), list):
            state["used_lines"] = [str(x) for x in raw["used_lines"]]
    return state


def save_character_state(path: Path, state: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, indent=2), encoding="utf-8")
    tmp.replace(path)


def set_dial(path: Path, name: str, value: Any) -> tuple[bool, dict[str, int], str]:
    key = _norm_dial_name(name)
    if not key:
        return False, load_character_state(path)["dials"], "Only humour, bluntness, and speak_up are dials; honesty cannot be adjusted."
    state = load_character_state(path)
    state["dials"][key] = _clamp_dial(value, state["dials"][key])
    save_character_state(path, state)
    return True, dict(state["dials"]), f"Set {key} to {state['dials'][key]}."


def parse_dial_command(text: str) -> tuple[str, int | str] | None:
    """Detect natural-language dial adjustments; returns (dial_name, int_value_or_delta) or None."""
    if not text:
        return None
    m = _DIAL_SET_RE.search(text)
    if m:
        key = _norm_dial_name(m.group(1))
        if key:
            return key, _clamp_dial(m.group(2), 50)
    m2 = _DIAL_NUDGE_RE.search(text)
    if m2:
        if m2.group(1) and m2.group(2):
            direction, raw_k = m2.group(1).lower(), m2.group(2)
        else:
            direction, raw_k = m2.group(3).lower(), m2.group(4)
        key = _norm_dial_name(raw_k)
        if key:
            delta = "+20" if direction in ("more", "up", "raise") else "-20"
            return key, delta
    return None


def is_serious_context(text: str) -> bool:
    return bool(text and _SERIOUS_RE.search(text))


def pick_fresh_line(path: Path, *, day: str | None = None) -> str:
    """Pick a dry line not yet used today; resets cleanly when all lines are used."""
    today = day or _utc_day()
    state = load_character_state(path)
    if state.get("day_utc") != today:
        state["day_utc"] = today
        state["used_lines"] = []
    used = set(state.get("used_lines") or [])
    available = [line for line in FRESH_LINES if line not in used]
    if not available:
        state["used_lines"] = []
        available = list(FRESH_LINES)
    chosen = available[0]
    state["used_lines"].append(chosen)
    save_character_state(path, state)
    return chosen


def build_character_directive(
    dials: dict[str, int],
    *,
    serious: bool = False,
    fresh_line: str = "",
) -> str:
    eff_humour = 0 if serious else int(dials.get("humour", DEFAULT_DIALS["humour"]))
    blunt = int(dials.get("bluntness", DEFAULT_DIALS["bluntness"]))
    speak_up = int(dials.get("speak_up", DEFAULT_DIALS["speak_up"]))
    parts = [
        f"[JARVIS character: humour={eff_humour}/100"
        f"{' (SERIOUS MODE ON: zero jokes)' if serious else ''}, "
        f"bluntness={blunt}/100, speak_up={speak_up}/100, honesty=fixed.]"
    ]
    if fresh_line and eff_humour >= 25 and not serious:
        parts.append(f"[Optional fresh dry line if natural (use at most once today): {fresh_line}]")
    return "\n".join(parts)
