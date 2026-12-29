"""Read-and-talk-only tool policy for JARVIS."""
from __future__ import annotations

from typing import Tuple

ALLOWED_TOOLS: frozenset[str] = frozenset({
    "mcp__staple__list_cards",
    "mcp__staple__read_card",
    "mcp__staple__sitrep",
    "mcp__staple__waiting_approvals",
    "mcp__staple__waiting_questions",
    "mcp__staple_brain__ask",
    "mcp__warwick_brain__ask",
    "memory",
    "todo_list",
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
    if name not in ALLOWED_TOOLS:
        return False, f"{DENIED_REASON} (blocked tool: {name or 'unknown'})"
    if name in ("mcp__staple_brain__ask", "mcp__warwick_brain__ask") and args is not None:
        if not isinstance(args, dict) or set(args.keys()) != {"question"}:
            return False, "mcp__staple_brain__ask accepts only the 'question' argument."
        q = args.get("question")
        if not isinstance(q, str) or not q.strip():
            return False, "mcp__staple_brain__ask requires a non-empty string 'question'."
    return True, ""
