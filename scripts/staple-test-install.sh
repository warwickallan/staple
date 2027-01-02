#!/usr/bin/env bash
# Mack runs this manually inside WSL Ubuntu-24.04 as staple-test.
# GH-36: the same installer can target live, but only when named explicitly: --target live plus every one of --user,
# --home, --port, --login, --start-script and --stop-script typed out. With no flags it is the :3200 test copy, unchanged.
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
plugin_dir=
explicit=()
repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
helper="$repo_root/scripts/staple-test-install.mjs"
repro=false
dry_run=false
token_stdin=false   # GH-249: read a short-lived read-only GitHub token from stdin for the go-live check
health_timeout=300
requested_sha=
artifact_dir=
switch_started=false
backup_stopped=false
backup_file=
backup_sha_partial=
backup_stage_dir=
archive_listing=
start_out_file=
server_pid=
server_exit_file=
server_log=
service_unit=
service_base_restarts=0

on_exit() {
  local status=$?
  trap - EXIT
  trap '' INT TERM HUP PIPE
  set +e
  if [[ -n "$archive_listing" && -f "$archive_listing" && ! -L "$archive_listing" ]]; then rm -f -- "$archive_listing"; fi
  if [[ -n "$backup_sha_partial" && -f "$backup_sha_partial" && ! -L "$backup_sha_partial" ]]; then rm -f -- "$backup_sha_partial"; fi
  if [[ -n "$backup_stage_dir" && -d "$backup_stage_dir" && ! -L "$backup_stage_dir" ]]; then rm -rf -- "$backup_stage_dir"; fi
  if [[ -n "$start_out_file" && -f "$start_out_file" && ! -L "$start_out_file" ]]; then rm -f -- "$start_out_file"; fi
  if ((status != 0)) && $switch_started; then restore_old || true
  elif ((status != 0)) && $backup_stopped; then restart_old || true
  fi
  exit "$status"
}
trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

usage() { echo 'Usage: staple-test-install.sh [--dry-run] [--repro] [--health-timeout-seconds N] [--artifact-dir PATH] [--target test|live --user NAME --home PATH --port N --login FILE|--key-file FILE --start-script PATH --stop-script PATH [--instance PATH]] [--plugin-dir PATH] [--github-token-stdin] [MAIN_COMMIT_SHA]' >&2; }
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
    --plugin-dir) flag_value "$@"; shift; plugin_dir=$1 ;;
    --dry-run) dry_run=true ;;
    --github-token-stdin) token_stdin=true ;;
    --repro) repro=true ;;
    --backup-done) usage; exit 2 ;;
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
[[ $token_stdin == false || ${target:-test} == live ]] || { echo '--github-token-stdin is only for --target live.' >&2; exit 2; }
if [[ -n "$requested_sha" && ! "$requested_sha" =~ ^[a-f0-9]{40}$ ]]; then
  echo 'Use a full lowercase 40-character main commit SHA.' >&2; exit 2
fi
if [[ -n "$artifact_dir" && -z "$requested_sha" ]]; then
  echo '--artifact-dir requires a full lowercase 40-character main commit SHA.' >&2; exit 2
fi
if [[ -n ${STAPLE_BACKUP_KEEP+x} ]]; then
  backup_keep=$STAPLE_BACKUP_KEEP
else
  backup_keep=5
fi
if [[ ! $backup_keep =~ ^[1-9][0-9]*$ ]] || ((${#backup_keep} > 6)); then
  echo "Invalid STAPLE_BACKUP_KEEP='$backup_keep'; expected an integer >= 1." >&2; exit 2
fi
# Explicit target (GH-36). test: the defaults, and only --login may be given. live: every flag below typed out, and a port
# that is not the test copy's. Anything else refuses before touching anything.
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
if [[ $target == live ]] && $repro; then echo '--repro runs GH-7/GH-9 test fixtures; refused with --target live.' >&2; exit 2; fi
[[ $user =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || { echo "Invalid --user '$user'." >&2; exit 2; }
if has_flag home; then
  [[ $home == /home/* && $home != */ && $home != *..* && $home != *//* ]] || { echo "--home must be an absolute /home/<dir> path." >&2; exit 2; }
fi
[[ $port =~ ^[1-9][0-9]{3,4}$ ]] && ((port <= 65535)) || { echo "Invalid --port '$port'." >&2; exit 2; }
installs="$home/installs"
pc="$home/pc"
start_script=${start_script:-$home/start-test.sh}
stop_script=${stop_script:-$home/stop-test.sh}
# Start and stop scripts may be given on either target (the target is user, home and port), but must live in that home.
in_home() { local real; real=$(readlink -f -- "$1") || return 1; case "$real" in "$home"/*) return 0 ;; *) return 1 ;; esac; }
for s in "$start_script" "$stop_script"; do case "$s" in "$home"/*) ;; *) echo "Start and stop scripts must be inside $home." >&2; exit 2 ;; esac; done
export STAPLE_INSTALL_BASE="http://127.0.0.1:$port"
export STAPLE_INSTALL_USER=$user STAPLE_INSTALL_HOME=$home
if [[ -n $login_flag ]]; then STAPLE_TEST_LOGIN=$login_flag; export STAPLE_TEST_LOGIN; fi
if $key_auth; then export STAPLE_BOARD_AUTH=key; else unset STAPLE_BOARD_AUTH; fi
export STAPLE_INSTALL_TARGET=$target   # the helper refuses any password sign-in, and the test email default, on live   # --key-file: Bearer board key, no password
if [[ $(id -un) != "$user" || $HOME != "$home" ]]; then
  echo "Run as $user with HOME=$home." >&2; exit 2
fi
case "$repo_root" in "$home"/*) ;; *) echo "Run the installer from a checkout inside $home." >&2; exit 2 ;; esac
echo "Target: $target ($user, $home, :$port)" >&2

# Plugin SDK link (GH-36, from Mack's STA-74 proof). A plugin tarball that does not bundle @paperclipai/plugin-sdk gets
# node_modules/@paperclipai/plugin-sdk linked to THE SAME RELEASE's SDK: never another version, never a bundled swap.
# The SDK's own version is the release version (e.g. 2026.1207.0-staple.g<sha>), not the plugin's declared 1.0.0.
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
if [[ -n $plugin_dir ]]; then
  case "$plugin_dir" in "$home"/*) ;; *) echo "--plugin-dir must be inside $home." >&2; exit 2 ;; esac
  in_home "$plugin_dir" || { echo "--plugin-dir resolves outside $home." >&2; exit 2; }
  [[ -d $plugin_dir && ! -L $plugin_dir && -f $plugin_dir/package.json ]] || { echo "--plugin-dir is not an unpacked plugin package." >&2; exit 2; }
  existing="$plugin_dir/node_modules/@paperclipai/plugin-sdk"
  [[ ! -e $existing || -L $existing ]] || { echo "$existing is a real directory (a bundled SDK); refusing to replace it." >&2; exit 2; }
fi

if $dry_run; then
  node "$helper" plan "$requested_sha" "$($repro && echo repro || echo no-repro)" "$artifact_dir"
  exit 0
fi

# GH-215, GH-639: live takes only a checked and tested change, with a yes where it needs one. Nothing has been touched yet.
if [[ $target == live ]]; then
  [[ -n $requested_sha ]] || { echo '--target live needs the commit typed out; refusing.' >&2; exit 2; }
  # What is running now comes from the install itself: its version ends in 12 characters of its commit. The check refuses "unknown".
  running=$(node -e 'console.log(/\.g([0-9a-f]{12})$/.exec(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).version)[1])' "$pc/node_modules/paperclipai/package.json" 2>/dev/null) || running=unknown
  # GH-249: say which GitHub route the check reads through. The token, if given, is only ever in this shell's memory and
  # in the check's environment: never an argument, a file or output, and it is dropped as soon as the check is done.
  gh_token=
  if $token_stdin; then
    IFS= read -r gh_token || true
    # GitHub App tokens can be long and dotted (390 characters seen, 19 Dec).
    [[ $gh_token =~ ^[A-Za-z0-9_.-]{20,4096}$ ]] || { gh_token=; echo '--github-token-stdin: no usable token on stdin; nothing changed.' >&2; exit 2; }
  fi
  gh_read=(env "STAPLE_GH_READ=node $repo_root/scripts/gh-read.mjs")
  if [[ -n $gh_token ]]; then
    echo "GitHub route for the go-live check: read-only (scripts/gh-read.mjs, GET only), with the short-lived token from stdin."
  elif [[ -n ${STAPLE_GH_READ:-} || -n ${STAPLE_GH:-} ]]; then
    gh_read=(env); echo "GitHub route for the go-live check: the helper named in $([[ -n ${STAPLE_GH_READ:-} ]] && echo STAPLE_GH_READ || echo STAPLE_GH)."
  elif command -v gh >/dev/null; then
    gh_read=(env); echo "GitHub route for the go-live check: gh, signed in on this machine."
  else
    echo "GitHub route for the go-live check: read-only (scripts/gh-read.mjs, GET only), with no token: GitHub allows 60 reads an hour, so this may run out."
  fi
  STAPLE_GH_TOKEN=$gh_token STAPLE_RELEASE_BOARD_KEY_FILE=${STAPLE_RELEASE_BOARD_KEY_FILE:-$login_flag} \
    "${gh_read[@]}" node "$repo_root/scripts/programme.mjs" may-go-live "$requested_sha" --live "$running" --full-install || { gh_token=; echo 'The programme check refused this change; nothing changed.' >&2; exit 2; }
  gh_token=
fi

required_commands=(npm node readlink tar gzip sha256sum flock df du awk sort)
if [[ -z "$artifact_dir" ]]; then required_commands+=(gh); fi
for command in "${required_commands[@]}"; do command -v "$command" >/dev/null || { echo "Missing $command" >&2; exit 2; }; done
for file in "$start_script" "$stop_script"; do
  in_home "$file" || { echo "$file resolves outside $home; refusing." >&2; exit 2; }
  [[ -x "$file" ]] || { echo "Missing executable $file" >&2; exit 2; }
done
[[ -e "$pc" || -L "$pc" ]] || { echo 'Current pc install is missing.' >&2; exit 2; }
[[ -d "$pc" ]] || { echo 'Current pc is not a directory.' >&2; exit 2; }
if [[ ! -L "$pc" ]]; then
  echo 'pc is a real directory. Top-level contents:' >&2
  find "$pc" -mindepth 1 -maxdepth 1 -printf '  %f\n' >&2
  echo "Stop: convert pc to a link into $installs/ first (scripts/staple-legacy-to-pc.sh), after Mack inspects data, config, .env and lock files." >&2
  exit 2
fi
[[ -n ${STAPLE_TEST_LOGIN:-} && -f ${STAPLE_TEST_LOGIN:-} ]] || { echo 'Set STAPLE_TEST_LOGIN (or --login) to the existing board login file.' >&2; exit 2; }
case "$(readlink -f -- "$STAPLE_TEST_LOGIN")" in "$home"/*) ;; *) echo "Board login must be inside $home." >&2; exit 2 ;; esac
node "$helper" login-check "$STAPLE_TEST_LOGIN"
[[ ! -L "$installs" ]] || { echo 'installs must not be a symlink.' >&2; exit 2; }
umask 077
lock_file="$home/.staple-test-install.lock"
exec 9>"$lock_file"
flock -n 9 || { echo 'Another Staple test install is running.' >&2; exit 2; }
old_target=$(readlink -f -- "$pc")
case "$old_target" in "$installs"/*) ;; *) echo "Current pc link must point into $installs/." >&2; exit 2 ;; esac
instance=${instance_flag:-$home/.paperclip/instances/default}
case "$instance" in "$home"/*) ;; *) echo "--instance must be inside $home." >&2; exit 2 ;; esac
in_home "$instance" || { echo "--instance resolves outside $home." >&2; exit 2; }
[[ ! -L "$instance" && -d "$instance" ]] || { echo 'Expected instance folder is missing or a symlink.' >&2; exit 2; }
[[ ! -L "$instance/.env" && -f "$instance/.env" ]] || { echo 'Instance .env is missing or not a regular file; refusing to switch.' >&2; exit 2; }
[[ ! -L "$instance/config.json" && -f "$instance/config.json" ]] || { echo 'Instance config.json is missing or not a regular file; refusing to switch.' >&2; exit 2; }
if [[ -e "$instance/secrets" || -L "$instance/secrets" ]]; then
  [[ ! -L "$instance/secrets" && -d "$instance/secrets" && ! -L "$instance/secrets/master.key" && -f "$instance/secrets/master.key" ]] || { echo 'Instance secrets/master.key is missing or not a regular file; refusing to switch.' >&2; exit 2; }
  include_secrets=true
else
  echo 'WARNING: instance secrets/ is absent and is NOT included in this backup; continuing.' >&2
  include_secrets=false
fi
if grep -Eq '^[[:space:]]*(export[[:space:]]+)?DATABASE_URL[[:space:]]*=' "$instance/.env"; then
  echo 'Instance .env configures DATABASE_URL; refusing an ambiguous database backup.' >&2; exit 2
fi
node "$helper" check-instance-env "$instance/.env" "$home/.paperclip" default || exit 2
backup_paths=$(node "$helper" backup-paths "$instance/config.json" "$instance") || exit 2
mapfile -t resolved_backup_paths <<< "$backup_paths"
database_dir=${resolved_backup_paths[0]:-}
database_archive_path=${resolved_backup_paths[1]:-}
database_external=${resolved_backup_paths[2]:-}
[[ -n "$database_dir" && -n "$database_archive_path" && ( "$database_external" == true || "$database_external" == false ) ]] || { echo 'Could not resolve configured embedded database path; refusing to switch.' >&2; exit 2; }
database_realpath=$(readlink -f -- "$database_dir") || { echo 'Could not resolve configured database directory; refusing to switch.' >&2; exit 2; }
[[ "$database_realpath" == "$database_dir" ]] || { echo 'Configured database path traverses a symlink; refusing to switch.' >&2; exit 2; }
case "$database_archive_path" in
  .|..|.env|config.json|secrets|secrets/*|data|data/storage|data/storage/*)
    echo 'Configured database path conflicts with required instance archive paths; refusing to switch.' >&2; exit 2 ;;
esac
[[ ! -L "$database_dir" && -d "$database_dir" && ! -L "$database_dir/PG_VERSION" && -f "$database_dir/PG_VERSION" ]] || { echo 'Configured embedded database is missing or not a real directory; refusing to switch.' >&2; exit 2; }
[[ -z $(find "$database_dir" ! -type d ! -type f -print -quit) ]] || { echo 'Configured embedded database contains symlinks or special files; refusing to switch.' >&2; exit 2; }
if $include_secrets; then
  [[ -z $(find "$instance/secrets" ! -type d ! -type f -print -quit) ]] || { echo 'Instance secrets contain symlinks or special files; refusing to switch.' >&2; exit 2; }
fi
if [[ -e "$instance/data/storage" || -L "$instance/data/storage" ]]; then
  [[ ! -L "$instance/data" && -d "$instance/data" && ! -L "$instance/data/storage" && -d "$instance/data/storage" ]] || { echo 'Optional instance data/storage is not a real directory; refusing to switch.' >&2; exit 2; }
  [[ -z $(find "$instance/data/storage" ! -type d ! -type f -print -quit) ]] || { echo 'Optional instance data/storage contains symlinks or special files; refusing to switch.' >&2; exit 2; }
  include_storage=true
else
  include_storage=false
fi

human_mb_from_kb() {
  awk -v kb="$1" 'BEGIN { printf "%.1f", kb / 1024 }'
}

nearest_existing_dir() {
  local probe=$1 next
  while [[ ! -e "$probe" && ! -L "$probe" ]]; do
    next=$(dirname -- "$probe")
    if [[ "$next" == "$probe" ]]; then
      break
    fi
    probe=$next
  done
  [[ -d "$probe" ]] || { echo "Backup destination ancestor is not a directory: $probe" >&2; return 1; }
  printf '%s\n' "$probe"
}

check_backup_space() {
  local log_pass=${1:-false}
  local -a payload_paths=("$instance/.env" "$instance/config.json" "$database_dir")
  local du_output estimated_kb required_kb probe_dir df_output available_kb
  local estimated_mb required_mb available_mb

  if $include_secrets; then
    payload_paths+=("$instance/secrets")
  fi
  if $include_storage; then
    payload_paths+=("$instance/data/storage")
  fi

  du_output=$(LC_ALL=C du -sk -- "${payload_paths[@]}") || {
    echo 'Failed to estimate backup payload size with du.' >&2
    return 1
  }
  estimated_kb=$(awk '{ if ($1 !~ /^[0-9]+$/) exit 1; sum += $1 } END { print sum + 0 }' <<< "$du_output") || {
    echo 'Could not parse backup payload size from du output.' >&2
    return 1
  }
  required_kb=$((estimated_kb * 2))

  probe_dir=$(nearest_existing_dir "$backup_dir") || return 1
  df_output=$(LC_ALL=C df -Pk -- "$probe_dir") || {
    echo "Failed to check free disk space for $probe_dir." >&2
    return 1
  }
  available_kb=$(awk '
    NR == 2 {
      for (i = NF; i >= 4; i--) {
        if ($i ~ /^[0-9]+%$/) {
          print $(i - 1)
          found = 1
          exit
        }
      }
      if (NF >= 4) {
        print $4
        found = 1
      }
    }
    END { if (!found) exit 1 }
  ' <<< "$df_output") || {
    echo "Could not parse available disk space from df -Pk output for $probe_dir." >&2
    return 1
  }
  if [[ ! $available_kb =~ ^[0-9]+$ ]]; then
    echo "Unexpected available disk space value '$available_kb' from df -Pk for $probe_dir." >&2
    return 1
  fi

  estimated_mb=$(human_mb_from_kb "$estimated_kb")
  required_mb=$(human_mb_from_kb "$required_kb")
  available_mb=$(human_mb_from_kb "$available_kb")

  if ((available_kb < required_kb || available_kb == 0)); then
    echo "Insufficient free disk space for pre-install backup in $backup_dir (checked $probe_dir): estimated ${estimated_kb} KB (${estimated_mb} MB), required ${required_kb} KB (~2x, ${required_mb} MB), available ${available_kb} KB (${available_mb} MB); refusing before stopping service or switching." >&2
    return 1
  fi

  if [[ "$log_pass" == true ]]; then
    echo "Backup free-space check passed ($probe_dir): estimated ${estimated_kb} KB (${estimated_mb} MB), required ${required_kb} KB (~2x, ${required_mb} MB), available ${available_kb} KB (${available_mb} MB)."
  fi
}

prune_old_backups() {
  local dir=$1 current_backup=$2 keep=$3
  local current_base keep_others kept=0 entry name candidate
  local -a entries=()
  [[ ! -L "$dir" && -d "$dir" ]] || { echo "Backup directory is invalid: $dir" >&2; return 1; }
  current_base=$(basename -- "$current_backup")
  keep_others=$((keep - 1))
  while IFS= read -r -d '' entry; do
    entries+=("$entry")
  done < <(LC_ALL=C find "$dir" -maxdepth 1 -type f -name 'staple-pre-*.tgz' -printf '%T@\t%f\0' | LC_ALL=C sort -z -t $'\t' -k1,1nr -k2,2r)
  if ((${#entries[@]} == 0)); then
    return 0
  fi
  for entry in "${entries[@]}"; do
    name=${entry#*$'\t'}
    [[ -n "$name" ]] || continue
    if [[ "$name" == "$current_base" ]]; then
      continue
    fi
    if ((kept < keep_others)); then
      kept=$((kept + 1))
      continue
    fi
    candidate="$dir/$name"
    rm -f -- "$candidate" "${candidate}.sha256"
    echo "Pruned old pre-install backup: $candidate"
  done
}

backup_dir="$home/backups"
[[ ! -L "$backup_dir" ]] || { echo 'Backups folder must not be a symlink.' >&2; exit 2; }
[[ ! -e "$backup_dir" || -d "$backup_dir" ]] || { echo 'Backups path exists and is not a directory.' >&2; exit 2; }
check_backup_space false || exit 2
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
exec 3>&2   # GH-337: a refusal is said on the terminal too, not only in the log
exec >> "$log" 2>&1
refuse() { printf '%s\n' "$1" >&2; printf '%s\n' "$1" >&3; exit 1; }
move_aside() { printf '  mv -- %q %q' "$1" "$1.set-aside-$(date -u +%Y%m%dT%H%M%SZ)"; }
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
[[ "$new_dir" != "$old_target" ]] || refuse "$version is already the version in use ($new_dir); nothing changed."
[[ ! -e "$new_dir" && ! -L "$new_dir" ]] || refuse "Install already exists: $new_dir
It is from an earlier attempt or install, and nothing is running from it. Nothing changed. Move it aside, then run the same command again:
$(move_aside "$new_dir")"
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
if [[ -n $plugin_dir ]]; then plugin_sdk_of "$new_dir" >/dev/null || { echo 'New release has no usable plugin SDK; refusing to switch.' >&2; exit 1; }; fi
node "$new_dir/node_modules/paperclipai/dist/index.js" --version | grep -Fx -- "$version"

old_version=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).version)' "$old_target/node_modules/paperclipai/package.json")
[[ -n "$old_version" && "$old_version" != "$version" ]] || { echo 'Old and new versions must differ to prove the switch.' >&2; exit 1; }
echo "Current pc target: $old_target; version: $old_version"

# GH-181: detect immediate server exit or service-manager crash-loop so rollback starts within seconds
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

wait_health() {
  local expected=$1 deadline=$((SECONDS + health_timeout))
  while ((SECONDS < deadline)); do
    if node "$helper" health-version "$expected" "$STAPLE_TEST_LOGIN" >/dev/null 2>&1; then return 0; fi
    check_server_alive || return 1
    sleep 1
  done
  node "$helper" health-version "$expected" "$STAPLE_TEST_LOGIN" || true
  echo "Health with version $expected did not recover on :$port within $health_timeout seconds." >&2
  return 1
}

restore_old() {
  local result=0
  echo 'Switch failed; restoring previous install.' >&2
  if ! "$stop_script" 9>&-; then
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
  if [[ -n "$(find "$instance" -name postmaster.pid -print -quit 2>/dev/null)" ]]; then
    echo 'postmaster.pid still present after stop; leaving the service stopped.' >&2
    return 1
  fi
  # Gravity, PR 159: never start the old install with the plugin still on the new release's SDK.
  if [[ -n $plugin_dir ]] && ! plugin_sdk_link "$old_target"; then
    rm -f -- "$plugin_dir/node_modules/@paperclipai/plugin-sdk"
    echo "Old install has no matching plugin SDK: removed the plugin's SDK link (it would have pointed at the new release); disable the plugin in $plugin_dir through the board API." >&2
  fi
  # GH-36 (Kimbal, PR 159): the new release may have migrated the database when it started, so the old binary must not
  # start on that data. The verified pre-install archive was taken while the service was stopped, before any start, so
  # it holds the pre-migration database: put that back first, keeping the migrated one aside (never deleted).
  if [[ "$database_external" == true ]]; then
    echo "External database: restore it from $backup_file by hand before starting the old install; leaving the service stopped." >&2
    return 1
  fi
  if [[ -z ${backup_file:-} || ! -f $backup_file ]]; then
    echo 'No verified pre-install archive to restore the database from; leaving the service stopped.' >&2
    return 1
  fi
  local migrated="$database_dir.failed-install-$(date -u +%Y%m%dT%H%M%SZ)"
  if ! mv -- "$database_dir" "$migrated"; then echo 'Cannot move the migrated database aside; leaving the service stopped.' >&2; return 1; fi
  if ! (umask 077 && tar -C "$instance" -xzpf "$backup_file" --no-same-owner -- "$database_archive_path") \
    || [[ ! -f "$database_dir/PG_VERSION" ]]; then
    echo "Restoring the pre-install database failed; the migrated one is kept at $migrated; leaving the service stopped." >&2
    return 1
  fi
  echo "Pre-install database restored from $backup_file; the migrated one is kept at $migrated"
  if ((result == 0)); then
    start_server || result=1
  fi
  if ((result == 0)); then wait_health "$old_version" || result=1; fi
  if ((result == 0)); then echo "Rollback healthy: $old_target"; else echo 'Rollback needs Mack to intervene.' >&2; fi
  return "$result"
}

restart_old() {
  echo 'Backup failed before the install switch; restarting the existing service.' >&2
  if [[ -e "$pc" || -L "$pc" ]]; then
    [[ -L "$pc" && $(readlink -f -- "$pc") == "$old_target" ]] || { echo 'pc changed unexpectedly; refusing to start a service.' >&2; return 1; }
  else
    echo 'pc is missing; refusing to start a service.' >&2; return 1
  fi
  start_server || { echo 'Existing service restart failed; Mack must intervene.' >&2; return 1; }
  wait_health "$old_version" || { echo 'Existing service health did not recover after backup failure.' >&2; return 1; }
  echo "Existing install healthy after backup failure: $old_target"
  if [[ -n ${new_dir:-} && -d "$new_dir" ]]; then
    echo "Staged candidate retained at $new_dir; move it aside before retrying this release."
  fi
}

# GH-337: will it start? Asked while the service is still running: the service file, the new version and the one a failed
# install goes back to. Live refuses on any doubt. The test copy only reports, so its run shows what live would say.
start_unit=$(detect_service_unit)
if [[ $target == live && -z $start_unit ]]; then
  refuse "Can't tell which service $start_script starts, so can't check that it would start. Live was not stopped."
fi
if start_report=$(STAPLE_HEALTH_WAIT=$health_timeout node "$helper" start-check "$pc" "$instance/config.json" "$start_unit" "$new_dir" "$old_target" 2>&1); then
  echo "$start_report"
elif [[ $target == live ]]; then
  refuse "Live was not stopped, and nothing changed: it would not come back up.
$start_report
Put that right first. Then move this attempt's folder aside and run the same command again:
$(move_aside "$new_dir")"
else
  echo "Start-up check (on live this would refuse; the test copy goes on):"; echo "$start_report"
fi
exec 3>&-   # nothing started from here on may hold the terminal

[[ ! -L "$backup_dir" ]] || { echo 'Backups folder must not be a symlink.' >&2; exit 1; }
[[ ! -e "$backup_dir" || -d "$backup_dir" ]] || { echo 'Backups path exists and is not a directory.' >&2; exit 1; }
check_backup_space true || exit 1
mkdir -p -m 700 -- "$backup_dir"
chmod 700 -- "$backup_dir"
backup_file="$backup_dir/staple-pre-$sha-$(date -u +%Y%m%dT%H%M%SZ)-$$.tgz"
[[ ! -e "$backup_file" && ! -L "$backup_file" ]] || { echo 'Backup archive path already exists; refusing to overwrite it.' >&2; exit 1; }
backup_partial="$backup_file.partial"
[[ ! -e "$backup_partial" && ! -L "$backup_partial" ]] || { echo 'Partial backup path already exists; refusing to overwrite it.' >&2; exit 1; }
backup_sha_file="$backup_file.sha256"
[[ ! -e "$backup_sha_file" && ! -L "$backup_sha_file" ]] || { echo 'Backup checksum path already exists; refusing to overwrite it.' >&2; exit 1; }
[[ ! -e "$backup_sha_file.partial" && ! -L "$backup_sha_file.partial" ]] || { echo 'Partial backup checksum path already exists; refusing to overwrite it.' >&2; exit 1; }
umask 077
unset TAR_OPTIONS
backup_stopped=true
"$stop_script" 9>&-
[[ ! -e "$database_dir/postmaster.pid" ]] || { echo 'Embedded PostgreSQL still has postmaster.pid after stop; refusing to archive or switch.' >&2; exit 1; }
backup_stage_dir=$(mktemp -d "$backup_dir/.stage-$sha-XXXXXX")
chmod 700 -- "$backup_stage_dir"
ln -sT -- "$instance/.env" "$backup_stage_dir/.env"
ln -sT -- "$instance/config.json" "$backup_stage_dir/config.json"
archive_paths=(.env config.json)
if $include_secrets; then
  ln -sT -- "$instance/secrets" "$backup_stage_dir/secrets"
  archive_paths+=(secrets)
else
  echo 'WARNING: instance secrets/ is absent and is NOT included in this backup.'
fi
if [[ "$database_external" == true ]]; then
  ln -sT -- "$database_dir" "$backup_stage_dir/external-db"
  archive_paths+=(external-db)
else
  database_stage_path="$backup_stage_dir/$database_archive_path"
  mkdir -p -- "$(dirname -- "$database_stage_path")"
  ln -sT -- "$database_dir" "$database_stage_path"
  archive_paths+=("$database_archive_path")
fi
if $include_storage; then
  mkdir -p -- "$backup_stage_dir/data"
  ln -sT -- "$instance/data/storage" "$backup_stage_dir/data/storage"
  archive_paths+=(data/storage)
fi
tar --dereference -czf "$backup_partial" -C "$backup_stage_dir" "${archive_paths[@]}"
chmod 600 -- "$backup_partial"
gzip -t -- "$backup_partial"
tar --dereference -dzf "$backup_partial" -C "$backup_stage_dir" "${archive_paths[@]}"
archive_listing="$backup_partial.entries"
tar -tzf "$backup_partial" > "$archive_listing"
chmod 600 -- "$archive_listing"
required_archive_entries=(.env config.json)
if $include_secrets; then required_archive_entries+=(secrets/master.key); fi
if [[ "$database_external" == true ]]; then required_archive_entries+=(external-db/PG_VERSION)
else required_archive_entries+=("$database_archive_path/PG_VERSION"); fi
for entry in "${required_archive_entries[@]}"; do
  grep -Fxq -- "$entry" "$archive_listing" || { echo 'Backup archive is missing a required instance or database file.' >&2; exit 1; }
done
if $include_storage; then grep -Fxq 'data/storage/' "$archive_listing" || { echo 'Backup archive is missing configured local storage.' >&2; exit 1; }; fi
rm -- "$archive_listing"
archive_listing=
rm -rf -- "$backup_stage_dir"
backup_stage_dir=
mv -- "$backup_partial" "$backup_file"
backup_base=$(basename -- "$backup_file")
backup_sha_partial="$backup_sha_file.partial"
(CDPATH= cd -- "$backup_dir" && LC_ALL=C sha256sum -- "$backup_base") > "$backup_sha_partial"
chmod 600 -- "$backup_sha_partial"
sha_line=
IFS= read -r sha_line < "$backup_sha_partial" || true
[[ $(wc -l < "$backup_sha_partial") -eq 1 && "$sha_line" =~ ^[a-f0-9]{64}\ \  && "${sha_line#*  }" == "$backup_base" ]] || {
  echo 'Backup checksum output did not match expected sha256sum format.' >&2
  exit 1
}
(CDPATH= cd -- "$backup_dir" && LC_ALL=C sha256sum -c -- "$(basename -- "$backup_sha_partial")") >/dev/null
mv -- "$backup_sha_partial" "$backup_sha_file"
backup_sha_partial=
echo "Verified private pre-install backup: $backup_file"
prune_old_backups "$backup_dir" "$backup_file" "$backup_keep"

switch_started=true
backup_stopped=false
rm -- "$pc"
ln -s -- "$new_dir" "$pc"
if [[ -n $plugin_dir ]]; then plugin_sdk_link "$new_dir"; fi
start_server
wait_health "$version"
node "$helper" no-login
node "$helper" smoke "$STAPLE_TEST_LOGIN"
if $repro; then
  node "$repo_root/work/GH-7/accept.mjs" self
  node "$repo_root/work/GH-9/repro.mjs"
fi
switch_started=false
echo "PASS installed $version on :$port from $sha; old install retained at $old_target"
