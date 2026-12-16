#!/usr/bin/env bash
# GH-36: roll a Staple install back to an older install and its pre-install archive. It is docs/staple-rollback-runbook.md
# step 3 as a script, with the installer's target flags. It needs Warwick's yes first (runbook step 3), so it refuses
# without --confirm-rollback. Run step 2's restore drill on the archive before this.
#   staple-rollback.sh --rc <40-char sha> --archive <staple-pre-<rc>-*.tgz> --old <installs/<version>> --confirm-rollback
#     [--target live --user NAME --home PATH --port N --login FILE|--key-file FILE --start-script PATH --stop-script PATH [--instance PATH]] [--plugin-dir PATH] [--health-timeout-seconds N]
# With no target flags it is the :3200 test copy as staple-test. On a failure after the instance is moved aside, it puts
# the post-RC instance and the RC install back (runbook step 6) and exits non-zero.
set -Eeuo pipefail

home=/home/staple-test
user=staple-test
port=3200
target=test
login_flag=
key_auth=false
start_script=
stop_script=
instance_flag=
rc=
archive=
old=
confirmed=false
check_only=false
plugin_dir=
explicit=()
moved=false
health_timeout=300
start_out_file=
server_pid=
server_exit_file=
server_log=
service_unit=
service_base_restarts=0
repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
helper="$repo_root/scripts/staple-test-install.mjs"

usage() { echo 'Usage: staple-rollback.sh --rc SHA --archive FILE --old DIR --confirm-rollback|--check-only [--target test|live --user NAME --home PATH --port N --login FILE|--key-file FILE --start-script PATH --stop-script PATH [--instance PATH]] [--plugin-dir PATH] [--health-timeout-seconds N]' >&2; }
flag_value() { if (($# < 2)) || [[ -z $2 || $2 == -* ]]; then usage; exit 2; fi; }
while (($#)); do
  case "$1" in
    --target) flag_value "$@"; shift; target=$1; explicit+=(target) ;;
    --user) flag_value "$@"; shift; user=$1; explicit+=(user) ;;
    --home) flag_value "$@"; shift; home=$1; explicit+=(home) ;;
    --port) flag_value "$@"; shift; port=$1; explicit+=(port) ;;
    --login) flag_value "$@"; shift; ! $key_auth || { echo '--login and --key-file are alternatives; give one.' >&2; exit 2; }; login_flag=$1; explicit+=(login) ;;
    --key-file) flag_value "$@"; shift; [[ -z $login_flag ]] || { echo '--login and --key-file are alternatives; give one.' >&2; exit 2; }; login_flag=$1; key_auth=true; explicit+=(login) ;;
    --start-script) flag_value "$@"; shift; start_script=$1; explicit+=(start-script) ;;
    --stop-script) flag_value "$@"; shift; stop_script=$1; explicit+=(stop-script) ;;
    --instance) flag_value "$@"; shift; instance_flag=$1; explicit+=(instance) ;;
    --rc) flag_value "$@"; shift; rc=$1 ;;
    --archive) flag_value "$@"; shift; archive=$1 ;;
    --old) flag_value "$@"; shift; old=$1 ;;
    --confirm-rollback) confirmed=true ;;
    --check-only) check_only=true ;;
    --plugin-dir) flag_value "$@"; shift; plugin_dir=$1 ;;
    --health-timeout-seconds)
      shift
      if (($# == 0)) || [[ ! $1 =~ ^[1-9][0-9]*$ ]] || ((${#1} > 6)); then usage; exit 2; fi
      health_timeout=$1 ;;
    *) usage; exit 2 ;;
  esac
  shift
done

# The same explicit-target rule as staple-test-install.sh.
has_flag() { local f; for f in "${explicit[@]}"; do [[ $f == "$1" ]] && return 0; done; return 1; }
case "$target" in
  test)
    for f in user home port instance; do
      if has_flag "$f"; then echo "--$f changes the target; name it explicitly with --target live." >&2; exit 2; fi
    done ;;
  live)
    for f in user home port login start-script stop-script; do
      has_flag "$f" || { echo "--target live needs --$f typed out; refusing." >&2; exit 2; }
    done
    [[ $port != 3200 ]] || { echo '--target live cannot use the test port 3200.' >&2; exit 2; }
    $key_auth || { echo '--target live needs --key-file (a board API key); a password login is refused on live.' >&2; exit 2; } ;;
  *) echo "Unknown --target '$target'; use test or live." >&2; exit 2 ;;
esac
[[ $user =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || { echo "Invalid --user '$user'." >&2; exit 2; }
if has_flag home; then
  [[ $home == /home/* && $home != */ && $home != *..* && $home != *//* ]] || { echo "--home must be an absolute /home/<dir> path." >&2; exit 2; }
fi
[[ $port =~ ^[1-9][0-9]{3,4}$ ]] && ((port <= 65535)) || { echo "Invalid --port '$port'." >&2; exit 2; }
[[ $rc =~ ^[a-f0-9]{40}$ ]] || { echo '--rc must be the full lowercase 40-character SHA of the release being rolled back.' >&2; exit 2; }
[[ -n $archive && -n $old ]] || { usage; exit 2; }
$confirmed || $check_only || { echo 'A rollback needs Warwick'"'"'s yes first (runbook step 3); add --confirm-rollback once you have it.' >&2; exit 2; }

installs="$home/installs"
pc="$home/pc"
start_script=${start_script:-$home/start-test.sh}
stop_script=${stop_script:-$home/stop-test.sh}
# Start and stop scripts may be given on either target (the target is user, home and port), but must live in that home.
for s in "$start_script" "$stop_script"; do case "$s" in "$home"/*) ;; *) echo "Start and stop scripts must be inside $home." >&2; exit 2 ;; esac; done
instance=${instance_flag:-$home/.paperclip/instances/default}
export STAPLE_INSTALL_BASE="http://127.0.0.1:$port"
if [[ -n $login_flag ]]; then STAPLE_TEST_LOGIN=$login_flag; export STAPLE_TEST_LOGIN; fi
if $key_auth; then export STAPLE_BOARD_AUTH=key; else unset STAPLE_BOARD_AUTH; fi
export STAPLE_INSTALL_TARGET=$target   # the helper refuses any password sign-in, and the test email default, on live   # --key-file: Bearer board key, no password
if [[ $(id -un) != "$user" || $HOME != "$home" ]]; then echo "Run as $user with HOME=$home." >&2; exit 2; fi
echo "Target: $target ($user, $home, :$port)"

# Plugin SDK link: the same verified step as staple-test-install.sh (GH-36, Mack's STA-74 proof). On rollback the plugin
# must use the rolled-back release's own SDK; if that release has none, refuse before stopping anything.
plugin_sdk_of() {   # plugin_sdk_of <install dir>: print the SDK dir if it is that release's own SDK, else fail
  local dir=$1/node_modules/@paperclipai/plugin-sdk release sdk_name sdk_version
  [[ -d $dir && ! -L $dir && -f $dir/package.json ]] || { echo "No @paperclipai/plugin-sdk in $1." >&2; return 1; }
  release=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).version)' "$1/node_modules/paperclipai/package.json") || return 1
  sdk_name=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).name)' "$dir/package.json") || return 1
  sdk_version=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).version)' "$dir/package.json") || return 1
  [[ $sdk_name == @paperclipai/plugin-sdk && -n $release && $sdk_version == "$release" ]] \
    || { echo "SDK in $1 is $sdk_name $sdk_version, not the release's own ($release)." >&2; return 1; }
  printf '%s\n' "$dir"
}
plugin_sdk_link() {   # plugin_sdk_link <install dir>: point the plugin at that release's SDK and prove it
  local sdk link
  sdk=$(plugin_sdk_of "$1") || return 1
  link="$plugin_dir/node_modules/@paperclipai/plugin-sdk"
  mkdir -p -- "$plugin_dir/node_modules/@paperclipai"
  ln -sfn -- "$sdk" "$link"
  [[ $(readlink -f -- "$link") == "$sdk" ]] || { echo "Plugin SDK link did not resolve to $sdk." >&2; return 1; }
  echo "Plugin SDK linked: $link -> $sdk ($(node -p 'require(process.argv[1]).version' "$sdk/package.json"))"
}
# Preconditions (runbook steps 0 and 1). Nothing changes until all pass, and --check-only stops after them.
in_home() { local real; real=$(readlink -f -- "$1") || return 1; case "$real" in "$home"/*) return 0 ;; *) return 1 ;; esac; }
case "$repo_root" in "$home"/*) ;; *) echo "Run the rollback from a checkout inside $home." >&2; exit 2 ;; esac
for f in "$start_script" "$stop_script"; do
  [[ -x $f ]] || { echo "Missing executable $f" >&2; exit 2; }
  in_home "$f" || { echo "$f resolves outside $home; refusing." >&2; exit 2; }
done
[[ -n ${STAPLE_TEST_LOGIN:-} && -f $STAPLE_TEST_LOGIN ]] || { echo 'Set STAPLE_TEST_LOGIN (or --login / --key-file) to the board login or key file.' >&2; exit 2; }
in_home "$STAPLE_TEST_LOGIN" || { echo "Board login or key file must be inside $home." >&2; exit 2; }
node "$helper" login-check "$STAPLE_TEST_LOGIN" || { echo 'Board login or key file failed its check (mode 600, content); refusing before any stop.' >&2; exit 2; }
case "$instance" in "$home"/*) ;; *) echo "--instance must be inside $home." >&2; exit 2 ;; esac
in_home "$instance" || { echo "--instance resolves outside $home." >&2; exit 2; }
[[ -d $instance && ! -L $instance ]] || { echo "Instance $instance is missing or a symlink." >&2; exit 2; }
[[ -L $pc ]] || { echo "$pc is not a link; refusing." >&2; exit 2; }
new=$(readlink -f -- "$pc")
old=$(readlink -f -- "$old") || { echo 'Cannot resolve --old.' >&2; exit 2; }
case "$old" in "$installs"/*) ;; *) echo "--old must be an install under $installs/." >&2; exit 2 ;; esac
[[ -d $old && $old != "$new" ]] || { echo '--old is missing or is the running install.' >&2; exit 2; }
version_of() { node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).version)' "$1/node_modules/paperclipai/package.json"; }
new_version=$(version_of "$new"); old_version=$(version_of "$old")
[[ -n $old_version && $old_version != "$new_version" ]] || { echo 'OLD and NEW versions must differ.' >&2; exit 2; }
case "$(basename -- "$archive")" in "staple-pre-$rc-"*.tgz) ;; *) echo "--archive must be a staple-pre-$rc-*.tgz backup." >&2; exit 2 ;; esac
[[ -f $archive && ! -L $archive && -f $archive.sha256 ]] || { echo 'Archive or its .sha256 sidecar is missing.' >&2; exit 2; }
[[ $(stat -c '%a' -- "$archive") == 600 ]] || { echo 'Archive mode is not 600; refusing.' >&2; exit 2; }
(cd -- "$(dirname -- "$archive")" && sha256sum -c --quiet -- "$(basename -- "$archive").sha256") || { echo 'Archive checksum failed.' >&2; exit 2; }
listing=$(tar -tzf "$archive")
# The whole instance must be in it (Kimbal, PR 159): identity and config, the secrets key, the database and storage.
for entry in .env config.json secrets/master.key data/storage/; do grep -Fxq -- "$entry" <<< "$listing" || { echo "Archive has no $entry; refusing before any stop." >&2; exit 2; }; done
grep -Eq '(^|/)PG_VERSION$' <<< "$listing" || { echo 'Archive has no database (PG_VERSION); refusing before any stop.' >&2; exit 2; }
! grep -q '^external-db/' <<< "$listing" || { echo 'Archive has external-db/: not the installer default layout; stop (runbook step 3).' >&2; exit 2; }
if [[ -n $plugin_dir ]]; then
  case "$plugin_dir" in "$home"/*) ;; *) echo "--plugin-dir must be inside $home." >&2; exit 2 ;; esac
  in_home "$plugin_dir" || { echo "--plugin-dir resolves outside $home." >&2; exit 2; }
  [[ -d $plugin_dir && ! -L $plugin_dir && -f $plugin_dir/package.json ]] || { echo '--plugin-dir is not an unpacked plugin package.' >&2; exit 2; }
  existing="$plugin_dir/node_modules/@paperclipai/plugin-sdk"
  [[ ! -e $existing || -L $existing ]] || { echo "$existing is a real directory (a bundled SDK); refusing to replace it." >&2; exit 2; }
  plugin_sdk_of "$old" >/dev/null || { echo 'OLD has no matching plugin SDK: disable the plugin through the board API first, then roll back without --plugin-dir.' >&2; exit 2; }
fi
post="$instance.post-$rc"
[[ ! -e $post && ! -L $post ]] || { echo "$post already exists; refusing." >&2; exit 2; }
exec 9>"$home/.staple-test-install.lock"
flock -n 9 || { echo 'An install or rollback is running.' >&2; exit 2; }
if $check_only; then echo "CHECK-ONLY PASS: would roll back $new ($new_version) -> $old ($old_version) with $archive; nothing changed."; exit 0; fi
echo "Rolling back $new ($new_version) -> $old ($old_version) with $archive"

# GH-181: detect immediate server exit or service-manager crash-loop so recovery starts within seconds
# instead of waiting the full health_timeout. A still-starting/running server (or one that recovers after
# a single transient restart) still gets the full timeout. Never print server log lines; print only exit
# details, unit state, and where to find the log.
detect_service_unit() {
  local unit=${STAPLE_SERVICE_UNIT:-}
  if [[ -z $unit && -r $start_script ]]; then
    unit=$(awk '/^[[:space:]]*systemctl[[:space:]]+--user[[:space:]]+start[[:space:]]+/ { print $4; exit }' "$start_script")
  fi
  if [[ $unit =~ ^[A-Za-z0-9_.@-]+(\.service)?$ ]]; then
    printf '%s\n' "$unit"
  fi
}

print_log_location() {
  local printed=false
  if [[ -n $server_log ]]; then
    echo "Server log: $server_log" >&2
    printed=true
  fi
  if [[ -n $service_unit ]]; then
    echo "Service log: journalctl --user -u $service_unit" >&2
    printed=true
  fi
  if ! $printed; then
    echo "Server log: check $start_script or the service manager journal." >&2
  fi
}

report_start_failure() {
  local rc=$1 key val active_state= sub_state= unit_result= exec_status= n_restarts=
  if [[ -n $service_unit ]] && command -v systemctl >/dev/null 2>&1; then
    while IFS='=' read -r key val; do
      case "$key" in
        ActiveState) active_state=$val ;;
        SubState) sub_state=$val ;;
        Result) unit_result=$val ;;
        ExecMainStatus) exec_status=$val ;;
        NRestarts) n_restarts=$val ;;
      esac
    done < <(XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}" systemctl --user show \
      -p ActiveState -p SubState -p Result -p ExecMainStatus -p NRestarts \
      -- "$service_unit" 2>/dev/null || true)
    if [[ -n $active_state ]]; then
      echo "Start script failed ($start_script: exit_code=$rc; $service_unit: state=$active_state/$sub_state, result=${unit_result:-unknown}, unit_exit_code=${exec_status:-unknown}, restarts=${n_restarts:-0})." >&2
    else
      echo "Start script failed ($start_script: exit_code=$rc; $service_unit: state=unknown)." >&2
    fi
  else
    echo "Start script failed ($start_script: exit_code=$rc; unit_state=n/a)." >&2
  fi
  print_log_location
}

start_server() {
  local rc=0 line key val pre_state= pre_restarts=0
  server_pid=
  server_exit_file=${STAPLE_SERVER_EXIT_FILE:-}
  server_log=${STAPLE_SERVER_LOG:-}
  service_unit=$(detect_service_unit)
  service_base_restarts=0

  if [[ -n $service_unit ]] && command -v systemctl >/dev/null 2>&1; then
    while IFS='=' read -r key val; do
      case "$key" in
        ActiveState) pre_state=$val ;;
        NRestarts) [[ $val =~ ^[0-9]+$ ]] && pre_restarts=$val ;;
      esac
    done < <(XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}" systemctl --user show -p ActiveState -p NRestarts -- "$service_unit" 2>/dev/null || true)
    if [[ $pre_state == active || $pre_state == activating ]]; then
      service_base_restarts=$pre_restarts
    fi
  fi

  start_out_file=$(mktemp "${TMPDIR:-/tmp}/staple-start-out.XXXXXX")
  "$start_script" > "$start_out_file" 2>/dev/null 9>&- || rc=$?
  if [[ -f $start_out_file ]]; then
    while IFS= read -r line; do
      case "$line" in
        STAPLE_SERVER_PID=*)
          val=${line#STAPLE_SERVER_PID=}
          [[ $val =~ ^[1-9][0-9]*$ ]] && server_pid=$val ;;
        STAPLE_SERVER_EXIT_FILE=*)
          server_exit_file=${line#STAPLE_SERVER_EXIT_FILE=} ;;
        STAPLE_SERVER_LOG=*)
          server_log=${line#STAPLE_SERVER_LOG=} ;;
      esac
    done < "$start_out_file"
    rm -f -- "$start_out_file"
    start_out_file=
  fi
  if [[ -z $server_pid && -n ${STAPLE_SERVER_PID_FILE:-} && -r ${STAPLE_SERVER_PID_FILE} ]]; then
    val=$(head -n 1 -- "$STAPLE_SERVER_PID_FILE" 2>/dev/null | tr -d '[:space:]' || true)
    [[ $val =~ ^[1-9][0-9]*$ ]] && server_pid=$val
  fi
  if ((rc != 0)); then
    report_start_failure "$rc"
  fi
  return "$rc"
}

check_server_alive() {
  local key val active_state= sub_state= unit_result= exec_status= n_restarts= restarts_since_start=0 exit_code=unknown
  if [[ -n $service_unit ]] && command -v systemctl >/dev/null 2>&1; then
    while IFS='=' read -r key val; do
      case "$key" in
        ActiveState) active_state=$val ;;
        SubState) sub_state=$val ;;
        Result) unit_result=$val ;;
        ExecMainStatus) exec_status=$val ;;
        NRestarts) n_restarts=$val ;;
      esac
    done < <(XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}" systemctl --user show \
      -p ActiveState -p SubState -p Result -p ExecMainStatus -p NRestarts \
      -- "$service_unit" 2>/dev/null || true)
    if [[ -n $active_state ]]; then
      if [[ $n_restarts =~ ^[0-9]+$ ]]; then
        if ((n_restarts < service_base_restarts)); then
          service_base_restarts=$n_restarts
        fi
        restarts_since_start=$((n_restarts - service_base_restarts))
        if ((restarts_since_start >= 2)); then
          echo "Server crash-looping under service manager ($service_unit: state=$active_state/$sub_state, result=${unit_result:-unknown}, exit_code=${exec_status:-unknown}, restarts=${restarts_since_start})." >&2
          print_log_location
          return 1
        fi
      fi
      if [[ $active_state == failed || $active_state == inactive || $sub_state == dead || $sub_state == failed || $sub_state == exited ]]; then
        echo "Server exited before becoming healthy ($service_unit: state=$active_state/$sub_state, result=${unit_result:-unknown}, exit_code=${exec_status:-unknown})." >&2
        print_log_location
        return 1
      fi
      return 0
    fi
  fi

  if [[ -n $server_pid ]] && ! kill -0 "$server_pid" 2>/dev/null; then
    if [[ -n $server_exit_file && -r $server_exit_file ]]; then
      val=$(head -n 1 -- "$server_exit_file" 2>/dev/null | tr -d '[:space:]' || true)
      [[ $val =~ ^[0-9]+$ ]] && exit_code=$val
    fi
    echo "Server exited before becoming healthy (pid $server_pid, state=exited, exit_code=$exit_code)." >&2
    print_log_location
    return 1
  fi
  return 0
}

wait_version() {   # wait_version <version>: health with that version, within health_timeout seconds
  local deadline=$((SECONDS + health_timeout))
  until node "$helper" health-version "$1" "$STAPLE_TEST_LOGIN" >/dev/null 2>&1; do
    check_server_alive || return 1
    ((SECONDS < deadline)) || { node "$helper" health-version "$1" "$STAPLE_TEST_LOGIN"; return 1; }
    sleep 1
  done
}

# Runbook step 6, guarded (Gravity, PR 159): every step is checked, and $post is moved only as its own step, so the
# post-RC instance can never be lost: if anything before that fails, it is left exactly where it is.
recover_rc() {
  echo 'Rollback failed after the instance moved; putting the RC back (runbook step 6).' >&2
  "$stop_script" 9>&- || { echo "Recovery stop failed; nothing moved, $post untouched." >&2; return 1; }
  if [[ -n $(find "$instance" "$post" -name postmaster.pid -print -quit 2>/dev/null) ]]; then
    echo "postmaster.pid still present after stop; nothing moved, $post untouched." >&2; return 1
  fi
  [[ -d $post && ! -L $post ]] || { echo "$post is missing; nothing moved." >&2; return 1; }
  if [[ -e $instance || -L $instance ]]; then
    local failed="$instance.failed-rollback-$(date -u +%Y%m%dT%H%M%SZ)"
    mv -- "$instance" "$failed" || { echo "Cannot move the failed instance aside; $post untouched." >&2; return 1; }
    echo "Failed rollback instance kept at $failed" >&2
  fi
  mv -- "$post" "$instance" || { echo "Cannot move $post back to $instance; it is untouched." >&2; return 1; }
  ln -sfn -- "$new" "$pc" || { echo "Cannot relink $pc to $new." >&2; return 1; }
  if [[ -n $plugin_dir ]] && ! plugin_sdk_link "$new"; then rm -f -- "$plugin_dir/node_modules/@paperclipai/plugin-sdk"; echo "Plugin SDK not relinked to the RC: removed the stale link; disable the plugin in $plugin_dir." >&2; fi
  start_server || { echo 'Starting the RC failed.' >&2; return 1; }
  wait_version "$new_version" || return 1
  echo "Back on the RC: $new ($new_version)" >&2
}

on_exit() {
  local status=$?
  trap - EXIT
  set +e
  if [[ -n "$start_out_file" && -f "$start_out_file" && ! -L "$start_out_file" ]]; then rm -f -- "$start_out_file"; fi
  if ((status != 0)) && $moved; then
    recover_rc || echo 'Putting the RC back failed; Mack must intervene.' >&2
  fi
  exit "$status"
}
trap on_exit EXIT

# Runbook step 3.
"$stop_script" 9>&-
[[ -z $(find "$instance" -name postmaster.pid -print -quit) ]] || { echo 'postmaster.pid still present after stop; refusing.' >&2; "$start_script" 9>&-; exit 1; }
mv -- "$instance" "$post"
moved=true
(umask 077; mkdir -m 700 -- "$instance")
tar -C "$instance" -xzpf "$archive" --no-same-owner
ln -sfn -- "$old" "$pc"
if [[ -n $plugin_dir ]]; then plugin_sdk_link "$old"; fi
start_server
wait_version "$old_version" || exit 1
node "$helper" no-login
node "$helper" smoke "$STAPLE_TEST_LOGIN"
[[ $(readlink -f -- "$pc") == "$old" && $(stat -c '%a' -- "$instance") == 700 && $(stat -c '%a' -- "$instance/.env") == 600 ]] \
  || { echo 'pc, instance or .env is not as expected after rollback.' >&2; exit 1; }
moved=false
echo "PASS rolled back to $old_version on :$port; post-RC instance kept at $post"
