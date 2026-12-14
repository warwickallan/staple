#!/usr/bin/env bash
# GH-36: convert the upstream npm CLI layout into the layout staple-test-install.sh installs into. Idempotent; --dry-run
# prints every action and changes nothing. It never restarts the service: the first restart is its own step (Mack's
# 4 Dec lesson: a staging `paperclipai update` rewrote the live launcher shim, so nothing here runs the CLI or touches
# the shim or ~/.paperclip/cli).
#
# Before (upstream, as live :3100 is):            After:
#   ~/.paperclip/cli/current -> installs/npm/<V>    ~/.paperclip/cli unchanged (current, install.json, shim all kept)
#   ~/.local/bin/paperclipai  (shim -> cli/current) ~/installs/legacy-<V>   hard-link copy of cli/installs/npm/<V>
#   systemd --user unit, ExecStart = the shim        ~/pc -> ~/installs/legacy-<V>
#                                                    unit drop-in 30-staple-pc.conf: ExecStart = node ~/pc/.../index.js
#                                                    ~/staple-start.sh, ~/staple-stop.sh (systemctl --user wrappers)
# The hard-link copy costs no disk and leaves cli/current working, so undoing it is: remove the drop-in,
# `systemctl --user daemon-reload`, restart. The installer then takes ~/pc -> installs/legacy-<V> as the old install.
#
#   staple-legacy-to-pc.sh [--dry-run] [--target test|live --user NAME --home PATH --port N] [--unit NAME.service]
# With no target flags it is the :3200 test copy as staple-test. --target live needs every one of --user, --home and
# --port typed out, and a port other than 3200 (the same rule as the installer).
set -Eeuo pipefail

home=/home/staple-test
user=staple-test
port=3200
target=test
unit=paperclipai.service
dry_run=false
explicit=()

usage() { echo 'Usage: staple-legacy-to-pc.sh [--dry-run] [--unit NAME.service] [--target test|live --user NAME --home PATH --port N]' >&2; }
flag_value() { if (($# < 2)) || [[ -z $2 || $2 == -* ]]; then usage; exit 2; fi; }
while (($#)); do
  case "$1" in
    --target) flag_value "$@"; shift; target=$1; explicit+=(target) ;;
    --user) flag_value "$@"; shift; user=$1; explicit+=(user) ;;
    --home) flag_value "$@"; shift; home=$1; explicit+=(home) ;;
    --port) flag_value "$@"; shift; port=$1; explicit+=(port) ;;
    --unit) flag_value "$@"; shift; unit=$1 ;;
    --dry-run) dry_run=true ;;
    *) usage; exit 2 ;;
  esac
  shift
done
has_flag() { local f; for f in "${explicit[@]}"; do [[ $f == "$1" ]] && return 0; done; return 1; }
case "$target" in
  test) for f in user home port; do if has_flag "$f"; then echo "--$f changes the target; name it explicitly with --target live." >&2; exit 2; fi; done ;;
  live)
    for f in user home port; do has_flag "$f" || { echo "--target live needs --$f typed out; refusing." >&2; exit 2; }; done
    [[ $port != 3200 ]] || { echo '--target live cannot use the test port 3200.' >&2; exit 2; } ;;
  *) echo "Unknown --target '$target'; use test or live." >&2; exit 2 ;;
esac
[[ $user =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || { echo "Invalid --user '$user'." >&2; exit 2; }
if has_flag home; then [[ $home == /home/* && $home != */ && $home != *..* && $home != *//* ]] || { echo '--home must be an absolute /home/<dir> path.' >&2; exit 2; }; fi
[[ $port =~ ^[1-9][0-9]{3,4}$ ]] && ((port <= 65535)) || { echo "Invalid --port '$port'." >&2; exit 2; }
[[ $unit =~ ^[A-Za-z0-9_.@-]+\.service$ ]] || { echo "Invalid --unit '$unit'." >&2; exit 2; }
if [[ $(id -un) != "$user" || $HOME != "$home" ]]; then echo "Run as $user with HOME=$home." >&2; exit 2; fi

cli="$home/.paperclip/cli"
installs="$home/installs"
pc="$home/pc"
unit_dir="$home/.config/systemd/user"
dropin_dir="$unit_dir/$unit.d"
dropin="$dropin_dir/30-staple-pc.conf"
start_wrapper="$home/staple-start.sh"
stop_wrapper="$home/staple-stop.sh"
changed=0

say() { echo "$*"; }
act() {   # act <description> -- command...
  local what=$1; shift 2
  if $dry_run; then say "would: $what"; else say "do: $what"; "$@"; fi
  changed=$((changed + 1))
}
write_file() {   # write_file <path> <mode> <content>: only when absent or different
  local path=$1 mode=$2 content=$3
  if [[ -f $path && ! -L $path && "$(cat -- "$path")" == "$content" && $(stat -c '%a' -- "$path") == "$mode" ]]; then
    say "ok: $path already as expected"; return 0
  fi
  [[ ! -L $path && ( ! -e $path || -f $path ) ]] || { echo "$path exists and is not a regular file; refusing." >&2; exit 2; }
  if [[ -e $path ]]; then
    local keep="$path.pre-staple-$(date -u +%Y%m%dT%H%M%SZ)"
    act "keep the existing $path as $keep" -- cp -p -- "$path" "$keep"
  fi
  act "write $path (mode $mode)" -- bash -c 'umask 077; printf "%s\n" "$2" > "$1.tmp" && chmod "$3" "$1.tmp" && mv -- "$1.tmp" "$1"' _ "$path" "$content" "$mode"
}

say "Target: $target ($user, $home, :$port, $unit)$($dry_run && echo ' DRY RUN: nothing will change')"

# 1. Read the upstream layout. Nothing here changes anything.
[[ -L "$cli/current" ]] || { echo "$cli/current is not a link: not the upstream npm CLI layout." >&2; exit 2; }
payload=$(readlink -f -- "$cli/current")
case "$payload" in "$cli/installs/npm/"*) ;; *) echo "$cli/current does not point into $cli/installs/npm/." >&2; exit 2 ;; esac
pkg="$payload/node_modules/paperclipai/package.json"
[[ -f $pkg ]] || { echo "No paperclipai package under $payload." >&2; exit 2; }
version=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).version)' "$pkg")
[[ $version =~ ^[0-9A-Za-z][0-9A-Za-z.+-]*$ ]] || { echo "Unexpected version '$version'." >&2; exit 2; }
legacy="$installs/legacy-$version"
[[ -f "$unit_dir/$unit" ]] || { echo "No systemd --user unit $unit_dir/$unit." >&2; exit 2; }
# Every refusal happens here, before anything changes.
if [[ -L $pc ]]; then
  case "$(readlink -f -- "$pc")" in "$installs"/*) ;; *) echo "$pc links outside $installs ($(readlink -f -- "$pc")); refusing." >&2; exit 2 ;; esac
elif [[ -e $pc ]]; then
  echo "$pc exists and is not a link; refusing (see Mack's convert-pc.sh for that layout)." >&2; exit 2
fi
if [[ -e $legacy || -L $legacy ]]; then
  [[ -d $legacy && ! -L $legacy && "$(stat -c '%d:%i' -- "$legacy/node_modules/paperclipai/package.json" 2>/dev/null)" == "$(stat -c '%d:%i' -- "$pkg")" ]] \
    || { echo "$legacy exists but is not a hard-link copy of $payload; refusing." >&2; exit 2; }
fi
[[ ! -L $installs && ( ! -e $installs || -d $installs ) ]] || { echo "$installs must be a real directory." >&2; exit 2; }
say "Upstream install: $payload (paperclipai $version)"

# 2. ~/installs: a real directory.
[[ ! -L $installs ]] || { echo "$installs must not be a symlink." >&2; exit 2; }
[[ -d $installs ]] || act "create $installs (mode 700)" -- mkdir -m 700 -- "$installs"

# 3. ~/installs/legacy-<V>: hard-link copy of the upstream install (no extra disk; cli/current keeps working).
if [[ -e $legacy || -L $legacy ]]; then
  [[ -d $legacy && ! -L $legacy && "$(stat -c '%d:%i' -- "$legacy/node_modules/paperclipai/package.json" 2>/dev/null)" == "$(stat -c '%d:%i' -- "$pkg")" ]] \
    || { echo "$legacy exists but is not a hard-link copy of $payload; refusing." >&2; exit 2; }
  say "ok: $legacy already a hard-link copy of $payload"
else
  act "hard-link copy $payload to $legacy" -- cp -al -- "$payload" "$legacy"
fi

# 4. ~/pc -> ~/installs/legacy-<V>. An existing link into ~/installs means the conversion is already done (a later
# install may have moved it on); a real directory or a link elsewhere refuses.
if [[ -L $pc ]]; then
  current=$(readlink -f -- "$pc")
  case "$current" in "$installs"/*) say "ok: $pc already links into $installs ($current)" ;;
    *) echo "$pc links outside $installs ($current); refusing." >&2; exit 2 ;; esac
elif [[ -e $pc ]]; then
  echo "$pc exists and is not a link; refusing (see Mack's convert-pc.sh for that layout)." >&2; exit 2
else
  act "link $pc -> $legacy" -- ln -s -- "$legacy" "$pc"
fi

# 5. Unit drop-in: run the program in ~/pc, not through the shim. Environment, PATH and other drop-ins stay as they are.
[[ -d $dropin_dir ]] || act "create $dropin_dir" -- mkdir -p -m 700 -- "$dropin_dir"
dropin_content="# GH-36 (staple-legacy-to-pc.sh): run the install in ~/pc instead of the cli/current shim.
# Undo: remove this file, systemctl --user daemon-reload, restart.
[Service]
ExecStart=
ExecStart=/usr/bin/node $home/pc/node_modules/paperclipai/dist/index.js run --instance \"default\""
if $dry_run && [[ ! -d $dropin_dir ]]; then say "would: write $dropin (mode 600)"; changed=$((changed + 1))
else write_file "$dropin" 600 "$dropin_content"; fi

# 6. Start and stop wrappers for staple-test-install.sh --start-script / --stop-script and staple-rollback.sh.
write_file "$start_wrapper" 700 "#!/bin/bash
# GH-36: start the Staple service ($unit) for staple-test-install.sh / staple-rollback.sh.
set -eu
export XDG_RUNTIME_DIR=/run/user/\$(id -u)
systemctl --user start $unit
echo \"started $unit\""
write_file "$stop_wrapper" 700 "#!/bin/bash
# GH-36: stop the Staple service ($unit) and wait until :$port is closed and Postgres has gone.
set -eu
export XDG_RUNTIME_DIR=/run/user/\$(id -u)
systemctl --user stop $unit
for i in \$(seq 1 60); do
  if ! ss -ltn | grep -q '127.0.0.1:$port ' && ! pgrep -u \"\$(id -un)\" -f 'postgres -D' >/dev/null; then echo \"stopped $unit; :$port closed\"; exit 0; fi
  sleep 2
done
echo \"$unit did not stop within 120 seconds\" >&2; exit 1"

# 7. Reload unit definitions only. This does not restart the running service.
if ((changed > 0)); then
  act "systemctl --user daemon-reload (no restart)" -- env XDG_RUNTIME_DIR="/run/user/$(id -u)" systemctl --user daemon-reload
fi

if $dry_run; then say "DRY RUN: $changed change(s) would be made; nothing changed."
elif ((changed == 0)); then say "PASS already converted; nothing changed."
else say "PASS converted ($changed change(s)). The running service is untouched: restart it as its own step with $stop_wrapper then $start_wrapper, and check health and login."; fi
