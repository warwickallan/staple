#!/usr/bin/env bash
# GH-36 (Kimbal, PR 159, MATERIAL): when the new release fails its checks after the switch, the old binary must not
# start on a database the new release already migrated. Same harness as staple-test-installer-failure-fixture.test.sh:
# the new release "migrates" the database when it starts, then fails health; the installer must restore the
# pre-install database from its verified archive, keep the migrated one aside, and start the old install on it.
set -Eeuo pipefail

scratch=$(mktemp -d "${TMPDIR:-/tmp}/staple-installer-restore-db.XXXXXX")
case "$(realpath -- "$scratch")" in /tmp/staple-installer-restore-db.*) ;; *) echo 'Unexpected fixture path.' >&2; exit 1 ;; esac
trap 'rm -rf -- "$scratch"' EXIT
home="$scratch/home"
repo="$home/repo"
instance="$home/.paperclip/instances/default"
old="$home/installs/old"
shim="$scratch/shim"
artifact="$scratch/artifact"
mkdir -p "$repo/scripts" "$instance/secrets" "$instance/db/base" "$instance/data/storage" "$old/node_modules/paperclipai" "$shim" "$artifact"
cp "$(dirname -- "$0")/staple-test-install.mjs" "$repo/scripts/"
sed "s|^home=/home/staple-test$|home=$home|" "$(dirname -- "$0")/staple-test-install.sh" > "$repo/scripts/staple-test-install.sh"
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
mkdir -p "$home/plugin/package"; printf '{"name":"p"}\n' > "$home/plugin/package/package.json"   # old install has no SDK

cat > "$shim/id" <<'SH'
#!/usr/bin/env bash
if [[ ${1:-} == -un ]]; then printf 'staple-test\n'; else exec /usr/bin/id "$@"; fi
SH
cat > "$shim/npm" <<'SH'
#!/usr/bin/env bash
[[ ${1:-} == install && ${2:-} == --prefix ]] || exit 2
mkdir -p "$3/node_modules/paperclipai" "$3/node_modules/@paperclipai/plugin-sdk"
printf '{"name":"@paperclipai/plugin-sdk","version":"old-fixture"}\n' > "$3/node_modules/@paperclipai/plugin-sdk/package.json"
printf '{"version":"new-fixture"}\n' > "$3/node_modules/paperclipai/package.json"
SH
cat > "$shim/node" <<'SH'
#!/usr/bin/env bash
case "$1" in
  */staple-test-install.mjs)
    case "$2" in
      login-check|check-instance-env|install-check|no-login|smoke) exit 0 ;;
      health-version) [[ $3 == old-fixture ]] ;;          # the new release never becomes healthy
      backup-paths) printf '%s\ndb\nfalse\n' "$EXPECTED_DB" ;;
      copy-artifact) printf '{"version":"new-fixture","packages":[{"file":"paperclipai-fixture.tgz"}]}\n' ;;
      *) exit 2 ;;
    esac ;;
  -e)
    case "$2" in
      *'for(const p'*) printf '%s/paperclipai-fixture.tgz\n' "$3" ;;
      *'readFileSync'*'.name)'*) printf '@paperclipai/plugin-sdk\n' ;;   # the SDK's name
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
SH
cat > "$home/start-test.sh" <<'SH'
#!/usr/bin/env bash
target=$(readlink -f "$HOME/pc")
printf 'start %s\n' "$(basename "$target")" >> "$EVENTS"
# The new release migrates the database on start.
if [[ $(basename "$target") == new-fixture ]]; then printf 'migrated by new-fixture\n' > "$EXPECTED_DB/base/page"; printf 'MIGRATED\n' > "$EXPECTED_DB/MIGRATION_MARK"; fi
SH
chmod 700 "$shim"/* "$home"/stop-test.sh "$home"/start-test.sh

sha=0123456789abcdef0123456789abcdef01234567
set +e
env -u DATABASE_URL -u PAPERCLIP_CONFIG -u PAPERCLIP_HOME -u PAPERCLIP_INSTANCE_ID -u STAPLE_BOARD_AUTH \
  HOME="$home" PATH="$shim:$PATH" EXPECTED_DB="$instance/db" EVENTS="$scratch/events" \
  STAPLE_TEST_LOGIN="$home/login" bash "$repo/scripts/staple-test-install.sh" \
  --health-timeout-seconds 1 --plugin-dir "$home/plugin/package" --artifact-dir "$artifact" "$sha" > "$scratch/stdout" 2> "$scratch/stderr"
status=$?
set -e
log=$(ls "$home"/installs/install-*.log)
fails=0
check() { if eval "$2"; then echo "PASS $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }
check 'the failed install exits non-zero' '[[ $status != 0 ]]'
check 'pc is back on the old install' '[[ $(readlink -f -- "$home/pc") == "$old" ]]'
check 'the old install started on the PRE-install database (migration undone)' '[[ "$(cat "$instance/db/base/page")" == "pre-install page" && ! -e "$instance/db/MIGRATION_MARK" && "$(cat "$instance/db/PG_VERSION")" == 18 ]]'
check 'the migrated database is kept aside, not deleted' 'm=$(ls -d "$instance"/db.failed-install-* 2>/dev/null | head -n 1); [[ -n $m && -e "$m/MIGRATION_MARK" ]]'
check 'order: stop, start new, stop, start old' '[[ "$(tr "\n" " " < "$scratch/events")" == "stop start new-fixture stop start old "* ]]'
check 'the log says the database was restored and the rollback is healthy' 'grep -q "Pre-install database restored from" "$log" && grep -q "Rollback healthy: $old" "$log"'
check 'the plugin was linked to the new SDK before the switch' 'grep -q "Plugin SDK linked: $home/plugin/package/node_modules/@paperclipai/plugin-sdk -> $home/installs/new-fixture/" "$log"'
check 'old has no SDK: the plugin link is removed, never left on the new SDK (Gravity)' '[[ ! -e "$home/plugin/package/node_modules/@paperclipai/plugin-sdk" && ! -L "$home/plugin/package/node_modules/@paperclipai/plugin-sdk" ]] && grep -q "removed the plugin" "$log"'
check 'secrets, config and storage are untouched' '[[ "$(cat "$instance/secrets/master.key")" == fixture-key-only && "$(cat "$instance/data/storage/f")" == stored ]]'
((fails == 0)) && echo 'PASS all' || { echo "FAIL $fails case(s)"; sed -n '1,200p' "$log" | tail -n 25; exit 1; }
