"""Read-and-talk-only tool policy for JARVIS."""
from __future__ import annotations

from typing import Tuple

ALLOWED_TOOLS: frozenset[str] = frozenset({
    "mcp__staple__list_cards",
    "mcp__staple__read_card",
    "mcp__staple__waiting_approvals",
    "memory",
    "todo",
    "clarify",
    "jarvis_usage_today",
    "jarvis_switch_brain",
    "jarvis_status",
    "jarvis_dials",
})

DENIED_REASON = (
    "JARVIS is read-and-talk only: file access, Windows programs, commands, "
    "sending messages, and board changes are disabled."
)


def check_tool_allowed(tool_name: str, args: dict | None = None) -> Tuple[bool, str]:
    name = (tool_name or "").strip()
    if name in ALLOWED_TOOLS:
        return True, ""
    return False, f"{DENIED_REASON} (blocked tool: {name or 'unknown'})"
