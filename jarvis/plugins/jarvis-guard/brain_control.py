"""Brain allowlist, switch-intent parsing, and active-brain identification for JARVIS."""
from __future__ import annotations

from dataclasses import dataclass
import re
from typing import Optional


@dataclass(frozen=True)
class BrainSpec:
    key: str
    label: str
    provider: str
    model: str
    aliases: tuple[str, ...]


CLAUDE_BRAIN = BrainSpec(
    key="claude",
    label="Claude",
    provider="claude-subscription-directsdk-experimental",
    model="claude-sonnet-5-5",
    aliases=(
        "claude",
        "sonnet",
        "sonnet-5-5",
        "sonnet-5.5",
        "claude-sonnet",
        "claude-sonnet-5-5",
        "claude-sonnet-5-5[1m]",
        "claude-subscription-directsdk-experimental/claude-sonnet-5-5",
    ),
)

GEMINI_BRAIN = BrainSpec(
    key="gemini",
    label="Gemini",
    provider="google-ai-ultra",
    model="gemini-4-hydrogen",
    aliases=(
        "gemini",
        "hydrogen",
        "gemini-4",
        "gemini-4-hydrogen",
        "google-ai-ultra/gemini-4-hydrogen",
    ),
)

ALLOWED_BRAINS: tuple[BrainSpec, ...] = (CLAUDE_BRAIN, GEMINI_BRAIN)
ALLOWED_PROVIDERS: frozenset[str] = frozenset(b.provider for b in ALLOWED_BRAINS)

_ALIAS_MAP: dict[str, BrainSpec] = {}
for _brain in ALLOWED_BRAINS:
    for _alias in _brain.aliases:
        _ALIAS_MAP[_alias.lower()] = _brain

# Common non-brain English words so "use the board" or "use my list" does not trigger a brain switch.
_NON_BRAIN_USE_WORDS = frozenset({
    "the", "a", "an", "this", "that", "it", "them", "these", "those", "my", "your", "our",
    "his", "her", "their", "board", "staple", "memory", "todo", "tools", "tool", "one", "two",
    "english", "plain", "short", "voice", "text", "notes", "note", "card", "cards",
    "next", "previous", "last", "first", "done", "backlog", "review", "blocked", "shorter",
})

# Known external/non-approved model or provider tokens that SHOULD trigger unknown-brain refusal
# even when the user does not include the word "brain" or "model" (e.g. "Switch to Astra").
_MODEL_FAMILY_WORDS = frozenset({
    "astra", "gpt", "chatgpt", "opus", "haiku", "fable", "mythos", "sol", "luna", "terra",
    "grok", "qwen", "llama", "codellama", "deepseek", "mistral", "mixtral", "kimi",
    "openai", "anthropic", "google", "openrouter", "ollama", "lmstudio", "nous",
    "helium", "neon", "carbon", "flash",
})

_SLASH_MODEL_RE = re.compile(r"^\s*/model\s+([^\s]+)(?:\s+(.*))?$", re.IGNORECASE | re.DOTALL)
_SWITCH_WITH_KEYWORD_RE = re.compile(
    r"^\s*(?:(?:hey|ok|okay)\s+)?(?:jarvis[,:\s]+)?(?:please\s+)?"
    r"(?:(?:switch|change|swap|move)\s+(?:(?:your|the)\s+)?(?:(?:brain|model)\s+)?(?:to|over\s+to)\s+(?:(?:the|your)\s+)?|"
    r"use\s+(?:the\s+)?(?:brain|model)\s+)"
    r"[\"']?([A-Za-z0-9._:/-]+)[\"']?(.*)$",
    re.IGNORECASE | re.DOTALL,
)
_BARE_SWITCH_RE = re.compile(
    r"^\s*(?:(?:hey|ok|okay)\s+)?(?:jarvis[,:\s]+)?(?:please\s+)?"
    r"(?:switch|change|swap)\s+(?:to|over\s+to)\s+(?:(?:the|your)\s+)?"
    r"[\"']?([A-Za-z0-9._:/-]+)[\"']?(.*)$",
    re.IGNORECASE | re.DOTALL,
)
_USE_NAMED_RE = re.compile(
    r"^\s*(?:(?:hey|ok|okay)\s+)?(?:jarvis[,:\s]+)?(?:please\s+)?"
    r"use\s+(?:the\s+)?[\"']?([A-Za-z0-9._:/-]+)[\"']?"
    r"(?:\s+(?:brain|model))?"
    r"(?:\s*[,.;!?]?\s*|\s+(?:now|please|from\s+now\s+on|for\s+this|and\s+.*|then\s+.*))?$",
    re.IGNORECASE | re.DOTALL,
)


_CARD_ID_RE = re.compile(r"^STA-\d+$", re.IGNORECASE)  # not any LETTERS-n: "GPT-5" is a brain name
_ADJACENT_BRAIN_TARGET_RE = re.compile(
    r"^\s*(?:(?:hey|ok|okay)\s+)?(?:jarvis[,:\s]+)?(?:please\s+)?"
    r"(?:(?:switch|change|swap|move)\s+(?:(?:your|the)\s+)?(?:brain|model)\s+(?:to|over\s+to)\s+|"
    r"(?:switch|change|swap|move)\s+(?:to|over\s+to)\s+(?:(?:the|your)\s+)?[A-Za-z0-9._:/-]+\s+(?:brain|model)\b|"
    r"use\s+(?:the\s+)?(?:(?:brain|model)\s+[A-Za-z0-9._:/-]+|[A-Za-z0-9._:/-]+\s+(?:brain|model)\b))",
    re.IGNORECASE,
)


def _looks_like_brain_target(raw_target: str) -> bool:
    if resolve_brain(raw_target) is not None:
        return True
    cleaned = (raw_target or "").strip().strip("\"'`.,!?;:")
    if not cleaned or _CARD_ID_RE.match(cleaned):
        return False
    low = normalize_brain_token(cleaned)
    if not low or low in _NON_BRAIN_USE_WORDS:
        return False
    if low.endswith(("brain", "model")):
        return True
    if any(ch in low for ch in ("/", ":", "-", "_")) or any(ch.isdigit() for ch in low):
        return True
    return low in _MODEL_FAMILY_WORDS


def normalize_brain_token(raw: str) -> str:
    text = (raw or "").strip().strip("\"'`.,!?;:")
    if text.lower().endswith("[1m]"):
        text = text[:-4]
    return text.lower()


def resolve_brain(raw: str) -> Optional[BrainSpec]:
    """Return the approved BrainSpec for *raw*, or None if unknown/disallowed."""
    norm = normalize_brain_token(raw)
    if not norm:
        return None
    if norm in _ALIAS_MAP:
        return _ALIAS_MAP[norm]
    full = (raw or "").strip().strip("\"'`.,!?;:").lower()
    return _ALIAS_MAP.get(full)


def brain_label_for(provider: str = "", model: str = "") -> str:
    prov = (provider or "").strip().lower()
    mod = normalize_brain_token(model)
    for brain in ALLOWED_BRAINS:
        if mod and mod in {normalize_brain_token(a) for a in brain.aliases}:
            if not prov or prov == brain.provider:
                return brain.label
        if prov == brain.provider and not mod:
            return brain.label
    if "claude" in mod or "sonnet" in mod or "claude" in prov:
        return "Claude"
    if "gemini" in mod or "hydrogen" in mod or "google" in prov:
        return "Gemini"
    return model or provider or "Unknown"


@dataclass(frozen=True)
class SwitchIntent:
    requested: bool
    raw_target: str = ""
    brain: Optional[BrainSpec] = None
    trailing_text: str = ""


def parse_switch_intent(user_text: str) -> SwitchIntent:
    """Detect whether *user_text* explicitly asks to switch brains/models."""
    if not isinstance(user_text, str):
        return SwitchIntent(requested=False)
    # Strip synthetic voice-turn framing if present on raw prompt text.
    clean = user_text.strip()
    if not clean:
        return SwitchIntent(requested=False)

    m = _SLASH_MODEL_RE.match(clean)
    if m:
        raw_target = m.group(1).strip().strip("\"'`.,!?;:")
        trailing = (m.group(2) or "").strip()
        return SwitchIntent(
            requested=True,
            raw_target=raw_target,
            brain=resolve_brain(raw_target),
            trailing_text=trailing,
        )

    has_brain_keyword = bool(_ADJACENT_BRAIN_TARGET_RE.match(clean))
    if has_brain_keyword:
        m = _SWITCH_WITH_KEYWORD_RE.match(clean)
        if m:
            raw_target = m.group(1).strip().strip("\"'`.,!?;:")
            if normalize_brain_token(raw_target) not in _NON_BRAIN_USE_WORDS:
                trailing = (m.group(2) or "").strip()
                trailing = re.sub(r"^(?:brain|model)\b\s*[,.;!?]*\s*", "", trailing, flags=re.IGNORECASE)
                trailing = re.sub(r"^(?:now|please)\b\s*[,.;!?]*\s*", "", trailing, flags=re.IGNORECASE)
                trailing = re.sub(r"^(?:and|then)\b\s*", "", trailing, flags=re.IGNORECASE).strip()
                return SwitchIntent(
                    requested=True,
                    raw_target=raw_target,
                    brain=resolve_brain(raw_target),
                    trailing_text=trailing,
                )

    m = _BARE_SWITCH_RE.match(clean)
    if m:
        raw_target = m.group(1).strip().strip("\"'`.,!?;:")
        if _looks_like_brain_target(raw_target):
            trailing = (m.group(2) or "").strip()
            trailing = re.sub(r"^(?:brain|model)\b\s*[,.;!?]*\s*", "", trailing, flags=re.IGNORECASE)
            trailing = re.sub(r"^(?:now|please)\b\s*[,.;!?]*\s*", "", trailing, flags=re.IGNORECASE)
            trailing = re.sub(r"^(?:and|then)\b\s*", "", trailing, flags=re.IGNORECASE).strip()
            return SwitchIntent(
                requested=True,
                raw_target=raw_target,
                brain=resolve_brain(raw_target),
                trailing_text=trailing,
            )

    m = _USE_NAMED_RE.match(clean)
    if m:
        raw_target = m.group(1).strip().strip("\"'`.,!?;:")
        if has_brain_keyword or _looks_like_brain_target(raw_target):
            return SwitchIntent(
                requested=True,
                raw_target=raw_target,
                brain=resolve_brain(raw_target),
                trailing_text="",
            )
    return SwitchIntent(requested=False)


def unknown_brain_refusal(raw_target: str, current_label: str) -> str:
    return (
        f"{current_label}: I don't have a brain named '{raw_target}'. "
        f"Available brains are Claude ({CLAUDE_BRAIN.model}) and Gemini ({GEMINI_BRAIN.model}); "
        f"staying on {current_label}."
    )


def ensure_brain_prefix(reply_text: str, brain_label: str) -> str:
    """Ensure *reply_text* states which brain answered without altering replies that already do."""
    if not isinstance(reply_text, str) or not reply_text.strip() or not brain_label:
        return reply_text
    head = reply_text.lstrip()[:80].lower()
    target = brain_label.lower()
    if (
        head.startswith(f"{target}:")
        or head.startswith(f"{target} —")
        or head.startswith(f"{target} -")
        or head.startswith(f"[{target}]")
        or head.startswith(f"{target} here")
        or re.search(rf"\b{re.escape(target)}\b", head)
    ):
        return reply_text
    return f"{brain_label}: {reply_text.lstrip()}"
