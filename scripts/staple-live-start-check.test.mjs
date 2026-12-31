// GH-337: the live installer checks that a release will start before it stops live. On 22 Dec 2026 the CLI's install
// record named a folder that had been cleaned up, so neither the new release nor the old one would start.
// The whole installer runs here against a scratch home, with a small web server standing in for live. The program's own
// checks are proved against the real CLI in app/cli/src/__tests__/live-start-check.test.ts.
// Run in WSL or Linux: node --test scripts/staple-live-start-check.test.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const SHA = '0123456789abcdef0123456789abcdef01234567';
const skip = process.platform === 'win32' || !homedir().startsWith('/home/') ? 'needs Linux and a /home/<user> home' : false;

// Stands in for paperclipai: says its version, and answers `doctor` in the real one's words (exit 0 even when it fails).
const CLI = `const fs = require('fs'), path = require('path');
const version = JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8')).version;
if (process.argv[2] === '--version') { console.log(version); process.exit(0); }
fs.appendFileSync(process.env.EVENTS, 'cli ' + version + ' ' + process.argv.slice(2).join(' ') + '\\n');
const bad = [];
if (process.env.PAPERCLIP_SERVICE_MANAGED !== '1') bad.push('Service health: asked as if it were not the service');
const record = path.join(process.env.PAPERCLIP_HOME, 'cli/install.json');
if (fs.existsSync(record)) { const { payloadPath } = JSON.parse(fs.readFileSync(record, 'utf8')); if (!fs.existsSync(payloadPath)) bad.push('Managed install store: Manifest payload is missing or outside the install store: ' + payloadPath); }
if (process.env.REFUSES === version) bad.push('Config file: Invalid config');
for (const b of bad) console.log('|  \\u2717 ' + b);
console.log(bad.length ? 'Some checks failed. Fix the issues above and re-run doctor.' : 'All checks passed!');
`;

const executable = (file, text) => writeFileSync(file, text, { mode: 0o700 });

async function liveHome(t) {
  const base = mkdtempSync(join(homedir(), '.staple-start-check-'));
  const p = { base, home: join(base, 'home'), shim: join(base, 'shim'), events: join(base, 'events'), unit: join(base, 'unit') };
  p.instance = join(p.home, '.paperclip/instances/default'); p.old = join(p.home, 'installs/old'); p.cli = join(p.home, '.paperclip/cli');
  for (const d of [join(p.home, 'repo/scripts'), join(p.instance, 'secrets'), join(p.instance, 'db/base'), join(p.old, 'node_modules/paperclipai/dist'), p.shim, join(base, 'artifact')]) mkdirSync(d, { recursive: true });
  for (const f of ['staple-test-install.sh', 'staple-test-install.mjs']) copyFileSync(join(here, f), join(p.home, 'repo/scripts', f));
  writeFileSync(join(p.home, 'repo/scripts/programme.mjs'), 'console.log("allowed")\n');
  writeFileSync(join(p.instance, '.env'), 'PAPERCLIP_INSTANCE_ID=default\n');
  writeFileSync(join(p.instance, 'config.json'), '{"database":{}}\n');
  writeFileSync(join(p.instance, 'secrets/master.key'), 'fixture-key-only\n');
  writeFileSync(join(p.instance, 'db/PG_VERSION'), '18\n');
  writeFileSync(join(p.home, 'key'), 'fixture\n', { mode: 0o600 });
  writeFileSync(join(base, 'cli.js'), CLI);
  writeFileSync(join(p.old, 'node_modules/paperclipai/package.json'), '{"version":"old-fixture"}\n');
  copyFileSync(join(base, 'cli.js'), join(p.old, 'node_modules/paperclipai/dist/index.js'));
  symlinkSync(p.old, join(p.home, 'pc'));
  writeFileSync(p.events, '');

  // Live: a server that answers until the stop script stops it.
  const live = spawn(process.execPath, ['-e', 'require("http").createServer((q,r)=>r.end("live")).listen(0,"127.0.0.1",function(){console.log(this.address().port)})'], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => { live.kill(); rmSync(base, { recursive: true, force: true }); });
  const port = await new Promise(r => live.stdout.once('data', d => r(Number(d))));
  p.answers = async () => { try { return await (await fetch(`http://127.0.0.1:${port}/`)).text() === 'live'; } catch { return false; } };

  executable(join(p.home, 'stop.sh'), `#!/usr/bin/env bash\necho stop >> "$EVENTS"\nkill ${live.pid}\n`);
  executable(join(p.home, 'start.sh'), '#!/usr/bin/env bash\necho start >> "$EVENTS"\nsystemctl --user start paperclipai.service\n');
  executable(join(p.shim, 'systemctl'), `#!/usr/bin/env bash\n[[ " $* " == *" show "* ]] && cat "${p.unit}"\nexit 0\n`);
  executable(join(p.shim, 'npm'), `#!/usr/bin/env bash\nmkdir -p "$3/node_modules/paperclipai/dist"\nprintf '{"version":"new-fixture"}\\n' > "$3/node_modules/paperclipai/package.json"\ncp "${base}/cli.js" "$3/node_modules/paperclipai/dist/index.js"\n`);
  executable(join(p.shim, 'node'), `#!/usr/bin/env bash
if [[ $1 == */staple-test-install.mjs ]]; then
  case "$2" in
    login-check|check-instance-env|install-check|health-version|no-login|smoke) exit 0 ;;
    backup-paths) printf '%s\\ndb\\nfalse\\n' "${p.instance}/db"; exit 0 ;;
    copy-artifact) echo '{"version":"new-fixture","packages":[{"file":"paperclipai-fixture.tgz"}]}'; exit 0 ;;
  esac
fi
exec "${process.execPath}" "$@"
`);
  p.service = ({ path = join(p.shim, 'node'), argv = `${path} ${p.home}/pc/node_modules/paperclipai/dist/index.js run --instance default`, reload = 'no', limit = '5min' } = {}) => writeFileSync(p.unit,
    `LoadState=loaded\nActiveState=active\nNRestarts=0\nTimeoutStartUSec=${limit}\nNeedDaemonReload=${reload}\nEnvironment=PAPERCLIP_SERVICE_MANAGED=1 PAPERCLIP_HOME=${p.home}/.paperclip "NOTE=two words"\nExecStart={ path=${path} ; argv[]=${argv} ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }\n`);
  p.service();
  p.record = (payloadPath) => { mkdirSync(p.cli, { recursive: true }); writeFileSync(join(p.cli, 'install.json'), JSON.stringify({ schemaVersion: 1, source: 'npm', version: '1', previous: [], payloadPath })); };
  p.install = (env = {}) => {
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(PAPERCLIP_|STAPLE_|DATABASE_URL)/.test(k)));
    const r = spawnSync('bash', [join(p.home, 'repo/scripts/staple-test-install.sh'), '--target', 'live', '--user', userInfo().username, '--home', p.home, '--port', '3100',
      '--key-file', join(p.home, 'key'), '--start-script', join(p.home, 'start.sh'), '--stop-script', join(p.home, 'stop.sh'), '--artifact-dir', join(base, 'artifact'), SHA],
    { encoding: 'utf8', timeout: 60_000, env: { ...clean, HOME: p.home, PATH: `${p.shim}:${process.env.PATH}`, EVENTS: p.events, ...env } });
    return { code: r.status, said: r.stdout + r.stderr, events: readFileSync(p.events, 'utf8').split('\n').filter(Boolean) };
  };
  return p;
}

async function untouched(p, r) {
  assert.notEqual(r.code, 0, r.said);
  assert.ok(await p.answers(), 'live still answers');
  assert.ok(!r.events.includes('stop') && !r.events.includes('start'), `live was never stopped: ${r.events}`);
  assert.equal(readlinkSync(join(p.home, 'pc')), p.old);
  assert.ok(!existsSync(join(p.home, 'backups')), 'nothing was backed up');
}

test('22 Dec: an install record naming a missing folder is refused before live stops, for both versions', { skip }, async (t) => {
  const p = await liveHome(t);
  const gone = join(p.cli, 'installs/npm/2026.1207.0');
  p.record(gone);
  const r = p.install();
  await untouched(p, r);
  assert.match(r.said, /live was not stopped/i);
  assert.match(r.said, new RegExp(`new-fixture.*would not start[\\s\\S]*${gone}`));
  assert.match(r.said, /old-fixture.*would not start/);
});

test('when both would start, the install goes ahead, and the checks came first and repaired nothing', { skip }, async (t) => {
  const p = await liveHome(t);
  mkdirSync(join(p.cli, 'installs/npm/1'), { recursive: true });
  p.record(join(p.cli, 'installs/npm/1'));
  const r = p.install();
  assert.equal(r.code, 0, r.said + readFileSync(p.events, 'utf8'));
  assert.deepEqual(r.events.map(e => e.split(' ').slice(0, 3).join(' ')), ['cli new-fixture doctor', 'cli old-fixture doctor', 'stop', 'start']);
  assert.ok(!r.events.some(e => /repair|fix/.test(e.replace(/-fixture/g, ''))), 'the checks never repair');
  assert.equal(readlinkSync(join(p.home, 'pc')), join(p.home, 'installs/new-fixture'));
});

test('one version refusing is enough, whichever it is', { skip }, async (t) => {
  for (const [bad, good] of [['new-fixture', 'old-fixture'], ['old-fixture', 'new-fixture']]) {
    const p = await liveHome(t);
    const r = p.install({ REFUSES: bad });
    await untouched(p, r);
    assert.match(r.said, new RegExp(`${bad}.*would not start[\\s\\S]*Invalid config`));
    assert.doesNotMatch(r.said, new RegExp(`${good}.*would not start`));
  }
});

test('a service that would start something else, or a missing file, is refused before live stops', { skip }, async (t) => {
  const p = await liveHome(t);
  const shim = join(p.home, '.local/bin/paperclipai');
  p.service({ path: shim, argv: `${shim} run --instance default` });   // the base service file, once its override is lost
  await untouched(p, p.install());
  rmSync(join(p.home, 'installs/new-fixture'), { recursive: true });
  let r = p.install();
  assert.match(r.said, new RegExp(`${shim}.*isn't there`));
  rmSync(join(p.home, 'installs/new-fixture'), { recursive: true });
  p.service({ reload: 'yes' });
  r = p.install();
  await untouched(p, r);
  assert.match(r.said, /changed on disk/);
});

test('a folder left by a failed attempt: the refusal says what to do, and doing it works', { skip }, async (t) => {
  const p = await liveHome(t);
  assert.notEqual(p.install({ REFUSES: 'new-fixture' }).code, 0);
  const r = p.install();
  await untouched(p, r);
  const move = /^\s*(mv -- \S+ \S+)$/m.exec(r.said)?.[1];
  assert.ok(move, `says how to move it aside: ${r.said}`);
  assert.equal(spawnSync('bash', ['-c', move]).status, 0);
  assert.equal(p.install().code, 0);
});

test("STA-521: a service given less time to start than the installer waits is refused before live stops", { skip }, async (t) => {
  const p = await liveHome(t);
  for (const [limit, why] of [["1min 30s", /takes over 90s to start, but this installer waits 300s/], ["", /could not be read/]]) {
    p.service({ limit });
    const r = p.install();
    await untouched(p, r);
    assert.match(r.said, why);
    rmSync(join(p.home, "installs/new-fixture"), { recursive: true });
  }
  p.service({ limit: "infinity" });
  const r = p.install();
  assert.equal(r.code, 0, r.said);
});

test("STA-521: systemd's time words are read, and anything else is not", async () => {
  const { seconds } = await import("./staple-test-install.mjs");
  assert.deepEqual(["5min", "1min 30s", "1h", "500ms", "infinity"].map(seconds), [300, 90, 3600, 0.5, Infinity]);
  for (const bad of ["", undefined, "5 min", "soon", "5min x"]) assert.equal(seconds(bad), null, String(bad));
});
