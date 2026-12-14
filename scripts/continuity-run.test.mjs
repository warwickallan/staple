import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { STEPS, parseArgs, plan, run } from './continuity-run.mjs';

// Stubs only: an injected runner, or stub step scripts in a temp dir. No real reader, board, Buzz or model is touched.
const script = fileURLToPath(new URL('./continuity-run.mjs', import.meta.url));
const NOW = new Date('2026-12-14T09:00:00Z');
const tmp = () => mkdtempSync(join(tmpdir(), 'continuity-run-'));
const names = (p) => p.map(s => s.name);
const base = (args) => args.slice(1);   // drop the script path

function stubRunner(codes = {}) {
  const calls = [];
  const runner = (args, opts) => {
    calls.push({ args, opts });
    const name = STEPS.find(s => args[0].endsWith(s.script.at(-1))).name;
    const c = codes[name];
    if (c instanceof Error) throw c;
    if (c && typeof c === 'object') return c;
    return { code: c ?? 0, stdout: `${name} said hi\n`, stderr: c ? `${name} broke\n` : '' };
  };
  return { runner, calls };
}

function runQuiet(argv, opts = {}) {
  const lines = [];
  const res = run(argv, { now: () => NOW, log: l => lines.push(l), env: {}, ...opts });
  return { ...res, lines };
}

test('shadow by default: the three steps in order, no --notify-buzz or --live anywhere', () => {
  const p = plan({ flags: parseArgs([]).flags, scriptsDir: '/s' });
  assert.deepEqual(names(p), ['usage', 'stall', 'memory']);
  assert.deepEqual(p.map(s => s.args[0]), [join('/s', 'usage-readers', 'read-all.mjs'), join('/s', 'stall-watch.mjs'), join('/s', 'memory-routine.mjs')]);
  for (const s of p) { assert.equal(s.skipped, false); assert.deepEqual(base(s.args), []); }
});

test('--notify-buzz goes only to stall-watch and --live only to the memory routine', () => {
  const p = plan({ flags: parseArgs(['--live', '--notify-buzz']).flags, scriptsDir: '/s' });
  assert.deepEqual(p.map(s => base(s.args)), [[], ['--notify-buzz'], ['--live']]);
  const onlyLive = plan({ flags: parseArgs(['--live']).flags, scriptsDir: '/s' });
  assert.deepEqual(onlyLive.map(s => base(s.args)), [[], [], ['--live']]);
});

test('each step can be skipped, and a skipped step is never spawned', () => {
  for (const [flag, name] of [['--skip-usage', 'usage'], ['--skip-stall', 'stall'], ['--skip-memory', 'memory']]) {
    const dir = tmp();
    const { runner, calls } = stubRunner();
    const res = runQuiet([flag, '--log-dir', dir], { runner });
    assert.equal(res.code, 0);
    assert.deepEqual(calls.map(c => STEPS.find(s => c.args[0].endsWith(s.script.at(-1))).name), ['usage', 'stall', 'memory'].filter(n => n !== name));
    assert.match(readFileSync(res.logFile, 'utf8'), new RegExp(`${name} skipped`));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a failed step is logged, the next still runs, and the run exits 1', () => {
  const dir = tmp();
  const { runner, calls } = stubRunner({ stall: 3 });
  const res = runQuiet(['--log-dir', dir], { runner });
  assert.equal(res.code, 1);
  assert.equal(calls.length, 3);
  assert.deepEqual(res.steps.map(s => [s.name, s.code, s.ok]), [['usage', 0, true], ['stall', 3, false], ['memory', 0, true]]);
  assert.equal(res.logFile, join(dir, 'continuity-run-2026-12-14.log'));
  const text = readFileSync(res.logFile, 'utf8');
  assert.match(text, /start mode=shadow/);
  assert.match(text, /usage exit=0 .*\| usage said hi/);
  assert.match(text, /stall exit=3 .*\| stderr: stall broke/);
  assert.match(text, /memory exit=0 /);
  assert.match(text, /end exit=1 failed=stall/);
  rmSync(dir, { recursive: true, force: true });
});

test('a crash, a timeout or a runner that throws all count as failures and the run carries on', () => {
  const dir = tmp();
  const { runner, calls } = stubRunner({ usage: new Error('boom'), stall: { code: null, error: 'timeout' } });
  const res = runQuiet(['--log-dir', dir, '--step-timeout-min', '2'], { runner });
  assert.equal(res.code, 1);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].opts.timeoutMs, 120_000);
  const text = readFileSync(res.logFile, 'utf8');
  assert.match(text, /usage exit=none error=boom/);
  assert.match(text, /stall exit=none error=timeout/);
  assert.match(text, /end exit=1 failed=usage,stall/);
  rmSync(dir, { recursive: true, force: true });
});

test('runs append to the same dated log, and the mode line names what was switched on', () => {
  const dir = tmp();
  runQuiet(['--log-dir', dir], { runner: stubRunner().runner });
  runQuiet(['--log-dir', dir, '--live', '--notify-buzz'], { runner: stubRunner().runner });
  assert.deepEqual(readdirSync(dir), ['continuity-run-2026-12-14.log']);
  const text = readFileSync(join(dir, 'continuity-run-2026-12-14.log'), 'utf8');
  assert.equal(text.match(/ start /g).length, 2);
  assert.match(text, /start mode=notify-buzz\+live/);
  rmSync(dir, { recursive: true, force: true });
});

test('config adds per-step args before the pass-through switches, and cannot switch a step live', () => {
  const dir = tmp();
  const cfg = join(dir, 'c.json');
  writeFileSync(cfg, JSON.stringify({ stall: ['--company', 'C1', '--key', 'k.txt'], memory: ['--agents', 'Hermes'] }));
  const { runner, calls } = stubRunner();
  assert.equal(runQuiet(['--config', cfg, '--log-dir', dir, '--live'], { runner }).code, 0);
  assert.deepEqual(calls.map(c => base(c.args)), [[], ['--company', 'C1', '--key', 'k.txt'], ['--agents', 'Hermes', '--live']]);

  // The env var works too.
  const viaEnv = stubRunner();
  runQuiet(['--log-dir', dir], { runner: viaEnv.runner, env: { STAPLE_CONTINUITY_CONFIG: cfg } });
  assert.deepEqual(base(viaEnv.calls[1].args), ['--company', 'C1', '--key', 'k.txt']);

  for (const bad of [{ memory: ['--live'] }, { stall: ['--notify-buzz'] }, { other: [] }, { usage: '--dir x' }, [1]]) {
    writeFileSync(cfg, JSON.stringify(bad));
    const r = stubRunner();
    assert.equal(runQuiet(['--config', cfg, '--log-dir', dir], { runner: r.runner }).code, 2, JSON.stringify(bad));
    assert.equal(r.calls.length, 0);
  }
  rmSync(dir, { recursive: true, force: true });
});

test('bad usage exits 2 and runs nothing', () => {
  for (const argv of [['--nope'], ['stray'], ['--log-dir'], ['--step-timeout-min', '0'], ['--config', '/nonexistent/c.json']]) {
    const r = stubRunner();
    assert.equal(runQuiet(argv, { runner: r.runner }).code, 2, argv.join(' '));
    assert.equal(r.calls.length, 0);
  }
});

// End to end through real processes: stub step scripts record their argv and exit with the code they are told to.
function stubScripts(root, codes) {
  const rec = join(root, 'calls.jsonl');
  const body = (name) => `import { appendFileSync } from 'node:fs';\n`
    + `appendFileSync(${JSON.stringify(rec)}, JSON.stringify({ name: ${JSON.stringify(name)}, argv: process.argv.slice(2) }) + '\\n');\n`
    + `console.log('${name} ran');\nprocess.exitCode = ${codes[name] ?? 0};\n`;
  mkdirSync(join(root, 'usage-readers'), { recursive: true });
  writeFileSync(join(root, 'usage-readers', 'read-all.mjs'), body('usage'));
  writeFileSync(join(root, 'stall-watch.mjs'), body('stall'));
  writeFileSync(join(root, 'memory-routine.mjs'), body('memory'));
  return () => readFileSync(rec, 'utf8').trim().split('\n').map(l => JSON.parse(l));
}

test('CLI: real child processes, exit 0 when all pass, exit 1 when one fails, and the steps after it still run', () => {
  const root = tmp();
  const env = { ...process.env, STAPLE_CONTINUITY_CONFIG: '', STAPLE_CONTINUITY_LOG_DIR: '' };
  const calls = stubScripts(join(root, 'ok'), {});
  const ok = spawnSync(process.execPath, [script, '--scripts-dir', join(root, 'ok'), '--log-dir', join(root, 'log')], { encoding: 'utf8', env });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.deepEqual(calls(), [{ name: 'usage', argv: [] }, { name: 'stall', argv: [] }, { name: 'memory', argv: [] }]);

  const calls2 = stubScripts(join(root, 'bad'), { usage: 1 });
  const bad = spawnSync(process.execPath, [script, '--scripts-dir', join(root, 'bad'), '--log-dir', join(root, 'log'), '--notify-buzz', '--live', '--skip-usage'], { encoding: 'utf8', env });
  assert.equal(bad.status, 0, 'usage was skipped, so its failing stub never ran');
  assert.deepEqual(calls2(), [{ name: 'stall', argv: ['--notify-buzz'] }, { name: 'memory', argv: ['--live'] }]);

  const calls3 = stubScripts(join(root, 'bad2'), { usage: 1 });
  const bad2 = spawnSync(process.execPath, [script, '--scripts-dir', join(root, 'bad2'), '--log-dir', join(root, 'log')], { encoding: 'utf8', env });
  assert.equal(bad2.status, 1);
  assert.deepEqual(calls3().map(c => c.name), ['usage', 'stall', 'memory']);
  const [logName] = readdirSync(join(root, 'log'));
  assert.match(logName, /^continuity-run-\d{4}-\d{2}-\d{2}\.log$/);
  assert.match(readFileSync(join(root, 'log', logName), 'utf8'), /usage exit=1 .*\| usage ran/);

  const usage = spawnSync(process.execPath, [script, '--bogus'], { encoding: 'utf8', env });
  assert.equal(usage.status, 2);
  rmSync(root, { recursive: true, force: true });
});

test('the default log folder is git-ignored', (t) => {
  const repo = fileURLToPath(new URL('..', import.meta.url));
  const r = spawnSync('git', ['check-ignore', '-q', 'work/continuity/continuity-run-2026-12-14.log'], { cwd: repo });
  if (r.error?.code === 'ENOENT') return t.skip('git not installed');
  assert.equal(r.status, 0, 'work/continuity/*.log must be ignored');
});
