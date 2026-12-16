#!/usr/bin/env bash
# GH-36: staple-rollback.sh on a synthetic install in a scratch home. A stub helper stands in for health, smoke and
# no-login; stub start/stop scripts log calls. Nothing real starts or stops.   bash scripts/staple-rollback.test.sh
set -Eeuo pipefail
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
base=$(mktemp -d "${TMPDIR:-/tmp}/staple-rollback-XXXXXX")
trap 'rm -rf -- "$base"' EXIT
rc_sha=ff634a738fdb98f469728ae07bd0db434fc36fef
fails=0
check() { if eval "$2"; then echo "PASS $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }

make_home() {   # make_home <dir>: NEW and OLD installs, pc -> NEW, a post-RC instance, and the pre-RC archive
  local h=$1 v
  for v in 2026.1207.0-old 2026.1207.0-new; do
    mkdir -p "$h/installs/$v/node_modules/paperclipai"; printf '{"version":"%s"}\n' "$v" > "$h/installs/$v/node_modules/paperclipai/package.json"
  done
  ln -s "$h/installs/2026.1207.0-new" "$h/pc"
  local i="$h/.paperclip/instances/default"
  mkdir -p "$base/arc-$$" "$i/db"; (umask 077; echo OLD-ENV > "$base/arc-$$/.env"; echo '{}' > "$base/arc-$$/config.json"; mkdir -p "$base/arc-$$/db" "$base/arc-$$/secrets" "$base/arc-$$/data/storage"; echo OLD-DB > "$base/arc-$$/db/PG_VERSION"; echo k > "$base/arc-$$/secrets/master.key"; echo s > "$base/arc-$$/data/storage/f")
  mkdir -p -m 700 "$h/backups"
  tar -czf "$h/backups/staple-pre-$rc_sha-20261214T000000Z-1.tgz" -C "$base/arc-$$" ${ARC_PARTS:-.env config.json db secrets data}
  rm -rf "$base/arc-$$"; chmod 600 "$h/backups/staple-pre-$rc_sha-20261214T000000Z-1.tgz"
  (cd "$h/backups" && sha256sum "staple-pre-$rc_sha-20261214T000000Z-1.tgz" > "staple-pre-$rc_sha-20261214T000000Z-1.tgz.sha256")
  chmod 700 "$i"; (umask 077; echo NEW-ENV > "$i/.env"; echo NEW-DB > "$i/db/PG_VERSION")
  printf '#!/bin/sh\necho start >> %s/calls\n' "$h" > "$h/start.sh"; printf '#!/bin/sh\necho stop >> %s/calls\n' "$h" > "$h/stop.sh"
  chmod 700 "$h/start.sh" "$h/stop.sh"; : > "$h/login"
  mkdir -p "$h/repo/scripts"
  sed -e "s|^home=/home/staple-test\$|home=$h|" -e "s|^user=staple-test\$|user=$(id -un)|" \
      -e "s|^stop_script=\${stop_script:-\$home/stop-test.sh}\$|stop_script=\${stop_script:-\$home/stop.sh}|" \
      -e "s|^start_script=\${start_script:-\$home/start-test.sh}\$|start_script=\${start_script:-\$home/start.sh}|" \
      -e 's|^health_timeout=300$|health_timeout=2|' \
      "$here/staple-rollback.sh" > "$h/repo/scripts/staple-rollback.sh"
  # Stub helper: health-version passes only for the version in $h/healthy (none = never healthy); the rest log and pass.
  cat > "$h/repo/scripts/staple-test-install.mjs" <<EOF
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const [cmd, arg] = process.argv.slice(2);
if (cmd === 'login-check') { const { statSync } = await import('node:fs'); process.exit(process.env.STAPLE_BOARD_AUTH === 'key' && (statSync(arg).mode & 0o777) !== 0o600 ? 1 : 0); }
appendFileSync('$h/calls', cmd + (arg ? ' ' + arg : '') + '\n');
if (cmd === 'health-version') { const ok = existsSync('$h/healthy') && readFileSync('$h/healthy', 'utf8').trim() === arg; process.exit(ok ? 0 : 1); }
console.log('PASS ' + cmd);
EOF
}
run() { local h=$1; shift; HOME=$h STAPLE_TEST_LOGIN="$h/login" bash "$h/repo/scripts/staple-rollback.sh" "$@"; }
args() { echo --rc "$rc_sha" --archive "$1/backups/staple-pre-$rc_sha-20261214T000000Z-1.tgz" --old "$1/installs/2026.1207.0-old"; }
inst() { echo "$1/.paperclip/instances/default"; }

h="$base/h1"; make_home "$h"
out=$(run "$h" $(args "$h") 2>&1) && rc=0 || rc=$?
check 'refuses without --confirm-rollback, before any stop' '[[ $rc == 2 && $out == *"needs Warwick"* && ! -e "$h/calls" ]]'
out=$(run "$h" $(args "$h") --confirm-rollback --port 3100 2>&1) && rc=0 || rc=$?
check 'a target-changing flag without --target live refuses' '[[ $rc == 2 && $out == *"--port changes the target"* ]]'
out=$(run "$h" --rc "$rc_sha" --archive "$h/backups/staple-pre-$rc_sha-20261214T000000Z-1.tgz" --old "$h/installs/2026.1207.0-new" --confirm-rollback 2>&1) && rc=0 || rc=$?
check '--old equal to the running install refuses' '[[ $rc == 2 && $out == *"running install"* && ! -e "$h/calls" ]]'
cp -p "$h/backups/staple-pre-$rc_sha-20261214T000000Z-1.tgz.sha256" "$base/sha.keep"; echo "0000  x" > "$h/backups/staple-pre-$rc_sha-20261214T000000Z-1.tgz.sha256"
out=$(run "$h" $(args "$h") --confirm-rollback 2>&1) && rc=0 || rc=$?
check 'a bad archive checksum refuses before any stop' '[[ $rc == 2 && ! -e "$h/calls" ]]'
cp -p "$base/sha.keep" "$h/backups/staple-pre-$rc_sha-20261214T000000Z-1.tgz.sha256"

out=$(run "$h" $(args "$h") --check-only 2>&1) && rc=0 || rc=$?
check '--check-only runs every precondition and changes nothing' '[[ $rc == 0 && $out == *"CHECK-ONLY PASS: would roll back"*"nothing changed."* && ! -e "$h/calls" && "$(readlink -f "$h/pc")" == "$h/installs/2026.1207.0-new" ]]'
for missing in 'secrets/master.key:.env config.json db data' 'data/storage/:.env config.json db secrets' 'PG_VERSION:.env config.json secrets data'; do
  m=${missing%%:*}; hx="$base/miss-${m//\//_}"; ARC_PARTS=${missing#*:} make_home "$hx"
  out=$(run "$hx" $(args "$hx") --confirm-rollback 2>&1) && rc=0 || rc=$?
  check "an archive without $m refuses before any stop" '[[ $rc == 2 && $out == *"$m"* && ! -e "$hx/calls" ]]'
done
echo 2026.1207.0-old > "$h/healthy"
out=$(run "$h" $(args "$h") --confirm-rollback 2>&1) && rc=0 || rc=$?
check 'rolls back: exit 0 and PASS line' '[[ $rc == 0 && $out == *"PASS rolled back to 2026.1207.0-old on :3200"* ]]'
check 'pc links to OLD' '[[ "$(readlink -f "$h/pc")" == "$h/installs/2026.1207.0-old" ]]'
check 'instance restored from the archive, modes 700/600' '[[ "$(cat "$(inst "$h")/.env")" == OLD-ENV && "$(cat "$(inst "$h")/db/PG_VERSION")" == OLD-DB && $(stat -c %a "$(inst "$h")") == 700 && $(stat -c %a "$(inst "$h")/.env") == 600 ]]'
check 'post-RC instance kept beside it' '[[ "$(cat "$(inst "$h").post-$rc_sha/.env")" == NEW-ENV ]]'
check 'order: stop, start, health OLD, no-login, smoke' '[[ "$(grep -vx "health-version 2026.1207.0-old" "$h/calls" | tr "\n" " ")" == "stop start no-login smoke "* ]] && grep -qx "health-version 2026.1207.0-old" "$h/calls"'
out=$(run "$h" $(args "$h") --confirm-rollback 2>&1) && rc=0 || rc=$?
check 'a second rollback for the same RC refuses (post dir exists or OLD is running)' '[[ $rc == 2 ]]'

h="$base/h2"; make_home "$h"; echo 2026.1207.0-new > "$h/healthy"   # OLD never gets healthy: must put the RC back
out=$(run "$h" $(args "$h") --confirm-rollback 2>&1) && rc=0 || rc=$?
check 'unhealthy OLD: exits non-zero and says it put the RC back' '[[ $rc != 0 && $out == *"putting the RC back"* && $out == *"Back on the RC"* ]]'
check 'unhealthy OLD: pc links to NEW again and the post-RC data is live again' '[[ "$(readlink -f "$h/pc")" == "$h/installs/2026.1207.0-new" && "$(cat "$(inst "$h")/.env")" == NEW-ENV && ! -e "$(inst "$h").post-$rc_sha" ]]'
check 'unhealthy OLD: the failed rollback instance is kept, not deleted' 'ls -d "$(inst "$h")".failed-rollback-* >/dev/null 2>&1'

# ---- plugin SDK link (Mack's STA-74 step): the plugin uses the release's own SDK, version = release version ----------
add_sdk() { mkdir -p "$1/node_modules/@paperclipai/plugin-sdk"; printf '{"name":"@paperclipai/plugin-sdk","version":"%s"}\n' "$2" > "$1/node_modules/@paperclipai/plugin-sdk/package.json"; }
add_plugin() { mkdir -p "$1/plugins/p/package"; echo '{"name":"@paperclipai/plugin-github-card-sync","version":"0.1.0","dependencies":{"@paperclipai/plugin-sdk":"1.0.0"}}' > "$1/plugins/p/package/package.json"; }
sdk_link() { readlink -f "$1/plugins/p/package/node_modules/@paperclipai/plugin-sdk"; }

h="$base/p1"; make_home "$h"; add_plugin "$h"; add_sdk "$h/installs/2026.1207.0-old" 2026.1207.0-old; add_sdk "$h/installs/2026.1207.0-new" 2026.1207.0-new
mkdir -p "$h/plugins/p/package/node_modules/@paperclipai"; ln -s "$h/installs/2026.1207.0-new/node_modules/@paperclipai/plugin-sdk" "$h/plugins/p/package/node_modules/@paperclipai/plugin-sdk"
echo 2026.1207.0-old > "$h/healthy"
out=$(run "$h" $(args "$h") --confirm-rollback --plugin-dir "$h/plugins/p/package" 2>&1) && rc=0 || rc=$?
check 'plugin: rollback relinks the plugin to OLD'"'"'s own SDK' '[[ $rc == 0 && "$(sdk_link "$h")" == "$h/installs/2026.1207.0-old/node_modules/@paperclipai/plugin-sdk" && $out == *"Plugin SDK linked:"*"(2026.1207.0-old)"* ]]'

h="$base/p2"; make_home "$h"; add_plugin "$h"; add_sdk "$h/installs/2026.1207.0-new" 2026.1207.0-new
out=$(run "$h" $(args "$h") --confirm-rollback --plugin-dir "$h/plugins/p/package" 2>&1) && rc=0 || rc=$?
check 'plugin: OLD without an SDK refuses before any stop' '[[ $rc == 2 && $out == *"OLD has no matching plugin SDK"* && ! -e "$h/calls" ]]'

h="$base/p3"; make_home "$h"; add_plugin "$h"; add_sdk "$h/installs/2026.1207.0-old" 1.0.0
out=$(run "$h" $(args "$h") --confirm-rollback --plugin-dir "$h/plugins/p/package" 2>&1) && rc=0 || rc=$?
check 'plugin: an SDK whose version is not the release'"'"'s refuses (1.0.0 is not 2026.1207.0-old)' '[[ $rc == 2 && $out == *"not the release'"'"'s own (2026.1207.0-old)"* && ! -e "$h/calls" ]]'

h="$base/p4"; make_home "$h"; add_plugin "$h"; add_sdk "$h/installs/2026.1207.0-old" 2026.1207.0-old; add_sdk "$h/plugins/p/package" 1.0.0
out=$(run "$h" $(args "$h") --confirm-rollback --plugin-dir "$h/plugins/p/package" 2>&1) && rc=0 || rc=$?
check 'plugin: a bundled (real) SDK directory is never replaced' '[[ $rc == 2 && $out == *"a bundled SDK"* && ! -e "$h/calls" ]]'

h="$base/p5"; make_home "$h"; add_plugin "$h"; add_sdk "$h/installs/2026.1207.0-old" 2026.1207.0-old; add_sdk "$h/installs/2026.1207.0-new" 2026.1207.0-new
echo 2026.1207.0-new > "$h/healthy"   # OLD never healthy: the RC and its SDK link come back
out=$(run "$h" $(args "$h") --confirm-rollback --plugin-dir "$h/plugins/p/package" 2>&1) && rc=0 || rc=$?
check 'plugin: a failed rollback links the plugin back to the RC'"'"'s SDK' '[[ $rc != 0 && "$(sdk_link "$h")" == "$h/installs/2026.1207.0-new/node_modules/@paperclipai/plugin-sdk" ]]'

# ---- Gravity, PR 159 ------------------------------------------------------------------------------------------------
h="$base/g1"; make_home "$h"; (umask 077; echo 'pcp_test_keyfile_0000000000000001' > "$h/key"); chmod 644 "$h/key"
out=$(run "$h" $(args "$h") --key-file "$h/key" --check-only 2>&1) && rc=0 || rc=$?
check 'a non-600 key file fails before any stop, even with --check-only' '[[ $rc == 2 && $out == *"failed its check"* && ! -e "$h/calls" ]]'
echo 'pcp_test_keyfile_0000000000000001' > "$base/outside-key"; chmod 600 "$base/outside-key"; ln -s "$base/outside-key" "$h/key-link"
out=$(run "$h" $(args "$h") --key-file "$h/key-link" --check-only 2>&1) && rc=0 || rc=$?
check 'a key file that resolves outside the home fails before any stop' '[[ $rc == 2 && $out == *"must be inside"* && ! -e "$h/calls" ]]'

h="$base/g2"; make_home "$h"; echo 2026.1207.0-new > "$h/healthy"   # OLD never healthy, AND the recovery's stop fails
printf '#!/bin/sh\nn=$(grep -c stop %s/calls 2>/dev/null || true); n=${n:-0}; echo stop >> %s/calls; [ "$n" -lt 1 ]\n' "$h" "$h" > "$h/stop.sh"; chmod 700 "$h/stop.sh"
out=$(run "$h" $(args "$h") --confirm-rollback 2>&1) && rc=0 || rc=$?
check 'recovery stop fails: nothing is moved and the post-RC instance is untouched' '[[ $rc != 0 && $out == *"Recovery stop failed; nothing moved"* && "$(cat "$(inst "$h").post-$rc_sha/.env")" == NEW-ENV && "$(cat "$(inst "$h")/.env")" == OLD-ENV ]]'

h="$base/g3"; make_home "$h"; echo 2026.1207.0-new > "$h/healthy"
sed -i 's|^tar -C "$instance" -xzpf "$archive" --no-same-owner$|false|' "$h/repo/scripts/staple-rollback.sh"   # the restore itself fails
out=$(run "$h" $(args "$h") --confirm-rollback 2>&1) && rc=0 || rc=$?
check 'restore fails after the move: the RC instance and pc come back' '[[ $rc != 0 && $out == *"Back on the RC"* && "$(cat "$(inst "$h")/.env")" == NEW-ENV && ! -e "$(inst "$h").post-$rc_sha" && "$(readlink -f "$h/pc")" == "$h/installs/2026.1207.0-new" ]]'
fn() { sed -n '/^plugin_sdk_of() {/,/^}/p;/^plugin_sdk_link() {/,/^}/p' "$1"; }
check 'installer and rollback use the identical SDK link functions' '[[ -n "$(fn "$here/staple-rollback.sh")" && "$(fn "$here/staple-test-install.sh")" == "$(fn "$here/staple-rollback.sh")" ]]'

out=$(bash "$here/staple-rollback.sh" --no-such-flag 2>&1) && rc=0 || rc=$?
check 'the usage text lists every flag the parser accepts, including --health-timeout-seconds' '[[ $rc == 2 && $out == *"--health-timeout-seconds N"* ]]'

((fails == 0)) && echo 'PASS all' || { echo "FAIL $fails case(s)"; exit 1; }
