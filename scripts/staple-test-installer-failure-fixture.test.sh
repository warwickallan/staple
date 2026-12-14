#!/usr/bin/env bash
set -Eeuo pipefail

scratch=$(mktemp -d "${TMPDIR:-/tmp}/staple-installer-fixture.XXXXXX")
case "$(realpath -- "$scratch")" in /tmp/staple-installer-fixture.*) ;; *) echo 'Unexpected fixture path.' >&2; exit 1 ;; esac
trap 'rm -rf -- "$scratch"' EXIT
home="$scratch/home"
repo="$home/repo"
instance="$home/.paperclip/instances/default"
old="$home/installs/old"
shim="$scratch/shim"
artifact="$scratch/artifact"
mkdir -p "$repo/scripts" "$instance/secrets" "$instance/db/base" "$old/node_modules/paperclipai" "$shim" "$artifact"
cp "$(dirname -- "$0")/staple-test-install.mjs" "$repo/scripts/"
sed "s|^home=/home/staple-test$|home=$home|" "$(dirname -- "$0")/staple-test-install.sh" > "$repo/scripts/staple-test-install.sh"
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
cat > "$shim/tar" <<'SH'
#!/usr/bin/env bash
args=("$@")
for ((index = 0; index < ${#args[@]}; index++)); do
  if [[ ${args[index]} == -czf ]]; then
    printf 'intentionally incomplete fixture archive\n' > "${args[index + 1]}"
    exit 42
  fi
done
exec /usr/bin/tar "$@"
SH
cat > "$home/stop-test.sh" <<'SH'
#!/usr/bin/env bash
printf 'stop\n' >> "$EVENTS"
SH
cat > "$home/start-test.sh" <<'SH'
#!/usr/bin/env bash
if [[ -e /proc/$$/fd/9 ]]; then printf 'lock-inherited\n' >> "$EVENTS"; exit 1; fi
printf 'start\n' >> "$EVENTS"
SH
chmod 700 "$shim"/* "$home"/stop-test.sh "$home"/start-test.sh

sha=0123456789abcdef0123456789abcdef01234567
set +e
env -u DATABASE_URL -u PAPERCLIP_CONFIG -u PAPERCLIP_HOME -u PAPERCLIP_INSTANCE_ID \
  HOME="$home" PATH="$shim:$PATH" EXPECTED_DB="$instance/db" EVENTS="$scratch/events" \
  STAPLE_TEST_LOGIN="$home/login" bash "$repo/scripts/staple-test-install.sh" \
  --artifact-dir "$artifact" "$sha" > "$scratch/stdout" 2> "$scratch/stderr"
status=$?
set -e
[[ $status != 0 ]]
[[ $(readlink -f -- "$home/pc") == "$old" ]]
[[ $(grep -c '^stop$' "$scratch/events") == 1 ]]
[[ $(grep -c '^start$' "$scratch/events") == 1 ]]
! grep -q '^lock-inherited$' "$scratch/events"
[[ -d "$home/installs/new-fixture" ]]
[[ $(stat -c '%a' "$home/backups") == 700 ]]
partial=$(find "$home/backups" -maxdepth 1 -type f -name '*.partial' -print -quit)
[[ -n "$partial" && $(stat -c '%a' "$partial") == 600 ]]
! find "$home/backups" -maxdepth 1 -type f -name '*.tgz' -print -quit | grep -q .
echo 'PASS injected archive failure restarts the old install without changing pc; lock is not inherited'
