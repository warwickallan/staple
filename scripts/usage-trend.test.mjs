// Tests for scripts/usage-trend.mjs (GH-52, option B). Run: node --test scripts/usage-trend.test.mjs
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { USAGE_HISTORY_FILENAME, runSnapshot } from './usage-snapshot.mjs';
import { runReadAll } from './usage-readers/read-all.mjs';
import { formatTrend, parseHistory, poolTrend, trendWithCurrent, usageTrend } from './usage-trend.mjs';

const H = 3600 * 1000;
const T0 = Date.parse('2026-12-14T12:00:00.000Z');
const at = (hours) => new Date(T0 + hours * H).toISOString();
const RESET = '2026-12-20T16:00:00.000Z';
const row = (hours, pools) => ({ timestamp: at(hours), pools });
const p = (pool, used, resetsAt = RESET, window = 'seven_day') => ({ pool, usedPercent: used, remainingPercent: 100 - used, window, resetsAt });
const hist = (...rows) => parseHistory(rows.map((r) => JSON.stringify(r)).join('\n'));
const tmp = () => mkdtempSync(join(tmpdir(), 'usage-trend-'));

test('pace over the last 24h, projected to the reset', () => {
  // 10% -> 16% over 24h; 148h to reset at the newest row: 84 - 0.25*148 = 47.
  const h = hist(row(-30, [p('anthropic', 8)]), row(-24, [p('anthropic', 10)]), row(-12, [p('anthropic', 13)]), row(0, [p('anthropic', 16)]));
  const t = poolTrend(h, 'anthropic', new Date(T0));
  assert.equal(t.status, 'ok');
  assert.equal(t.spanHours, 24, 'the -30h row is outside the 24h window');
  assert.equal(t.usedPer24h, 6);
  assert.equal(t.hoursToReset, 148);
  assert.equal(t.projectedRemainingAtReset, 47);
  assert.equal(t.runsOutInHours, null);
  assert.equal(formatTrend([t]), 'anthropic +6%/24h, ~47% left at reset (6.2d)');
});

test('a pace that empties the pool before reset says when it runs out', () => {
  const reset = at(15);
  const h = hist(row(-10, [p('grok', 40, reset)]), row(0, [p('grok', 80, reset)]));   // 4%/h, 20% left -> 5h; reset in 15h
  const t = poolTrend(h, 'grok', new Date(T0));
  assert.equal(t.usedPer24h, 96);
  assert.equal(t.projectedRemainingAtReset, 0);
  assert.equal(t.runsOutInHours, 5);
  assert.equal(formatTrend([t]), 'grok +96%/24h (over 10h), runs out in ~5h, before reset (15h)', 'a span under 24h is named');
});

test('a reset between rows is never read as negative use: only the current period counts', () => {
  const old = at(-2), next = RESET;
  const h = hist(row(-20, [p('openai', 90, old)]), row(-1.5, [p('openai', 2, next)]), row(0, [p('openai', 5, next)]));
  const t = poolTrend(h, 'openai', new Date(T0));
  assert.equal(t.spanHours, 1.5);
  assert.equal(t.usedPer24h, 48);
  // A window change (five_hour -> seven_day) also starts a new period.
  const w = hist(row(-5, [p('openai', 50, RESET, 'five_hour')]), row(0, [p('openai', 5)]));
  assert.equal(poolTrend(w, 'openai', new Date(T0)).status, 'too-short');
});

// Real rows from the Beast (14 Dec): Hermes reports the same reset with millisecond jitter. Exact matching split them.
test('reset times that jitter by milliseconds are one period; a reset 10+ minutes away is a new one', () => {
  const real = parseHistory([
    '{"timestamp":"2026-12-14T04:22:53.746Z","pools":[{"pool":"anthropic","usedPercent":11,"remainingPercent":89,"window":"seven_day","resetsAt":"2026-12-20T16:00:00.215Z"}]}',
    '{"timestamp":"2026-12-14T06:51:30.261Z","pools":[{"pool":"anthropic","usedPercent":13,"remainingPercent":87,"window":"seven_day","resetsAt":"2026-12-20T16:00:00.285Z"}]}',
  ].join('\n'));
  const t = poolTrend(real, 'anthropic', new Date('2026-12-14T07:00:00.000Z'));
  assert.equal(t.status, 'ok');
  assert.equal(t.spanHours, 2.48);
  assert.equal(t.usedPer24h, 19.4);
  const moved = hist(row(-3, [p('anthropic', 10, '2026-12-20T15:49:00.000Z')]), row(0, [p('anthropic', 12)]));
  assert.equal(poolTrend(moved, 'anthropic', new Date(T0)).status, 'too-short');
});

test('no history, no reset, or less than an hour of history: no trend, nothing guessed', () => {
  const h = hist(row(-0.5, [p('grok', 10)]), row(0, [p('grok', 12), { pool: 'anthropic', usedPercent: 5, remainingPercent: 95, window: 'seven_day', resetsAt: null }]));
  const [anthropic, openai, grok] = usageTrend(h, new Date(T0), ['anthropic', 'openai', 'grok']);
  assert.equal(anthropic.status, 'no-reset');
  assert.equal(openai.status, 'no-history');
  assert.equal(grok.status, 'too-short');
  assert.equal(formatTrend([anthropic, openai, grok]), 'anthropic no trend (reset unknown); openai no trend; grok no trend yet (0.5h of history)');
});

// Elon, PR 145: countdowns run from the newest sample, so a stale history file overstated the time left.
test('a stale newest sample is named on the line; a fresh one adds nothing', () => {
  const h = hist(row(-24, [p('anthropic', 10)]), row(0, [p('anthropic', 16)]));
  const fresh = poolTrend(h, 'anthropic', new Date(T0 + 20 * 60 * 1000));
  assert.equal(fresh.sampleAt, new Date(T0).toISOString());
  assert.equal(fresh.sampleAgeHours, 0.33);
  assert.doesNotMatch(formatTrend([fresh]), /as of/);
  const stale = poolTrend(h, 'anthropic', new Date(T0 + 26 * H));
  assert.equal(stale.sampleAgeHours, 26);
  assert.match(formatTrend([stale]), /^anthropic \+6%\/24h, ~47% left at reset \(6\.2d\) \[as of 26h ago\]$/);
  const old = poolTrend(h, 'anthropic', new Date(T0 + 3 * 24 * H));
  assert.match(formatTrend([old]), /\[as of 3d ago\]$/);
  const short = poolTrend(hist(row(0, [p('anthropic', 16)])), 'anthropic', new Date(T0 + 5 * H));
  assert.equal(formatTrend([short]), 'anthropic no trend yet (0h of history) [as of 5h ago]');
});

// Elon, PR 145: the header's sample lines must be possible: remaining now = left at reset + pace x days to reset.
test('the sample lines in the file header are arithmetically possible', () => {
  const header = readFileSync(new URL('./usage-trend.mjs', import.meta.url), 'utf8').split('\n').slice(0, 12).join('\n');
  const samples = [...header.matchAll(/\+([\d.]+)%\/24h.*?~(\d+)% left at reset \(([\d.]+)d\)/g)];
  assert.ok(samples.length >= 1);
  for (const [line, pace, left, days] of samples) {
    const nowRemaining = Number(left) + Number(pace) * Number(days);
    assert.ok(nowRemaining <= 100, `${line} needs ${nowRemaining}% remaining now`);
  }
  for (const [line, pace, out, reset] of header.matchAll(/\+([\d.]+)%\/24h.*?runs out in ~([\d.]+)h, before reset \(([\d.]+)h\)/g)) {
    assert.ok(Number(out) < Number(reset), line);
    assert.ok((Number(pace) / 24) * Number(out) <= 100, line);
  }
});

test('flat use is a zero pace; a small drop in used (noise) is treated as zero, not negative', () => {
  const h = hist(row(-6, [p('anthropic', 20)]), row(0, [p('anthropic', 19.9)]));
  const t = poolTrend(h, 'anthropic', new Date(T0));
  assert.equal(t.usedPer24h, 0);
  assert.equal(t.projectedRemainingAtReset, 80.1);
});

test('rows in the future and bad lines are ignored', () => {
  const text = [
    JSON.stringify(row(-4, [p('anthropic', 10)])),
    '{not json',
    JSON.stringify({ timestamp: 'yesterday', pools: [] }),
    JSON.stringify({ timestamp: at(-2) }),
    JSON.stringify(row(0, [p('anthropic', 12)])),
    JSON.stringify(row(5, [p('anthropic', 99)])),
  ].join('\n');
  const h = parseHistory(text);
  assert.equal(h.length, 3);
  const t = poolTrend(h, 'anthropic', new Date(T0));
  assert.equal(t.usedPer24h, 12, '2% over 4h; the +5h row is after now');
});

test('trendWithCurrent counts this run\'s own row once, before it is appended', () => {
  const dir = tmp();
  try {
    const path = join(dir, USAGE_HISTORY_FILENAME);
    writeFileSync(path, `${JSON.stringify(row(-12, [p('anthropic', 10)]))}\n`);
    const current = row(0, [p('anthropic', 13)]);
    const { trend, trendSummary } = trendWithCurrent(path, current, new Date(T0));
    assert.equal(trend.find((t) => t.pool === 'anthropic').usedPer24h, 6);
    assert.match(trendSummary, /^anthropic \+6%\/24h/);
    writeFileSync(path, `${JSON.stringify(row(-12, [p('anthropic', 10)]))}\n${JSON.stringify(current)}\n`);
    assert.equal(trendWithCurrent(path, current, new Date(T0)).trend[0].usedPer24h, 6, 'not counted twice');
    assert.equal(trendWithCurrent(join(dir, 'missing.jsonl'), current, new Date(T0)).trend[0].status, 'too-short');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('runSnapshot writes trend and trendSummary into snapshot.json and still prints only the one summary line', () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, 'anthropic.json'), JSON.stringify({
      pool: 'anthropic', source: 'claude-code-rate-limits', confidence: 'provider-reported', fetchedAt: at(0),
      windows: [{ kind: 'seven_day', usedPercent: 16, remainingPercent: 84, resetsAt: RESET }] }));
    writeFileSync(join(dir, USAGE_HISTORY_FILENAME), `${JSON.stringify(row(-24, [p('anthropic', 10)]))}\n`);
    const lines = [];
    const r = runSnapshot(['--dir', dir], { now: new Date(T0), log: (l) => lines.push(l) });
    assert.deepEqual(lines, [r.snapshot.summary]);
    assert.match(r.snapshot.trendSummary, /^anthropic \+6%\/24h, ~47% left at reset \(6\.2d\); openai no trend;/);
    const written = JSON.parse(readFileSync(join(dir, 'snapshot.json'), 'utf8'));
    assert.equal(written.trendSummary, r.snapshot.trendSummary);
    assert.equal(written.trend.find((t) => t.pool === 'anthropic').projectedRemainingAtReset, 47);
    assert.equal(readFileSync(join(dir, USAGE_HISTORY_FILENAME), 'utf8').trim().split('\n').length, 2, 'history still appended once');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('read-all prints the trend line after the summary, using --usage-history when given', async () => {
  const dir = tmp();
  try {
    const historyPath = join(dir, 'elsewhere', 'h.jsonl');
    const reading = {
      pool: 'anthropic', source: 'test', confidence: 'provider-reported', fetchedAt: at(0),
      windows: [{ kind: 'seven_day', usedPercent: 16, remainingPercent: 84, resetsAt: RESET }] };
    const readers = [['anthropic-test', async () => reading]];
    // History from 24h earlier; this run sees the pace.
    mkdirSync(join(dir, 'elsewhere'));
    writeFileSync(historyPath, `${JSON.stringify(row(-24, [p('anthropic', 10)]))}\n`);
    const lines = [];
    await runReadAll(['--dir', dir, '--usage-history', historyPath], { readers, fallbacks: [], now: new Date(T0), log: (l) => lines.push(l) });
    assert.match(lines.at(-1), /^trend: anthropic \+6%\/24h, ~47% left at reset \(6\.2d\)/);
    assert.equal(readFileSync(historyPath, 'utf8').trim().split('\n').length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
