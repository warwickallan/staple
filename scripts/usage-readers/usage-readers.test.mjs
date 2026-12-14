import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { buildSnapshot, USAGE_HISTORY_FILENAME } from '../usage-snapshot.mjs';
import { CONFIDENCE_AGY, fromAgyUsage, readAntigravity } from './antigravity.mjs';
import { ALLOWED_METHODS, fromAppServer, fromSessionEvent, newestSessionEvent, readAppServer, readOpenAI } from './codex.mjs';
import { fromGrokUsage, readGrok } from './grok.mjs';
import { reading, windowFrom, writeReading } from './lib.mjs';
import { OPTIONAL_READERS, READERS, readAll, runReadAll } from './read-all.mjs';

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

function fakeAppServer({ answer = true, result = APP_SERVER_RESULT } = {}) {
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
      if (m.method === 'account/rateLimits/read') child.stdout.write(`${JSON.stringify({ id: m.id, result })}\n`);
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

test('codex uses the session shared window but retains app-server metered provenance', async () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, 'rollout.jsonl'), `${JSON.stringify(SESSION_EVENT)}\n`);
    const appResult = { rateLimitsByLimitId: {
      'meter-bucket-1': { limitId: 'meter-bucket-1', primary: { usedPercent: 25, windowDurationMins: 300 } },
    } };
    const doc = await readOpenAI({
      codexExe: 'codex.exe', sessionsDir: dir, spawnFn: fakeAppServer({ result: appResult }).spawnFn,
    });
    assert.equal(doc.source, 'codex-session-log');
    assert.equal(weekly(doc).remainingPercent, 95);
    assert.equal(doc.meteredLimits[0].id, 'meter-bucket-1');
    assert.equal(doc.meteredLimits[0].source, 'codex-app-server');
    assert.equal(doc.meteredLimits[0].confidence, 'provider-reported');
    assert.notEqual(doc.meteredLimits[0].fetchedAt, doc.fetchedAt);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('codex keeps session fallback when app-server has neither a shared window nor metered windows', async () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, 'rollout.jsonl'), `${JSON.stringify(SESSION_EVENT)}\n`);
    const doc = await readOpenAI({
      codexExe: 'codex.exe', sessionsDir: dir,
      spawnFn: fakeAppServer({ result: { rateLimitsByLimitId: { codex: {} } } }).spawnFn,
    });
    assert.equal(doc.source, 'codex-session-log');
    assert.equal(weekly(doc).remainingPercent, 95);
    assert.equal(doc.meteredLimits, 'unknown');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// PR 65 review, finding 2 (guard and test ported from Rook's aa8880ae)
test('codex uses only the general codex bucket for the shared pool', () => {
  const general = APP_SERVER_RESULT.rateLimitsByLimitId.codex;
  const preferred = fromAppServer({ rateLimits: { limitId: 'codex_other', primary: { usedPercent: 0, windowDurationMins: 10080 } },
    rateLimitsByLimitId: { codex: general } }, '2026-12-12T21:40:00.000Z');
  assert.equal(weekly(preferred).remainingPercent, 95);
  assert.throws(() => fromAppServer({ rateLimits: { ...general, limitId: 'agent_other' } }, '2026-12-12T21:40:00.000Z'), /no general codex bucket/);
  assert.equal(weekly(fromAppServer({ rateLimits: { ...general, limitId: undefined } }, '2026-12-12T21:40:00.000Z')).remainingPercent, 95);
  const other = structuredClone(SESSION_EVENT); other.payload.rate_limits.limit_id = 'gpt_model_x';
  assert.throws(() => fromSessionEvent(other), /not the general codex bucket/);
});

test('codex keeps opaque metered limit IDs separate and uses only an explicit model slug', () => {
  const modelResult = structuredClone(APP_SERVER_RESULT);
  modelResult.rateLimitsByLimitId['gpt-5.1'] = {
    limitId: 'gpt-5.1', normalModelSlug: 'gpt-5.1',
    primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1797130213 },
    secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1797654043 },
  };
  modelResult.rateLimitsByLimitId['gpt-5.2'] = {
    limitId: 'gpt-5.2', primary: { usedPercent: 35, windowDurationMins: 300, resetsAt: 1797130213 },
  };
  modelResult.rateLimitsByLimitId.codex_other = {
    limitId: 'codex', primary: { usedPercent: 99, windowDurationMins: 300 },
  };
  const doc = fromAppServer(modelResult, '2026-12-12T21:40:00.000Z');
  assert.deepEqual(doc.capacityScope, { kind: 'shared', id: 'codex', model: 'unknown' });
  assert.deepEqual(doc.meteredLimits, [{ id: 'gpt-5.1', model: 'gpt-5.1', windows: [
    { kind: 'five_hour', usedPercent: 25, remainingPercent: 75, resetsAt: '2026-12-13T02:50:13.000Z' },
    { kind: 'seven_day', usedPercent: 40, remainingPercent: 60, resetsAt: '2026-12-19T04:20:43.000Z' },
  ], source: 'codex-app-server', confidence: 'provider-reported', fetchedAt: '2026-12-12T21:40:00.000Z' }, { id: 'gpt-5.2', model: 'unknown', windows: [
    { kind: 'five_hour', usedPercent: 35, remainingPercent: 65, resetsAt: '2026-12-13T02:50:13.000Z' },
  ], source: 'codex-app-server', confidence: 'provider-reported', fetchedAt: '2026-12-12T21:40:00.000Z' }]);
  assert.equal(fromSessionEvent(SESSION_EVENT).meteredLimits, 'unknown');
});

test('codex app-server preserves metered limits when the shared quota is missing', () => {
  const doc = fromAppServer({ rateLimitsByLimitId: {
    'gpt-5.1': { limitId: 'gpt-5.1', primary: { usedPercent: 25, windowDurationMins: 300 } },
  } }, '2026-12-12T21:40:00.000Z');
  assert.deepEqual(doc.windows, []);
  assert.equal(doc.capacityScope, 'unknown');
  assert.equal(doc.meteredLimits[0].id, 'gpt-5.1');
  assert.throws(() => fromAppServer({ rateLimitsByLimitId: { codex: {} } }, '2026-12-12T21:40:00.000Z'), /no general codex bucket/);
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
  assert.deepEqual(gemini.capacityScope, {
    kind: 'shared', id: 'gemini-models', group: 'Gemini Models', model: 'unknown',
    bucketIds: ['gemini-weekly'],
  });
  assert.equal(gemini.meteredLimits, 'unknown');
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

// ---- shared and end to end -------------------------------------------------------------------------------------------------
test('no window is ever guessed: bad percents are dropped, and a reading with none is refused', () => {
  assert.equal(windowFrom({ kind: 'seven_day', usedPercent: 120 }), null);
  assert.equal(windowFrom({ kind: 'seven_day', usedPercent: 'lots' }), null);
  assert.throws(() => reading({ pool: 'grok', source: 's', confidence: 'cli-reported', windows: [null] }), /no usable window/);
});

test('read-all keeps going when one reader fails, and writes nothing for it', async () => {
  const dir = tmp();
  try {
    const results = await readAll(dir, [
      ['openai', async () => fromAppServer(APP_SERVER_RESULT, '2026-12-12T21:40:00.000Z')],
      ['antigravity', async () => { throw new Error('agy missing'); }],
      ['grok', async () => fromGrokUsage(GROK_USAGE, '2026-12-12T21:40:00.000Z')],
    ]);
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

test('snapshot keeps metered limits visible while a missing shared quota stays unknown', () => {
  const dir = tmp();
  try {
    const doc = fromAppServer({ rateLimitsByLimitId: {
      'limit-bucket-7': { limitId: 'limit-bucket-7', primary: { usedPercent: 35, windowDurationMins: 300 } },
    } }, '2026-12-12T21:40:00.000Z');
    writeReading(dir, doc);
    const snap = buildSnapshot({ dir, now: new Date('2026-12-12T22:00:00.000Z') });
    const openai = snap.pools.find((row) => row.pool === 'openai');
    assert.equal(openai.remainingPercent, 'unknown');
    assert.equal(openai.capacityScope, 'unknown');
    assert.equal(openai.confidence, 'provider-reported');
    assert.deepEqual(openai.meteredLimits, [{
      id: 'limit-bucket-7', model: 'unknown',
      windows: [{ kind: 'five_hour', remainingPercent: 65, resetsAt: 'unknown' }],
      source: 'codex-app-server', confidence: 'provider-reported', fetchedAt: '2026-12-12T21:40:00.000Z', stale: false,
    }]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('snapshot: a reader file beats manual.json, and untrusted pools stay out of the use-first order', () => {
  const dir = tmp();
  try {
    const at = '2026-12-12T21:40:00.000Z';
    const modelResult = structuredClone(APP_SERVER_RESULT);
    modelResult.rateLimitsByLimitId['gpt-5.1'] = {
      limitId: 'gpt-5.1', primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1797130213 },
    };
    writeReading(dir, fromAppServer(modelResult, at));
    for (const d of fromAgyUsage(AGY_USAGE, at)) writeReading(dir, d);
    writeFileSync(join(dir, 'manual.json'), JSON.stringify({ pools: [
      { pool: 'openai', kind: 'seven_day', remainingPercent: 98, resetsAt: null, fetchedAt: '2026-12-12T11:57:00.000Z' },
      { pool: 'meta-muse', kind: 'seven_day', remainingPercent: 74, resetsAt: '2026-12-13T13:20:00.000Z', fetchedAt: at }] }));
    const snap = buildSnapshot({ dir, now: new Date('2026-12-12T22:00:00.000Z') });
    const row = (p) => snap.pools.find(r => r.pool === p);
    assert.equal(row('openai').remainingPercent, 95);
    assert.equal(row('openai').source, 'codex-app-server');
    assert.deepEqual(row('openai').capacityScope, {
      kind: 'shared', id: 'codex', group: 'unknown', model: 'unknown', bucketIds: [],
    });
    assert.deepEqual(row('openai').meteredLimits, [{
      id: 'gpt-5.1',
      model: 'unknown',
      windows: [{ kind: 'five_hour', remainingPercent: 75, resetsAt: '2026-12-13T02:50:13.000Z' }],
      source: 'codex-app-server', confidence: 'provider-reported', fetchedAt: at, stale: false,
    }]);
    assert.equal(row('google-thirdparty').confidence, 'cli-reported-untrusted');
    assert.deepEqual(row('google-thirdparty').capacityScope, {
      kind: 'shared', id: 'claude-and-gpt-models', group: 'Claude and GPT models', model: 'unknown',
      bucketIds: ['3p-weekly', '3p-5h'],
    });
    const order = snap.pools.map(r => r.pool);
    assert.ok(order.indexOf('openai') < order.indexOf('google-thirdparty'), 'untrusted pool ranks after a trusted one');
    assert.match(snap.summary, /google-thirdparty .*fresh, untrusted/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('runReadAll writes snapshot.json, appends usage-history.jsonl per run, and honors --no-history / --dry-run', async () => {
  const dir = tmp();
  try {
    const t1 = new Date('2026-12-12T22:00:00.000Z');
    const t2 = new Date('2026-12-12T23:00:00.000Z');
    let grokUsed = 40;
    const readers = [
      ['openai', async () => fromAppServer(APP_SERVER_RESULT, t1.toISOString())],
      ['grok', async () => fromGrokUsage({ ...GROK_USAGE, usedPercent: grokUsed }, t1.toISOString())],
    ];
    const r1 = await runReadAll(['--dir', dir], { readers, now: t1, log: () => {} });
    assert.equal(r1.exitCode, 0);
    assert.equal(r1.written, true);
    grokUsed = 55;
    const r2 = await runReadAll(['--dir', dir], { readers, now: t2, log: () => {} });
    assert.equal(r2.exitCode, 0);
    const historyFile = join(dir, USAGE_HISTORY_FILENAME);
    const rows = readFileSync(historyFile, 'utf8').trimEnd().split('\n').map(l => JSON.parse(l));
    assert.equal(rows.length, 2);
    assert.equal(rows[0].pools.find(p => p.pool === 'grok').usedPercent, 40);
    assert.equal(rows[1].pools.find(p => p.pool === 'grok').usedPercent, 55);

    const beforeNoHist = readFileSync(historyFile, 'utf8');
    await runReadAll(['--dir', dir, '--no-history'], { readers, now: t2, log: () => {} });
    assert.equal(readFileSync(historyFile, 'utf8'), beforeNoHist);

    const dryDir = tmp();
    try {
      const dryRes = await runReadAll(['--dir', dryDir, '--dry-run'], { readers, now: t1, log: () => {} });
      assert.equal(dryRes.written, false);
      assert.throws(() => readFileSync(join(dryDir, 'openai.json')));
      assert.throws(() => readFileSync(join(dryDir, 'snapshot.json')));
      assert.throws(() => readFileSync(join(dryDir, USAGE_HISTORY_FILENAME)));
    } finally { rmSync(dryDir, { recursive: true, force: true }); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
