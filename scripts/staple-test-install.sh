#!/usr/bin/env bash
# Mack runs this manually inside WSL Ubuntu-24.04 as staple-test.
set -Eeuo pipefail

home=/home/staple-test
installs="$home/installs"
pc="$home/pc"
repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
helper="$repo_root/scripts/staple-test-install.mjs"
repro=false
dry_run=false
health_timeout=300
requested_sha=
artifact_dir=
switch_started=false

on_exit() {
  local status=$?
  trap - EXIT
  trap '' INT TERM HUP PIPE
  set +e
  if ((status != 0)) && $switch_started; then restore_old || true; fi
  exit "$status"
}
trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

usage() { echo 'Usage: staple-test-install.sh [--dry-run] [--repro] [--health-timeout-seconds N] [--artifact-dir PATH] [MAIN_COMMIT_SHA]' >&2; }
while (($#)); do
  case "$1" in
    --dry-run) dry_run=true ;;
    --repro) repro=true ;;
    --artifact-dir)
      shift
      if (($# == 0)) || [[ -z $1 ]]; then usage; exit 2; fi
      artifact_dir=$1 ;;
    --health-timeout-seconds)
      shift
      if (($# == 0)) || [[ ! $1 =~ ^[1-9][0-9]*$ ]] || ((${#1} > 6)); then usage; exit 2; fi
      health_timeout=$1 ;;
    -*) usage; exit 2 ;;
    *) if [[ -n "$requested_sha" ]]; then usage; exit 2; fi; requested_sha=$1 ;;
  esac
  shift
done
if [[ -n "$requested_sha" && ! "$requested_sha" =~ ^[a-f0-9]{40}$ ]]; then
  echo 'Use a full lowercase 40-character main commit SHA.' >&2; exit 2
fi
if [[ -n "$artifact_dir" && -z "$requested_sha" ]]; then
  echo '--artifact-dir requires a full lowercase 40-character main commit SHA.' >&2; exit 2
fi
if [[ $(id -un) != staple-test || $HOME != "$home" ]]; then
  echo 'Run as staple-test with HOME=/home/staple-test.' >&2; exit 2
fi
case "$repo_root" in "$home"/*) ;; *) echo 'Run the installer from a checkout inside /home/staple-test.' >&2; exit 2 ;; esac

if $dry_run; then
  node "$helper" plan "$requested_sha" "$($repro && echo repro || echo no-repro)" "$artifact_dir"
  exit 0
fi

required_commands=(npm node readlink)
if [[ -z "$artifact_dir" ]]; then required_commands+=(gh); fi
for command in "${required_commands[@]}"; do command -v "$command" >/dev/null || { echo "Missing $command" >&2; exit 2; }; done
for file in "$home/start-test.sh" "$home/stop-test.sh"; do
  [[ -x "$file" ]] || { echo "Missing executable $file" >&2; exit 2; }
done
[[ -e "$pc" || -L "$pc" ]] || { echo 'Current pc install is missing.' >&2; exit 2; }
[[ -d "$pc" ]] || { echo 'Current pc is not a directory.' >&2; exit 2; }
if [[ ! -L "$pc" ]]; then
  echo 'pc is a real directory. Top-level contents:' >&2
  find "$pc" -mindepth 1 -maxdepth 1 -printf '  %f\n' >&2
  echo 'Stop: Mack must inspect data, config, .env and lock files, then convert pc to a link into /home/staple-test/installs/ as a separate manual step.' >&2
  exit 2
fi
[[ -n ${STAPLE_TEST_LOGIN:-} && -f ${STAPLE_TEST_LOGIN:-} ]] || { echo 'Set STAPLE_TEST_LOGIN to the existing test board login file.' >&2; exit 2; }
case "$(readlink -f -- "$STAPLE_TEST_LOGIN")" in "$home"/*) ;; *) echo 'Test board login must be inside /home/staple-test.' >&2; exit 2 ;; esac
node "$helper" login-check "$STAPLE_TEST_LOGIN"
[[ ! -L "$installs" ]] || { echo 'installs must not be a symlink.' >&2; exit 2; }
old_target=$(readlink -f -- "$pc")
case "$old_target" in "$installs"/*) ;; *) echo 'Current pc link must point into /home/staple-test/installs/.' >&2; exit 2 ;; esac
# GH-36: take and verify our own backup (db dump, .env, config.json, secrets/) from the CURRENT install before anything is
# downloaded or switched. Code rollback cannot undo database migrations. Any failure here stops the install.
instance_dir=${STAPLE_INSTANCE_DIR:-${PAPERCLIP_HOME:-$home/.paperclip}/instances/${PAPERCLIP_INSTANCE_ID:-default}}
node "$repo_root/scripts/staple-install-backup.mjs" run --instance-dir "$instance_dir" --paperclip-cli "$old_target/node_modules/paperclipai/dist/index.js" \
  || { echo 'Pre-install backup failed; nothing was installed or switched.' >&2; exit 1; }
mkdir -p -- "$installs"

run_id=
sha=
if [[ -n "$artifact_dir" ]]; then
  sha=$requested_sha
else
  run_rows=$(gh run list --repo warwickallan/staple --workflow staple-package.yml --branch main --event push --status success --limit 100 --json databaseId,headSha --jq '.[] | [.databaseId, .headSha] | @tsv')
  while IFS=$'\t' read -r candidate_id candidate_sha; do
    [[ -n "$candidate_id" && "$candidate_sha" =~ ^[a-f0-9]{40}$ ]] || continue
    if [[ -z "$requested_sha" || $candidate_sha == "$requested_sha" ]]; then
      run_id=$candidate_id
      sha=$candidate_sha
      break
    fi
  done <<< "$run_rows"
  [[ -n "$run_id" ]] || { echo 'No successful Staple package main run found among the latest 100; supply a newer SHA or check gh auth.' >&2; exit 1; }
fi

download="$installs/.download-$sha-$$"
[[ ! -e "$download" ]] || { echo "Download folder already exists: $download" >&2; exit 1; }
mkdir -- "$download"
log="$installs/install-$sha-$(date -u +%Y%m%dT%H%M%SZ)-$$.log"
echo "Installer log: $log"
exec >> "$log" 2>&1
if [[ -n "$artifact_dir" ]]; then
  echo "Installing main $sha from local artifact folder $artifact_dir; log: $log"
  verified=$(node "$helper" copy-artifact "$artifact_dir" "$download" "$sha")
else
  echo "Installing main $sha from workflow run $run_id; log: $log"
  gh run download "$run_id" --repo warwickallan/staple --name "staple-package-$sha" --dir "$download"
  verified=$(node "$helper" verify "$download" "$sha")
fi
version=$(node -e 'console.log(JSON.parse(process.argv[1]).version)' "$verified")
new_dir="$installs/$version"
[[ ! -e "$new_dir" && ! -L "$new_dir" ]] || { echo "Install already exists: $new_dir" >&2; exit 1; }
mkdir -- "$new_dir"
printf '%s\n' "$verified" > "$new_dir/verified.json"
printf '@paperclipai:registry=http://127.0.0.1:9/\n' > "$new_dir/.npmrc"
mapfile -t tarballs < <(node -e 'const v=JSON.parse(process.argv[1]); for(const p of v.packages) console.log(process.argv[2]+"/"+p.file)' "$verified" "$download")
echo "Installing ${#tarballs[@]} local Staple tarballs into $new_dir"
npm install --prefix "$new_dir" --ignore-scripts --omit=dev --no-audit --no-fund --package-lock=true "${tarballs[@]}"
# --ignore-scripts also skips embedded Postgres's own postinstall, which creates the ICU
# library symlinks it needs (12 Dec: "libicui18n.so.60: cannot open shared object file").
# Run just that one known script, then prove the links exist and resolve before switching.
pg_pkg="$new_dir/node_modules/@embedded-postgres/linux-x64"
if [[ -d "$pg_pkg" ]]; then
  [[ -f "$pg_pkg/scripts/hydrate-symlinks.js" ]] || { echo "Embedded Postgres has no hydrate-symlinks.js; refusing to switch." >&2; exit 1; }
  (cd -- "$pg_pkg" && node scripts/hydrate-symlinks.js)
  pg_links=$(find "$pg_pkg/native/lib" -maxdepth 1 -type l | wc -l)
  pg_broken=$(find "$pg_pkg/native/lib" -maxdepth 1 -xtype l | wc -l)
  ((pg_links > 0 && pg_broken == 0)) || { echo "Embedded Postgres libraries not linked ($pg_links links, $pg_broken broken); refusing to switch." >&2; exit 1; }
  echo "Embedded Postgres libraries linked: $pg_links symlinks, none broken."
fi
node "$helper" install-check "$new_dir" "$new_dir/verified.json" "$version"
node "$new_dir/node_modules/paperclipai/dist/index.js" --version | grep -Fx -- "$version"

old_version=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).version)' "$old_target/node_modules/paperclipai/package.json")
[[ -n "$old_version" && "$old_version" != "$version" ]] || { echo 'Old and new versions must differ to prove the switch.' >&2; exit 1; }
echo "Current pc target: $old_target; version: $old_version"

wait_health() {
  local expected=$1 deadline=$((SECONDS + health_timeout))
  while ((SECONDS < deadline)); do
    if node "$helper" health-version "$expected" "$STAPLE_TEST_LOGIN" >/dev/null 2>&1; then return 0; fi
    sleep 2
  done
  node "$helper" health-version "$expected" "$STAPLE_TEST_LOGIN" || true
  echo "Health with version $expected did not recover on :3200 within $health_timeout seconds." >&2
  return 1
}

restore_old() {
  local result=0
  echo 'Switch failed; restoring previous install.' >&2
  if ! "$home/stop-test.sh"; then
    echo 'Rollback stop failed; leaving pc and service untouched. Mack must intervene.' >&2
    return 1
  fi
  if [[ -L "$pc" ]]; then
    if ! rm -- "$pc"; then echo 'Cannot remove pc link for rollback.' >&2; return 1; fi
  fi
  if [[ ! -e "$pc" ]]; then
    if [[ -d "$old_target" ]]; then
      if ! ln -s -- "$old_target" "$pc"; then echo 'Cannot restore pc link.' >&2; return 1; fi
    else echo 'Rollback target missing.' >&2; return 1; fi
  fi
  if [[ $(readlink -f -- "$pc") != "$old_target" ]]; then
    echo 'pc does not resolve to the rollback target; refusing to start.' >&2
    return 1
  fi
  if ((result == 0)); then
    "$home/start-test.sh" || result=1
  fi
  if ((result == 0)); then wait_health "$old_version" || result=1; fi
  if ((result == 0)); then echo "Rollback healthy: $old_target"; else echo 'Rollback needs Mack to intervene.' >&2; fi
  return "$result"
}

switch_started=true
"$home/stop-test.sh"
rm -- "$pc"
ln -s -- "$new_dir" "$pc"
"$home/start-test.sh"
wait_health "$version"
node "$helper" no-login
node "$helper" smoke "$STAPLE_TEST_LOGIN"
if $repro; then
  node "$repo_root/work/GH-7/accept.mjs" self
  node "$repo_root/work/GH-9/repro.mjs"
fi
switch_started=false
echo "PASS installed $version on :3200 from $sha; old install retained at $old_target"
