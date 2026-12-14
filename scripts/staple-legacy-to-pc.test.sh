#!/usr/bin/env bash
# GH-36: staple-legacy-to-pc.sh on a synthetic upstream layout in a scratch home. A stub systemctl only logs; nothing
# real is started, stopped or reloaded.   bash scripts/staple-legacy-to-pc.test.sh
set -Eeuo pipefail
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
base=$(mktemp -d "${TMPDIR:-/tmp}/staple-legacy-to-pc-XXXXXX")
trap 'rm -rf -- "$base"' EXIT
fails=0
check() { if eval "$2"; then echo "PASS $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }

make_home() {   # make_home <dir>: upstream npm CLI layout like live's (no data, no secrets)
  local h=$1 v=2026.1207.0
  mkdir -p "$h/.paperclip/cli/installs/npm/$v/node_modules/paperclipai/dist" "$h/.local/bin" "$h/.config/systemd/user/paperclipai.service.d" "$h/bin"
  printf '{"name":"paperclipai","version":"%s"}\n' "$v" > "$h/.paperclip/cli/installs/npm/$v/node_modules/paperclipai/package.json"
  echo 'console.log("x")' > "$h/.paperclip/cli/installs/npm/$v/node_modules/paperclipai/dist/index.js"
  ln -s "installs/npm/$v" "$h/.paperclip/cli/current"
  echo '{"schemaVersion":1}' > "$h/.paperclip/cli/install.json"
  printf '#!/bin/sh\nexec /usr/bin/node %s/.paperclip/cli/current/node_modules/paperclipai/dist/index.js "$@"\n' "$h" > "$h/.local/bin/paperclipai"
  printf '[Service]\nExecStart="%s/.local/bin/paperclipai" run --instance "default"\n' "$h" > "$h/.config/systemd/user/paperclipai.service"
  echo '[Service]' > "$h/.config/systemd/user/paperclipai.service.d/10-tooling-path.conf"
  printf '#!/bin/sh\necho "systemctl $*" >> %s/systemctl.log\n' "$h" > "$h/bin/systemctl"; chmod +x "$h/bin/systemctl"
  mkdir -p "$h/repo/scripts"
  sed -e "s|^home=/home/staple-test\$|home=$h|" -e "s|^user=staple-test\$|user=$(id -un)|" "$here/staple-legacy-to-pc.sh" > "$h/repo/scripts/staple-legacy-to-pc.sh"
}
run() { local h=$1; shift; HOME=$h PATH="$h/bin:$PATH" bash "$h/repo/scripts/staple-legacy-to-pc.sh" "$@"; }
snapshot() { (cd "$1" && find . -path ./repo -prune -o -printf '%p %y %m %i %s\n' | sort); }

h="$base/h1"; make_home "$h"
before=$(snapshot "$h"); shim_before=$(sha256sum < "$h/.local/bin/paperclipai")
out=$(run "$h" --dry-run 2>&1)
check 'dry-run changes nothing' '[[ "$(snapshot "$h")" == "$before" ]]'
check 'dry-run lists the planned changes' '[[ $out == *"would: hard-link copy"* && $out == *"would: link $h/pc"* && $out == *"would: write $h/.config/systemd/user/paperclipai.service.d/30-staple-pc.conf"* && $out == *"DRY RUN:"*"nothing changed"* ]]'

out=$(run "$h" 2>&1)
legacy="$h/installs/legacy-2026.1207.0"
pkg=node_modules/paperclipai/package.json
check 'converts: pc links to the legacy install' '[[ "$(readlink -f "$h/pc")" == "$legacy" ]]'
check 'legacy install is a hard-link copy (same inode, no extra disk)' '[[ "$(stat -c %i "$legacy/$pkg")" == "$(stat -c %i "$h/.paperclip/cli/installs/npm/2026.1207.0/$pkg")" ]]'
check 'cli/current and the shim are untouched' '[[ "$(readlink "$h/.paperclip/cli/current")" == installs/npm/2026.1207.0 && "$(sha256sum < "$h/.local/bin/paperclipai")" == "$shim_before" ]]'
check 'drop-in runs ~/pc through node, after clearing ExecStart' 'grep -qx "ExecStart=" "$h/.config/systemd/user/paperclipai.service.d/30-staple-pc.conf" && grep -qx "ExecStart=/usr/bin/node $h/pc/node_modules/paperclipai/dist/index.js run --instance \"default\"" "$h/.config/systemd/user/paperclipai.service.d/30-staple-pc.conf"'
check 'wrappers are mode 700 and name the unit and port' '[[ $(stat -c %a "$h/staple-start.sh") == 700 && $(stat -c %a "$h/staple-stop.sh") == 700 ]] && grep -q "systemctl --user start paperclipai.service" "$h/staple-start.sh" && grep -q "127.0.0.1:3200 " "$h/staple-stop.sh"'
check 'only daemon-reload ran: no start, stop or restart' '[[ "$(cat "$h/systemctl.log")" == "systemctl --user daemon-reload" ]]'
check 'reports PASS converted and says restart is its own step' '[[ $out == *"PASS converted"*"restart it as its own step"* ]]'

: > "$h/systemctl.log"; after=$(snapshot "$h")
out=$(run "$h" 2>&1)
check 'second run is a no-op' '[[ $out == *"PASS already converted; nothing changed."* && "$(snapshot "$h")" == "$after" && ! -s "$h/systemctl.log" ]]'

ln -sfn "$h/.paperclip/cli/installs/npm/2026.1207.0" "$h/pc.tmp" && mv -T "$h/pc.tmp" "$h/pc"   # pc pointing outside installs
out=$(run "$h" 2>&1) && rc=0 || rc=$?
check 'pc linking outside ~/installs refuses' '[[ $rc == 2 && $out == *"links outside"* ]]'

h="$base/h2"; make_home "$h"; mkdir "$h/pc"
out=$(run "$h" 2>&1) && rc=0 || rc=$?
check 'a real pc directory refuses' '[[ $rc == 2 && $out == *"is not a link; refusing"* ]]'
check 'a real pc directory refuses before changing anything' '[[ ! -e "$h/installs" && ! -e "$h/.config/systemd/user/paperclipai.service.d/30-staple-pc.conf" && ! -e "$h/staple-start.sh" ]]'

h="$base/h3"; make_home "$h"; echo 'different' > "$h/staple-start.sh"; chmod 700 "$h/staple-start.sh"
run "$h" >/dev/null 2>&1
check 'an existing different wrapper is kept aside, not lost' 'ls "$h"/staple-start.sh.pre-staple-* >/dev/null 2>&1 && grep -q different "$h"/staple-start.sh.pre-staple-*'

h="$base/h4"; make_home "$h"; rm "$h/.paperclip/cli/current"
out=$(run "$h" 2>&1) && rc=0 || rc=$?
check 'no cli/current link refuses before changing anything' '[[ $rc == 2 && $out == *"not the upstream npm CLI layout"* && ! -e "$h/installs" && ! -e "$h/pc" ]]'

out=$(run "$base/h1" --target live --user "$(id -un)" --home "$base/h1" 2>&1) && rc=0 || rc=$?
check 'live without --port refuses' '[[ $rc == 2 && $out == *"--target live needs --port typed out"* ]]'
out=$(run "$base/h1" --port 3100 2>&1) && rc=0 || rc=$?
check 'a target-changing flag without --target live refuses' '[[ $rc == 2 && $out == *"--port changes the target"* ]]'

((fails == 0)) && echo 'PASS all' || { echo "FAIL $fails case(s)"; exit 1; }
