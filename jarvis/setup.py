#!/usr/bin/env python3
"""Idempotent setup script for the Beast `jarvis` Hermes profile."""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import os
from pathlib import Path
import shutil
import sys

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from profile_config import apply_jarvis_profile_settings  # noqa: E402


def _load_yaml_module():
    try:
        from ruamel.yaml import YAML
        y = YAML()
        y.preserve_quotes = True
        return ("ruamel", y)
    except ImportError:
        import yaml
        return ("pyyaml", yaml)


def load_yaml_file(path: Path) -> dict:
    if not path.exists():
        return {}
    kind, mod = _load_yaml_module()
    if kind == "ruamel":
        data = mod.load(path.read_text(encoding="utf-8"))
        return dict(data) if data else {}
    data = mod.safe_load(path.read_text(encoding="utf-8"))
    return dict(data) if data else {}


def save_yaml_file(path: Path, data: dict) -> None:
    kind, mod = _load_yaml_module()
    tmp = path.with_suffix(".yaml.tmp")
    if kind == "ruamel":
        with tmp.open("w", encoding="utf-8") as fh:
            mod.dump(data, fh)
    else:
        tmp.write_text(mod.safe_dump(data, sort_keys=False), encoding="utf-8")
    os.replace(tmp, path)


def install_jarvis(
    hermes_home: Path,
    *,
    write_soul: bool = False,
    backup: bool = True,
    staple_brain_dir: str | None = None,
    decisions_dir: str | None = None,
) -> dict[str, str]:
    hermes_home = Path(hermes_home)
    hermes_home.mkdir(parents=True, exist_ok=True)

    # 1. Install jarvis-guard plugin.
    src_plugin = HERE / "plugins" / "jarvis-guard"
    dst_plugin = hermes_home / "plugins" / "jarvis-guard"
    dst_plugin.parent.mkdir(parents=True, exist_ok=True)
    if dst_plugin.exists():
        shutil.rmtree(dst_plugin)
    shutil.copytree(src_plugin, dst_plugin)

    # 2. Merge safe JARVIS settings into config.yaml.
    cfg_path = hermes_home / "config.yaml"
    backup_path = ""
    if backup and cfg_path.exists():
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        bp = hermes_home / f"config.yaml.bak-jarvis-{stamp}"
        shutil.copy2(cfg_path, bp)
        backup_path = str(bp)

    existing = load_yaml_file(cfg_path)
    updated = apply_jarvis_profile_settings(existing, staple_brain_dir=staple_brain_dir, decisions_dir=decisions_dir)
    save_yaml_file(cfg_path, updated)

    # 3. Optional SOUL.md copy (guarded behind --write-soul).
    soul_written = ""
    if write_soul:
        soul_src = HERE / "persona.md"
        soul_dst = hermes_home / "SOUL.md"
        shutil.copy2(soul_src, soul_dst)
        soul_written = str(soul_dst)

    return {
        "hermes_home": str(hermes_home),
        "plugin_dir": str(dst_plugin),
        "config_path": str(cfg_path),
        "backup_path": backup_path,
        "soul_written": soul_written,
    }


def main() -> int:
    ap = argparse.ArgumentParser(description="Install JARVIS v1 plugin and config into a Hermes profile.")
    ap.add_argument(
        "--hermes-home",
        default=os.environ.get("HERMES_HOME") or str(Path.home() / ".hermes" / "profiles" / "jarvis"),
        help="Target Hermes profile home directory",
    )
    ap.add_argument("--write-soul", action="store_true", help="Copy jarvis/persona.md to <hermes-home>/SOUL.md")
    ap.add_argument("--no-backup", action="store_true", help="Skip config.yaml backup")
    ap.add_argument(
        "--staple-brain-dir",
        default=os.environ.get("STAPLE_BRAIN_DIR") or None,
        help="Path to FusionOSv2/brain checkout for staple_brain MCP",
    )
    ap.add_argument(
        "--decisions-dir",
        default=None,
        help="Folder of Warwick's decisions that this account can open; staple_brain then puts them first. Left out: keep what is set. Empty: take it out",
    )
    args = ap.parse_args()

    res = install_jarvis(
        Path(args.hermes_home),
        write_soul=args.write_soul,
        backup=not args.no_backup,
        staple_brain_dir=args.staple_brain_dir,
        decisions_dir=args.decisions_dir,
    )
    for k, v in res.items():
        if v:
            print(f"{k}: {v}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
