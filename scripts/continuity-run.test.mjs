import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { MAX_REDACT_CHARS, STEPS, parseArgs, plan, redact, run, tail } from './continuity-run.mjs';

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

// Carbon, PR 143: step output tails went to the log and console unredacted. Every secret below is built at runtime
// (fake values, never real) so the repo holds no literal token.
const rep = (s, n) => s.repeat(Math.ceil(n / s.length)).slice(0, n);
const FAKE = {
  bearer: `Authorization: Bearer ${rep('aB3', 40)}`,
  ghp: `gh${'p'}_${rep('Zq9', 36)}`,
  gho: `gh${'o'}_${rep('Xw7', 36)}`,
  ghs: `gh${'s'}_${rep('Mn4', 36)}`,
  githubPat: `github_${'pat'}_${rep('Ab1_', 60)}`,
  sk: `s${'k'}-${rep('proj9Q', 40)}`,
  skAnt: `s${'k'}-ant-${rep('api03x', 40)}`,
  pcp: `pc${'p'}_agent_${rep('f00d', 32)}`,
  nsec: `nse${'c'}1${rep('qpzry9x8gf2tvdw0s3jn54khce6mua7l', 58)}`,
  hex: rep('9f3e', 64),
  base64: rep('QmFzZTY0U2VjcmV0', 48),
  jwt: `ey${'J'}${rep('hbGciOi', 20)}.ey${'J'}${rep('zdWIiOi', 20)}.${rep('SflKxw', 30)}`,
  kv: `"api_key": "${rep('kv-Secret-9', 24)}"`,
  aws: `AKIA${rep('Q7ZR', 16)}`,
};
const ENV_SECRETS = {
  STAPLE_API_KEY: 'plain-words-but-secret',     // a value no pattern would catch: only the env-name rule does
  BUZZ_TOKEN: 'short-tok-1234',
  MY_CLIENT_SECRET: 'cl!ent$ecret#value',
  DB_PASSWORD: 'correct horse battery',
  HOME: '/home/someone',                        // not secret-named: left alone
};
const secretPieces = (s) => [s.slice(0, 12), s.slice(-12)];   // any usable chunk of the value

test('secrets in step stdout, stderr and errors never reach the log or the console', () => {
  const dir = tmp();
  try {
    const planted = [...Object.values(FAKE), ...Object.entries(ENV_SECRETS).filter(([k]) => k !== 'HOME').map(([, v]) => v)];
    const body = planted.map((s, i) => `line ${i}: ${s}`).join('\n');
    const runner = (args) => {
      const name = STEPS.find(s => args[0].endsWith(s.script.at(-1))).name;
      if (name === 'usage') return { code: 1, stdout: body, stderr: body };
      if (name === 'stall') return { code: null, error: `spawn failed ${FAKE.ghp} ${ENV_SECRETS.STAPLE_API_KEY}` };
      throw new Error(`boom ${FAKE.bearer}`);
    };
    const res = runQuiet(['--log-dir', dir], { runner, env: ENV_SECRETS });
    const logText = readFileSync(res.logFile, 'utf8');
    for (const where of [logText, res.lines.join('\n')]) {
      for (const s of planted) {
        for (const piece of secretPieces(s.replace(/^.*?(Bearer |": ")/, ''))) assert.ok(!where.includes(piece), `leaked: ${piece}`);
      }
      assert.match(where, /\[REDACTED/);
      assert.match(where, /\[REDACTED:STAPLE_API_KEY\]/);
    }
    assert.match(logText, /HOME|line/, 'ordinary text still shows');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('redaction happens before the tail is cut: a token straddling the 400-character boundary leaves no piece', () => {
  const dir = tmp();
  try {
    const token = FAKE.ghp;   // 40 chars
    for (const offset of [5, 20, 35]) {   // the boundary falls inside the token at several points
      // tail keeps the last 400 characters; put the boundary `offset` characters into the token.
      const after = ' '.concat('z '.repeat(Math.ceil((400 - (token.length - offset) - 1) / 2))).slice(0, 400 - (token.length - offset));
      const stdout = `${'x '.repeat(300)}${token}${after}`;
      const runner = () => ({ code: 0, stdout, stderr: '' });
      const res = runQuiet(['--log-dir', dir, '--skip-stall', '--skip-memory'], { runner });
      const text = readFileSync(res.logFile, 'utf8');
      assert.ok(!text.includes(token.slice(offset)), `tail kept ${token.slice(offset)}`);
      assert.ok(!/gh[po]_[A-Za-z0-9]{4,}/.test(text) && !/Zq9Zq9/.test(text), 'no fragment of the token');
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('redact masks each planted secret on its own, by pattern or by env-var name', () => {
  for (const [kind, s] of Object.entries(FAKE)) {
    const out = redact(`before ${s} after`);
    assert.match(out, /\[REDACTED\]/, kind);
    for (const piece of secretPieces(s.replace(/^.*?(Bearer |": ")/, ''))) assert.ok(!out.includes(piece), `${kind} leaked ${piece}: ${out}`);
    assert.match(out, /^before .*after$/, `${kind}: surrounding text kept`);
  }
  for (const [name, value] of Object.entries(ENV_SECRETS)) {
    const out = redact(`x ${value} y`, ENV_SECRETS);
    if (name === 'HOME') assert.equal(out, `x ${value} y`);
    else assert.equal(out, `x [REDACTED:${name}] y`);
  }
  assert.equal(redact('abc', { API_KEY: 'abc' }), 'abc', 'values under 6 characters are not masked (too common to be safe)');
});

test('redact keeps ordinary output readable', () => {
  const plain = 'anthropic £40.18 left, 153.14h (87%, fresh); openai unknown; /home/hermes/work/staple/work/continuity exit=0 tokens: 12';
  assert.equal(redact(plain, { HOME: '/home/hermes' }), plain);
  assert.equal(redact('commit abc1234 and short ids stay'), 'commit abc1234 and short ids stay');
});

// Carbon's PR 143 recheck, finding 1: redact() backtracked quadratically on hyphenated text (7s at 80KB, a hang at
// 400KB). Every input here is 400KB+ and built to stress one pattern; each must finish well under a second.
test('redact is linear: adversarial 400KB inputs each finish fast', () => {
  const N = 400_000;
  const inputs = {
    hyphenRun: rep('a-', N),
    keywordRun: rep('token-', N),
    keywordNoSep: rep('api_key', N),
    colons: rep('a:', N),
    quotes: rep('"', N),
    quotedKeys: rep('"token": ', N),
    bearerRun: rep('Bearer ', N),
    basicRun: rep('Basic ', N),
    schemeRun: rep('a+b.c-', N),
    urlNoAt: rep('https://user:', N),
    hexish: rep('abcdef0123456789-', N),
    b64ish: rep('Ab1+', N),
    words: rep('pending awaiting token password secret ', N),
  };
  for (const [name, input] of Object.entries(inputs)) {
    const t0 = performance.now();
    redact(input, ENV_SECRETS);
    const ms = performance.now() - t0;
    assert.ok(ms < 1000, `${name}: ${Math.round(ms)} ms`);
  }
});

test('a step with 1MB of noisy output is logged quickly, and only its last 64KB is redacted', () => {
  const dir = tmp();
  try {
    const stdout = rep('a-', 1_000_000);
    const t0 = performance.now();
    const res = runQuiet(['--log-dir', dir, '--skip-stall', '--skip-memory'], { runner: () => ({ code: 0, stdout, stderr: '' }) });
    assert.ok(performance.now() - t0 < 2000, 'not hung');
    assert.equal(res.code, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the 64KB cut drops the whole partial line, so a secret split there leaves nothing', () => {
  const secret = 'correct horse battery staple';
  for (const before of [3, 10, 20]) {   // the cut falls inside the secret
    const tailPart = `${secret.slice(before)}${' '.repeat(MAX_REDACT_CHARS - (secret.length - before) - 10)}\nok done\n`;
    const text = `${'x'.repeat(5000)} ${secret.slice(0, before)}${tailPart}`;
    const out = tail(text, {});
    assert.equal(out, 'ok done', `cut ${before}`);
  }
  assert.equal(tail(`${rep('q', MAX_REDACT_CHARS + 10)}`, {}), '', 'no newline in the last 64KB: nothing logged');
});

// Carbon's PR 143 recheck, finding 2.
test('URL credentials: the password in scheme://user:pass@host is masked; user and host stay', () => {
  const cases = [
    ['https://alice:hunter2pass@github.com/org/repo.git', 'https://alice:[REDACTED]@github.com/org/repo.git'],
    ['postgres://dbuser:s3cr3t-pw@db.internal:5432/staple', 'postgres://dbuser:[REDACTED]@db.internal:5432/staple'],
    ['http://bot:pw1234@localhost:3200/api', 'http://bot:[REDACTED]@localhost:3200/api'],
    ['git+ssh://git:tok3n@host/x', 'git+ssh://git:[REDACTED]@host/x'],
    ['clone (https://u:p%40ss@example.com) ok', 'clone (https://u:[REDACTED]@example.com) ok'],
  ];
  for (const [input, want] of cases) assert.equal(redact(input), want);
  for (const keep of ['https://github.com/org/repo', 'http://localhost:3200/api', 'https://user@example.com/x', 'host:5432']) {
    assert.equal(redact(keep), keep);
  }
});

// Carbon's PR 143 recheck, finding 3: his exact cases. The secret value must not survive in any of them.
test('key/value forms: keyword before JSON, quoted multi-word values, and *_KEY names not in env', () => {
  const cases = [
    ['Invalid api_key: "api_key": "myRealSecret123"', 'myRealSecret123'],
    ['Bad password: "password": "myRealPassword123"', 'myRealPassword123'],
    ['Invalid secret: "secret": "my_real_secret_123"', 'my_real_secret_123'],
    ['Bad authorization: "authorization": "my_real_secret_123"', 'my_real_secret_123'],
    ['Header Authorization: "authorization": "Token my_real_secret_123"', 'my_real_secret_123'],
    ['"password": "correct horse battery"', 'horse battery'],
    ["password='correct horse battery'", 'horse battery'],
    ['SECRET_KEY=mysecretkey123 STAPLE_BOARD_KEY=boardsecret123', 'mysecretkey123'],
    ['SECRET_KEY=mysecretkey123 STAPLE_BOARD_KEY=boardsecret123', 'boardsecret123'],
    ['PRIVATE_KEY=supersecretkey99', 'supersecretkey99'],
    ['AWS_SECRET_ACCESS_KEY=supersecretkey99', 'supersecretkey99'],
    ['Authorization: Token my_real_secret_123', 'my_real_secret_123'],
    ['{"apiKey":"abc123def456","name":"ok"}', 'abc123def456'],
    ['"client_secret" : "s p a c e d secret"', 's p a c e d'],
  ];
  for (const [input, secret] of cases) {
    const out = redact(input);
    assert.ok(!out.includes(secret), `${input} -> ${out}`);
    assert.match(out, /\[REDACTED\]/, input);
  }
  assert.equal(redact('{"apiKey":"abc123def456","name":"ok"}'), '{"apiKey":"[REDACTED]","name":"ok"}', 'the rest of the JSON stays');
});

test('no over-redaction of ordinary text (Carbon\'s nice-to-haves)', () => {
  for (const keep of [
    'Basic settings and Basic authentication',
    '/home/HermesAgent/staple-v2/work/continuity-2026/run',
    'token: none', 'tokens: 12', 'monkey=banana123', 'next step: build the 2026 report',
  ]) assert.equal(redact(keep), keep);
  assert.equal(redact('Basic dXNlcjpwYXNzd29yZA=='), 'Basic [REDACTED]', 'a real Basic credential is still masked');
});

test('the default log folder is git-ignored', (t) => {
  const repo = fileURLToPath(new URL('..', import.meta.url));
  const r = spawnSync('git', ['check-ignore', '-q', 'work/continuity/continuity-run-2026-12-14.log'], { cwd: repo });
  if (r.error?.code === 'ENOENT') return t.skip('git not installed');
  assert.equal(r.status, 0, 'work/continuity/*.log must be ignored');
});
