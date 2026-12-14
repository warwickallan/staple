// GH-52 readers-complete (part of #52, #10): Antigravity in read-all by default, with a rerunnable no-model-call proof;
// Codex keeps the provider's reset credits. Run: node --test scripts/usage-readers/readers-complete.test.mjs
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildSnapshot } from '../usage-snapshot.mjs';
import { ALLOWED_ENDPOINTS, checkAgyRun, endpointsFromAgyLog } from './agy-no-model-call.mjs';
import { CONFIDENCE_AGY, fromAgyUsage } from './antigravity.mjs';
import { writeReading } from './lib.mjs';
import { fromAppServer, readOpenAI, resetCreditsOf } from './codex.mjs';
import { READERS, runReadAll } from './read-all.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'readers-complete-'));

// ---- Antigravity -------------------------------------------------------------------------------------------------------
// The URL lines of a real `agy --log-file <f> usage --json` run (agy 1.5.30, HP, 14 Dec 2026); other lines are dropped
// because they carry the signed-in account. The empty "Resolved target URL" lines are RemoteControl config, not calls.
const AGY_LOG = [
  'I1214 13:19:22.978287     291 http_helpers.go:816] URL: https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist Trace: 0xd14281a2d2a692f5',
  'I1214 13:19:23.357329     293 http_helpers.go:816] URL: https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels Trace: 0xa68aa581463d00c9',
  'I1214 13:19:23.851734     339 http_helpers.go:816] URL: https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist Trace: 0x8b2b3f867006a444',
  'I1214 13:19:24.063152     145 server.go:7985] [RemoteControl] Resolved target URL: "" (enterprise=false)',
  'I1214 13:19:24.496849     359 http_helpers.go:816] URL: https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist Trace: 0xd5d1d53a4267d0e8',
].join('\n');
const AGY_DOC = { status: 'SUCCESS', num_turns: 0, usage: { total_tokens: 0 } };

test('read-all runs Antigravity by default, and it is app-checked (Warwick matched it with the app, 14 Dec)', () => {
  assert.deepEqual(READERS.map(([n]) => n), ['openai', 'grok', 'antigravity']);
  assert.equal(CONFIDENCE_AGY, 'cli-reported-app-checked');
});

// The numbers Warwick read in the Antigravity app on 14 Dec (~14:00Z), as agy reports them.
const AGY_14DEC = { status: 'SUCCESS', num_turns: 0, usage: { total_tokens: 0 }, command: { data: { groups: [
  { name: 'Gemini Models', buckets: [
    { id: 'g-weekly', window: 'weekly', remaining_fraction: 0.723767, reset_time: '2026-12-20T11:00:00Z' },
    { id: 'g-5h', window: '5h', remaining_fraction: 1 }] },
  { name: 'Claude and GPT models', buckets: [
    { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.940008, reset_time: '2026-12-17T14:00:00Z' },
    { id: '3p-5h', window: '5h', remaining_fraction: 1 }] }] } } };

test('app-checked Antigravity pools enter the use-first order and are not labelled untrusted', () => {
  const dir = tmp();
  for (const d of fromAgyUsage(AGY_14DEC, '2026-12-14T14:00:00.000Z')) writeReading(dir, d);
  const snap = buildSnapshot({ dir, now: new Date('2026-12-14T14:05:00.000Z') });
  const row = (p) => snap.pools.find(r => r.pool === p);
  assert.equal(row('google-gemini').remainingPercent, 72.3767);
  assert.equal(row('google-thirdparty').remainingPercent, 94.0008);
  assert.equal(row('google-gemini').confidence, 'cli-reported-app-checked');
  assert.doesNotMatch(snap.summary, /untrusted/);
  // ranked among usable pools: both ahead of every unknown pool, not pushed to the back as untrusted ones are
  const order = snap.pools.map(r => r.pool);
  const firstUnknown = snap.pools.findIndex(r => typeof r.remainingPercent !== 'number');
  assert.ok(order.indexOf('google-gemini') < firstUnknown && order.indexOf('google-thirdparty') < firstUnknown);
  // the same readings marked untrusted are labelled so
  for (const d of fromAgyUsage(AGY_14DEC, '2026-12-14T14:00:00.000Z')) writeReading(dir, { ...d, confidence: 'cli-reported-untrusted' });
  assert.match(buildSnapshot({ dir, now: new Date('2026-12-14T14:05:00.000Z') }).summary, /google-gemini [^;]*untrusted/);
});

test('--with antigravity still works and runs the reader once, not twice', async () => {
  let calls = 0;
  const dir = tmp();
  const readers = [['antigravity', async () => { calls++; throw new Error('stub'); }]];
  await runReadAll(['--dir', dir, '--with', 'antigravity', '--dry-run'], {
    readers, optionalReaders: { antigravity: readers[0][1] }, fallbacks: [], log: () => {},
  });
  assert.equal(calls, 1);
});

test('agy proof: the real agy usage log shows only quota and model-list reads', () => {
  assert.deepEqual(Object.fromEntries(endpointsFromAgyLog(AGY_LOG)),
    { 'v1internal:loadCodeAssist': 3, 'v1internal:fetchAvailableModels': 1 });
  const res = checkAgyRun(AGY_LOG, AGY_DOC);
  assert.equal(res.ok, true, res.problems.join('; '));
  assert.deepEqual(ALLOWED_ENDPOINTS, ['v1internal:loadCodeAssist', 'v1internal:fetchAvailableModels']);
});

test('agy proof fails on a model call, on reported tokens, and on an empty log', () => {
  const withModel = `${AGY_LOG}\nI1214 http_helpers.go:816] URL: https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse Trace: 0x1`;
  const r1 = checkAgyRun(withModel, AGY_DOC);
  assert.equal(r1.ok, false);
  assert.deepEqual(r1.problems, ['unexpected call: v1internal:streamGenerateContent']);
  assert.equal(checkAgyRun(AGY_LOG, { num_turns: 1, usage: { total_tokens: 0 } }).ok, false);
  assert.equal(checkAgyRun(AGY_LOG, { num_turns: 0, usage: { total_tokens: 12 } }).ok, false);
  const empty = checkAgyRun('I1214 server.go] Resolved target URL: "" (enterprise=false)', AGY_DOC);
  assert.deepEqual(empty.problems, ['agy logged no HTTP calls, so this run proves nothing']);
});

// ---- Codex -------------------------------------------------------------------------------------------------------------
// account/rateLimits/read on the HP, 14 Dec 2026. One weekly window (secondary) plus one granted reset credit: the
// credit is the "second weekly reset" the Codex app shows. The credit id, description and account id are left out.
const RESULT = {
  ordinaryUsageAllowed: true,
  rateLimits: { limitId: 'codex', primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1797272328 },
    secondary: { usedPercent: 94, windowDurationMins: 10080, resetsAt: 1797654043 }, planType: 'plus' },
  rateLimitsByLimitId: { codex: { limitId: 'codex', primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1797272328 },
    secondary: { usedPercent: 94, windowDurationMins: 10080, resetsAt: 1797654043 }, planType: 'plus' } },
  rateLimitResetCredits: { availableCount: 1, credits: [{
    id: 'RateLimitResetCredit_x', resetType: 'codexRateLimits', status: 'available', grantedAt: 1795674072,
    expiresAt: 1798266072, title: 'Full reset (Weekly + 5 hr)', description: 'free text we do not keep',
  }] },
};
const CREDITS = { available: 1, credits: [{
  type: 'codexRateLimits', status: 'available', title: 'Full reset (Weekly + 5 hr)',
  grantedAt: '2026-11-26T06:21:12.000Z', expiresAt: '2026-12-26T06:21:12.000Z',
}] };

test('codex keeps both windows and the reset credit, labelled, with no id or description', () => {
  const doc = fromAppServer(RESULT, '2026-12-14T13:00:00.000Z');
  assert.deepEqual(doc.windows.map(w => [w.kind, w.remainingPercent]), [['five_hour', 100], ['seven_day', 6]]);
  assert.deepEqual(doc.resetCredits, CREDITS);
  assert.equal(JSON.stringify(doc).includes('RateLimitResetCredit_x'), false);
  assert.equal(JSON.stringify(doc).includes('free text'), false);
});

test('codex: no reset-credit field when the provider sends none; bad credit fields become unknown, never guessed', () => {
  const { rateLimitResetCredits, ...without } = RESULT;
  assert.equal('resetCredits' in fromAppServer(without, '2026-12-14T13:00:00.000Z'), false);
  assert.equal(resetCreditsOf(null), null);
  assert.equal(resetCreditsOf([]), null);
  assert.deepEqual(resetCreditsOf({ credits: [{ status: 'available', resetType: 'bad type!', expiresAt: 'soon' }, { status: 'used' }] }), {
    available: 1,
    credits: [
      { type: 'unknown', status: 'available', title: '', grantedAt: null, expiresAt: null },
      { type: 'unknown', status: 'used', title: '', grantedAt: null, expiresAt: null },
    ],
  });
  assert.equal(resetCreditsOf({ availableCount: 0, credits: [] }).available, 0);
});

test('codex session-log fallback keeps the app-server reset credits', async () => {
  const sessions = tmp();
  const ev = { timestamp: '2026-12-14T12:00:00.000Z', type: 'event_msg', payload: { type: 'token_count', rate_limits: {
    limit_id: 'codex', primary: { used_percent: 10, window_minutes: 300, resets_at: 1797272328 },
    secondary: { used_percent: 94, window_minutes: 10080, resets_at: 1797654043 }, plan_type: 'plus' } } };
  writeFileSync(join(sessions, 's.jsonl'), `${JSON.stringify(ev)}\n`);
  const noShared = { ...RESULT, rateLimits: null, rateLimitsByLimitId: { other: { limitId: 'other',
    primary: { usedPercent: 50, windowDurationMins: 300, resetsAt: 1797272328 } } } };
  const spawnFn = fakeAppServer(noShared);
  const doc = await readOpenAI({ codexExe: 'codex', sessionsDir: sessions, spawnFn });
  assert.equal(doc.source, 'codex-session-log');
  assert.deepEqual(doc.resetCredits, CREDITS);
});

function fakeAppServer(result) {
  return () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stdin = { write: (line) => {
      const m = JSON.parse(line);
      if (m.id === 1) child.stdout.write(`${JSON.stringify({ id: 1, result: {} })}\n`);
      if (m.id === 2) child.stdout.write(`${JSON.stringify({ id: 2, result })}\n`);
    } };
    child.kill = () => {};
    return child;
  };
}

test('snapshot carries the reset credit and the summary mentions it; it never changes the percentage', () => {
  const dir = tmp();
  const doc = fromAppServer(RESULT, '2026-12-14T13:00:00.000Z');
  writeFileSync(join(dir, 'openai.json'), JSON.stringify(doc));
  const snap = buildSnapshot({ dir, now: new Date('2026-12-14T13:05:00.000Z') });
  const openai = snap.pools.find(p => p.pool === 'openai');
  assert.equal(openai.remainingPercent, 6);
  assert.deepEqual(openai.resetCredits, CREDITS);
  assert.match(snap.summary, /openai [^;]*\+1 reset credit(;|$)/);
  // a pool file without credits gets no field and no summary text
  writeFileSync(join(dir, 'openai.json'), JSON.stringify({ ...doc, resetCredits: undefined }));
  const plain = buildSnapshot({ dir, now: new Date('2026-12-14T13:05:00.000Z') });
  assert.equal('resetCredits' in plain.pools.find(p => p.pool === 'openai'), false);
  assert.doesNotMatch(plain.summary, /reset credit/);
  assert.equal(JSON.parse(readFileSync(join(dir, 'openai.json'), 'utf8')).pool, 'openai');
});
