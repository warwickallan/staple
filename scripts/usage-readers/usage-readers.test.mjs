import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { buildSnapshot } from '../usage-snapshot.mjs';
import { CONFIDENCE_AGY, fromAgyUsage, readAntigravity } from './antigravity.mjs';
import { ALLOWED_METHODS, fromAppServer, fromSessionEvent, newestSessionEvent, readAppServer, readOpenAI } from './codex.mjs';
import { fromGrokUsage, readGrok } from './grok.mjs';
import { extraUsageFrom, fromHermesUsage, hermesCommand, readHermes } from './hermes.mjs';
import { reading, windowFrom, writeReading } from './lib.mjs';
import { exitCodeFor, FALLBACK_READERS, mainAnthropicUsable, OPTIONAL_READERS, READERS, readAll } from './read-all.mjs';

// ---- sample outputs, captured on the HP on 12 Dec 2026 (shapes unchanged; no account data) ----------------------------
const APP_SERVER_RESULT = {
  ordinaryUsageAllowed: true,
  rateLimits: { limitId: 'codex', primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1797130213 },
    secondary: { usedPercent: 5, windowDurationMins: 10080, resetsAt: 1797654043 }, planType: 'plus' },
  rateLimitsByLimitId: { codex: { limitId: 'codex', primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1797130213 },
    secondary: { usedPercent: 5, windowDurationMins: 10080, resetsAt: 1797654043 }, planType: 'plus' } },
};
const SESSION_EVENT = { timestamp: '2026-12-12T16:33:12.000Z', type: 'event_msg',
  payload: { type: 'token_count', rate_limits: { limit_id: 'codex', primary: { used_percent: 19.0, window_minutes: 300, resets_at: 1797097524 },
    secondary: { used_percent: 5.0, window_minutes: 10080, resets_at: 1797654043 }, plan_type: 'plus' } } };
const AGY_USAGE = { conversation_id: '', status: 'SUCCESS', duration_seconds: 0, num_turns: 0,
  usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
  command: { name: 'usage', data: { groups: [
    { name: 'Gemini Models', buckets: [
      { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0, reset_time: '2026-12-13T22:15:01Z' },
      { id: 'gemini-5h', window: '5h', disabled: true, remaining_fraction: 1 }] },
    { name: 'Claude and GPT models', buckets: [
      { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.013275560922920704, reset_time: '2026-12-17T13:44:16Z' },
      { id: '3p-5h', window: '5h', remaining_fraction: 1 }] }] } } };
const GROK_USAGE = { status: 'ok', plan: 'Premium', period: 'weekly', usedPercent: 100.0, resetsAt: '2026-12-13T13:22:29Z',
  payAsYouGo: { mode: 'unlimited', usedCents: 0 }, partialFailure: null };
// `hermes usage --json`, captured in the Beast's hermes distro on 13 Dec 2026 (no account data in it)
const HERMES_USAGE = { provider: 'claude-subscription-directsdk-experimental', source: 'claude_code_get_usage', title: 'Claude plan limits',
  plan: null, fetched_at: '2026-12-13T16:07:41.721655+00:00',
  windows: [
    { label: 'Current week', used_percent: 0.0, resets_at: '2026-12-20T16:00:00.495119+00:00', detail: null },
    { label: 'Fable week', used_percent: 0.0, resets_at: '2026-12-20T16:00:00+00:00', detail: null }],
  details: ['Extra usage: off', 'Usage credits spent: 0.00 USD'], unavailable_reason: null };

const tmp = () => mkdtempSync(join(tmpdir(), 'usage-readers-'));
const weekly = (doc) => doc.windows.find(w => w.kind === 'seven_day');

// ---- Codex -------------------------------------------------------------------------------------------------------------
test('codex app-server result -> openai.json, provider-reported, weekly and 5-hour windows', () => {
  const doc = fromAppServer(APP_SERVER_RESULT, '2026-12-12T21:40:00.000Z');
  assert.equal(doc.pool, 'openai');
  assert.equal(doc.confidence, 'provider-reported');
  assert.equal(doc.source, 'codex-app-server');
  assert.deepEqual(weekly(doc), { kind: 'seven_day', usedPercent: 5, remainingPercent: 95, resetsAt: '2026-12-19T04:20:43.000Z' });
  assert.equal(doc.windows.find(w => w.kind === 'five_hour').remainingPercent, 100);
});

test('codex session-log event -> openai.json dated at the event, not now', () => {
  const doc = fromSessionEvent(SESSION_EVENT);
  assert.equal(doc.source, 'codex-session-log');
  assert.equal(doc.fetchedAt, '2026-12-12T16:33:12.000Z');
  assert.equal(weekly(doc).remainingPercent, 95);
  assert.equal(doc.windows.find(w => w.kind === 'five_hour').usedPercent, 19);
});

function fakeAppServer({ answer = true } = {}) {
  const sent = [];
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.kill = () => {};
  let buf = '';
  child.stdin.on('data', (d) => {
    buf += d; let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); sent.push(m.method);
      if (!answer) continue;
      if (m.method === 'initialize') child.stdout.write(`${JSON.stringify({ id: m.id, result: {} })}\n`);
      if (m.method === 'account/rateLimits/read') child.stdout.write(`${JSON.stringify({ id: m.id, result: APP_SERVER_RESULT })}\n`);
    }
  });
  return { spawnFn: () => child, sent };
}

test('codex reader sends only initialize, initialized and account/rateLimits/read: no thread or turn', async () => {
  const fake = fakeAppServer();
  const { result, sent } = await readAppServer('codex.exe', { spawnFn: fake.spawnFn });
  assert.deepEqual(sent, ['initialize', 'initialized', 'account/rateLimits/read']);
  assert.deepEqual(fake.sent, sent);
  assert.ok(fake.sent.every(m => ALLOWED_METHODS.includes(m)));
  assert.ok(!fake.sent.some(m => /^(thread|turn)\//.test(m)));
  assert.equal(result.rateLimits.secondary.usedPercent, 5);
});

test('codex falls back to the newest session log when the app-server does not answer', async () => {
  const dir = tmp();
  try {
    mkdirSync(join(dir, '2026', '12', '12'), { recursive: true });
    writeFileSync(join(dir, '2026', '12', '12', 'rollout-x.jsonl'), `{"type":"session_meta"}\n${JSON.stringify(SESSION_EVENT)}\n{"type":"event_msg","payload":{"type":"task_complete"}}\n`);
    const doc = await readOpenAI({ codexExe: 'codex.exe', sessionsDir: dir, spawnFn: fakeAppServer({ answer: false }).spawnFn, timeoutMs: 50 })
      .catch(e => e);
    assert.equal(doc.source, 'codex-session-log');
    assert.equal(weekly(doc).remainingPercent, 95);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// PR 65 review, finding 2 (guard and test ported from Rook's aa8880ae)
test('codex uses only the general codex bucket, never a model-specific one', () => {
  const general = APP_SERVER_RESULT.rateLimitsByLimitId.codex;
  const preferred = fromAppServer({ rateLimits: { limitId: 'codex_other', primary: { usedPercent: 0, windowDurationMins: 10080 } },
    rateLimitsByLimitId: { codex: general } }, '2026-12-12T21:40:00.000Z');
  assert.equal(weekly(preferred).remainingPercent, 95);
  assert.throws(() => fromAppServer({ rateLimits: { ...general, limitId: 'agent_other' } }, '2026-12-12T21:40:00.000Z'), /no general codex bucket/);
  assert.equal(weekly(fromAppServer({ rateLimits: { ...general, limitId: undefined } }, '2026-12-12T21:40:00.000Z')).remainingPercent, 95);
  const other = structuredClone(SESSION_EVENT); other.payload.rate_limits.limit_id = 'gpt_model_x';
  assert.throws(() => fromSessionEvent(other), /not the general codex bucket/);
});

// PR 65 review, finding 3: newest valid event by its own timestamp, guard applied to the fallback too
test('codex fallback picks the newest valid event by timestamp, not the newest file', async () => {
  const dir = tmp();
  try {
    const ev = (ts, used, limitId = 'codex') => { const e = structuredClone(SESSION_EVENT); e.timestamp = ts; e.payload.rate_limits.limit_id = limitId; e.payload.rate_limits.secondary.used_percent = used; return JSON.stringify(e); };
    writeFileSync(join(dir, 'later-file.jsonl'), `${ev('2026-12-12T07:00:00.000Z', 40)}\n`);           // newest file, oldest event
    writeFileSync(join(dir, 'earlier-file.jsonl'), `${ev('2026-12-12T13:58:00.000Z', 10)}\n${ev('2026-12-12T15:00:00.000Z', 99, 'gpt_model_x')}\n`);
    const old = new Date('2026-12-01T00:00:00Z'); utimesSync(join(dir, 'earlier-file.jsonl'), old, old);
    const doc = fromSessionEvent(newestSessionEvent(dir));
    assert.equal(doc.fetchedAt, '2026-12-12T13:58:00.000Z');
    assert.equal(weekly(doc).remainingPercent, 90);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// PR 65 review, finding 1
test('read-all leaves Antigravity out by default', () => {
  assert.deepEqual(READERS.map(([n]) => n), ['openai', 'grok']);
  assert.ok(OPTIONAL_READERS.antigravity);
});

// ---- Antigravity ---------------------------------------------------------------------------------------------------------
test('agy usage -> google-gemini and google-thirdparty, untrusted, disabled bucket skipped', () => {
  const docs = fromAgyUsage(AGY_USAGE, '2026-12-12T21:40:00.000Z');
  assert.deepEqual(docs.map(d => d.pool), ['google-gemini', 'google-thirdparty']);
  assert.ok(docs.every(d => d.confidence === CONFIDENCE_AGY && CONFIDENCE_AGY === 'cli-reported-untrusted'));
  const [gemini, third] = docs;
  assert.deepEqual(gemini.windows, [{ kind: 'seven_day', usedPercent: 100, remainingPercent: 0, resetsAt: '2026-12-13T22:15:01.000Z' }]);
  assert.equal(weekly(third).remainingPercent, 1.3276);
  assert.equal(third.windows.find(w => w.kind === 'five_hour').remainingPercent, 100);
});

test('agy usage output that shows a model turn or tokens is refused', () => {
  assert.throws(() => fromAgyUsage({ ...AGY_USAGE, num_turns: 1 }), /refusing/);
  assert.throws(() => fromAgyUsage({ ...AGY_USAGE, usage: { ...AGY_USAGE.usage, total_tokens: 12 } }), /refusing/);
  assert.throws(() => fromAgyUsage({ ...AGY_USAGE, status: 'ERROR' }), /did not succeed/);
});

test('antigravity reader runs exactly `agy usage --json`', async () => {
  const calls = [];
  const execFileFn = (exe, args, opts, cb) => { calls.push([exe, args]); cb(null, JSON.stringify(AGY_USAGE)); };
  const docs = await readAntigravity({ agyExe: 'agy.exe', execFileFn });
  assert.deepEqual(calls, [['agy.exe', ['usage', '--json']]]);
  assert.equal(docs.length, 2);
});

// ---- Grok ----------------------------------------------------------------------------------------------------------------
test('grok usage -> grok.json, cli-reported, pay-as-you-go copied for people to see', () => {
  const doc = fromGrokUsage(GROK_USAGE, '2026-12-12T21:40:00.000Z');
  assert.equal(doc.pool, 'grok');
  assert.equal(doc.confidence, 'cli-reported');
  assert.deepEqual(doc.windows, [{ kind: 'seven_day', usedPercent: 100, remainingPercent: 0, resetsAt: '2026-12-13T13:22:29.000Z' }]);
  assert.deepEqual(doc.payAsYouGo, { mode: 'unlimited', usedCents: 0 });
  assert.throws(() => fromGrokUsage({ ...GROK_USAGE, status: 'error' }), /did not return ok/);
});

test('grok reader runs exactly `grok usage --json`', async () => {
  const calls = [];
  const execFileFn = (exe, args, opts, cb) => { calls.push([exe, args]); cb(null, JSON.stringify(GROK_USAGE)); };
  await readGrok({ grokExe: 'grok.exe', execFileFn });
  assert.deepEqual(calls, [['grok.exe', ['usage', '--json']]]);
});

// ---- Hermes --------------------------------------------------------------------------------------------------------------
test('hermes usage -> anthropic.json from hermes-cli, cli-reported, Current week is the seven_day, Fable week kept apart, extra usage copied', () => {
  const doc = fromHermesUsage(HERMES_USAGE);
  assert.equal(doc.pool, 'anthropic');
  assert.equal(doc.source, 'hermes-cli');
  assert.equal(doc.confidence, 'cli-reported');
  assert.equal(doc.plan, 'unknown');
  assert.equal(doc.fetchedAt, '2026-12-13T16:07:41.721Z');
  assert.deepEqual(doc.windows, [
    { kind: 'seven_day', usedPercent: 0, remainingPercent: 100, resetsAt: '2026-12-20T16:00:00.495Z' },
    { kind: 'fable_week', usedPercent: 0, remainingPercent: 100, resetsAt: '2026-12-20T16:00:00.000Z' }]);
  assert.deepEqual(doc.extraUsage, { state: 'off', creditsSpent: { amount: 0, currency: 'USD' } });
});

test('hermes extra usage: on is reported as on, and missing details are unknown, never guessed as off', () => {
  assert.equal(extraUsageFrom(['Extra usage: on', 'Usage credits spent: 3.50 USD']).state, 'on');
  assert.deepEqual(extraUsageFrom(['Extra usage: on', 'Usage credits spent: 3.50 USD']).creditsSpent, { amount: 3.5, currency: 'USD' });
  assert.deepEqual(extraUsageFrom(undefined), { state: 'unknown', creditsSpent: null });
});

test('hermes usage that is unavailable or has no usable window is refused', () => {
  assert.throws(() => fromHermesUsage({ ...HERMES_USAGE, unavailable_reason: 'no credential' }), /unavailable/);
  assert.throws(() => fromHermesUsage({ ...HERMES_USAGE, windows: [{ label: 'Current week', used_percent: null }] }), /no usable window/);
  assert.throws(() => fromHermesUsage(null), /did not print/);
});

test('hermes reader runs `hermes usage --json` in the configured WSL distro, or directly with distro none', async () => {
  const calls = [];
  const execFileFn = (exe, args, opts, cb) => { calls.push([exe, args]); cb(null, JSON.stringify(HERMES_USAGE)); };
  await readHermes({ distro: 'hermes', execFileFn });
  await readHermes({ distro: 'other', hermes: '/opt/hermes/bin/hermes', wsl: 'C:\\Windows\\System32\\wsl.exe', execFileFn });
  await readHermes({ distro: 'none', hermes: 'hermes', execFileFn });
  assert.deepEqual(calls, [
    ['wsl.exe', ['-d', 'hermes', '--', 'sh', '-lc', 'exec "$@"', 'sh', 'hermes', 'usage', '--json']],
    ['C:\\Windows\\System32\\wsl.exe', ['-d', 'other', '--', 'sh', '-lc', 'exec "$@"', 'sh', '/opt/hermes/bin/hermes', 'usage', '--json']],
    ['hermes', ['usage', '--json']]]);
  assert.deepEqual(hermesCommand({ distro: '' }), { exe: 'hermes', args: ['usage', '--json'] });
});

// Marley, 13 Dec: Hermes is on Warwick's same Claude plan, so it is ONE pool. It stands in only when the main reading fails.
test('hermes writes anthropic.json only when the main anthropic reading is missing, stale, expired or our own fallback', async () => {
  const dir = tmp();
  try {
    const now = new Date('2026-12-13T17:00:00.000Z');
    const main = (fetchedAt, resetsAt = '2026-12-20T16:00:00.000Z') => writeFileSync(join(dir, 'anthropic.json'), JSON.stringify({
      pool: 'anthropic', source: 'claude-code-rate-limits', confidence: 'provider-reported', fetchedAt,
      windows: [{ kind: 'seven_day', usedPercent: 40, remainingPercent: 60, resetsAt }] }));
    let calls = 0;
    const fallbacks = [[FALLBACK_READERS[0][0], async () => { calls++; return fromHermesUsage(HERMES_USAGE, now.toISOString()); }, FALLBACK_READERS[0][2]]];
    const source = () => JSON.parse(readFileSync(join(dir, 'anthropic.json'), 'utf8')).source;

    main('2026-12-13T16:30:00.000Z');                                    // fresh main: hermes is not run, file untouched
    assert.deepEqual(await readAll(dir, [], { fallbacks, now: () => now }), [{ name: 'hermes', ok: true, skipped: true }]);
    assert.equal(calls, 0);
    assert.equal(source(), 'claude-code-rate-limits');

    main('2026-12-13T14:59:59.000Z');                                    // older than 2 hours: hermes stands in
    await readAll(dir, [], { fallbacks, now: () => now });
    assert.equal(calls, 1);
    assert.equal(source(), 'hermes-cli');
    assert.equal(mainAnthropicUsable(dir, now), false, 'our own fallback never counts as the main reading');

    main('2026-12-13T16:30:00.000Z', '2026-12-13T16:45:00.000Z');        // fresh but its week has reset
    assert.equal(mainAnthropicUsable(dir, now), false);
    rmSync(join(dir, 'anthropic.json'));                                  // missing
    assert.equal(mainAnthropicUsable(dir, now), false);
    writeFileSync(join(dir, 'anthropic.json'), '{not json');               // unreadable
    assert.equal(mainAnthropicUsable(dir, now), false);

    rmSync(join(dir, 'anthropic.json'));                                  // no main file: one anthropic pool, no hermes pool
    await readAll(dir, [], { fallbacks, now: () => now });
    const snap = buildSnapshot({ dir, now });
    assert.equal(snap.pools.filter(r => r.pool === 'anthropic').length, 1);
    assert.equal(snap.pools.find(r => r.pool === 'anthropic').source, 'hermes-cli');
    assert.ok(!snap.pools.some(r => r.pool === 'hermes'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- shared and end to end -------------------------------------------------------------------------------------------------
test('no window is ever guessed: bad percents are dropped, and a reading with none is refused', () => {
  assert.equal(windowFrom({ kind: 'seven_day', usedPercent: 120 }), null);
  assert.equal(windowFrom({ kind: 'seven_day', usedPercent: 'lots' }), null);
  assert.throws(() => reading({ pool: 'grok', source: 's', confidence: 'cli-reported', windows: [null] }), /no usable window/);
});

// Gravity, PR 93: the login shell runs the command from its positional args, so spaces and quotes stay literal.
const wrapperArgs = () => {
  const { args } = hermesCommand({ distro: 'hermes', hermes: 'printf' });
  return args.slice(args.indexOf('--') + 1);
};

test('the WSL command runs hermes through a login shell, with the command as positional args', () => {
  assert.deepEqual(wrapperArgs(), ['sh', '-lc', 'exec "$@"', 'sh', 'printf', 'usage', '--json']);
});

// The live run needs a POSIX sh on the host. Windows has none (the real call runs sh inside WSL), so skip it there.
test('the login-shell wrapper execs its positional args unchanged', {
  skip: process.platform === 'win32' ? 'no sh on Windows; the structure test above still runs' : false,
}, (t) => {
  const [sh, ...rest] = [...wrapperArgs().slice(0, 5), '%s|', 'a b', '"q"; echo pwned'];
  const r = spawnSync(sh, rest, { encoding: 'utf8' });
  if (r.error?.code === 'ENOENT') { t.skip('no sh on this host'); return; }
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'a b|"q"; echo pwned|');
});

// Gravity, PR 93: a fresh fetchedAt isn't enough; the main reading's seven_day window must be valid.
test('a fresh main anthropic.json with missing or invalid windows is not usable', () => {
  const dir = tmp();
  try {
    const now = new Date('2026-12-13T17:00:00.000Z');
    const fresh = '2026-12-13T16:30:00.000Z';
    const write = (windows) => writeFileSync(join(dir, 'anthropic.json'), JSON.stringify({
      pool: 'anthropic', source: 'claude-code-rate-limits', confidence: 'provider-reported', fetchedAt: fresh,
      ...(windows === undefined ? {} : { windows }) }));
    const good = { kind: 'seven_day', usedPercent: 40, remainingPercent: 60, resetsAt: '2026-12-20T16:00:00.000Z' };
    write([good]);
    assert.equal(mainAnthropicUsable(dir, now), true, 'a valid reading is usable');
    const bad = {
      'no windows': undefined,
      'windows not a list': { seven_day: good },
      'empty windows': [],
      'no seven_day window': [{ ...good, kind: 'five_hour' }],
      'null window': [null],
      'no percentages': [{ kind: 'seven_day', resetsAt: good.resetsAt }],
      'percentage out of range': [{ ...good, usedPercent: 140, remainingPercent: null }],
      'percentage not a number': [{ ...good, usedPercent: 'lots', remainingPercent: null }],
      'no resetsAt': [{ ...good, resetsAt: undefined }],
      'resetsAt unparseable': [{ ...good, resetsAt: 'next week' }],
      'resetsAt not a string': [{ ...good, resetsAt: 12345 }],
    };
    for (const [why, windows] of Object.entries(bad)) {
      write(windows);
      assert.equal(mainAnthropicUsable(dir, now), false, why);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Gravity, PR 93: a skipped fallback is not a success, so all real readers failing exits 1.
test('read-all exits 1 when every real reader failed, even if a fallback was skipped', async () => {
  const dir = tmp();
  try {
    const results = await readAll(dir, [
      ['openai', async () => { throw new Error('codex missing'); }],
      ['grok', async () => { throw new Error('grok missing'); }],
    ], { fallbacks: [['hermes', async () => { throw new Error('should not run'); }, () => false]] });
    assert.deepEqual(results.map(r => [r.name, r.ok, Boolean(r.skipped)]), [['openai', false, false], ['grok', false, false], ['hermes', true, true]]);
    assert.equal(exitCodeFor(results), 1);
    assert.equal(exitCodeFor([...results, { name: 'grok', pool: 'grok', ok: true }]), 0, 'one real success exits 0');
    assert.equal(exitCodeFor([]), 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('read-all keeps going when one reader fails, and writes nothing for it', async () => {
  const dir = tmp();
  try {
    const results = await readAll(dir, [
      ['openai', async () => fromAppServer(APP_SERVER_RESULT, '2026-12-12T21:40:00.000Z')],
      ['antigravity', async () => { throw new Error('agy missing'); }],
      ['grok', async () => fromGrokUsage(GROK_USAGE, '2026-12-12T21:40:00.000Z')],
    ], { fallbacks: [] });
    assert.deepEqual(results.map(r => r.ok), [true, false, true]);
    assert.equal(JSON.parse(readFileSync(join(dir, 'openai.json'), 'utf8')).pool, 'openai');
    assert.throws(() => readFileSync(join(dir, 'google-gemini.json')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('snapshot: an empty pool is not ranked first just because it resets soonest', () => {
  const dir = tmp();
  try {
    const at = '2026-12-12T21:40:00.000Z';
    writeReading(dir, fromGrokUsage(GROK_USAGE, at));                     // 0% left, resets in about 15 h
    writeReading(dir, fromAppServer(APP_SERVER_RESULT, at));              // 95% left, resets in about 6 days
    const snap = buildSnapshot({ dir, now: new Date('2026-12-12T22:00:00.000Z') });
    const order = snap.pools.map(r => r.pool);
    assert.ok(order.indexOf('openai') < order.indexOf('grok'));
    assert.equal(snap.pools.find(r => r.pool === 'grok').remainingPercent, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('snapshot: a reader file beats manual.json, and untrusted pools stay out of the use-first order', () => {
  const dir = tmp();
  try {
    const at = '2026-12-12T21:40:00.000Z';
    writeReading(dir, fromAppServer(APP_SERVER_RESULT, at));
    for (const d of fromAgyUsage(AGY_USAGE, at)) writeReading(dir, d);
    writeFileSync(join(dir, 'manual.json'), JSON.stringify({ pools: [
      { pool: 'openai', kind: 'seven_day', remainingPercent: 98, resetsAt: null, fetchedAt: '2026-12-12T11:57:00.000Z' },
      { pool: 'meta-muse', kind: 'seven_day', remainingPercent: 74, resetsAt: '2026-12-13T13:20:00.000Z', fetchedAt: at }] }));
    const snap = buildSnapshot({ dir, now: new Date('2026-12-12T22:00:00.000Z') });
    const row = (p) => snap.pools.find(r => r.pool === p);
    assert.equal(row('openai').remainingPercent, 95);
    assert.equal(row('openai').source, 'codex-app-server');
    assert.equal(row('google-thirdparty').confidence, 'cli-reported-untrusted');
    const order = snap.pools.map(r => r.pool);
    assert.ok(order.indexOf('openai') < order.indexOf('google-thirdparty'), 'untrusted pool ranks after a trusted one');
    assert.match(snap.summary, /google-thirdparty .*fresh, untrusted/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
