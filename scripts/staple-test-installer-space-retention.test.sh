#!/usr/bin/env bash
# GH-36 follow-up: pre-backup free-space check (~2x payload via du -sk / df -Pk)
# and verified-only backup retention (STAPLE_BACKUP_KEEP, default 5).
set -Eeuo pipefail

scratch=$(mktemp -d "${TMPDIR:-/tmp}/staple-installer-space-retention.XXXXXX")
case "$(realpath -- "$scratch")" in /tmp/staple-installer-space-retention.*) ;; *) echo 'Unexpected fixture path.' >&2; exit 1 ;; esac
trap 'rm -rf -- "$scratch"' EXIT
here=$(cd -- "$(dirname -- "$0")" && pwd -P)
sha=0123456789abcdef0123456789abcdef01234567

# new_home NAME: build a fixture home; the name is also the fixture directory.
# Sets: home repo instance old shim artifact
new_home() {
  local base="$scratch/$1"
  home="$base/home"; repo="$home/repo"; instance="$home/.paperclip/instances/default"
  old="$home/installs/old"; shim="$base/shim"; artifact="$base/artifact"
  mkdir -p "$repo/scripts" "$instance/db/base" "$instance/secrets" "$old/node_modules/paperclipai" "$shim" "$artifact"
  cp "$here/staple-test-install.mjs" "$repo/scripts/"
  sed "s|^home=/home/staple-test$|home=$home|" "$here/staple-test-install.sh" > "$repo/scripts/staple-test-install.sh"
  chmod 700 "$repo/scripts/staple-test-install.sh"
  printf 'PAPERCLIP_INSTANCE_ID=default\n' > "$instance/.env"
  printf '{"database":{}}\n' > "$instance/config.json"
  printf 'fixture-key-only\n' > "$instance/secrets/master.key"
  printf '18\n' > "$instance/db/PG_VERSION"
  printf 'fake page\n' > "$instance/db/base/fake"
  printf '{"version":"old-fixture"}\n' > "$old/node_modules/paperclipai/package.json"
  ln -s "$old" "$home/pc"
  printf 'user: fixture\npassword: fixture-only-password\n' > "$home/login"
  chmod 600 "$home/login"
  printf 'PAPERCLIP_TEST_FIXTURE\n' > "$artifact/package.tgz"
  cat > "$shim/id" <<'SH'
#!/usr/bin/env bash
if [[ ${1:-} == -un ]]; then printf 'staple-test\n'; else exec /usr/bin/id "$@"; fi
SH
  cat > "$shim/npm" <<'SH'
#!/usr/bin/env bash
[[ ${1:-} == install && ${2:-} == --prefix ]] || exit 2
mkdir -p "$3/node_modules/paperclipai"
printf '{"version":"new-fixture"}\n' > "$3/node_modules/paperclipai/package.json"
SH
  cat > "$shim/node" <<'SH'
#!/usr/bin/env bash
case "$1" in
  */staple-test-install.mjs)
    case "$2" in
      login-check|check-instance-env|install-check|health-version|no-login|smoke) exit 0 ;;
      backup-paths) printf '%s\ndb\nfalse\n' "$EXPECTED_DB" ;;
      copy-artifact) printf '{"version":"new-fixture","packages":[{"file":"paperclipai-fixture.tgz"}]}\n' ;;
      *) exit 2 ;;
    esac ;;
  -e)
    case "$2" in
      *'for(const p'*) printf '%s/paperclipai-fixture.tgz\n' "$3" ;;
      *'readFileSync'*) printf 'old-fixture\n' ;;
      *) printf 'new-fixture\n' ;;
    esac
    ;;
  */paperclipai/dist/index.js) printf 'new-fixture\n' ;;
  *) exit 2 ;;
esac
SH
  # TAR_MODE: real | corrupt | verify-fail | fail-czf
  cat > "$shim/tar" <<'SH'
#!/usr/bin/env bash
case "${TAR_MODE:-real}" in
  corrupt)
    /usr/bin/tar "$@" || exit $?
    for arg in "$@"; do
      if [[ $arg == *.partial ]]; then head -c 20 -- "$arg" > "$arg.cut"; mv -- "$arg.cut" "$arg"; break; fi
    done
    exit 0 ;;
  verify-fail)
    for arg in "$@"; do [[ $arg == -dzf ]] && exit 1; done ;;
  fail-czf)
    args=("$@")
    for ((index = 0; index < ${#args[@]}; index++)); do
      if [[ ${args[index]} == -czf ]]; then
        printf 'incomplete archive\n' > "${args[index + 1]}"
        exit 42
      fi
    done ;;
esac
exec /usr/bin/tar "$@"
SH
  cat > "$shim/df" <<'SH'
#!/usr/bin/env bash
if [[ ${1:-} == -Pk ]]; then
  target=${@: -1}
  [[ -d "$target" ]] || { echo "df shim expected existing directory, got: $target" >&2; exit 2; }
  if [[ -n ${DF_LOG:-} ]]; then printf '%s\n' "$target" >> "$DF_LOG"; fi
  if [[ -n ${FAKE_AVAIL_KB:-} ]]; then
    printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\n'
    printf '/dev/fake 1048576 1000 %s 10%% %s\n' "$FAKE_AVAIL_KB" "$target"
    exit 0
  fi
fi
exec /usr/bin/df "$@"
SH
  cat > "$home/stop-test.sh" <<'SH'
#!/usr/bin/env bash
printf 'stop\n' >> "$EVENTS"
SH
  cat > "$home/start-test.sh" <<'SH'
#!/usr/bin/env bash
printf 'start\n' >> "$EVENTS"
SH
  chmod 700 "$shim"/* "$home"/stop-test.sh "$home"/start-test.sh
}

# run_install NAME TAR_MODE [FAKE_AVAIL_KB] [KEEP_MODE] [KEEP_VAL]
# KEEP_MODE: unset | set
run_install() {
  local base="$scratch/$1" tar_mode=$2 avail_kb=${3:-} keep_mode=${4:-unset} keep_val=${5:-}
  local -a unset_args=() set_args=()
  if [[ -n "$avail_kb" ]]; then set_args+=("FAKE_AVAIL_KB=$avail_kb"); fi
  if [[ "$keep_mode" == set ]]; then
    set_args+=("STAPLE_BACKUP_KEEP=$keep_val")
  else
    unset_args+=("-u" "STAPLE_BACKUP_KEEP")
  fi
  set +e
  env -u DATABASE_URL -u PAPERCLIP_CONFIG -u PAPERCLIP_HOME -u PAPERCLIP_INSTANCE_ID \
    "${unset_args[@]}" "${set_args[@]}" \
    HOME="$home" PATH="$shim:$PATH" TAR_MODE="$tar_mode" EXPECTED_DB="$instance/db" \
    EVENTS="$base/events" DF_LOG="$base/df.log" STAPLE_TEST_LOGIN="$home/login" \
    bash "$repo/scripts/staple-test-install.sh" --artifact-dir "$artifact" "$sha" \
    > "$base/stdout" 2> "$base/stderr"
  status=$?
  set -e
}

estimate_kb() {
  LC_ALL=C du -sk -- "$@" | awk '{ sum += $1 } END { print sum + 0 }'
}

matching_backups_count() {
  find "$home/backups" -maxdepth 1 -type f -name 'staple-pre-*.tgz' 2>/dev/null | wc -l
}

latest_log_backup_path() {
  local log
  log=$(find "$home/installs" -maxdepth 1 -type f -name "install-$sha-*.log" -print -quit)
  [[ -n "$log" ]] || return 1
  sed -n 's/^Verified private pre-install backup: //p' "$log" | tail -n 1
}

seed_backup() {
  local name=$1 mtime=$2
  mkdir -p -m 700 "$home/backups"
  printf 'seed %s\n' "$name" > "$home/backups/$name"
  chmod 600 "$home/backups/$name"
  touch -d "$mtime" "$home/backups/$name"
}

# (1) Low space refusal with nonexistent backups/ walks up to $home, refuses before stop/archive.
new_home low-space
est_kb=$(estimate_kb "$instance/.env" "$instance/config.json" "$instance/db" "$instance/secrets")
req_kb=$((est_kb * 2))
low_kb=$((req_kb - 1))
run_install low-space real "$low_kb"
[[ $status == 2 ]] || { echo "FAIL low-space: expected exit 2, got $status"; cat "$scratch/low-space/stderr"; exit 1; }
grep -Fq 'Insufficient free disk space' "$scratch/low-space/stderr" || { echo 'FAIL low-space: missing error header'; exit 1; }
grep -Fq "${est_kb} KB" "$scratch/low-space/stderr" || { echo 'FAIL low-space: stderr misses estimated KB'; exit 1; }
grep -Fq "${req_kb} KB" "$scratch/low-space/stderr" || { echo 'FAIL low-space: stderr misses required ~2x KB'; exit 1; }
grep -Fq "${low_kb} KB" "$scratch/low-space/stderr" || { echo 'FAIL low-space: stderr misses available KB'; exit 1; }
grep -Fq 'MB' "$scratch/low-space/stderr" || { echo 'FAIL low-space: stderr misses MB units'; exit 1; }
grep -Fxq "$home" "$scratch/low-space/df.log" || { echo 'FAIL low-space: did not walk up nonexistent backups/ to home'; exit 1; }
[[ ! -e "$scratch/low-space/events" ]] || { echo 'FAIL low-space: stop-test.sh was called'; exit 1; }
[[ ! -e "$home/backups" ]] || { echo 'FAIL low-space: backups dir was created'; exit 1; }
[[ ! -d "$home/installs/new-fixture" ]] || { echo 'FAIL low-space: new-fixture was staged'; exit 1; }
[[ $(readlink -f -- "$home/pc") == "$old" ]] || { echo 'FAIL low-space: pc changed'; exit 1; }

new_home zero-space
run_install zero-space real 0
[[ $status == 2 ]] || { echo "FAIL zero-space: expected exit 2, got $status"; exit 1; }
[[ ! -e "$scratch/zero-space/events" ]] || { echo 'FAIL zero-space: stop-test.sh was called'; exit 1; }
echo 'PASS (1) low disk space (and 0 KB) walks up nonexistent backups/ and refuses before stopping or staging'

# (2) Optional data/storage increases du estimate; exact 2x passes and below 2x refuses.
new_home storage-space-refuse
est_base=$(estimate_kb "$instance/.env" "$instance/config.json" "$instance/db" "$instance/secrets")
mkdir -p "$instance/data/storage"
dd if=/dev/zero of="$instance/data/storage/blob" bs=1024 count=256 2>/dev/null
est_full=$(estimate_kb "$instance/.env" "$instance/config.json" "$instance/db" "$instance/secrets" "$instance/data/storage")
((est_full > est_base)) || { echo 'FAIL storage-space: expected storage to raise estimate'; exit 1; }
avail_too_small=$((est_base * 2 + 10))
((avail_too_small < est_full * 2)) || { echo 'FAIL storage-space: fixture arithmetic unexpected'; exit 1; }
run_install storage-space-refuse real "$avail_too_small"
[[ $status == 2 ]] || { echo "FAIL storage-space-refuse: expected exit 2, got $status"; exit 1; }
[[ ! -e "$scratch/storage-space-refuse/events" ]] || { echo 'FAIL storage-space-refuse: stop-test.sh was called'; exit 1; }

new_home storage-space-pass
mkdir -p "$instance/data/storage"
dd if=/dev/zero of="$instance/data/storage/blob" bs=1024 count=256 2>/dev/null
est_pass=$(estimate_kb "$instance/.env" "$instance/config.json" "$instance/db" "$instance/secrets" "$instance/data/storage")
run_install storage-space-pass real "$((est_pass * 2))"
[[ $status == 0 ]] || { echo "FAIL storage-space-pass: expected exit 0, got $status"; cat "$scratch/storage-space-pass/stderr"; exit 1; }
[[ $(readlink -f -- "$home/pc") == "$home/installs/new-fixture" ]] || { echo 'FAIL storage-space-pass: pc not switched'; exit 1; }
created=$(latest_log_backup_path)
[[ -f "$created" ]] || { echo 'FAIL storage-space-pass: backup missing'; exit 1; }
/usr/bin/tar -tzf "$created" | grep -Fxq 'data/storage/blob' || { echo 'FAIL storage-space-pass: archive misses data/storage/blob'; exit 1; }
echo 'PASS (2) optional data/storage is included in du estimate; exact 2x passes and below 2x refuses'

# (3) Default retention (keep=5) prunes older matching archives by mtime while preserving unrelated files.
new_home keep-default
seed_backup 'staple-pre-ffffffffffffffffffffffffffffffffffffffff-20261201T000000Z-101.tgz' '2026-12-01T00:00:00Z'
seed_backup 'staple-pre-eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee-20261202T000000Z-102.tgz' '2026-12-02T00:00:00Z'
seed_backup 'staple-pre-dddddddddddddddddddddddddddddddddddddddd-20261203T000000Z-103.tgz' '2026-12-03T00:00:00Z'
seed_backup 'staple-pre-cccccccccccccccccccccccccccccccccccccccc-20261204T000000Z-104.tgz' '2026-12-04T00:00:00Z'
seed_backup 'staple-pre-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-20261205T000000Z-105.tgz' '2026-12-05T00:00:00Z'
seed_backup 'staple-pre-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-20261206T000000Z-106.tgz' '2026-12-06T00:00:00Z'
seed_backup 'staple-pre-0000000000000000000000000000000000000000-20261207T000000Z-107.tgz' '2026-12-07T00:00:00Z'
seed_backup 'manual-backup.tgz' '2020-01-01T00:00:00Z'
seed_backup 'db-pre-0123456789abcdef0123456789abcdef01234567.tgz' '2020-01-01T00:00:00Z'
seed_backup 'staple-pre-old.tgz.partial' '2020-01-01T00:00:00Z'
seed_backup 'staple-pre-old.tgz.partial.entries' '2020-01-01T00:00:00Z'
run_install keep-default real
[[ $status == 0 ]] || { echo "FAIL keep-default: expected exit 0, got $status"; cat "$scratch/keep-default/stderr"; exit 1; }
grep -Fxq "$home/backups" "$scratch/keep-default/df.log" || { echo 'FAIL keep-default: df did not probe existing backups dir'; exit 1; }
[[ $(matching_backups_count) == 5 ]] || { echo "FAIL keep-default: expected 5 matching backups, got $(matching_backups_count)"; exit 1; }
created=$(latest_log_backup_path)
[[ -f "$created" ]] || { echo 'FAIL keep-default: new backup missing'; exit 1; }
for kept_seed in \
  'staple-pre-cccccccccccccccccccccccccccccccccccccccc-20261204T000000Z-104.tgz' \
  'staple-pre-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-20261205T000000Z-105.tgz' \
  'staple-pre-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-20261206T000000Z-106.tgz' \
  'staple-pre-0000000000000000000000000000000000000000-20261207T000000Z-107.tgz' \
  'manual-backup.tgz' \
  'db-pre-0123456789abcdef0123456789abcdef01234567.tgz' \
  'staple-pre-old.tgz.partial' \
  'staple-pre-old.tgz.partial.entries'; do
  [[ -f "$home/backups/$kept_seed" ]] || { echo "FAIL keep-default: expected $kept_seed to be preserved"; exit 1; }
done
for pruned_seed in \
  'staple-pre-ffffffffffffffffffffffffffffffffffffffff-20261201T000000Z-101.tgz' \
  'staple-pre-eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee-20261202T000000Z-102.tgz' \
  'staple-pre-dddddddddddddddddddddddddddddddddddddddd-20261203T000000Z-103.tgz'; do
  [[ ! -e "$home/backups/$pruned_seed" ]] || { echo "FAIL keep-default: expected $pruned_seed to be pruned"; exit 1; }
done
echo 'PASS (3) default STAPLE_BACKUP_KEEP=5 prunes oldest matching archives by mtime and preserves unrelated files'

# (4) Custom STAPLE_BACKUP_KEEP=2 and STAPLE_BACKUP_KEEP=1.
new_home keep-2
seed_backup 'staple-pre-1111111111111111111111111111111111111111-20261201T000000Z-1.tgz' '2026-12-01T00:00:00Z'
seed_backup 'staple-pre-2222222222222222222222222222222222222222-20261202T000000Z-2.tgz' '2026-12-02T00:00:00Z'
seed_backup 'staple-pre-3333333333333333333333333333333333333333-20261203T000000Z-3.tgz' '2026-12-03T00:00:00Z'
seed_backup 'staple-pre-4444444444444444444444444444444444444444-20261204T000000Z-4.tgz' '2026-12-04T00:00:00Z'
run_install keep-2 real '' set 2
[[ $status == 0 ]] || { echo "FAIL keep-2: expected exit 0, got $status"; exit 1; }
[[ $(matching_backups_count) == 2 ]] || { echo "FAIL keep-2: expected 2 backups, got $(matching_backups_count)"; exit 1; }
created=$(latest_log_backup_path)
[[ -f "$created" && -f "$home/backups/staple-pre-4444444444444444444444444444444444444444-20261204T000000Z-4.tgz" ]] || { echo 'FAIL keep-2: wrong backups kept'; exit 1; }
[[ ! -e "$home/backups/staple-pre-3333333333333333333333333333333333333333-20261203T000000Z-3.tgz" ]] || { echo 'FAIL keep-2: old backup not pruned'; exit 1; }

new_home keep-1
seed_backup 'staple-pre-1111111111111111111111111111111111111111-20261201T000000Z-1.tgz' '2026-12-01T00:00:00Z'
seed_backup 'staple-pre-2222222222222222222222222222222222222222-20261202T000000Z-2.tgz' '2026-12-02T00:00:00Z'
seed_backup 'staple-pre-3333333333333333333333333333333333333333-20261203T000000Z-3.tgz' '2026-12-03T00:00:00Z'
run_install keep-1 real '' set 1
[[ $status == 0 ]] || { echo "FAIL keep-1: expected exit 0, got $status"; exit 1; }
[[ $(matching_backups_count) == 1 ]] || { echo "FAIL keep-1: expected 1 backup, got $(matching_backups_count)"; exit 1; }
created=$(latest_log_backup_path)
[[ -f "$created" ]] || { echo 'FAIL keep-1: new backup missing'; exit 1; }
echo 'PASS (4) custom STAPLE_BACKUP_KEEP=2 and STAPLE_BACKUP_KEEP=1 keep exact newest count'

# (5) Newly created backup is protected even when its mtime is older than pre-existing backups.
new_home protect-current-keep2
seed_backup 'staple-pre-1111111111111111111111111111111111111111-20990101T000000Z-1.tgz' '2099-01-01T00:00:00Z'
seed_backup 'staple-pre-2222222222222222222222222222222222222222-20990102T000000Z-2.tgz' '2099-01-02T00:00:00Z'
seed_backup 'staple-pre-3333333333333333333333333333333333333333-20990103T000000Z-3.tgz' '2099-01-03T00:00:00Z'
seed_backup 'staple-pre-4444444444444444444444444444444444444444-20990104T000000Z-4.tgz' '2099-01-04T00:00:00Z'
run_install protect-current-keep2 real '' set 2
[[ $status == 0 ]] || { echo "FAIL protect-current-keep2: expected exit 0, got $status"; exit 1; }
created=$(latest_log_backup_path)
[[ -f "$created" ]] || { echo 'FAIL protect-current-keep2: newly created backup was deleted!'; exit 1; }
[[ $(matching_backups_count) == 2 ]] || { echo "FAIL protect-current-keep2: expected 2 backups, got $(matching_backups_count)"; exit 1; }
[[ -f "$home/backups/staple-pre-4444444444444444444444444444444444444444-20990104T000000Z-4.tgz" ]] || { echo 'FAIL protect-current-keep2: newest other backup missing'; exit 1; }
[[ ! -e "$home/backups/staple-pre-3333333333333333333333333333333333333333-20990103T000000Z-3.tgz" ]] || { echo 'FAIL protect-current-keep2: older future backup not pruned'; exit 1; }

new_home protect-current-keep1
seed_backup 'staple-pre-1111111111111111111111111111111111111111-20990101T000000Z-1.tgz' '2099-01-01T00:00:00Z'
seed_backup 'staple-pre-2222222222222222222222222222222222222222-20990102T000000Z-2.tgz' '2099-01-02T00:00:00Z'
run_install protect-current-keep1 real '' set 1
[[ $status == 0 ]] || { echo "FAIL protect-current-keep1: expected exit 0, got $status"; exit 1; }
created=$(latest_log_backup_path)
[[ -f "$created" && $(matching_backups_count) == 1 ]] || { echo 'FAIL protect-current-keep1: newly created backup was not the sole survivor'; exit 1; }
echo 'PASS (5) newly created backup is always preserved regardless of older mtime'

# (6) Invalid STAPLE_BACKUP_KEEP refused upfront before stopping services or pruning.
invalid_idx=0
for bad_keep in 0 -1 -5 abc 1.5 02 '' ' 3'; do
  invalid_idx=$((invalid_idx + 1))
  name="invalid-keep-$invalid_idx"
  new_home "$name"
  for i in 1 2 3 4 5 6; do
    seed_backup "staple-pre-${i}111111111111111111111111111111111111111-2026120${i}T000000Z-${i}.tgz" "2026-12-0${i}T00:00:00Z"
  done
  run_install "$name" real '' set "$bad_keep"
  [[ $status != 0 ]] || { echo "FAIL invalid-keep ($bad_keep): expected refusal, got exit 0"; exit 1; }
  grep -Fq 'Invalid STAPLE_BACKUP_KEEP' "$scratch/$name/stderr" || { echo "FAIL invalid-keep ($bad_keep): missing stderr message"; exit 1; }
  [[ ! -e "$scratch/$name/events" ]] || { echo "FAIL invalid-keep ($bad_keep): stop-test.sh was called"; exit 1; }
  [[ $(readlink -f -- "$home/pc") == "$old" ]] || { echo "FAIL invalid-keep ($bad_keep): pc changed"; exit 1; }
  [[ $(matching_backups_count) == 6 ]] || { echo "FAIL invalid-keep ($bad_keep): backups altered"; exit 1; }
done
echo 'PASS (6) invalid STAPLE_BACKUP_KEEP values refused upfront before stopping or pruning'

# (7) Failed backup or verification does NOT prune any existing backups.
for mode in corrupt verify-fail fail-czf; do
  name="fail-$mode"
  new_home "$name"
  for i in 1 2 3 4 5 6; do
    seed_backup "staple-pre-${i}111111111111111111111111111111111111111-2026120${i}T000000Z-${i}.tgz" "2026-12-0${i}T00:00:00Z"
  done
  seed_backup 'manual-backup.tgz' '2020-01-01T00:00:00Z'
  run_install "$name" "$mode" '' set 1
  [[ $status != 0 ]] || { echo "FAIL $name: expected non-zero exit"; exit 1; }
  [[ $(readlink -f -- "$home/pc") == "$old" ]] || { echo "FAIL $name: pc changed"; exit 1; }
  [[ $(grep -c '^stop$' "$scratch/$name/events") == 1 ]] || { echo "FAIL $name: expected 1 stop"; exit 1; }
  [[ $(grep -c '^start$' "$scratch/$name/events") == 1 ]] || { echo "FAIL $name: expected 1 start"; exit 1; }
  [[ $(matching_backups_count) == 6 ]] || { echo "FAIL $name: existing backups were pruned (count=$(matching_backups_count))"; exit 1; }
  [[ -f "$home/backups/manual-backup.tgz" ]] || { echo "FAIL $name: manual backup missing"; exit 1; }
  echo "PASS (7) backup/verify failure ($mode) does not prune any existing backups"
done

echo 'PASS all'
