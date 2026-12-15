#!/usr/bin/env bash
# GH-36 polish: when the step 6 recovery can't relink the plugin to the RC's SDK, the stale link (to OLD's SDK) is
# removed before the RC starts. Reuses staple-rollback.test.sh's fixture functions (read, not edited).
#   bash scripts/staple-rollback-relink.test.sh
set -Eeuo pipefail
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
base=$(mktemp -d "${TMPDIR:-/tmp}/staple-rollback-relink-XXXXXX")
trap 'rm -rf -- "$base"' EXIT
rc_sha=ff634a738fdb98f469728ae07bd0db434fc36fef
fails=0
eval "$(sed -n '/^check() /p;/^make_home() {/,/^}/p;/^run() /p;/^args() /p;/^inst() /p;/^add_sdk() /p;/^add_plugin() /p;/^sdk_link() /p' "$here/staple-rollback.test.sh")"
declare -F make_home run args add_sdk add_plugin check >/dev/null || { echo 'FAIL could not load the fixture functions'; exit 1; }

h="$base/r1"; make_home "$h"; add_plugin "$h"; add_sdk "$h/installs/2026.1207.0-old" 2026.1207.0-old   # NEW has no SDK
echo 2026.1207.0-new > "$h/healthy"   # OLD never healthy: the recovery runs and cannot relink to NEW's (missing) SDK
out=$(run "$h" $(args "$h") --confirm-rollback --plugin-dir "$h/plugins/p/package" 2>&1) && rc=0 || rc=$?
check 'the rollback fails and the RC comes back' '[[ $rc != 0 && $out == *"Back on the RC"* ]]'
check 'the stale SDK link (to OLD) is removed, not left for the RC' '[[ ! -e "$h/plugins/p/package/node_modules/@paperclipai/plugin-sdk" && ! -L "$h/plugins/p/package/node_modules/@paperclipai/plugin-sdk" && $out == *"removed the stale link"* ]]'
((fails == 0)) && echo 'PASS all' || { echo "FAIL $fails case(s)"; exit 1; }
