#!/usr/bin/env bash
# GH-181: roll back at once when the new server has already exited or is restarting under the service manager,
# instead of waiting the full 300-second health timeout. Pure fake temp homes + shimmed node/systemctl/journalctl.
set -Eeuo pipefail

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
scratch=$(mktemp -d "${TMPDIR:-/tmp}/staple-fast-rollback.XXXXXX")
case "$(realpath -- "$scratch")" in /tmp/staple-fast-rollback.*) ;; *) echo 'Unexpected fixture path.' >&2; exit 1 ;; esac
trap 'for p in "${bg_pids[@]:-}"; do kill "$p" 2>/dev/null || true; done; rm -rf -- "$scratch"' EXIT
bg_pids=()
fails=0
sha=0123456789abcdef0123456789abcdef01234567

check() { if eval "$2"; then echo "PASS $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }

# ---- Shared installer fixture builder (same pattern as staple-test-installer-restore-db.test.sh) ---------------------
make_install_env() {   # make_install_env <case_dir>
  local dir=$1
  local home="$dir/home" repo="$dir/home/repo" instance="$dir/home/.paperclip/instances/default"
  local old="$dir/home/installs/old" shim="$dir/shim" artifact="$dir/artifact"
  mkdir -p "$repo/scripts" "$instance/secrets" "$instance/db/base" "$instance/data/storage" \
           "$old/node_modules/paperclipai" "$shim" "$artifact"
  cp "$here/staple-test-install.mjs" "$repo/scripts/"
  sed "s|^home=/home/staple-test$|home=$home|" "$here/staple-test-install.sh" > "$repo/scripts/staple-test-install.sh"
  chmod 700 "$repo/scripts/staple-test-install.sh"
  printf 'PAPERCLIP_INSTANCE_ID=default\n' > "$instance/.env"
  printf '{"database":{}}\n' > "$instance/config.json"
  printf 'fixture-key-only\n' > "$instance/secrets/master.key"
  printf '18\n' > "$instance/db/PG_VERSION"
  printf 'pre-install page\n' > "$instance/db/base/page"
  printf 'stored\n' > "$instance/data/storage/f"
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
      login-check|check-instance-env|install-check|no-login|smoke) exit 0 ;;
      health-version)
        [[ -f "$HEALTHY_FILE" && "$(cat "$HEALTHY_FILE")" == "$3" ]] ;;
      backup-paths) printf '%s\ndb\nfalse\n' "$EXPECTED_DB" ;;
      copy-artifact) printf '{"version":"new-fixture","packages":[{"file":"paperclipai-fixture.tgz"}]}\n' ;;
      *) exit 2 ;;
    esac ;;
  -e)
    case "$2" in
      *'for(const p'*) printf '%s/paperclipai-fixture.tgz\n' "$3" ;;
      *'readFileSync'*) printf 'old-fixture\n' ;;
      *) printf 'new-fixture\n' ;;
    esac ;;
  */paperclipai/dist/index.js) printf 'new-fixture\n' ;;
  *) exit 2 ;;
esac
SH
  cat > "$home/stop-test.sh" <<'SH'
#!/usr/bin/env bash
printf 'stop\n' >> "$EVENTS"
if [[ -f "$SERVER_PID_FILE" ]]; then
  p=$(cat "$SERVER_PID_FILE" 2>/dev/null || true)
  [[ -n $p ]] && kill "$p" 2>/dev/null || true
fi
SH
  chmod 700 "$shim"/* "$home/stop-test.sh"
}

run_install() {   # run_install <case_dir> [extra args...]
  local dir=$1; shift
  local home="$dir/home" instance="$dir/home/.paperclip/instances/default"
  env -u DATABASE_URL -u PAPERCLIP_CONFIG -u PAPERCLIP_HOME -u PAPERCLIP_INSTANCE_ID -u STAPLE_BOARD_AUTH \
    -u STAPLE_SERVICE_UNIT -u STAPLE_SERVER_PID_FILE -u STAPLE_SERVER_EXIT_FILE -u STAPLE_SERVER_LOG \
    HOME="$home" PATH="$dir/shim:$PATH" EXPECTED_DB="$instance/db" EVENTS="$dir/events" \
    HEALTHY_FILE="$dir/healthy" SERVER_PID_FILE="$dir/server.pid" SERVER_EXIT_FILE="$dir/server.exit" \
    SERVER_LOG="$dir/server.log" STATE_DIR="$dir/svc" \
    STAPLE_TEST_LOGIN="$home/login" bash "$home/repo/scripts/staple-test-install.sh" \
    --health-timeout-seconds 12 --artifact-dir "$dir/artifact" "$@" "$sha" \
    > "$dir/stdout" 2> "$dir/stderr"
}

# ======================================================================================================================
# Case 1: Fake server exits immediately (exit code 42) -> rollback starts within 10s, reports exit code + redacted log
# ======================================================================================================================
c1="$scratch/c1"; make_install_env "$c1"
cat > "$c1/home/start-test.sh" <<'SH'
#!/usr/bin/env bash
target=$(basename "$(readlink -f "$HOME/pc")")
printf 'start %s\n' "$target" >> "$EVENTS"
rm -f -- "$SERVER_EXIT_FILE"
if [[ $target == new-fixture ]]; then
  : > "$HEALTHY_FILE"
  (
    {
      echo "Booting new-fixture..."
      echo "PAPERCLIP_AGENT_JWT_SECRET=supersecret-jwt-value"
      echo "Authorization: Bearer pcp_secret_token_99999999"
      echo "db=postgres://admin:db-secret-pass@127.0.0.1:5432/staple"
      echo "jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturevalue123"
      echo "Fatal: missing schema table"
    } > "$SERVER_LOG"
    echo 42 > "$SERVER_EXIT_FILE"
    exit 42
  ) </dev/null >/dev/null 2>&1 &
  pid=$!
  echo "$pid" > "$SERVER_PID_FILE"
  echo "STAPLE_SERVER_PID=$pid"
  echo "STAPLE_SERVER_EXIT_FILE=$SERVER_EXIT_FILE"
  echo "STAPLE_SERVER_LOG=$SERVER_LOG"
else
  echo "old-fixture" > "$HEALTHY_FILE"
  sleep 30 </dev/null >/dev/null 2>&1 &
  pid=$!
  echo "$pid" > "$SERVER_PID_FILE"
  echo "STAPLE_SERVER_PID=$pid"
fi
SH
chmod 700 "$c1/home/start-test.sh"

t0=$SECONDS
set +e; run_install "$c1"; rc1=$?; set -e
elapsed1=$((SECONDS - t0))
log1=$(ls "$c1/home"/installs/install-*.log)
[[ -f "$c1/server.pid" ]] && bg_pids+=("$(cat "$c1/server.pid")")
check "1a: immediate exit rolls back non-zero within 10s (elapsed=${elapsed1}s)" '[[ $rc1 != 0 && $elapsed1 -lt 10 ]]'
check '1b: pc restored to old and rollback healthy' '[[ $(readlink -f -- "$c1/home/pc") == "$c1/home/installs/old" ]] && grep -q "Rollback healthy:" "$log1"'
check '1c: output says server exited with exit code 42' 'grep -qi "server exited" "$log1" && grep -q "42" "$log1"'
check '1d: output includes last lines of server log' 'grep -q "Fatal: missing schema table" "$log1"'
check '1e: secrets are redacted from server log output' '! grep -qE "supersecret-jwt-value|pcp_secret_token_99999999|db-secret-pass|signaturevalue123" "$log1" && grep -q "\[REDACTED\]" "$log1"'

# ======================================================================================================================
# Case 2: Slow-starting server (healthy after 3s, within 12s timeout) -> still passes
# ======================================================================================================================
c2="$scratch/c2"; make_install_env "$c2"
cat > "$c2/home/start-test.sh" <<'SH'
#!/usr/bin/env bash
target=$(basename "$(readlink -f "$HOME/pc")")
printf 'start %s\n' "$target" >> "$EVENTS"
rm -f -- "$SERVER_EXIT_FILE"
: > "$HEALTHY_FILE"
(
  echo "Starting slowly..." > "$SERVER_LOG"
  sleep 3
  echo "$target" > "$HEALTHY_FILE"
  sleep 30
) </dev/null >/dev/null 2>&1 &
pid=$!
echo "$pid" > "$SERVER_PID_FILE"
echo "STAPLE_SERVER_PID=$pid"
echo "STAPLE_SERVER_EXIT_FILE=$SERVER_EXIT_FILE"
echo "STAPLE_SERVER_LOG=$SERVER_LOG"
SH
chmod 700 "$c2/home/start-test.sh"

set +e; run_install "$c2"; rc2=$?; set -e
log2=$(ls "$c2/home"/installs/install-*.log)
[[ -f "$c2/server.pid" ]] && bg_pids+=("$(cat "$c2/server.pid")")
check '2a: slow healthy start passes (exit 0)' '[[ $rc2 == 0 ]]'
check '2b: pc stays on new-fixture and PASS line printed' '[[ $(readlink -f -- "$c2/home/pc") == "$c2/home/installs/new-fixture" ]] && grep -q "PASS installed new-fixture" "$log2"'

# ======================================================================================================================
# Case 3: Systemd service crash-looping (auto-restart / NRestarts > 0) -> counts as failed, rolls back within 10s
# ======================================================================================================================
c3="$scratch/c3"; make_install_env "$c3"; mkdir -p "$c3/svc"
cat > "$c3/shim/systemctl" <<'SH'
#!/usr/bin/env bash
if [[ $1 == --user && $2 == start ]]; then
  echo "started" > "$STATE_DIR/started"
  exit 0
elif [[ $1 == --user && $2 == stop ]]; then
  rm -f -- "$STATE_DIR/started"
  exit 0
elif [[ $1 == --user && $2 == show ]]; then
  if [[ -f "$STATE_DIR/mode" && "$(cat "$STATE_DIR/mode")" == crashloop ]]; then
    printf 'ActiveState=activating\nSubState=auto-restart\nResult=exit-code\nExecMainStatus=137\nExecMainCode=exited\nNRestarts=2\n'
  else
    printf 'ActiveState=active\nSubState=running\nResult=success\nExecMainStatus=0\nExecMainCode=0\nNRestarts=0\n'
  fi
  exit 0
fi
exit 0
SH
cat > "$c3/shim/journalctl" <<'SH'
#!/usr/bin/env bash
printf 'Dec 15 20:00:01 host paperclipai[123]: starting\n'
printf 'Dec 15 20:00:01 host paperclipai[123]: password=top-secret-pw-999\n'
printf 'Dec 15 20:00:01 host paperclipai[123]: Error: OOM killed\n'
SH
chmod 700 "$c3/shim/systemctl" "$c3/shim/journalctl"
cat > "$c3/home/start-test.sh" <<'SH'
#!/usr/bin/env bash
target=$(basename "$(readlink -f "$HOME/pc")")
printf 'start %s\n' "$target" >> "$EVENTS"
if [[ $target == new-fixture ]]; then
  echo crashloop > "$STATE_DIR/mode"
  : > "$HEALTHY_FILE"
else
  echo healthy > "$STATE_DIR/mode"
  echo "old-fixture" > "$HEALTHY_FILE"
fi
systemctl --user start paperclipai.service
SH
chmod 700 "$c3/home/start-test.sh"

t0=$SECONDS
set +e; run_install "$c3"; rc3=$?; set -e
elapsed3=$((SECONDS - t0))
log3=$(ls "$c3/home"/installs/install-*.log)
check "3a: crash-looping systemd service rolls back within 10s (elapsed=${elapsed3}s)" '[[ $rc3 != 0 && $elapsed3 -lt 10 ]]'
check '3b: output says restarting under service manager with exit code 137' 'grep -qi "restarting" "$log3" && grep -q "137" "$log3"'
check '3c: journalctl log included and secrets redacted' 'grep -q "Error: OOM killed" "$log3" && ! grep -q "top-secret-pw-999" "$log3" && grep -q "\[REDACTED\]" "$log3"'
check '3d: pc restored to old and rollback healthy' '[[ $(readlink -f -- "$c3/home/pc") == "$c3/home/installs/old" ]] && grep -q "Rollback healthy:" "$log3"'

# ======================================================================================================================
# Case 4: Systemd service slow-starting (activating/start with NRestarts=0, then active/running) -> still passes
# ======================================================================================================================
c4="$scratch/c4"; make_install_env "$c4"; mkdir -p "$c4/svc"
cat > "$c4/shim/systemctl" <<'SH'
#!/usr/bin/env bash
if [[ $1 == --user && $2 == start ]]; then
  echo 0 > "$STATE_DIR/polls"
  exit 0
elif [[ $1 == --user && $2 == show ]]; then
  n=$(cat "$STATE_DIR/polls" 2>/dev/null || echo 0)
  n=$((n + 1))
  echo "$n" > "$STATE_DIR/polls"
  if ((n <= 2)); then
    printf 'ActiveState=activating\nSubState=start\nResult=success\nExecMainStatus=0\nExecMainCode=0\nNRestarts=0\n'
  else
    echo "new-fixture" > "$HEALTHY_FILE"
    printf 'ActiveState=active\nSubState=running\nResult=success\nExecMainStatus=0\nExecMainCode=0\nNRestarts=0\n'
  fi
  exit 0
fi
exit 0
SH
chmod 700 "$c4/shim/systemctl"
cat > "$c4/home/start-test.sh" <<'SH'
#!/usr/bin/env bash
: > "$HEALTHY_FILE"
systemctl --user start paperclipai.service
SH
chmod 700 "$c4/home/start-test.sh"

set +e; run_install "$c4"; rc4=$?; set -e
log4=$(ls "$c4/home"/installs/install-*.log)
check '4a: slow activating systemd service passes (exit 0)' '[[ $rc4 == 0 ]]'
check '4b: pc stays on new-fixture' '[[ $(readlink -f -- "$c4/home/pc") == "$c4/home/installs/new-fixture" ]]'

# ======================================================================================================================
# Cases 5 & 6: staple-rollback.sh own start check (immediate exit + systemd crash-loop)
# ======================================================================================================================
make_rollback_env() {   # make_rollback_env <case_dir>
  local dir=$1
  local h="$dir/home" shim="$dir/shim"
  mkdir -p "$h/repo/scripts" "$shim"
  for v in 2026.1207.0-old 2026.1207.0-new; do
    mkdir -p "$h/installs/$v/node_modules/paperclipai"
    printf '{"version":"%s"}\n' "$v" > "$h/installs/$v/node_modules/paperclipai/package.json"
  done
  ln -s "$h/installs/2026.1207.0-new" "$h/pc"
  local i="$h/.paperclip/instances/default"
  mkdir -p "$dir/arc" "$i/db"
  (umask 077
    echo OLD-ENV > "$dir/arc/.env"
    echo '{}' > "$dir/arc/config.json"
    mkdir -p "$dir/arc/db" "$dir/arc/secrets" "$dir/arc/data/storage"
    echo OLD-DB > "$dir/arc/db/PG_VERSION"
    echo k > "$dir/arc/secrets/master.key"
    echo s > "$dir/arc/data/storage/f"
  )
  mkdir -p -m 700 "$h/backups"
  tar -czf "$h/backups/staple-pre-$sha-20261214T000000Z-1.tgz" -C "$dir/arc" .env config.json db secrets data
  rm -rf "$dir/arc"
  chmod 600 "$h/backups/staple-pre-$sha-20261214T000000Z-1.tgz"
  (cd "$h/backups" && sha256sum "staple-pre-$sha-20261214T000000Z-1.tgz" > "staple-pre-$sha-20261214T000000Z-1.tgz.sha256")
  chmod 700 "$i"; (umask 077; echo NEW-ENV > "$i/.env"; echo NEW-DB > "$i/db/PG_VERSION")
  : > "$h/login"; chmod 600 "$h/login"
  sed -e "s|^home=/home/staple-test\$|home=$h|" \
      -e "s|^user=staple-test\$|user=$(id -un)|" \
      -e 's|^health_timeout=300$|health_timeout=12|' \
      "$here/staple-rollback.sh" > "$h/repo/scripts/staple-rollback.sh"
  chmod 700 "$h/repo/scripts/staple-rollback.sh"
  cat > "$shim/node" <<'SH'
#!/usr/bin/env bash
case "$1" in
  */staple-test-install.mjs)
    case "$2" in
      login-check|no-login|smoke) exit 0 ;;
      health-version) [[ -f "$HEALTHY_FILE" && "$(cat "$HEALTHY_FILE")" == "$3" ]] ;;
      *) exit 2 ;;
    esac ;;
  -e)
    # version_of <pkg.json>
    sed -n 's/.*"version":"\([^"]*\)".*/\1/p' "$3" ;;
  *) exit 2 ;;
esac
SH
  cat > "$h/stop-test.sh" <<'SH'
#!/usr/bin/env bash
printf 'stop\n' >> "$EVENTS"
if [[ -f "$SERVER_PID_FILE" ]]; then
  p=$(cat "$SERVER_PID_FILE" 2>/dev/null || true)
  [[ -n $p ]] && kill "$p" 2>/dev/null || true
fi
SH
  chmod 700 "$shim/node" "$h/stop-test.sh"
}

# Case 5: Rollback target OLD server exits immediately (exit code 17) -> recovers RC within 10s
c5="$scratch/c5"; make_rollback_env "$c5"
cat > "$c5/home/start-test.sh" <<'SH'
#!/usr/bin/env bash
target=$(basename "$(readlink -f "$HOME/pc")")
printf 'start %s\n' "$target" >> "$EVENTS"
rm -f -- "$SERVER_EXIT_FILE"
if [[ $target == 2026.1207.0-old ]]; then
  : > "$HEALTHY_FILE"
  (
    {
      echo "OLD server starting..."
      echo "BETTER_AUTH_SECRET=rollback-secret-xyz"
      echo "Fatal: old binary cannot bind"
    } > "$SERVER_LOG"
    echo 17 > "$SERVER_EXIT_FILE"
    exit 17
  ) </dev/null >/dev/null 2>&1 &
  pid=$!
  echo "$pid" > "$SERVER_PID_FILE"
  echo "STAPLE_SERVER_PID=$pid"
  echo "STAPLE_SERVER_EXIT_FILE=$SERVER_EXIT_FILE"
  echo "STAPLE_SERVER_LOG=$SERVER_LOG"
else
  echo "2026.1207.0-new" > "$HEALTHY_FILE"
  sleep 30 </dev/null >/dev/null 2>&1 &
  pid=$!
  echo "$pid" > "$SERVER_PID_FILE"
  echo "STAPLE_SERVER_PID=$pid"
fi
SH
chmod 700 "$c5/home/start-test.sh"

t0=$SECONDS
set +e
out5=$(env -u STAPLE_SERVICE_UNIT -u STAPLE_SERVER_PID_FILE -u STAPLE_SERVER_EXIT_FILE -u STAPLE_SERVER_LOG \
  HOME="$c5/home" PATH="$c5/shim:$PATH" EVENTS="$c5/events" HEALTHY_FILE="$c5/healthy" \
  SERVER_PID_FILE="$c5/server.pid" SERVER_EXIT_FILE="$c5/server.exit" SERVER_LOG="$c5/server.log" \
  STAPLE_TEST_LOGIN="$c5/home/login" bash "$c5/home/repo/scripts/staple-rollback.sh" \
  --rc "$sha" --archive "$c5/home/backups/staple-pre-$sha-20261214T000000Z-1.tgz" \
  --old "$c5/home/installs/2026.1207.0-old" --confirm-rollback 2>&1)
rc5=$?
set -e
elapsed5=$((SECONDS - t0))
[[ -f "$c5/server.pid" ]] && bg_pids+=("$(cat "$c5/server.pid")")
check "5a: rollback script aborts wait within 10s when OLD exits (elapsed=${elapsed5}s)" '[[ $rc5 != 0 && $elapsed5 -lt 10 ]]'
check '5b: rollback script reports server exited with exit code 17 and redacted log' '[[ $out5 == *"exited"* && $out5 == *"17"* && $out5 == *"Fatal: old binary cannot bind"* && $out5 != *"rollback-secret-xyz"* && $out5 == *"[REDACTED]"* ]]'
check '5c: rollback script recovers RC' '[[ $out5 == *"Back on the RC"* && "$(readlink -f "$c5/home/pc")" == "$c5/home/installs/2026.1207.0-new" ]]'

# Case 6: Rollback script with crash-looping systemd service -> recovers RC within 10s
c6="$scratch/c6"; make_rollback_env "$c6"; mkdir -p "$c6/svc"
cat > "$c6/shim/systemctl" <<'SH'
#!/usr/bin/env bash
if [[ $1 == --user && $2 == show ]]; then
  if [[ -f "$STATE_DIR/mode" && "$(cat "$STATE_DIR/mode")" == crashloop ]]; then
    printf 'ActiveState=activating\nSubState=auto-restart\nResult=exit-code\nExecMainStatus=1\nExecMainCode=exited\nNRestarts=3\n'
  else
    printf 'ActiveState=active\nSubState=running\nResult=success\nExecMainStatus=0\nExecMainCode=0\nNRestarts=0\n'
  fi
fi
exit 0
SH
cat > "$c6/shim/journalctl" <<'SH'
#!/usr/bin/env bash
printf 'Dec 15 20:00:01 host paperclipai[99]: Fatal: crashloop on old\n'
SH
chmod 700 "$c6/shim/systemctl" "$c6/shim/journalctl"
cat > "$c6/home/start-test.sh" <<'SH'
#!/usr/bin/env bash
target=$(basename "$(readlink -f "$HOME/pc")")
if [[ $target == 2026.1207.0-old ]]; then
  echo crashloop > "$STATE_DIR/mode"
  : > "$HEALTHY_FILE"
else
  echo healthy > "$STATE_DIR/mode"
  echo "2026.1207.0-new" > "$HEALTHY_FILE"
fi
systemctl --user start paperclipai.service
SH
chmod 700 "$c6/home/start-test.sh"

t0=$SECONDS
set +e
out6=$(env -u STAPLE_SERVICE_UNIT -u STAPLE_SERVER_PID_FILE -u STAPLE_SERVER_EXIT_FILE -u STAPLE_SERVER_LOG \
  HOME="$c6/home" PATH="$c6/shim:$PATH" EVENTS="$c6/events" HEALTHY_FILE="$c6/healthy" \
  SERVER_PID_FILE="$c6/server.pid" STATE_DIR="$c6/svc" \
  STAPLE_TEST_LOGIN="$c6/home/login" bash "$c6/home/repo/scripts/staple-rollback.sh" \
  --rc "$sha" --archive "$c6/home/backups/staple-pre-$sha-20261214T000000Z-1.tgz" \
  --old "$c6/home/installs/2026.1207.0-old" --confirm-rollback 2>&1)
rc6=$?
set -e
elapsed6=$((SECONDS - t0))
check "6a: rollback script aborts wait within 10s on systemd crash-loop (elapsed=${elapsed6}s)" '[[ $rc6 != 0 && $elapsed6 -lt 10 ]]'
check '6b: rollback script reports restarting and recovers RC' '[[ $out6 == *"restarting"* && $out6 == *"Fatal: crashloop on old"* && $out6 == *"Back on the RC"* ]]'

((fails == 0)) && echo 'PASS all' || { echo "FAIL $fails case(s)"; exit 1; }
