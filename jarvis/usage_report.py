#!/usr/bin/env python3
"""Measure and report JARVIS daily usage (actual tokens, cache reuse, and pay-per-use equiv)."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys
from typing import Any

HERE = Path(__file__).resolve().parent
PLUGIN_DIR = HERE / "plugins" / "jarvis-guard"
if str(PLUGIN_DIR) not in sys.path:
    sys.path.insert(0, str(PLUGIN_DIR))

from usage_guard import daily_usage, utc_day_str  # noqa: E402


def _count_sessions_today(log_path: Path, target_day: str) -> int:
    if not log_path.exists():
        return 0
    seen: set[str] = set()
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
        sid = str(row.get("session_id") or "").strip()
        if sid:
            seen.add(sid)
    return len(seen)


def build_daily_report(hermes_home: Path, *, day: str | None = None) -> dict[str, Any]:
    target_day = day or utc_day_str()
    log_path = hermes_home / "plugin-data" / "jarvis-guard" / "usage.jsonl"
    summary = daily_usage(log_path, day=target_day)
    sessions_today = _count_sessions_today(log_path, target_day)

    total_prompt = summary.input_tokens + summary.cache_read_tokens + summary.cache_write_tokens
    cache_reuse_pct = (
        round((summary.cache_read_tokens / total_prompt) * 100.0, 1) if total_prompt > 0 else 0.0
    )

    out = summary.to_dict()
    out["sessions_today"] = sessions_today
    out["cache_reuse_pct"] = cache_reuse_pct
    out["billed_extra_usd"] = 0.0
    return out


def format_report_text(rep: dict[str, Any]) -> str:
    lines = [
        f"JARVIS Daily Usage Report ({rep['day_utc']} UTC)",
        f"- Sessions today: {rep['sessions_today']}, API calls: {rep['calls']}",
        f"- Tokens: input={rep['input_tokens']:,}, cache_read={rep['cache_read_tokens']:,}, "
        f"cache_write={rep['cache_write_tokens']:,}, output={rep['output_tokens']:,} "
        f"(cache_reuse={rep['cache_reuse_pct']}%)",
        f"- Plan billing: subscription-covered ($0.00 extra billed); "
        f"pay-per-use equivalent estimate=${rep['pay_per_use_equiv_usd']:.4f}",
    ]
    for model, stats in sorted((rep.get("by_model") or {}).items()):
        lines.append(
            f"  * {model}: calls={stats['calls']}, in={stats['input_tokens']:,}, "
            f"cr={stats['cache_read_tokens']:,}, cw={stats['cache_write_tokens']:,}, "
            f"out={stats['output_tokens']:,}, equiv=${stats['equiv_usd']:.4f}"
        )
    return "\n".join(lines)


def main() -> int:
    ap = argparse.ArgumentParser(description="Report JARVIS daily usage.")
    ap.add_argument(
        "--hermes-home",
        default=os.environ.get("HERMES_HOME") or str(Path.home() / ".hermes" / "profiles" / "jarvis"),
    )
    ap.add_argument("--day", default=None, help="UTC date YYYY-MM-DD (default: today)")
    ap.add_argument("--json", action="store_true", help="Emit JSON")
    args = ap.parse_args()

    rep = build_daily_report(Path(args.hermes_home), day=args.day)
    if args.json:
        print(json.dumps(rep, indent=2))
    else:
        print(format_report_text(rep))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
