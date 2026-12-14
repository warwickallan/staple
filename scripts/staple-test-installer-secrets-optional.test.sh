#!/usr/bin/env bash
# GH-36 review (PR 100): a missing instance secrets/ warns and the backup continues;
# a secrets/ that exists must still be backed up and verified, and refuses if it is not.
set -Eeuo pipefail

scratch=$(mktemp -d "${TMPDIR:-/tmp}/staple-installer-secrets.XXXXXX")
case "$(realpath -- "$scratch")" in /tmp/staple-installer-secrets.*) ;; *) echo 'Unexpected fixture path.' >&2; exit 1 ;; esac
trap 'rm -rf -- "$scratch"' EXIT
here=$(cd -- "$(dirname -- "$0")" && pwd -P)
sha=0123456789abcdef0123456789abcdef01234567

# new_home NAME: build a fixture home; the name is also the fixture directory.
# Sets: home repo instance old shim artifact
new_home() {
  local base="$scratch/$1"
  home="$base/home"; repo="$home/repo"; instance="$home/.paperclip/instances/default"
  old="$home/installs/old"; shim="$base/shim"; artifact="$base/artifact"
  mkdir -p "$repo/scripts" "$instance/db/base" "$old/node_modules/paperclipai" "$shim" "$artifact"
  cp "$here/staple-test-install.mjs" "$repo/scripts/"
  sed "s|^home=/home/staple-test$|home=$home|" "$here/staple-test-install.sh" > "$repo/scripts/staple-test-install.sh"
  chmod 700 "$repo/scripts/staple-test-install.sh"
  printf 'PAPERCLIP_INSTANCE_ID=default\n' > "$instance/.env"
  printf '{"database":{}}\n' > "$instance/config.json"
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
  # TAR_MODE: real | corrupt (archive is damaged after creation) | verify-fail (compare step fails)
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
esac
exec /usr/bin/tar "$@"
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

# run_install NAME TAR_MODE: sets status; stdout/stderr land in $base/stdout, $base/stderr
run_install() {
  local base="$scratch/$1"
  set +e
  env -u DATABASE_URL -u PAPERCLIP_CONFIG -u PAPERCLIP_HOME -u PAPERCLIP_INSTANCE_ID \
    HOME="$home" PATH="$shim:$PATH" TAR_MODE="$2" EXPECTED_DB="$instance/db" EVENTS="$base/events" \
    STAPLE_TEST_LOGIN="$home/login" bash "$repo/scripts/staple-test-install.sh" \
    --artifact-dir "$artifact" "$sha" > "$base/stdout" 2> "$base/stderr"
  status=$?
  set -e
}

tgz_count() { find "$home/backups" -maxdepth 1 -type f -name '*.tgz' 2>/dev/null | wc -l; }

# (1) no secrets/ at all: warn, back up the rest, and the install proceeds.
new_home absent
run_install absent real
[[ $status == 0 ]] || { echo "FAIL absent: expected exit 0, got $status"; cat "$scratch/absent/stderr"; exit 1; }
grep -Fq 'WARNING: instance secrets/ is absent and is NOT included in this backup; continuing.' "$scratch/absent/stderr" || { echo 'FAIL absent: warning not on stderr'; exit 1; }
[[ $(tgz_count) == 1 ]] || { echo 'FAIL absent: expected one verified .tgz'; exit 1; }
listing=$(/usr/bin/tar -tzf "$(find "$home/backups" -maxdepth 1 -name '*.tgz' -print -quit)")
grep -Fxq .env <<< "$listing" && grep -Fxq config.json <<< "$listing" && grep -Fxq db/PG_VERSION <<< "$listing" || { echo 'FAIL absent: archive misses env/config/db'; exit 1; }
! grep -q '^secrets' <<< "$listing" || { echo 'FAIL absent: archive unexpectedly has secrets'; exit 1; }
[[ $(readlink -f -- "$home/pc") == "$home/installs/new-fixture" ]] || { echo 'FAIL absent: pc was not switched'; exit 1; }
echo 'PASS (1) missing secrets/ warns, backup completes, install proceeds'

# (2) secrets/ present: backed up and verified as before.
new_home present
mkdir -p "$instance/secrets"; printf 'fixture-key-only\n' > "$instance/secrets/master.key"
run_install present real
[[ $status == 0 ]] || { echo "FAIL present: expected exit 0, got $status"; cat "$scratch/present/stderr"; exit 1; }
! grep -q 'secrets/ is absent' "$scratch/present/stderr" || { echo 'FAIL present: spurious absent warning'; exit 1; }
[[ $(tgz_count) == 1 ]] || { echo 'FAIL present: expected one verified .tgz'; exit 1; }
/usr/bin/tar -tzf "$(find "$home/backups" -maxdepth 1 -name '*.tgz' -print -quit)" | grep -Fxq secrets/master.key || { echo 'FAIL present: archive misses secrets/master.key'; exit 1; }
[[ $(readlink -f -- "$home/pc") == "$home/installs/new-fixture" ]] || { echo 'FAIL present: pc was not switched'; exit 1; }
echo 'PASS (2) present secrets/ is backed up and verified'

# (3) secrets/ present but the archive is corrupt, verification fails, or the key is missing: refuse.
for mode in corrupt verify-fail no-key; do
  new_home "refuse-$mode"
  mkdir -p "$instance/secrets"
  [[ $mode == no-key ]] || printf 'fixture-key-only\n' > "$instance/secrets/master.key"
  run_install "refuse-$mode" "$([[ $mode == no-key ]] && echo real || echo "$mode")"
  [[ $status != 0 ]] || { echo "FAIL $mode: expected refusal, got exit 0"; exit 1; }
  [[ $(readlink -f -- "$home/pc") == "$old" ]] || { echo "FAIL $mode: pc changed"; exit 1; }
  [[ $(tgz_count) == 0 ]] || { echo "FAIL $mode: a .tgz was published"; exit 1; }
  echo "PASS (3) secrets/ present, $mode: refused"
done
echo 'PASS all'
