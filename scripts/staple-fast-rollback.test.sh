#!/usr/bin/env bash
# GH-181: roll back at once when the new server has already exited, the start script fails, or the service
# manager has restarted it at least twice, instead of waiting the full 300-second health timeout. One
# recoverable restart must still pass. Never print server log lines. Pure fake temp homes + shimmed node/systemctl.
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
# Case 1: Fake server exits immediately (exit code 42) -> rolls back within 10s, reports exit details + log path, NO log lines
# ======================================================================================================================
c1="$scratch/c1"; make_install_env "$c1"
cat > "$c1/home/start-test.sh" <<'SH'
#!/usr/bin/env bash
target=$(basename "$(readlink -f "$HOME/pc")")
printf 'start %s\n' "$target" >> "$EVENTS"
rm -f -- "$SERVER_EXIT_FILE"
if [[ $target == new-fixture ]]; then
  : > "$HEALTHY_FILE"
  echo "wrapper-stdout-secret=should-never-appear"
  echo "wrapper-stderr-secret=should-never-appear" >&2
  (
    {
      echo "Booting new-fixture..."
      echo "PAPERCLIP_AGENT_JWT_SECRET=supersecret-jwt-value"
      echo "Authorization: Bearer pcp_secret_token_99999999"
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
check '1c: output reports exit code 42, state=exited, and server log location' 'grep -q "state=exited, exit_code=42" "$log1" && grep -q "Server log: $c1/server.log" "$log1"'
check '1d: zero server log lines or wrapper output printed' '! grep -qE "Fatal: missing schema table|Booting new-fixture|supersecret-jwt-value|pcp_secret_token_99999999|wrapper-stdout-secret|wrapper-stderr-secret" "$log1" "$c1/stdout" "$c1/stderr"'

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
# Case 3: Systemd service crash-looping (NRestarts >= 2 since start) -> rolls back within 10s, NO journal lines printed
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
    printf 'ActiveState=activating\nSubState=auto-restart\nResult=exit-code\nExecMainStatus=137\nNRestarts=2\n'
  else
    printf 'ActiveState=active\nSubState=running\nResult=success\nExecMainStatus=0\nNRestarts=0\n'
  fi
  exit 0
fi
exit 0
SH
cat > "$c3/shim/journalctl" <<'SH'
#!/usr/bin/env bash
printf 'journalctl-was-called\n' >> "$EVENTS"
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
check '3b: output reports crash-loop state, exit code 137, restarts=2, and journalctl hint' 'grep -q "state=activating/auto-restart" "$log3" && grep -q "exit_code=137" "$log3" && grep -q "restarts=2" "$log3" && grep -q "Service log: journalctl --user -u paperclipai.service" "$log3"'
check '3c: journalctl is never called and zero journal lines are printed' '! grep -q "journalctl-was-called" "$c3/events" && ! grep -qE "Error: OOM killed|top-secret-pw-999" "$log3" "$c3/stdout" "$c3/stderr"'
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
    printf 'ActiveState=activating\nSubState=start\nResult=success\nExecMainStatus=0\nNRestarts=0\n'
  else
    echo "new-fixture" > "$HEALTHY_FILE"
    printf 'ActiveState=active\nSubState=running\nResult=success\nExecMainStatus=0\nNRestarts=0\n'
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
check '4a: slow activating systemd service passes (exit 0)' '[[ $rc4 == 0 ]]'
check '4b: pc stays on new-fixture' '[[ $(readlink -f -- "$c4/home/pc") == "$c4/home/installs/new-fixture" ]]'

# ======================================================================================================================
# Case 5 (Ruling 1): Systemd service restarts ONCE (activating/auto-restart, NRestarts=1) then becomes healthy -> PASSES
# ======================================================================================================================
c5="$scratch/c5"; make_install_env "$c5"; mkdir -p "$c5/svc"
cat > "$c5/shim/systemctl" <<'SH'
#!/usr/bin/env bash
if [[ $1 == --user && $2 == start ]]; then
  echo 0 > "$STATE_DIR/polls"
  exit 0
elif [[ $1 == --user && $2 == show ]]; then
  if [[ ! -f "$STATE_DIR/polls" ]]; then
    # Pre-start query
    printf 'ActiveState=inactive\nSubState=dead\nResult=success\nExecMainStatus=0\nNRestarts=0\n'
    exit 0
  fi
  n=$(cat "$STATE_DIR/polls")
  n=$((n + 1))
  echo "$n" > "$STATE_DIR/polls"
  if ((n == 1)); then
    printf 'ActiveState=activating\nSubState=auto-restart\nResult=exit-code\nExecMainStatus=1\nNRestarts=1\n'
  elif ((n == 2)); then
    printf 'ActiveState=active\nSubState=running\nResult=success\nExecMainStatus=0\nNRestarts=1\n'
    echo "new-fixture" > "$HEALTHY_FILE"
  else
    printf 'ActiveState=active\nSubState=running\nResult=success\nExecMainStatus=0\nNRestarts=1\n'
  fi
  exit 0
fi
exit 0
SH
chmod 700 "$c5/shim/systemctl"
cat > "$c5/home/start-test.sh" <<'SH'
#!/usr/bin/env bash
: > "$HEALTHY_FILE"
systemctl --user start paperclipai.service
SH
chmod 700 "$c5/home/start-test.sh"

set +e; run_install "$c5"; rc5=$?; set -e
log5=$(ls "$c5/home"/installs/install-*.log)
check '5a: single recoverable restart passes without rolling back (exit 0)' '[[ $rc5 == 0 ]]'
check '5b: pc stays on new-fixture and PASS line printed' '[[ $(readlink -f -- "$c5/home/pc") == "$c5/home/installs/new-fixture" ]] && grep -q "PASS installed new-fixture" "$log5"'

# ======================================================================================================================
# Case 6 (Ruling 3): Start script itself fails outright (exit 23) -> prints exit details & unit state before rollback
# ======================================================================================================================
c6="$scratch/c6"; make_install_env "$c6"; mkdir -p "$c6/svc"
cat > "$c6/shim/systemctl" <<'SH'
#!/usr/bin/env bash
if [[ $1 == --user && $2 == show ]]; then
  if [[ -f "$STATE_DIR/mode" && "$(cat "$STATE_DIR/mode")" == failed ]]; then
    printf 'ActiveState=failed\nSubState=failed\nResult=exit-code\nExecMainStatus=23\nNRestarts=0\n'
  else
    printf 'ActiveState=active\nSubState=running\nResult=success\nExecMainStatus=0\nNRestarts=0\n'
  fi
  exit 0
fi
exit 0
SH
chmod 700 "$c6/shim/systemctl"
cat > "$c6/home/start-test.sh" <<'SH'
#!/usr/bin/env bash
target=$(basename "$(readlink -f "$HOME/pc")")
printf 'start %s\n' "$target" >> "$EVENTS"
if [[ $target == new-fixture ]]; then
  echo failed > "$STATE_DIR/mode"
  : > "$HEALTHY_FILE"
  echo "start-stdout-secret=never-leak-me"
  echo "start-stderr-secret=never-leak-me" >&2
  # Reference systemd unit so detect_service_unit finds it
  false && systemctl --user start paperclipai.service
  exit 23
else
  echo healthy > "$STATE_DIR/mode"
  echo "old-fixture" > "$HEALTHY_FILE"
  systemctl --user start paperclipai.service
fi
SH
chmod 700 "$c6/home/start-test.sh"

t0=$SECONDS
set +e; run_install "$c6"; rc6=$?; set -e
elapsed6=$((SECONDS - t0))
log6=$(ls "$c6/home"/installs/install-*.log)
check "6a: failing start script rolls back within 10s (elapsed=${elapsed6}s)" '[[ $rc6 != 0 && $elapsed6 -lt 10 ]]'
check '6b: prints start script exit_code=23, unit state=failed/failed, and log hint before rollback' 'grep -q "Start script failed" "$log6" && grep -q "exit_code=23" "$log6" && grep -q "state=failed/failed" "$log6" && grep -q "Service log: journalctl --user -u paperclipai.service" "$log6"'
check '6c: start script raw stdout/stderr are not leaked' '! grep -qE "start-stdout-secret|start-stderr-secret" "$log6" "$c6/stdout" "$c6/stderr"'
check '6d: pc restored to old and rollback healthy' '[[ $(readlink -f -- "$c6/home/pc") == "$c6/home/installs/old" ]] && grep -q "Rollback healthy:" "$log6"'

# ======================================================================================================================
# Cases 7-10: staple-rollback.sh own start check (immediate exit, crash-loop, single restart recovery, start-script fail)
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

run_rollback() {   # run_rollback <case_dir>
  local dir=$1
  env -u STAPLE_SERVICE_UNIT -u STAPLE_SERVER_PID_FILE -u STAPLE_SERVER_EXIT_FILE -u STAPLE_SERVER_LOG \
    HOME="$dir/home" PATH="$dir/shim:$PATH" EVENTS="$dir/events" HEALTHY_FILE="$dir/healthy" \
    SERVER_PID_FILE="$dir/server.pid" SERVER_EXIT_FILE="$dir/server.exit" SERVER_LOG="$dir/server.log" \
    STATE_DIR="$dir/svc" STAPLE_TEST_LOGIN="$dir/home/login" \
    bash "$dir/home/repo/scripts/staple-rollback.sh" \
    --rc "$sha" --archive "$dir/home/backups/staple-pre-$sha-20261214T000000Z-1.tgz" \
    --old "$dir/home/installs/2026.1207.0-old" --confirm-rollback 2>&1
}

# Case 7: Rollback target OLD server exits immediately (exit code 17) -> recovers RC within 10s, NO log lines
c7="$scratch/c7"; make_rollback_env "$c7"
cat > "$c7/home/start-test.sh" <<'SH'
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
chmod 700 "$c7/home/start-test.sh"

t0=$SECONDS
set +e; out7=$(run_rollback "$c7"); rc7=$?; set -e
elapsed7=$((SECONDS - t0))
[[ -f "$c7/server.pid" ]] && bg_pids+=("$(cat "$c7/server.pid")")
check "7a: rollback script aborts wait within 10s when OLD exits (elapsed=${elapsed7}s)" '[[ $rc7 != 0 && $elapsed7 -lt 10 ]]'
check '7b: rollback script reports state=exited, exit_code=17, log path, and zero log lines' '[[ $out7 == *"state=exited, exit_code=17"* && $out7 == *"Server log: $c7/server.log"* && $out7 != *"Fatal: old binary cannot bind"* && $out7 != *"rollback-secret-xyz"* ]]'
check '7c: rollback script recovers RC' '[[ $out7 == *"Back on the RC"* && "$(readlink -f "$c7/home/pc")" == "$c7/home/installs/2026.1207.0-new" ]]'

# Case 8: Rollback script with crash-looping systemd service (NRestarts=3) -> recovers RC within 10s, NO journal lines
c8="$scratch/c8"; make_rollback_env "$c8"; mkdir -p "$c8/svc"
cat > "$c8/shim/systemctl" <<'SH'
#!/usr/bin/env bash
if [[ $1 == --user && $2 == show ]]; then
  if [[ -f "$STATE_DIR/mode" && "$(cat "$STATE_DIR/mode")" == crashloop ]]; then
    printf 'ActiveState=activating\nSubState=auto-restart\nResult=exit-code\nExecMainStatus=1\nNRestarts=3\n'
  else
    printf 'ActiveState=active\nSubState=running\nResult=success\nExecMainStatus=0\nNRestarts=0\n'
  fi
fi
exit 0
SH
cat > "$c8/shim/journalctl" <<'SH'
#!/usr/bin/env bash
printf 'Dec 15 20:00:01 host paperclipai[99]: Fatal: crashloop on old\n'
SH
chmod 700 "$c8/shim/systemctl" "$c8/shim/journalctl"
cat > "$c8/home/start-test.sh" <<'SH'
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
chmod 700 "$c8/home/start-test.sh"

t0=$SECONDS
set +e; out8=$(run_rollback "$c8"); rc8=$?; set -e
elapsed8=$((SECONDS - t0))
check "8a: rollback script aborts wait within 10s on systemd crash-loop (elapsed=${elapsed8}s)" '[[ $rc8 != 0 && $elapsed8 -lt 10 ]]'
check '8b: rollback script reports crash-loop state, journalctl hint, zero log lines, and recovers RC' '[[ $out8 == *"state=activating/auto-restart"* && $out8 == *"restarts=3"* && $out8 == *"Service log: journalctl --user -u paperclipai.service"* && $out8 != *"Fatal: crashloop on old"* && $out8 == *"Back on the RC"* ]]'

# Case 9 (Ruling 1 on rollback): Rollback script with ONE recoverable restart -> PASSES
c9="$scratch/c9"; make_rollback_env "$c9"; mkdir -p "$c9/svc"
cat > "$c9/shim/systemctl" <<'SH'
#!/usr/bin/env bash
if [[ $1 == --user && $2 == start ]]; then
  echo 0 > "$STATE_DIR/polls"
  exit 0
elif [[ $1 == --user && $2 == show ]]; then
  if [[ ! -f "$STATE_DIR/polls" ]]; then
    printf 'ActiveState=inactive\nSubState=dead\nResult=success\nExecMainStatus=0\nNRestarts=0\n'
    exit 0
  fi
  n=$(cat "$STATE_DIR/polls")
  n=$((n + 1))
  echo "$n" > "$STATE_DIR/polls"
  if ((n == 1)); then
    printf 'ActiveState=activating\nSubState=auto-restart\nResult=exit-code\nExecMainStatus=1\nNRestarts=1\n'
  else
    echo "2026.1207.0-old" > "$HEALTHY_FILE"
    printf 'ActiveState=active\nSubState=running\nResult=success\nExecMainStatus=0\nNRestarts=1\n'
  fi
  exit 0
fi
exit 0
SH
chmod 700 "$c9/shim/systemctl"
cat > "$c9/home/start-test.sh" <<'SH'
#!/usr/bin/env bash
: > "$HEALTHY_FILE"
systemctl --user start paperclipai.service
SH
chmod 700 "$c9/home/start-test.sh"

set +e; out9=$(run_rollback "$c9"); rc9=$?; set -e
check '9a: rollback with single recoverable restart passes (exit 0)' '[[ $rc9 == 0 ]]'
check '9b: pc stays on OLD and PASS line printed' '[[ "$(readlink -f "$c9/home/pc")" == "$c9/home/installs/2026.1207.0-old" && $out9 == *"PASS rolled back to 2026.1207.0-old"* ]]'

# Case 10 (Ruling 3 on rollback): Start script fails outright (exit 19) -> prints exit details before recovering RC
c10="$scratch/c10"; make_rollback_env "$c10"; mkdir -p "$c10/svc"
cat > "$c10/shim/systemctl" <<'SH'
#!/usr/bin/env bash
if [[ $1 == --user && $2 == show ]]; then
  if [[ -f "$STATE_DIR/mode" && "$(cat "$STATE_DIR/mode")" == failed ]]; then
    printf 'ActiveState=failed\nSubState=failed\nResult=exit-code\nExecMainStatus=19\nNRestarts=0\n'
  else
    printf 'ActiveState=active\nSubState=running\nResult=success\nExecMainStatus=0\nNRestarts=0\n'
  fi
  exit 0
fi
exit 0
SH
chmod 700 "$c10/shim/systemctl"
cat > "$c10/home/start-test.sh" <<'SH'
#!/usr/bin/env bash
target=$(basename "$(readlink -f "$HOME/pc")")
if [[ $target == 2026.1207.0-old ]]; then
  echo failed > "$STATE_DIR/mode"
  : > "$HEALTHY_FILE"
  echo "rollback-start-stdout-secret=never"
  echo "rollback-start-stderr-secret=never" >&2
  false && systemctl --user start paperclipai.service
  exit 19
else
  echo healthy > "$STATE_DIR/mode"
  echo "2026.1207.0-new" > "$HEALTHY_FILE"
  systemctl --user start paperclipai.service
fi
SH
chmod 700 "$c10/home/start-test.sh"

t0=$SECONDS
set +e; out10=$(run_rollback "$c10"); rc10=$?; set -e
elapsed10=$((SECONDS - t0))
check "10a: rollback failing start script recovers RC within 10s (elapsed=${elapsed10}s)" '[[ $rc10 != 0 && $elapsed10 -lt 10 ]]'
check '10b: prints start script exit_code=19, unit state=failed/failed, log hint, zero raw output, and recovers RC' '[[ $out10 == *"Start script failed"* && $out10 == *"exit_code=19"* && $out10 == *"state=failed/failed"* && $out10 == *"Service log: journalctl --user -u paperclipai.service"* && $out10 != *"rollback-start-stdout-secret"* && $out10 != *"rollback-start-stderr-secret"* && $out10 == *"Back on the RC"* && "$(readlink -f "$c10/home/pc")" == "$c10/home/installs/2026.1207.0-new" ]]'

((fails == 0)) && echo 'PASS all' || { echo "FAIL $fails case(s)"; exit 1; }
