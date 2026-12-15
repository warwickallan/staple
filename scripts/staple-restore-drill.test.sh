#!/usr/bin/env bash
# GH-23: fixture tests for scripts/staple-restore-drill.sh. Runs only in a mktemp dir under /tmp,
# with a synthetic home, a fake archive and a fake Paperclip server. Never touches a real
# instance, the real staple-test user, :3200, :3100 or a real Postgres. Needs flock and /proc (WSL/Linux).
set -Eeuo pipefail

[[ -d /proc/self ]] && command -v flock >/dev/null || { echo 'Run in WSL/Linux (needs /proc and flock).' >&2; exit 2; }
scratch=$(mktemp -d "${TMPDIR:-/tmp}/staple-restore-drill.XXXXXX")
case "$(realpath -- "$scratch")" in /tmp/staple-restore-drill.*) ;; *) echo 'Unexpected fixture path.' >&2; exit 1 ;; esac
here=$(cd -- "$(dirname -- "$0")" && pwd -P)
sha=0123456789abcdef0123456789abcdef01234567
planted='PLANTED-SECRET-9f3a1c'
live_pids=()
cleanup() {
  set +e
  for p in "${live_pids[@]}"; do kill "$p" 2>/dev/null; done
  # kill only fixture processes (their command line names this fixture dir)
  pkill -f -- "$scratch" 2>/dev/null
  case "$scratch" in /tmp/staple-restore-drill.*) rm -rf -- "$scratch" ;; esac
}
trap cleanup EXIT

fail() { echo "FAIL $*"; exit 1; }
ok() { echo "PASS $*"; }

write_fake() {
cat > "$1" <<'JS'
'use strict';
const fs = require('fs'), http = require('http'), path = require('path'), cp = require('child_process');
const E = process.env, role = process.argv[2];
const rec = l => E.FAKE_REC && fs.appendFileSync(E.FAKE_REC, l + '\n');
const bad = m => { console.error('FAKE: ' + m); process.exit(3); };
const N = Number(E.FAKE_COMPANIES || 2), M = Number(E.FAKE_ISSUES || 5);
const companies = [...Array(N)].map((_, i) => ({ id: 'co-' + i, name: 'Co ' + i }));
const issuesOf = id => [...Array(M)].map((_, i) => ({ id: id + '-i' + i, identifier: 'STA-' + i, title: 'Card ' + i, status: 'todo', description: 'x' }));
let port, cfg, base;
if (role === 'run') {
  const cfgPath = E.PAPERCLIP_CONFIG; if (!cfgPath) bad('no PAPERCLIP_CONFIG');
  if (!process.argv.includes('--no-repair')) bad('start without --no-repair');
  // The real `paperclipai run` exits at once on an option it doesn't know, so the fake does too.
  const known = ['--config', '--no-repair'];
  const unknown = process.argv.slice(3).find((a) => a.startsWith('-') && !known.includes(a));
  if (unknown) bad(`unknown option '${unknown}'`);
  const text = fs.readFileSync(cfgPath, 'utf8'); cfg = JSON.parse(text);
  if (E.FAKE_LIVE_DIR && text.includes(E.FAKE_LIVE_DIR)) bad('live path in scratch config');
  if (E.DATABASE_URL || E.PAPERCLIP_AGENT_JWT_SECRET) bad('inherited secret env');
  port = Number(E.PORT); if (port !== cfg.server.port) bad('PORT differs from config');
  if (E.HOST !== '127.0.0.1') bad('HOST not loopback');
  const dir = path.dirname(cfgPath);
  if (!path.basename(dir).startsWith('restore-drill-')) bad('config not in a scratch dir');
  for (const k of ['HOME', 'PAPERCLIP_HOME']) if (!(E[k] || '').includes('/restore-drill-')) bad(k + ' not in scratch');
  rec('start ' + process.pid + ' port=' + port);
  if (!fs.existsSync(path.join(dir, '.env'))) { console.log('PAPERCLIP_AGENT_JWT_SECRET missing from environment and ' + path.join(dir, '.env')); process.exit(1); }
  if (E.FAKE_LEAK) console.log('leak ' + fs.readFileSync(path.join(dir, '.env'), 'utf8'));
  if (E.FAKE_DOCTOR_ERROR) { console.log('Doctor found blocking issues. Not starting server.'); process.exit(1); }
  const db = cfg.database.embeddedPostgresDataDir;
  fs.mkdirSync(db, { recursive: true });
  if (E.FAKE_DECOY_PID) {
    fs.writeFileSync(path.join(db, 'postmaster.pid'), E.FAKE_DECOY_PID + '\n' + db + '\n');
  } else {
    const kid = cp.spawn(process.execPath, ['-e', "require('net').createServer().listen(" + cfg.database.embeddedPostgresPort + ",'127.0.0.1')", '--', '-D', db], { detached: true, stdio: 'ignore' });
    kid.unref(); rec('pg ' + kid.pid);
    fs.writeFileSync(path.join(db, 'postmaster.pid'), kid.pid + '\n' + db + '\n');
    process.on('SIGTERM', () => { if (E.FAKE_KILL_PG) try { process.kill(kid.pid); } catch {} process.exit(0); });
  }
  process.on('SIGTERM', () => process.exit(0));
  if (E.FAKE_NEVER_HEALTHY) { setInterval(() => {}, 1e6); return; }
} else if (role !== 'live') bad('usage');
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const json = (code, body, h = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(body)); };
  const authed = (req.headers.cookie || '').includes('sid=ok');
  if (url.pathname === '/api/health') return json(200, { status: 'ok' });
  if (url.pathname === '/api/auth/sign-in/email' && req.method === 'POST') {
    let b = ''; req.on('data', c => b += c); req.on('end', () => {
      const body = JSON.parse(b || '{}');
      if (body.password !== 'fixture-only-password') return json(401, { error: 'no' });
      json(200, { ok: true }, { 'set-cookie': 'sid=ok; Path=/; HttpOnly' });
    });
    return;
  }
  if (req.method !== 'GET') return json(405, {});
  if (!authed && !(role === 'run' && E.FAKE_ACCEPT_UNAUTH)) return json(403, { error: 'forbidden' });
  if (url.pathname === '/api/companies') return json(200, companies);
  const m = url.pathname.match(/^\/api\/companies\/([^/]+)\/issues$/);
  if (m) { const o = Number(url.searchParams.get('offset') || 0), l = Number(url.searchParams.get('limit') || 500); return json(200, issuesOf(m[1]).slice(o, o + l)); }
  json(404, {});
});
if (role === 'live') server.listen(0, '127.0.0.1', () => fs.writeFileSync(E.FAKE_PORT_FILE, String(server.address().port)));
else server.listen(port, '127.0.0.1');
JS
}

# new_home NAME: synthetic home with live fake server, instance, archive-able contents.
# Sets: base home instance repo shim rec live_port
new_home() {
  base="$scratch/$1"; home="$base/home"; instance="$home/.paperclip/instances/default"
  repo="$home/repo"; shim="$base/shim"; rec="$base/rec"
  mkdir -p "$repo/scripts" "$instance/db/base" "$instance/secrets" "$home/pc/node_modules/paperclipai/dist" "$shim" "$home/backups"
  chmod 700 "$home/backups"
  cp "$here/staple-restore-drill.mjs" "$repo/scripts/" 2>/dev/null || true
  if [[ -f "$here/staple-restore-drill.sh" ]]; then
    sed "s|^home=/home/staple-test$|home=$home|" "$here/staple-restore-drill.sh" > "$repo/scripts/staple-restore-drill.sh"
    grep -Fxq "home=$home" "$repo/scripts/staple-restore-drill.sh" || fail "$1: home= line was not replaced"
  else
    printf '#!/usr/bin/env bash\necho "drill script missing" >&2\nexit 99\n' > "$repo/scripts/staple-restore-drill.sh"
  fi
  chmod 700 "$repo/scripts/staple-restore-drill.sh"
  write_fake "$home/pc/node_modules/paperclipai/dist/index.js"
  (umask 077; printf 'PAPERCLIP_AGENT_JWT_SECRET=%s\n' "$planted" > "$instance/.env")
  printf 'fixture-key\n' > "$instance/secrets/master.key"; chmod 600 "$instance/secrets/master.key"
  printf '18\n' > "$instance/db/PG_VERSION"; printf 'page\n' > "$instance/db/base/f"
  printf 'user: fixture\npassword: fixture-only-password\n' > "$home/login"; chmod 600 "$home/login"
  cat > "$shim/id" <<'SH'
#!/usr/bin/env bash
if [[ ${1:-} == -un ]]; then printf 'staple-test\n'; else exec /usr/bin/id "$@"; fi
SH
  chmod 700 "$shim/id"
  : > "$rec"
  rm -f "$base/live.port"
  FAKE_ROLE=live FAKE_PORT_FILE="$base/live.port" FAKE_COMPANIES=2 FAKE_ISSUES=5 node "$home/pc/node_modules/paperclipai/dist/index.js" live "$scratch" &
  live_pids+=($!)
  for _ in $(seq 50); do [[ -s "$base/live.port" ]] && break; sleep 0.1; done
  live_port=$(cat "$base/live.port")
  write_config
}

write_config() {
  cat > "$instance/config.json" <<JSON
{"database":{"mode":"embedded-postgres","embeddedPostgresDataDir":"$instance/db","embeddedPostgresPort":54329,"backup":{"dir":"$instance/data/backups"}},
 "logging":{"mode":"file","logDir":"$instance/logs"},
 "server":{"host":"127.0.0.1","port":$live_port},
 "storage":{"provider":"local_disk","localDisk":{"baseDir":"$instance/data/storage"}},
 "secrets":{"provider":"local_encrypted","localEncrypted":{"keyFilePath":"$instance/secrets/master.key"}}}
JSON
}

# make_archive NAME [variant]: variant = ok | no-env | no-pgversion | corrupt | no-secrets-key
make_archive() {
  local variant=${2:-ok} out="$home/backups/$1"
  local paths=(.env config.json secrets db) excl=()
  [[ $variant == no-env ]] && paths=(config.json secrets db)
  [[ $variant == no-pgversion ]] && excl=(--exclude=db/PG_VERSION)
  [[ $variant == no-secrets-key ]] && excl=(--exclude=secrets/master.key)
  (umask 077; /usr/bin/tar "${excl[@]}" -czf "$out" -C "$instance" "${paths[@]}")
  if [[ $variant == corrupt ]]; then head -c 60 "$out" > "$out.cut"; mv "$out.cut" "$out"; fi
  chmod 600 "$out"
  archive="$out"
}

live_hash() { (cd "$instance" && find . -type f | LC_ALL=C sort | xargs sha256sum | sha256sum); }

# run_drill NAME [extra env...] -- [drill args...]: sets status; output in $base/out and $base/err
run_drill() {
  local envs=() args=(); shift
  while (($#)) && [[ $1 != -- ]]; do envs+=("$1"); shift; done
  shift || true
  args=("$@")
  set +e
  env -u DATABASE_URL -u PAPERCLIP_CONFIG -u PAPERCLIP_HOME -u PAPERCLIP_INSTANCE_ID \
    HOME="$home" PATH="$shim:$PATH" STAPLE_TEST_LOGIN="$home/login" FAKE_REC="$rec" FAKE_LIVE_DIR="$instance" \
    "${envs[@]}" bash "$repo/scripts/staple-restore-drill.sh" --live-url "http://127.0.0.1:$live_port" "${args[@]}" > "$base/out" 2> "$base/err"
  status=$?
  set -e
  cat "$base/out" "$base/err" >> "$scratch/all-output"
}

no_scratch_left() { [[ -z $(find "$home" -maxdepth 1 -name 'restore-drill-*' -print -quit) ]]; }
no_fixture_proc() { ! pgrep -f -- "$base/home/restore-drill-" >/dev/null; }
rec_pids_dead() {
  local kind pid _
  while read -r kind pid _; do
    [[ $kind == start || $kind == pg ]] || continue
    ! kill -0 "$pid" 2>/dev/null || return 1
  done < "$rec"
}
out_has() { grep -Fq -- "$1" "$base/out" "$base/err"; }
expect_fail() { # NAME PATTERN
  [[ $status == 1 ]] || fail "$1: expected exit 1, got $status ($(tr '\n' '|' < "$base/out" | head -c 600))"
  out_has 'RESTORE DRILL: FAIL' || fail "$1: no final FAIL line"
  out_has "$2" || fail "$1: output lacks '$2' ($(tr '\n' '|' < "$base/out" | head -c 600))"
  no_scratch_left || fail "$1: scratch dir left behind"
  no_fixture_proc || fail "$1: fixture process left behind"
  rec_pids_dead || fail "$1: recorded server/pg process still alive"
}
never_started() { ! grep -q '^start ' "$rec"; }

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

# ---- R1 happy path
new_home r1; add_dotenv; make_archive staple-pre-old.tgz; touch -d '2 days ago' "$archive"; make_archive "staple-pre-new.tgz"; newest=$archive
before=$(live_hash); sum=$(sha256sum "$newest" | cut -d' ' -f1)
run_drill r1 -- 
[[ $status == 0 ]] || fail "R1: expected exit 0, got $status ($(tr '\n' '|' < "$base/out" | head -c 900) $(head -c 300 "$base/err"))"
out_has 'RESTORE DRILL: PASS' || fail 'R1: no PASS line'
out_has "staple-pre-new.tgz" || fail 'R1: newest archive not chosen'
! out_has "staple-pre-old.tgz" || fail 'R1: old archive named'
out_has "$sum" || fail 'R1: archive sha256 not printed'
[[ $(sha256sum "$newest" | cut -d' ' -f1) == "$sum" ]] || fail 'R1: archive changed'
out_has 'PASS archive unchanged after extraction' || fail 'R1: unchanged check missing'
out_has 'PASS compare' || fail 'R1: compare step missing'
out_has 'PASS ports closed' || fail 'R1: ports-closed step missing'
no_scratch_left || fail 'R1: scratch left'; no_fixture_proc || fail 'R1: process left'; rec_pids_dead || fail 'R1: pid alive'
grep -q '^pg ' "$rec" || fail 'R1: fake pg never started (test is not exercising teardown)'
[[ $(live_hash) == "$before" ]] || fail 'R1: live instance files changed'
kill -0 "${live_pids[-1]}" || fail 'R1: live fake server was stopped'
ok 'R1 happy path: PASS, sha unchanged, scratch gone, no leftover process, live untouched'

# ---- explicit --archive
new_home r1b; add_dotenv; make_archive staple-pre-a.tgz; a=$archive; make_archive staple-pre-b.tgz; touch -d '1 day ago' "$a"
run_drill r1b -- --archive "$a"
[[ $status == 0 ]] && out_has staple-pre-a.tgz || fail 'R1b: --archive not honoured'
ok 'R1b --archive PATH is honoured'

# ---- R2 bad archives fail before extraction
for variant in corrupt no-env no-pgversion no-secrets-key; do
  new_home "r2-$variant"; make_archive staple-pre-x.tgz "$variant"
  run_drill "r2-$variant" --
  expect_fail "R2 $variant" 'FAIL archive'
  never_started || fail "R2 $variant: server was started"
  ! out_has 'extracted' || fail "R2 $variant: extraction happened"
  ok "R2 $variant: FAIL before extraction"
done
new_home r2-none
run_drill r2-none --
expect_fail 'R2 none' 'FAIL archive'
ok 'R2 no archive: FAIL'

# ---- R3 refusals before start
new_home r3-3200; add_dotenv; make_archive staple-pre-x.tgz
run_drill r3-3200 -- --ports 3200,41999
expect_fail 'R3 3200' 'FAIL config'; never_started || fail 'R3 3200: started'
ok 'R3 port 3200 refused before start'
new_home r3-pg; add_dotenv; make_archive staple-pre-x.tgz
run_drill r3-pg -- --ports 41999,54329
expect_fail 'R3 pg' 'FAIL config'; never_started || fail 'R3 pg: started'
ok 'R3 live PG port refused before start'
new_home r3-live; add_dotenv; sed -i "s|^{|{\"note\":\"see file://$instance/db\",|" "$instance/config.json"; make_archive staple-pre-x.tgz
run_drill r3-live --
expect_fail 'R3 leftover path' 'FAIL config'; never_started || fail 'R3 leftover: started'
ok 'R3 leftover live path in config refused before start'

# ---- R4 never healthy
new_home r4; add_dotenv; make_archive staple-pre-x.tgz
run_drill r4 FAKE_NEVER_HEALTHY=1 -- --health-timeout-seconds 3
expect_fail 'R4' 'FAIL healthy'; grep -q '^pg ' "$rec" || fail 'R4: pg never started'
out_has 'PASS ports closed' || fail 'R4: ports not confirmed closed'
ok 'R4 never healthy: FAIL, scratch removed, no process left'

# ---- R5 unauthenticated accepted
new_home r5; add_dotenv; make_archive staple-pre-x.tgz
run_drill r5 FAKE_ACCEPT_UNAUTH=1 --
expect_fail 'R5' 'FAIL unauthenticated'
ok 'R5 unauthenticated request accepted: FAIL'

# ---- startup doctor error
new_home doc; add_dotenv; make_archive staple-pre-x.tgz
run_drill doc FAKE_DOCTOR_ERROR=1 -- --health-timeout-seconds 5
expect_fail 'doctor' 'FAIL startup doctor'
ok 'startup doctor error detected: FAIL'

# ---- R6 secret never printed (leaky server + doctor error + happy path)
new_home r6; add_dotenv; make_archive staple-pre-x.tgz
run_drill r6 FAKE_LEAK=1 FAKE_DOCTOR_ERROR=1 -- --health-timeout-seconds 5
expect_fail 'R6' 'FAIL startup doctor'
new_home r6b; add_dotenv; make_archive staple-pre-x.tgz
run_drill r6b FAKE_LEAK=1 --
[[ $status == 0 ]] || fail 'R6b: leaky happy run did not pass'
! grep -rF -- "$planted" "$scratch/all-output" || fail 'R6: planted secret appeared in drill output'
[[ -s "$scratch/all-output" ]] || fail 'R6: no output captured'
ok 'R6 planted secret never in stdout/stderr'

# ---- compare differences
new_home cmp; add_dotenv; make_archive staple-pre-x.tgz
run_drill cmp FAKE_ISSUES=6 -- --expect-equal
expect_fail 'expect-equal' 'DIFF'
ok '--expect-equal with a count difference: FAIL'
new_home cmp2; add_dotenv; make_archive staple-pre-x.tgz
run_drill cmp2 FAKE_ISSUES=6 --
[[ $status == 0 ]] && out_has 'DIFF' && out_has 'RESTORE DRILL: PASS' || fail 'without --expect-equal: expected PASS with DIFF reported'
ok 'without --expect-equal: PASS, difference reported'

# ---- held flock
new_home lock; make_archive staple-pre-x.tgz
( exec 8>"$home/.staple-test-install.lock"; flock -n 8 && sleep 15 ) &
locker=$!; sleep 1
run_drill lock --
kill "$locker" 2>/dev/null || true
[[ $status != 0 ]] && out_has 'install in progress' && never_started || fail 'held flock: expected refusal'
no_scratch_left || fail 'held flock: scratch created'
ok 'held installer flock: refused'

# ---- postmaster.pid pointing outside scratch is never touched
new_home decoy; add_dotenv; make_archive staple-pre-x.tgz
node -e 'setInterval(()=>{},1e6)' -- -D "$base/elsewhere" >/dev/null 2>&1 &
decoy=$!
run_drill decoy FAKE_DECOY_PID="$decoy" --
alive=true; kill -0 "$decoy" 2>/dev/null || alive=false
kill "$decoy" 2>/dev/null || true
[[ $alive == true ]] || fail 'decoy: a process outside scratch was killed'
[[ $status == 0 ]] || fail "decoy: drill should still pass ($status)"
ok 'postmaster.pid outside scratch: process left alone'

echo 'PASS all'
