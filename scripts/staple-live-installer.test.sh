#!/usr/bin/env bash
# GH-36: the installer targets live only when named explicitly. Scratch copies in $HOME only; it never runs a real
# install, never touches :3200 or :3100, and every case stops at the guard or at --dry-run.
#   bash scripts/staple-live-installer.test.sh
set -Eeuo pipefail
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
me=$(id -un)
[[ $HOME == /home/* ]] || { echo "SKIP: needs a /home/<user> HOME (got $HOME)"; exit 0; }
scratch=$(mktemp -d "$HOME/.staple-live-installer-test-XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
mkdir -p "$scratch/repo/scripts"
cp "$here/staple-test-install.sh" "$here/staple-test-install.mjs" "$scratch/repo/scripts/"
: > "$scratch/login"; printf '#!/bin/sh\n' > "$scratch/start"; cp "$scratch/start" "$scratch/stop"; chmod 700 "$scratch/start" "$scratch/stop"
inst="$scratch/repo/scripts/staple-test-install.sh"
live=(--target live --user "$me" --home "$HOME" --port 3100 --key-file "$scratch/login" --start-script "$scratch/start" --stop-script "$scratch/stop")
fails=0

expect() {   # expect <name> <exit code> <output regex> -- args...
  local name=$1 code=$2 re=$3 out rc; shift 4
  set +e; out=$(bash "$inst" "$@" 2>&1); rc=$?; set -e
  if [[ $rc == "$code" && $out =~ $re ]]; then echo "PASS $name"; else echo "FAIL $name (exit $rc): $out"; fails=$((fails + 1)); fi
}

expect 'live without every flag refuses' 2 '--target live needs --start-script typed out' -- --target live --user "$me" --home "$HOME" --port 3100 --key-file "$scratch/login" --stop-script "$scratch/stop" --dry-run
expect 'live without --port refuses' 2 '--target live needs --port typed out' -- --target live --user "$me" --home "$HOME" --key-file "$scratch/login" --start-script "$scratch/start" --stop-script "$scratch/stop" --dry-run
expect 'live on the test port refuses' 2 'cannot use the test port 3200' -- "${live[@]/3100/3200}" --dry-run
expect 'a target-changing flag without --target live refuses' 2 '--port changes the target' -- --port 3100 --dry-run
expect 'a --home without --target live refuses' 2 '--home changes the target' -- --home "$HOME" --dry-run
expect 'unknown target refuses' 2 "Unknown --target 'prod'" -- --target prod --dry-run
expect 'a flag with no value refuses' 2 'Usage:' -- --target live --user --dry-run
expect 'bad port refuses' 2 "Invalid --port '31'" -- --target live --user "$me" --home "$HOME" --port 31 --key-file "$scratch/login" --start-script "$scratch/start" --stop-script "$scratch/stop" --dry-run
expect 'a --home outside /home refuses' 2 'absolute /home/<dir>' -- --target live --user "$me" --home /tmp/x --port 3100 --key-file "$scratch/login" --start-script "$scratch/start" --stop-script "$scratch/stop" --dry-run
expect 'live as the wrong user refuses' 2 'Run as nobody-else with' -- --target live --user nobody-else --home "$HOME" --port 3100 --key-file "$scratch/login" --start-script "$scratch/start" --stop-script "$scratch/stop" --dry-run
expect 'live dry-run names the target and plans for :3100' 0 'Target: live .*:3100.*Wait up to the configured timeout for :3100' -- "${live[@]}" --dry-run
expect 'start/stop scripts outside the target home refuse (live)' 2 'Start and stop scripts must be inside' -- "${live[@]/$scratch\/start//bin/true}" --dry-run
expect 'start/stop scripts outside the test home refuse (test)' 2 'Start and stop scripts must be inside /home/staple-test' -- --start-script /bin/true --dry-run
expect '--key-file counts as the typed-out login for live' 0 'Target: live .*:3100' -- --target live --user "$me" --home "$HOME" --port 3100 --key-file "$scratch/login" --start-script "$scratch/start" --stop-script "$scratch/stop" --dry-run
expect '--login and --key-file together refuse' 2 'alternatives; give one' -- --login "$scratch/login" --key-file "$scratch/login" --dry-run
expect '--key-file then --login refuses' 2 'alternatives; give one' -- --key-file "$scratch/login" --login "$scratch/login" --dry-run
expect 'live with a password --login refuses (key file only)' 2 'needs --key-file' -- --target live --user "$me" --home "$HOME" --port 3100 --login "$scratch/login" --start-script "$scratch/start" --stop-script "$scratch/stop" --dry-run
expect 'live with --repro refuses' 2 '--repro .*refused with --target live' -- "${live[@]}" --repro --dry-run
sha=$(printf 'a%.0s' {1..40})
expect 'live install without a commit refuses' 2 'needs the release commit typed out' -- "${live[@]}"
expect 'live install refuses when the programme check is missing' 2 'programme check refused' -- "${live[@]}" "$sha"
echo 'console.log("stub", ...process.argv.slice(2)); process.exit(1)' > "$scratch/repo/scripts/programme.mjs"
expect 'live install refuses when the programme check refuses' 2 "stub may-release $sha.*programme check refused" -- "${live[@]}" "$sha"
printf '#!/bin/sh\n' > "$scratch/start"; chmod 600 "$scratch/start"; echo 'console.log("stub ok")' > "$scratch/repo/scripts/programme.mjs"
expect 'live install goes on past an allowed release (stops at the next check)' 2 'stub ok.*(Missing executable|Missing )' -- "${live[@]}" "$sha"
expect 'test (no flags) as the wrong user still refuses as before' 2 'Run as staple-test with HOME=/home/staple-test' -- --dry-run

((fails == 0)) && echo 'PASS all' || { echo "FAIL $fails case(s)"; exit 1; }
