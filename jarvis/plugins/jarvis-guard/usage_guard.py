"""Daily usage tracking, hypothetical cost estimation, and paid-route / budget guard."""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
import json
from pathlib import Path
import sqlite3
from typing import Any, Mapping, Optional

try:
    from .brain_control import ALLOWED_PROVIDERS, normalize_brain_token
except ImportError:
    from brain_control import ALLOWED_PROVIDERS, normalize_brain_token

# Reference pay-per-use rates (USD per 1M tokens) for visibility / hypothetical equivalent only.
# Both Claude and Gemini run on subscription plans; never bill per-token unless moved to a paid route.
REFERENCE_PRICING_PER_M: dict[str, dict[str, float]] = {
    "claude-sonnet-5-5": {
        "input": 3.00,
        "cache_read": 0.30,
        "cache_write": 3.75,
        "output": 15.00,
    },
    "gemini-4-hydrogen": {
        "input": 1.25,
        "cache_read": 0.125,
        "cache_write": 1.25,
        "output": 10.00,
    },
}

DEFAULT_RATE = {"input": 3.00, "cache_read": 0.30, "cache_write": 3.75, "output": 15.00}


def utc_day_str(ts: Optional[float] = None) -> str:
    dt = datetime.fromtimestamp(ts, tz=timezone.utc) if ts is not None else datetime.now(tz=timezone.utc)
    return dt.strftime("%Y-%m-%d")


def estimate_equiv_usd(
    model: str,
    *,
    input_tokens: int = 0,
    cache_read_tokens: int = 0,
    cache_write_tokens: int = 0,
    output_tokens: int = 0,
) -> float:
    rates = REFERENCE_PRICING_PER_M.get(normalize_brain_token(model), DEFAULT_RATE)
    # Provider input_tokens in Hermes session_model_usage may represent uncached or total;
    # keep calculation non-negative and transparent.
    uncached = max(0, int(input_tokens))
    cr = max(0, int(cache_read_tokens))
    cw = max(0, int(cache_write_tokens))
    out = max(0, int(output_tokens))
    return (
        uncached * rates["input"]
        + cr * rates["cache_read"]
        + cw * rates["cache_write"]
        + out * rates["output"]
    ) / 1_000_000.0


@dataclass
class DailyUsageSummary:
    day: str
    calls: int = 0
    input_tokens: int = 0
    cache_read_tokens: int = 0
    cache_write_tokens: int = 0
    output_tokens: int = 0
    equiv_usd: float = 0.0
    by_model: dict[str, dict[str, Any]] | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "day_utc": self.day,
            "calls": self.calls,
            "input_tokens": self.input_tokens,
            "cache_read_tokens": self.cache_read_tokens,
            "cache_write_tokens": self.cache_write_tokens,
            "output_tokens": self.output_tokens,
            "pay_per_use_equiv_usd": round(self.equiv_usd, 6),
            "subscription_covered": True,
            "by_model": self.by_model or {},
        }


def append_usage_event(log_path: Path, event: Mapping[str, Any]) -> None:
    log_path.parent.mkdir(parents=True, exist_ok=True)
    with log_path.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(dict(event), ensure_ascii=False) + "\n")


def load_daily_usage_from_jsonl(log_path: Path, *, day: Optional[str] = None) -> DailyUsageSummary:
    target_day = day or utc_day_str()
    summary = DailyUsageSummary(day=target_day, by_model={})
    if not log_path.exists():
        return summary
    for line in log_path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if row.get("day_utc") != target_day:
            continue
        model = str(row.get("model") or "unknown")
        inp = int(row.get("input_tokens") or 0)
        cr = int(row.get("cache_read_tokens") or 0)
        cw = int(row.get("cache_write_tokens") or 0)
        out = int(row.get("output_tokens") or 0)
        usd = float(
            row.get("equiv_usd")
            if row.get("equiv_usd") is not None
            else estimate_equiv_usd(model, input_tokens=inp, cache_read_tokens=cr, cache_write_tokens=cw, output_tokens=out)
        )
        summary.calls += 1
        summary.input_tokens += inp
        summary.cache_read_tokens += cr
        summary.cache_write_tokens += cw
        summary.output_tokens += out
        summary.equiv_usd += usd
        bucket = summary.by_model.setdefault(
            model,
            {"calls": 0, "input_tokens": 0, "cache_read_tokens": 0, "cache_write_tokens": 0, "output_tokens": 0, "equiv_usd": 0.0},
        )
        bucket["calls"] += 1
        bucket["input_tokens"] += inp
        bucket["cache_read_tokens"] += cr
        bucket["cache_write_tokens"] += cw
        bucket["output_tokens"] += out
        bucket["equiv_usd"] = round(bucket["equiv_usd"] + usd, 6)
    return summary


def load_daily_usage_from_state_db(db_path: Path, *, day: Optional[str] = None) -> DailyUsageSummary:
    """Aggregate today's usage from Hermes's canonical ``state.db`` (``session_model_usage`` + ``sessions``)."""
    target_day = day or utc_day_str()
    summary = DailyUsageSummary(day=target_day, by_model={})
    if not db_path.exists():
        return summary
    start_ts = datetime.strptime(target_day, "%Y-%m-%d").replace(tzinfo=timezone.utc).timestamp()
    end_ts = start_ts + 86400.0
    conn = sqlite3.connect(str(db_path))
    try:
        rows = conn.execute(
            """
            SELECT u.model, u.input_tokens, u.output_tokens, u.cache_read_tokens,
                   u.cache_write_tokens, u.api_calls, u.estimated_cost_usd
            FROM session_model_usage u
            JOIN sessions s ON s.id = u.session_id
            WHERE u.updated_at >= ? AND u.updated_at < ?
            """,
            (start_ts, end_ts),
        ).fetchall()
    except sqlite3.Error:
        rows = []
    finally:
        conn.close()

    for model, inp, out, cr, cw, calls, cost in rows:
        m = str(model or "unknown")
        inp_i, out_i, cr_i, cw_i, calls_i = int(inp or 0), int(out or 0), int(cr or 0), int(cw or 0), int(calls or 0)
        usd = float(cost) if cost else estimate_equiv_usd(
            m, input_tokens=inp_i, cache_read_tokens=cr_i, cache_write_tokens=cw_i, output_tokens=out_i
        )
        summary.calls += calls_i
        summary.input_tokens += inp_i
        summary.cache_read_tokens += cr_i
        summary.cache_write_tokens += cw_i
        summary.output_tokens += out_i
        summary.equiv_usd += usd
        bucket = summary.by_model.setdefault(
            m,
            {"calls": 0, "input_tokens": 0, "cache_read_tokens": 0, "cache_write_tokens": 0, "output_tokens": 0, "equiv_usd": 0.0},
        )
        bucket["calls"] += calls_i
        bucket["input_tokens"] += inp_i
        bucket["cache_read_tokens"] += cr_i
        bucket["cache_write_tokens"] += cw_i
        bucket["output_tokens"] += out_i
        bucket["equiv_usd"] = round(bucket["equiv_usd"] + usd, 6)
    return summary


def combined_daily_usage(db_path: Path, log_path: Path, *, day: Optional[str] = None) -> DailyUsageSummary:
    """Return the higher-fidelity daily totals between ``usage.jsonl`` and ``state.db``."""
    from_log = load_daily_usage_from_jsonl(log_path, day=day)
    from_db = load_daily_usage_from_state_db(db_path, day=day)
    return from_log if from_log.calls >= from_db.calls else from_db


def check_budget_and_route(
    *,
    provider: str,
    model: str,
    summary: DailyUsageSummary,
    daily_call_limit: int = 200,
    daily_equiv_usd_limit: float = 4.0,
    warn_fraction: float = 0.7,
) -> tuple[bool, str]:
    """Return ``(allowed, message)``. Refuses non-subscription routes and exceeded caps."""
    prov = (provider or "").strip().lower()
    if prov and prov not in ALLOWED_PROVIDERS:
        return (
            False,
            f"Stopping here: provider '{provider}' ({model}) is not an approved subscription route. "
            "JARVIS never moves to a paid route by itself.",
        )
    if daily_call_limit > 0 and summary.calls >= daily_call_limit:
        return (
            False,
            f"Daily call cap reached ({summary.calls}/{daily_call_limit} calls today, "
            f"~${summary.equiv_usd:.2f} equiv on subscription). Stopping instead of spending further or moving to a paid route.",
        )
    if daily_equiv_usd_limit > 0 and summary.equiv_usd >= daily_equiv_usd_limit:
        return (
            False,
            f"Daily equivalent spend cap reached (~${summary.equiv_usd:.2f}/${daily_equiv_usd_limit:.2f} today "
            f"across {summary.calls} calls on subscription). Stopping instead of spending further or moving to a paid route.",
        )
    warn_note = ""
    if (daily_call_limit > 0 and summary.calls >= daily_call_limit * warn_fraction) or (
        daily_equiv_usd_limit > 0 and summary.equiv_usd >= daily_equiv_usd_limit * warn_fraction
    ):
        warn_note = (
            f"Usage notice: {summary.calls}/{daily_call_limit} calls "
            f"(~${summary.equiv_usd:.2f}/${daily_equiv_usd_limit:.2f} subscription-equivalent today)."
        )
    return True, warn_note
