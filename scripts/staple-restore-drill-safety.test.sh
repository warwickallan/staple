#!/usr/bin/env bash
# GH-23 / PR 127 (Gravity review): safety refusals for scripts/staple-restore-drill.sh.
# /tmp fixtures only; never a real instance, user, :3200, :3100 or Postgres. Needs flock and /proc.
# Fixture helpers are lifted from staple-restore-drill.test.sh (read-only, tracked) so they cannot drift.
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
# The attached form "-D<dir>": same fake, different argument shape.
write_fake_attached() { write_fake "$1"; sed -i "s|'--', '-D', db\]|'--', '-D' + db]|" "$1"; grep -q "'-D' + db" "$1" || fail 'could not build the -D<dir> fake'; }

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

refused() { # NAME PATTERN: refused before start, no scratch, no leak
  expect_fail "$1" "$2"; never_started || fail "$1: server was started"
  ! grep -rF -- "$planted" "$base/out" "$base/err" || fail "$1: planted value was printed"
}

# S1 .env override keys
for key in DATABASE_URL PAPERCLIP_CONFIG PAPERCLIP_HOME PAPERCLIP_INSTANCE_ID PAPERCLIP_SECRETS_MASTER_KEY_FILE; do
  new_home "env-$key"; (umask 077; printf 'PAPERCLIP_AGENT_JWT_SECRET=ok\n%s=%s\n' "$key" "$planted" > "$instance/.env")
  make_archive staple-pre-x.tgz
  run_drill x --
  refused "env $key" 'FAIL config'; out_has "$key" || fail "env $key: key not named"
  ok "S1 .env sets $key: refused, value not printed"
done
# S2 .env value that references live
new_home env-live; (umask 077; printf 'PAPERCLIP_AGENT_JWT_SECRET=ok\nSOME_DIR="%s/data"\n' "$instance" > "$instance/.env"); make_archive staple-pre-x.tgz
run_drill x --; refused 'env live path' 'FAIL config'
new_home env-live2; (umask 077; printf 'PAPERCLIP_AGENT_JWT_SECRET=ok\nSOME_DIR=%s/.paperclip/elsewhere\n' "$home" > "$instance/.env"); make_archive staple-pre-x.tgz
run_drill x --; refused 'env live .paperclip' 'FAIL config'
ok 'S2 .env value referencing live instance or live .paperclip: refused'
# S3 external database in config
new_home cfg-mode; write_config; sed -i 's|"mode":"embedded-postgres"|"mode":"postgres"|' "$instance/config.json"; make_archive staple-pre-x.tgz
run_drill x --; refused 'config mode postgres' 'FAIL config'
new_home cfg-conn; write_config; sed -i "s|\"mode\":\"embedded-postgres\",|\"mode\":\"embedded-postgres\",\"connectionString\":\"postgres://u:$planted@live/db\",|" "$instance/config.json"
grep -q connectionString "$instance/config.json" || fail 'cfg-conn fixture not built'; make_archive staple-pre-x.tgz
run_drill x --; refused 'config connectionString' 'FAIL config'
ok 'S3 non-embedded mode or connectionString: refused, value not printed'
# S4 links in the archive
new_home link-sym; ln -s /etc/hostname "$instance/db/link"; make_archive staple-pre-x.tgz
run_drill x --; refused 'symlink entry' 'FAIL archive'; ! out_has 'extracted' || fail 'symlink entry: extraction happened'
new_home link-hard; ln "$instance/db/base/f" "$instance/db/hard"; make_archive staple-pre-x.tgz
run_drill x --; refused 'hardlink entry' 'FAIL archive'; ! out_has 'extracted' || fail 'hardlink entry: extraction happened'
ok 'S4 symlink and hardlink entries: refused before extraction'
# S5 flock is taken before archive discovery
new_home lock-first
( exec 8>"$home/.staple-test-install.lock"; flock -n 8 && sleep 10 ) & locker=$!; sleep 1
run_drill x --; kill "$locker" 2>/dev/null || true
[[ $status != 0 ]] && out_has 'install in progress' || fail 'lock-first: expected the lock refusal even with no archive'
ok 'S5 installer lock checked before archive discovery'
# S6 "-D<dir>" postmaster command line is recognised and the scratch Postgres stopped
new_home attached; add_dotenv; write_fake_attached "$home/pc/node_modules/paperclipai/dist/index.js"; make_archive staple-pre-x.tgz
run_drill x --
[[ $status == 0 ]] || fail "attached -D: expected PASS, got $status ($(tr '\n' '|' < "$base/out" | head -c 700))"
out_has 'scratch Postgres stopped' || fail 'attached -D: Postgres not stopped'
grep -q '^pg ' "$rec" && rec_pids_dead && no_fixture_proc && no_scratch_left || fail 'attached -D: leftover process or dir'
ok 'S6 -D<dir> form handled: Postgres stopped, ports closed'
echo 'PASS all'
