#!/usr/bin/env bash
# GH-23: restore drill. Extracts the newest (or a named) pre-install backup into a scratch dir,
# starts the installed release against it on free loopback ports, checks it, compares it with the
# live test copy through read-only GETs, then tears everything down. Touches nothing live.
# Mack runs this inside WSL Ubuntu-24.04 as staple-test. The live rollback (#23 steps 7-8) stays manual.
set -Eeuo pipefail

home=/home/staple-test
instance="$home/.paperclip/instances/default"
pc="$home/pc"
lock_file="$home/.staple-test-install.lock"
repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
helper="$repo_root/scripts/staple-restore-drill.mjs"
server_js="$pc/node_modules/paperclipai/dist/index.js"

archive=
expect_equal=false
live_url=http://127.0.0.1:3200
ports_arg=
health_timeout=120
scratch=
server_pid=
dbrel=
port=
pgport=
started=false
fails=0

usage() { echo 'Usage: staple-restore-drill.sh [--archive PATH] [--expect-equal] [--live-url URL] [--ports SERVER,PG] [--health-timeout-seconds N]' >&2; }
while (($#)); do
  case "$1" in
    --archive) shift; (($#)) && [[ -n $1 ]] || { usage; exit 2; }; archive=$1 ;;
    --expect-equal) expect_equal=true ;;
    --live-url) shift; (($#)) && [[ $1 =~ ^http://(127\.0\.0\.1|localhost):[0-9]+$ ]] || { usage; exit 2; }; live_url=$1 ;;
    --ports) shift; (($#)) && [[ $1 =~ ^[0-9]+,[0-9]+$ ]] || { usage; exit 2; }; ports_arg=$1 ;;
    --health-timeout-seconds) shift; (($#)) && [[ $1 =~ ^[1-9][0-9]{0,4}$ ]] || { usage; exit 2; }; health_timeout=$1 ;;
    *) usage; exit 2 ;;
  esac
  shift
done

if [[ $(id -un) != staple-test || $HOME != "$home" ]]; then echo "Run as staple-test with HOME=$home." >&2; exit 2; fi
for command in node tar gzip flock sha256sum df find stat; do
  command -v "$command" >/dev/null || { echo "Missing $command" >&2; exit 2; }
done
[[ -f "$helper" ]] || { echo 'Missing scripts/staple-restore-drill.mjs.' >&2; exit 2; }
[[ -f "$server_js" ]] || { echo "Missing $server_js (is pc installed?)." >&2; exit 2; }
[[ ! -L "$instance" && -f "$instance/config.json" ]] || { echo 'Live instance config.json not found; cannot compare or exclude live ports.' >&2; exit 2; }
[[ -n ${STAPLE_TEST_LOGIN:-} && -f ${STAPLE_TEST_LOGIN:-} ]] || { echo 'Set STAPLE_TEST_LOGIN to the existing test board login file.' >&2; exit 2; }
case "$(readlink -f -- "$STAPLE_TEST_LOGIN")" in "$home"/*) ;; *) echo "Test board login must be inside $home." >&2; exit 2 ;; esac
node "$helper" db-rel "$home" "$instance" < "$instance/config.json" >/dev/null || { echo 'Live instance config.json is unusable.' >&2; exit 2; }

pass() { echo "PASS $1"; }
fail_step() { echo "FAIL $1"; fails=$((fails + 1)); }

scratch_ok() {
  [[ -n "$scratch" && "$scratch" =~ ^"$home"/restore-drill-[A-Za-z0-9]{6}$ && -d "$scratch" && ! -L "$scratch" ]]
}

port_open() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

# Echo the -D data directory of a running postgres, or nothing.
pg_data_dir() {
  local args=() i
  [[ -r "/proc/$1/cmdline" ]] || return 0
  mapfile -d '' args < "/proc/$1/cmdline" || true
  for ((i = 0; i < ${#args[@]}; i++)); do
    if [[ ${args[i]} == -D && -n ${args[i + 1]:-} ]]; then printf '%s\n' "${args[i + 1]}"; return 0; fi
    if [[ ${args[i]} == -D?* ]]; then printf '%s\n' "${args[i]:2}"; return 0; fi
  done
}

stop_pid() { # PID SIGNAL SECONDS
  local pid=$1 sig=$2 limit=$3 i
  kill "-$sig" "$pid" 2>/dev/null || return 0
  for ((i = 0; i < limit * 2; i++)); do kill -0 "$pid" 2>/dev/null || return 0; sleep 0.5; done
  return 1
}

teardown() {
  local pgpid pgdir
  scratch_ok || { [[ -z "$scratch" ]] || echo "FAIL teardown: scratch path failed its guard; nothing removed"; return 1; }
  if [[ -n "$server_pid" ]] && kill -0 "$server_pid" 2>/dev/null; then
    stop_pid "$server_pid" TERM 20 || stop_pid "$server_pid" KILL 5 || true
  fi
  if [[ -n "$dbrel" && -f "$scratch/$dbrel/postmaster.pid" ]]; then
    pgpid=$(head -n 1 "$scratch/$dbrel/postmaster.pid" 2>/dev/null || true)
    if [[ $pgpid =~ ^[0-9]+$ ]] && ((pgpid > 1)) && kill -0 "$pgpid" 2>/dev/null; then
      pgdir=$(pg_data_dir "$pgpid")
      if [[ -n "$pgdir" && $(readlink -f -- "$pgdir") == "$(readlink -f -- "$scratch")"/* ]]; then
        stop_pid "$pgpid" INT 20 || stop_pid "$pgpid" KILL 5 || true
        echo 'PASS teardown: scratch Postgres stopped'
      else
        echo 'PASS teardown: postmaster.pid points outside scratch; process left alone'
      fi
    fi
  fi
  local bad=0 p i
  for p in "$port" "$pgport"; do
    [[ -n "$p" ]] || continue
    for ((i = 0; i < 20; i++)); do port_open "$p" || break; sleep 0.5; done
    if port_open "$p"; then echo "FAIL ports closed: scratch port $p is still open"; bad=1; fi
  done
  ((bad)) || { [[ -z "$port" ]] || echo "PASS ports closed: $port and $pgport"; }
  scratch_ok && rm -rf -- "$scratch"
  if [[ -e "$scratch" ]]; then echo 'FAIL teardown: scratch dir still present'; return 1; fi
  echo 'PASS teardown: scratch dir removed'
  return "$bad"
}

on_exit() {
  local status=$?
  trap - EXIT
  trap '' INT TERM HUP PIPE
  set +e
  if $started; then
    teardown || fails=$((fails + 1))
    if ((status != 0 || fails > 0)); then echo 'RESTORE DRILL: FAIL'; exit 1; fi
    echo 'RESTORE DRILL: PASS'; exit 0
  fi
  exit "$status"
}
trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

abort() { echo "FAIL $1"; fails=$((fails + 1)); exit 1; }
started=true
umask 077

# 1. Installer lock (non-blocking), taken before anything else is looked at
exec 9>"$lock_file"
flock -n 9 || abort 'lock: install in progress (installer lock is held); refusing'
pass 'lock: installer lock taken'

# 2. Archive
if [[ -z "$archive" ]]; then
  archive=$(find "$home/backups" -maxdepth 1 -type f -name 'staple-pre-*.tgz' -printf '%T@ %p\n' 2>/dev/null | sort -nr | head -n 1 | cut -d' ' -f2-)
  [[ -n "$archive" ]] || abort "archive: no staple-pre-*.tgz found in $home/backups"
fi
[[ -f "$archive" && ! -L "$archive" ]] || abort 'archive: not a regular file'
archive_sha=$(sha256sum -- "$archive" | cut -d' ' -f1)
archive_size=$(stat -c %s -- "$archive")
echo "Archive: $(basename -- "$archive") sha256 $archive_sha"
gzip -t -- "$archive" 2>/dev/null || abort 'archive: gzip integrity check failed'
listing=$(tar -tzf "$archive" 2>/dev/null) || abort 'archive: cannot list entries'
if grep -Eq '(^|/)\.\.(/|$)|^/' <<< "$listing"; then abort 'archive: unsafe entry path'; fi
verbose=$(tar -tvzf "$archive" 2>/dev/null) || abort 'archive: cannot list entry types'
if grep -Eq '^[lh]' <<< "$verbose"; then abort 'archive: contains a symlink or hardlink entry; refusing'; fi
cfg_db=$(tar -xzOf "$archive" config.json 2>/dev/null | node "$helper" db-rel "$home" "$instance" 2>&1) || abort 'archive: config.json missing or unusable'
dbrel=$cfg_db
[[ $dbrel =~ ^[A-Za-z0-9_][A-Za-z0-9._/-]*$ ]] || abort 'archive: unsafe database path'
required=(.env config.json "$dbrel/PG_VERSION")
if grep -q '^secrets/' <<< "$listing"; then required+=(secrets/master.key); fi
for entry in "${required[@]}"; do
  grep -Fxq -- "$entry" <<< "$listing" || abort "archive: required entry missing ($entry)"
done
pass "archive: $(basename -- "$archive") has ${#required[@]} required entries"

# 3. Scratch
scratch=$(mktemp -d "$home/restore-drill-XXXXXX")
chmod 700 -- "$scratch"
scratch_ok || abort 'scratch: unexpected scratch path'
need_kb=$(((archive_size * 3 + 1023) / 1024))
avail_kb=$(df -Pk -- "$scratch" | awk 'NR == 2 { print $4 }')
[[ $avail_kb =~ ^[0-9]+$ ]] && ((avail_kb >= need_kb)) || abort "space: ${avail_kb:-?} KB free, need at least $need_kb KB (3 x archive)"
pass "space: ${avail_kb} KB free, ${need_kb} KB needed"
tar -xzpf "$archive" -C "$scratch" --no-same-owner || abort 'extract: tar failed'
pass 'extract: archive extracted into scratch'
[[ $(sha256sum -- "$archive" | cut -d' ' -f1) == "$archive_sha" ]] || abort 'archive changed during extraction'
pass 'archive unchanged after extraction: sha256 matches'
[[ -f "$scratch/$dbrel/PG_VERSION" ]] || abort 'extract: database PG_VERSION missing after extraction'
[[ -f "$scratch/.env" && $(stat -c %a -- "$scratch/.env") == 600 ]] || abort 'extract: .env is missing or not mode 600'
if [[ -n $(find "$scratch" -name postmaster.pid -print -quit) ]]; then abort 'extract: archive contains a postmaster.pid'; fi
if [[ -n $(find "$scratch" -type l -print -quit) ]]; then abort 'extract: scratch contains a symlink; refusing'; fi
if [[ -n $(find "$scratch" -type f -links +1 -print -quit) ]]; then abort 'extract: scratch contains a hardlinked file; refusing'; fi
pass 'extract: PG_VERSION present, .env mode 600, no postmaster.pid'

# 4. Rewrite the scratch config
if ! prepared=$(node "$helper" prepare-config "$home" "$instance" "$scratch" "$dbrel" "$live_url" "$ports_arg" --release-dir "$pc" 2>&1); then
  abort "config: ${prepared:-rewrite failed}"
fi
read -r port pgport <<< "$prepared"
[[ $port =~ ^[0-9]+$ && $pgport =~ ^[0-9]+$ ]] || abort 'config: helper returned no ports'
pass "config: paths re-pointed into scratch; scratch ports $port and $pgport"

# 5. Start the installed release against scratch (same way the test copy is started: paperclipai run)
# Pin, don't trust. Paperclip loads the scratch .env with dotenv override:false (app/cli/src/config/env.ts:61,
# app/server/src/config.ts:40), so anything already in the process env wins over the .env, but a key that is only
# unset is filled by the .env. Every sensitive key is therefore EXPORTED with a safe scratch value. Why each value
# is safe (file:line under app/, all verified against the shipped source):
#   DATABASE_URL, DATABASE_MIGRATION_URL: empty. server/src/config.ts:180,389 use ?? so "" is kept, and
#     server/src/index.ts:543 tests it for truthiness: empty means embedded Postgres from config.json.
#     packages/db/src/runtime-config.ts:189 and cli/src/commands/db-backup.ts:22 trim then test truthiness.
#   PAPERCLIP_HOME: packages/shared/src/home-paths.ts:17 (trim, truthy); inside scratch HOME.
#   PAPERCLIP_CONFIG: cli/src/commands/run.ts:63, cli/src/config/store.ts:36, packages/db/src/runtime-config.ts:58.
#   PAPERCLIP_INSTANCE_ID: home-paths.ts:23, must match [a-zA-Z0-9_-]+; cli/src/commands/run.ts:51 sets it too.
#   PAPERCLIP_STORAGE_LOCAL_DIR / PAPERCLIP_STORAGE_PROVIDER: server/src/storage/config.ts:22-28 use ??, so an
#     empty dir would be used as-is: both get real scratch values (local_disk is in STORAGE_PROVIDERS).
#   PAPERCLIP_DB_BACKUP_DIR: server/src/config.ts:295 uses ??: a real scratch path (empty would be used as-is).
#   PAPERCLIP_DB_BACKUP_ALERT_FILE: server/src/index.ts:965 uses ||, but a real scratch path equal to the default.
#   PAPERCLIP_SECRETS_MASTER_KEY_FILE: server/src/config.ts:435 and cli/src/config/secrets-key.ts:26 use ?? or
#     trim: a real scratch path, the same one config.json already holds.
#   PAPERCLIP_SECRETS_MASTER_KEY: empty. cli/src/config/secrets-key.ts:21, server/src/secrets/local-encrypted-provider.ts:136
#     and server/src/index.ts:1696 all trim then test length/truthiness, so empty falls through to the key file.
#   PAPERCLIP_SECRETS_PROVIDER: server/src/config.ts:168-174, an invalid or other value would change provider.
#   PAPERCLIP_RUNNER_STATE_DIR: server/src/services/native-runtime/native-harness-backup-stamp.ts:21 and
#     native-session-executor.ts:2651 use ??: a real scratch path.
#   PAPERCLIP_CONTEXT: cli/src/client/context.ts:46 truthy test: a real scratch path.
#   PAPERCLIP_PG_DUMP_PATH, PAPERCLIP_PSQL_PATH: empty. packages/db/src/backup-lib.ts:332,363 use ||, so empty
#     falls through to the plain pg_dump / psql on PATH (never a binary named by the .env).
#   PAPERCLIP_WORKTREES_DIR: empty. server/src/services/workspace-instance-cleanup.ts:239 uses ?.trim() ||, so
#     empty falls through to $HOME/.paperclip-worktrees, which is inside scratch.
# There is no env key for the log dir: it comes only from config.json (logging.logDir), which prepare-config
# re-points into scratch. PAPERCLIP_AGENT_JWT_SECRET is deliberately not pinned: the .env must supply it, that gap
# is what the drill exists to find. See docs/staple-restore-drill.md.
mkdir -p -- "$scratch/h/.paperclip"
(
  cd -- "$scratch"
  export DATABASE_URL=
  export DATABASE_MIGRATION_URL=
  export PAPERCLIP_HOME="$scratch/h/.paperclip"
  export PAPERCLIP_CONFIG="$scratch/config.json"
  export PAPERCLIP_INSTANCE_ID=default
  export PAPERCLIP_STORAGE_LOCAL_DIR="$scratch/data/storage"
  export PAPERCLIP_STORAGE_PROVIDER=local_disk
  export PAPERCLIP_DB_BACKUP_DIR="$scratch/data/backups"
  export PAPERCLIP_DB_BACKUP_ALERT_FILE="$scratch/data/health/db-backup-to-s3.failure"
  export PAPERCLIP_SECRETS_MASTER_KEY_FILE="$scratch/secrets/master.key"
  export PAPERCLIP_SECRETS_MASTER_KEY=
  export PAPERCLIP_SECRETS_PROVIDER=local_encrypted
  export PAPERCLIP_RUNNER_STATE_DIR="$scratch/h/.paperclip/instances/default/runtime/paperclip-runner"
  export PAPERCLIP_CONTEXT="$scratch/h/.paperclip/context.json"
  export PAPERCLIP_PG_DUMP_PATH=
  export PAPERCLIP_PSQL_PATH=
  export PAPERCLIP_WORKTREES_DIR=
  exec env -u PAPERCLIP_AGENT_JWT_SECRET \
    -u PAPERCLIP_PUBLIC_URL -u PAPERCLIP_AUTH_PUBLIC_BASE_URL -u BETTER_AUTH_URL -u BETTER_AUTH_BASE_URL \
    -u PAPERCLIP_BIND_HOST -u PAPERCLIP_TAILNET_BIND_HOST -u PAPERCLIP_ALLOWED_HOSTNAMES \
    HOME="$scratch/h" PAPERCLIP_SERVICE_MANAGED=1 PORT="$port" HOST=127.0.0.1 \
    node "$server_js" run --config "$scratch/config.json" --no-repair --yes > "$scratch/drill.log" 2>&1 9>&-
) &
server_pid=$!
base="http://127.0.0.1:$port"
healthy=false
deadline=$((SECONDS + health_timeout))
while ((SECONDS < deadline)); do
  if node "$helper" health "$base" >/dev/null 2>&1; then healthy=true; break; fi
  kill -0 "$server_pid" 2>/dev/null || break
  sleep 1
done
if $healthy; then pass "healthy: scratch server answered /api/health on $base"
elif kill -0 "$server_pid" 2>/dev/null; then fail_step "healthy: no healthy answer within ${health_timeout}s"
else fail_step 'healthy: scratch server exited before it became healthy'; fi

# 6. Hard checks
doctor_hits=$(grep -aoE 'PAPERCLIP_AGENT_JWT_SECRET missing from environment|Secrets key file does not exist yet|Invalid key material|Could not read secrets key file|Doctor found blocking issues' "$scratch/drill.log" 2>/dev/null | sort -u || true)
if [[ -n "$doctor_hits" ]]; then fail_step "startup doctor: $(tr '\n' ';' <<< "$doctor_hits")"
else pass 'startup doctor: no blocking error in drill.log'; fi
if $healthy; then
  if out=$(node "$helper" unauth "$base" 2>&1); then pass "unauthenticated: $out"; else fail_step "unauthenticated: $out"; fi
  if out=$(node "$helper" companies "$base" "$STAPLE_TEST_LOGIN" 2>&1); then pass "companies: $out"; else fail_step "companies: $out"; fi
  # Compare with the live copy (read-only GETs)
  if out=$(node "$helper" compare "$base" "$live_url" "$STAPLE_TEST_LOGIN" 2>&1); then
    grep -E '^(compared|DIFF)' <<< "$out" || true
    diffs=$(sed -n 's/^differences: //p' <<< "$out")
    if [[ ${diffs:-} == 0 ]]; then pass 'compare: scratch matches live'
    elif $expect_equal; then fail_step "compare: ${diffs:-?} difference(s) and --expect-equal is set"
    else pass "compare: ${diffs:-?} difference(s) reported, not enforced (no --expect-equal)"; fi
  else fail_step "compare: $out"; fi
else
  echo 'SKIP unauthenticated, companies, compare: server not healthy'
fi

# 7/8. Teardown and the final line run in the EXIT trap.
exit 0
