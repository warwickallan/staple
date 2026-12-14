#!/usr/bin/env bash
# GH-23 / PR 127 (Carbon recheck 2): the drill validates the scratch .env with the release's dotenv and pins
# every sensitive env key before the server starts (Paperclip loads .env with override:false, so a key that is
# already in the process env wins). /tmp fixtures only; never a real instance, user, :3200, :3100 or Postgres.
# Fixture helpers are lifted from staple-restore-drill.test.sh (read-only, tracked) so they cannot drift.
# The fixture release gets a stand-in dotenv (dotenv 17's LINE regex) under pc/node_modules.
set -Eeuo pipefail

[[ -d /proc/self ]] && command -v flock >/dev/null || { echo 'Run in WSL/Linux (needs /proc and flock).' >&2; exit 2; }
scratch=$(mktemp -d "${TMPDIR:-/tmp}/staple-restore-drill.XXXXXX")
case "$(realpath -- "$scratch")" in /tmp/staple-restore-drill.*) ;; *) echo 'Unexpected fixture path.' >&2; exit 1 ;; esac
here=$(cd -- "$(dirname -- "$0")" && pwd -P)
planted='PLANTED-DBURL-7c1e44'
live_pids=()
cleanup() {
  set +e
  for p in "${live_pids[@]}"; do kill "$p" 2>/dev/null; done
  pkill -f -- "$scratch" 2>/dev/null
  case "$scratch" in /tmp/staple-restore-drill.*) rm -rf -- "$scratch" ;; esac
}
trap cleanup EXIT
fail() { echo "FAIL $*"; exit 1; }
ok() { echo "PASS $*"; }

lift() { awk -v n="$1" 'index($0, n"() {") == 1 { if ($0 !~ /\{( *#.*)?$/) { print; exit } on = 1 } on { print } on && $0 == "}" { exit }' "$here/staple-restore-drill.test.sh"; }
for fn in write_fake new_home write_config make_archive run_drill no_scratch_left no_fixture_proc rec_pids_dead out_has expect_fail never_started; do
  src=$(lift "$fn"); [[ -n $src ]] || fail "could not lift $fn from the base test"
  eval "$src"
done

# ---- static: every pinned key is exported before the start command
script="$here/staple-restore-drill.sh"
pinned=(DATABASE_URL DATABASE_MIGRATION_URL PAPERCLIP_HOME PAPERCLIP_CONFIG PAPERCLIP_INSTANCE_ID
  PAPERCLIP_STORAGE_LOCAL_DIR PAPERCLIP_STORAGE_PROVIDER PAPERCLIP_DB_BACKUP_DIR PAPERCLIP_DB_BACKUP_ALERT_FILE
  PAPERCLIP_SECRETS_MASTER_KEY_FILE PAPERCLIP_SECRETS_MASTER_KEY PAPERCLIP_SECRETS_PROVIDER
  PAPERCLIP_RUNNER_STATE_DIR PAPERCLIP_CONTEXT PAPERCLIP_PG_DUMP_PATH PAPERCLIP_PSQL_PATH PAPERCLIP_WORKTREES_DIR)
start_line=$(grep -n 'node "\$server_js" run' "$script" | head -n 1 | cut -d: -f1)
[[ -n $start_line ]] || fail 'static: start command not found'
for key in "${pinned[@]}"; do
  line=$(grep -nE "^[[:space:]]*export ${key}=" "$script" | head -n 1 | cut -d: -f1)
  [[ -n $line ]] || fail "static: $key is not exported by the drill"
  ((line < start_line)) || fail "static: $key is exported after the start command"
  ! grep -nE "env .*-u ${key}( |\\\\|$)" "$script" >/dev/null || fail "static: $key is unset (-u) instead of pinned"
done
grep -Fq -- '--release-dir' "$script" || fail 'static: the drill does not pass --release-dir to the helper'
ok "static: ${#pinned[@]} keys exported before the start command, none merely unset, --release-dir passed"

# Stand-in dotenv for the fixture release: dotenv 17's LINE regex and quote handling.
add_dotenv() {
  mkdir -p "$home/pc/node_modules/dotenv"
  printf '{"name":"paperclipai","version":"0.0.0"}\n' > "$home/pc/node_modules/paperclipai/package.json"
  printf '{"name":"dotenv","version":"17.4.2","main":"index.js"}\n' > "$home/pc/node_modules/dotenv/package.json"
  cat > "$home/pc/node_modules/dotenv/index.js" <<'JS'
const LINE = /(?:^|^)\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?(?:$|$)/mg;
exports.parse = src => {
  const obj = {}; const lines = src.toString().replace(/\r\n?/mg, '\n'); LINE.lastIndex = 0; let m;
  while ((m = LINE.exec(lines)) != null) {
    let v = (m[2] || '').trim(); const q = v[0]; v = v.replace(/^(['"`])([\s\S]*)\1$/mg, '$2');
    if (q === '"') v = v.replace(/\\n/g, '\n').replace(/\\r/g, '\r'); obj[m[1]] = v;
  }
  return obj;
};
JS
}

# Wrap the fake server: before it runs, emulate Paperclip's dotenv load (override:false) with the release's
# dotenv, then check each pinned key holds its scratch value. Records key names and ok/BAD only, never values.
wrap_server() {
  local js="$home/pc/node_modules/paperclipai/dist/index.js"
  mv "$js" "$home/pc/node_modules/paperclipai/dist/real.js"
  cat > "$js" <<'JS'
'use strict';
const fs = require('fs'), path = require('path');
if (process.argv[2] === 'run') {
  const E = process.env, cfg = E.PAPERCLIP_CONFIG, s = path.dirname(cfg), out = E.PIN_REC;
  const dotenv = require(path.join(__dirname, '../../dotenv'));
  const parsed = dotenv.parse(fs.readFileSync(path.join(s, '.env')));
  const env = { ...E };
  for (const [k, v] of Object.entries(parsed)) if (!(k in env)) env[k] = v;       // override:false
  const want = {
    DATABASE_URL: '', DATABASE_MIGRATION_URL: '', PAPERCLIP_HOME: s + '/h/.paperclip', PAPERCLIP_CONFIG: s + '/config.json',
    PAPERCLIP_INSTANCE_ID: 'default', PAPERCLIP_STORAGE_LOCAL_DIR: s + '/data/storage', PAPERCLIP_STORAGE_PROVIDER: 'local_disk',
    PAPERCLIP_DB_BACKUP_DIR: s + '/data/backups', PAPERCLIP_DB_BACKUP_ALERT_FILE: s + '/data/health/db-backup-to-s3.failure',
    PAPERCLIP_SECRETS_MASTER_KEY_FILE: s + '/secrets/master.key', PAPERCLIP_SECRETS_MASTER_KEY: '', PAPERCLIP_SECRETS_PROVIDER: 'local_encrypted',
    PAPERCLIP_RUNNER_STATE_DIR: s + '/h/.paperclip/instances/default/runtime/paperclip-runner', PAPERCLIP_CONTEXT: s + '/h/.paperclip/context.json',
    PAPERCLIP_PG_DUMP_PATH: '', PAPERCLIP_PSQL_PATH: '', PAPERCLIP_WORKTREES_DIR: '',
  };
  for (const [k, v] of Object.entries(want)) fs.appendFileSync(out, `${k} ${env[k] === v ? 'ok' : 'BAD'}\n`);
  for (const k of Object.keys(parsed)) fs.appendFileSync(out, `envfile ${k} ${k in E ? 'pinned' : 'LOADED'}\n`);
}
require('./real.js');
JS
}

# A scratch-internal override of every pinned key: passes the checker, would win if not pinned.
overriding_env() {
  (umask 077; cat > "$instance/.env" <<'ENV'
PAPERCLIP_AGENT_JWT_SECRET=ok
PAPERCLIP_STORAGE_LOCAL_DIR=data/other-storage
PAPERCLIP_DB_BACKUP_DIR=data/other-backups
PAPERCLIP_DB_BACKUP_ALERT_FILE=data/other-alert
PAPERCLIP_RUNNER_STATE_DIR=data/other-runner
PAPERCLIP_CONTEXT=data/other-context.json
PAPERCLIP_PG_DUMP_PATH=data/other-pg_dump
PAPERCLIP_PSQL_PATH=data/other-psql
PAPERCLIP_WORKTREES_DIR=data/other-wt
PAPERCLIP_STORAGE_PROVIDER=s3
PAPERCLIP_SECRETS_PROVIDER=aws_secrets_manager
PAPERCLIP_SECRETS_MASTER_KEY=AAAA
DATABASE_MIGRATION_URL=nohost
ENV
  )
}

# P1 happy path: every pinned key reaches the server with its scratch value although the .env overrides them
new_home p1; add_dotenv; wrap_server; overriding_env; make_archive staple-pre-x.tgz
run_drill x PIN_REC="$base/pin.rec" --
[[ $status == 0 ]] || fail "P1: expected exit 0, got $status ($(tr '\n' '|' < "$base/out" | head -c 800) $(head -c 300 "$base/err"))"
[[ -s "$base/pin.rec" ]] || fail 'P1: the shim recorded nothing (server not started?)'
! grep -q ' BAD$' "$base/pin.rec" || fail "P1: keys not pinned: $(grep ' BAD$' "$base/pin.rec" | cut -d' ' -f1 | tr '\n' ' ')"
for key in "${pinned[@]}"; do grep -qx "$key ok" "$base/pin.rec" || fail "P1: $key not checked or not ok"; done
leaked=$(grep ' LOADED$' "$base/pin.rec" | cut -d' ' -f2 | grep -vx PAPERCLIP_AGENT_JWT_SECRET || true)
[[ -z $leaked ]] || fail "P1: an .env key leaked past the pin: $leaked"
grep -q '^envfile PAPERCLIP_AGENT_JWT_SECRET LOADED$' "$base/pin.rec" || fail 'P1: the JWT secret must still come from the .env (the drill exists to find that gap)'
ok 'P1 every pinned key holds its scratch value; the .env cannot override it; the JWT secret still comes from the .env'

# P2 bypass 1 and 2 through the whole script: refused before start, value not printed
new_home p2a; add_dotenv; (umask 077; printf 'PAPERCLIP_AGENT_JWT_SECRET=ok\nPAPERCLIP_STORAGE_LOCAL_DIR= "../.paperclip/instances/default/data/storage"\n' > "$instance/.env"); make_archive staple-pre-x.tgz
run_drill x --; expect_fail 'P2 space before quote' 'FAIL config'; never_started || fail 'P2a: server started'
new_home p2b; add_dotenv; (umask 077; printf 'PAPERCLIP_AGENT_JWT_SECRET=ok\n# benign\xe2\x80\xa8DATABASE_URL=postgres://%s\n' "$planted" > "$instance/.env"); make_archive staple-pre-x.tgz
run_drill x --; expect_fail 'P2 U+2028' 'FAIL config'; never_started || fail 'P2b: server started'
! grep -rF -- "$planted" "$base/out" "$base/err" || fail 'P2b: planted value printed'
ok 'P2 space-before-quote and U+2028 bypasses are refused before the server starts; value not printed'

# P3 fail closed: no dotenv in the release
new_home p3; make_archive staple-pre-x.tgz
run_drill x --; expect_fail 'P3 no dotenv' "cannot load the release's dotenv"; never_started || fail 'P3: server started'
ok "P3 release without dotenv: refused (fail closed), server never started"
echo 'PASS all'
