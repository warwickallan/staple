import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { defaultUsageDir } from './usage-dir.mjs';
import {
  DEFAULT_USAGE_DIR, DEFAULT_USAGE_HISTORY, POOLS, PRICES_GBP_PER_MONTH, STALE_AFTER_MS, USAGE_HISTORY_FILENAME,
  appendUsageHistory, buildHistoryEntry, buildSnapshot, parseSnapshotArgs, runSnapshot,
  PRICE_CHANGES, pricesOn, usageDir, valueLeftGBP, writeSnapshot,
} from './usage-snapshot.mjs';

const script = fileURLToPath(new URL('./usage-snapshot.mjs', import.meta.url));
const repoRoot = dirname(dirname(script));
const NOW = new Date('2026-12-12T15:00:00.000Z');

test('monthly prices: Claude £200, OpenAI £100, Grok £30, and one £60 Antigravity plan shared by its two allowances', () => {
  assert.equal(PRICES_GBP_PER_MONTH.anthropic, 200);
  assert.equal(PRICES_GBP_PER_MONTH.openai, 100);
  assert.equal(PRICES_GBP_PER_MONTH.grok, 30);
  assert.equal(PRICES_GBP_PER_MONTH['meta-muse'], 0);
  // google-gemini and google-thirdparty (Claude/GPT) are two allowances on ONE £60 plan: together £60, never £120.
  assert.equal(PRICES_GBP_PER_MONTH['google-gemini'] + PRICES_GBP_PER_MONTH['google-thirdparty'], 60);
  assert.equal(PRICES_GBP_PER_MONTH['google-gemini'], 30);
  assert.equal(PRICES_GBP_PER_MONTH['google-thirdparty'], 30);
});

test('a day keeps the price it had: OpenAI and Antigravity change on 26 December 2026, and nothing before it moves', () => {
  const four = (when) => { const p = pricesOn(when); return [p.anthropic, p.openai, p.grok, p['google-gemini'] + p['google-thirdparty']]; };
  assert.deepEqual(four(new Date('2026-11-01T00:00:00Z')), [200, 20, 30, 80]);
  assert.deepEqual(four(new Date('2026-12-25T23:59:59.999Z')), [200, 20, 30, 80]);
  assert.deepEqual(four(Date.parse('2026-12-26T00:00:00Z')), [200, 100, 30, 60]);
  assert.deepEqual(pricesOn(new Date('2027-02-01T00:00:00Z')), PRICES_GBP_PER_MONTH);
  for (const c of PRICE_CHANGES) assert.deepEqual(Object.keys(c.prices), Object.keys(PRICES_GBP_PER_MONTH), 'every change prices every plan');
  assert.deepEqual(PRICE_CHANGES.map((c) => c.from), PRICE_CHANGES.map((c) => c.from).toSorted((a, b) => (a ?? '').localeCompare(b ?? '')), 'oldest first');
});

test('money left is worked out at the price on the day of the snapshot', () => {
  for (const [day, price] of [['2026-12-25', 20], ['2026-12-26', 100]]) {
    const dir = tempDir();
    try {
      writeFileSync(join(dir, 'openai.json'), JSON.stringify({ pool: 'openai', source: 'test', fetchedAt: `${day}T11:00:00.000Z`, confidence: 'live', windows: [{ kind: 'seven_day', usedPercent: 50, resetsAt: '2026-12-30T00:00:00.000Z' }] }));
      const row = pool(buildSnapshot({ dir, now: new Date(`${day}T12:00:00.000Z`) }), 'openai');
      assert.equal(row.priceGBPPerMonth, price); assert.equal(row.valueLeftGBP, valueLeftGBP(price, 50));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'usage-snapshot-'));
}

function writeJson(dir, name, value) {
  writeFileSync(join(dir, name), `${JSON.stringify(value, null, 2)}\n`);
}

function anthropic(extra = {}, window = {}) {
  return {
    pool: 'anthropic',
    source: 'claude-code-rate-limits',
    confidence: 'provider-reported',
    fetchedAt: new Date(NOW.getTime() - 30 * 60 * 1000).toISOString(),
    windows: [{
      kind: 'seven_day', usedPercent: 91, remainingPercent: 9, resetsAt: '2026-12-13T16:00:00.000Z', ...window,
    }],
    ...extra,
  };
}

function pool(snapshot, name) {
  return snapshot.pools.find(entry => entry.pool === name);
}

test('weekly value is the monthly price divided by 4.33, times the remaining fraction', () => {
  // 200 / 4.33 * 0.09 = 4.157... pounds, which is 416 pence.
  assert.equal(valueLeftGBP(200, 9), 4.16);
  assert.equal(valueLeftGBP(20, 100), 4.62);
});

test('a fresh anthropic weekly reading keeps its figures and prefers seven_day', () => {
  const dir = tempDir();
  try {
    const doc = anthropic();
    doc.windows.unshift({ kind: 'five_hour', usedPercent: 99, remainingPercent: 1, resetsAt: '2026-12-12T18:00:00.000Z' });
    writeJson(dir, 'anthropic.json', doc);
    const snapshot = buildSnapshot({ dir, now: NOW });
    const row = pool(snapshot, 'anthropic');
    assert.equal(row.remainingPercent, 9);
    assert.equal(row.resetsAt, '2026-12-13T16:00:00.000Z');
    assert.equal(row.source, 'claude-code-rate-limits');
    assert.equal(row.fetchedAt, doc.fetchedAt);
    assert.equal(row.confidence, 'provider-reported');
    assert.equal(row.stale, false);
    assert.equal(row.window, 'seven_day');
    assert.equal(row.valueLeftGBP, 4.16);
    assert.equal(row.hoursToReset, 25);
    assert.equal(snapshot.pools[0].pool, 'anthropic');
    for (const name of POOLS.filter(item => item !== 'anthropic')) {
      assert.equal(pool(snapshot, name).remainingPercent, 'unknown');
      assert.equal(pool(snapshot, name).valueLeftGBP, 'unknown');
      assert.equal(pool(snapshot, name).stale, false);
    }
    assert.equal(existsSync(join(dir, 'snapshot.json')), false);
    assert.match(snapshot.summary, /^anthropic £4\.16 left, 25h \(9%, fresh\)/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a reading older than two hours is stale, and one at exactly two hours is fresh', () => {
  const dir = tempDir();
  try {
    writeJson(dir, 'anthropic.json', anthropic({ fetchedAt: new Date(NOW.getTime() - STALE_AFTER_MS).toISOString() }));
    assert.equal(pool(buildSnapshot({ dir, now: NOW }), 'anthropic').stale, false);
    writeJson(dir, 'anthropic.json', anthropic({ fetchedAt: new Date(NOW.getTime() - STALE_AFTER_MS - 1).toISOString() }));
    const stale = pool(buildSnapshot({ dir, now: NOW }), 'anthropic');
    assert.equal(stale.stale, true);
    assert.equal(stale.remainingPercent, 9);
    assert.equal(stale.valueLeftGBP, 4.16);
    assert.match(buildSnapshot({ dir, now: NOW }).summary, /\(9%, stale\)/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('missing source files stay unknown and do not invent a number', () => {
  const dir = tempDir();
  try {
    const snapshot = buildSnapshot({ dir, now: NOW });
    assert.deepEqual(snapshot.pools.map(entry => entry.pool), [...POOLS]);
    assert.ok(snapshot.pools.every(entry => entry.remainingPercent === 'unknown' && entry.resetsAt === 'unknown'
      && entry.source === 'unknown' && entry.fetchedAt === 'unknown' && entry.confidence === 'unknown'
      && entry.valueLeftGBP === 'unknown' && entry.hoursToReset === 'unknown' && entry.stale === false));
    assert.equal(snapshot.summary, POOLS.map(name => `${name} unknown`).join('; '));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a manual reading fills a pool with no provider file', () => {
  const dir = tempDir();
  try {
    const fetchedAt = new Date(NOW.getTime() - 10 * 60 * 1000).toISOString();
    writeJson(dir, 'manual.json', {
      pools: [{
        pool: 'openai', kind: 'seven_day', remainingPercent: 98, resetsAt: '2026-12-12T16:30:00.000Z', fetchedAt, source: 'chatgpt-app',
      }],
    });
    const row = pool(buildSnapshot({ dir, now: NOW }), 'openai');
    assert.equal(row.remainingPercent, 98);
    assert.equal(row.source, 'chatgpt-app');
    assert.equal(row.confidence, 'manual-entry');
    assert.equal(row.stale, false);
    assert.equal(row.hoursToReset, 1.5);
    assert.equal(row.valueLeftGBP, valueLeftGBP(20, 98));
    assert.equal(pool(buildSnapshot({ dir, now: NOW }), 'grok').remainingPercent, 'unknown');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a stale manual figure is kept and marked stale', () => {
  const dir = tempDir();
  try {
    writeJson(dir, 'manual.json', {
      fetchedAt: new Date(NOW.getTime() - 3 * 60 * 60 * 1000).toISOString(),
      pools: [{ pool: 'grok', kind: 'seven_day', usedPercent: 53, resetsAt: '2026-12-13T13:22:00.000Z' }],
    });
    const row = pool(buildSnapshot({ dir, now: NOW }), 'grok');
    assert.equal(row.remainingPercent, 47);
    assert.equal(row.stale, true);
    assert.equal(row.source, 'manual');
    assert.equal(row.confidence, 'manual-entry');
    assert.equal(row.valueLeftGBP, valueLeftGBP(30, 47));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a stale provider reading is not replaced by a manual figure', () => {
  const dir = tempDir();
  try {
    writeJson(dir, 'anthropic.json', anthropic({ fetchedAt: new Date(NOW.getTime() - 3 * 60 * 60 * 1000).toISOString() }));
    writeJson(dir, 'manual.json', {
      pools: [{ pool: 'anthropic', remainingPercent: 40, fetchedAt: NOW.toISOString(), resetsAt: '2026-12-13T16:00:00.000Z' }],
    });
    const row = pool(buildSnapshot({ dir, now: NOW }), 'anthropic');
    assert.equal(row.remainingPercent, 9);
    assert.equal(row.stale, true);
    assert.equal(row.source, 'claude-code-rate-limits');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the provider file wins over a manual anthropic figure', () => {
  const dir = tempDir();
  try {
    writeJson(dir, 'anthropic.json', anthropic());
    writeJson(dir, 'manual.json', {
      pools: [{ pool: 'anthropic', remainingPercent: 50, fetchedAt: NOW.toISOString(), resetsAt: '2026-12-13T16:00:00.000Z' }],
    });
    assert.equal(pool(buildSnapshot({ dir, now: NOW }), 'anthropic').remainingPercent, 9);
    assert.equal(pool(buildSnapshot({ dir, now: NOW }), 'anthropic').source, 'claude-code-rate-limits');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('used percent alone is remaining, and disagreeing percents are dropped', () => {
  const dir = tempDir();
  try {
    writeJson(dir, 'anthropic.json', anthropic({}, { usedPercent: 40, remainingPercent: undefined }));
    assert.equal(pool(buildSnapshot({ dir, now: NOW }), 'anthropic').remainingPercent, 60);
    writeJson(dir, 'anthropic.json', anthropic({}, { usedPercent: 91, remainingPercent: 50 }));
    assert.equal(pool(buildSnapshot({ dir, now: NOW }), 'anthropic').remainingPercent, 'unknown');
    writeJson(dir, 'manual.json', {
      pools: [{ pool: 'anthropic', remainingPercent: 12, fetchedAt: NOW.toISOString(), resetsAt: '2026-12-14T00:00:00.000Z' }],
    });
    const row = pool(buildSnapshot({ dir, now: NOW }), 'anthropic');
    assert.equal(row.remainingPercent, 12);
    assert.equal(row.confidence, 'manual-entry');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a window whose reset has passed is stale and is not ranked as capacity', () => {
  const dir = tempDir();
  try {
    writeJson(dir, 'anthropic.json', anthropic({
      fetchedAt: '2026-12-12T14:45:00.000Z',
    }, { resetsAt: '2026-12-12T14:55:00.000Z' }));
    writeJson(dir, 'manual.json', {
      pools: [{
        pool: 'openai', kind: 'seven_day', remainingPercent: 50,
        resetsAt: '2026-12-13T01:00:00.000Z', fetchedAt: NOW.toISOString(),
      }],
    });
    const snapshot = buildSnapshot({ dir, now: NOW });
    const row = pool(snapshot, 'anthropic');
    assert.equal(row.stale, true);
    assert.equal(row.remainingPercent, 9);
    assert.equal(row.hoursToReset, -0.08);
    assert.equal(snapshot.pools[0].pool, 'openai');
    assert.match(snapshot.summary, /anthropic £4\.16 left, -0\.08h \(9%, stale\)/);
    assert.doesNotMatch(snapshot.summary, /^anthropic/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a five-hour window keeps its percent and leaves weekly value unknown', () => {
  const dir = tempDir();
  try {
    writeJson(dir, 'anthropic.json', anthropic({}, {
      kind: 'five_hour', usedPercent: 10, remainingPercent: 90, resetsAt: '2026-12-12T18:00:00.000Z',
    }));
    const snapshot = buildSnapshot({ dir, now: NOW });
    const row = pool(snapshot, 'anthropic');
    assert.equal(row.remainingPercent, 90);
    assert.equal(row.window, 'five_hour');
    assert.equal(row.stale, false);
    assert.equal(row.valueLeftGBP, 'unknown');
    assert.equal(row.hoursToReset, 3);
    assert.match(snapshot.summary, /anthropic value unknown, 3h \(90%, fresh\)/);
    assert.doesNotMatch(snapshot.summary, /£41\.57/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a free pool shows its percent and £0, and ranks after a paid pool that is about to expire', () => {
  const dir = tempDir();
  try {
    const fetchedAt = NOW.toISOString();
    writeJson(dir, 'manual.json', {
      pools: [
        // Muse resets first, but it is the free plan.
        { pool: 'meta-muse', kind: 'seven_day', remainingPercent: 74, resetsAt: '2026-12-12T16:00:00.000Z', fetchedAt },
        { pool: 'grok', kind: 'seven_day', remainingPercent: 10, resetsAt: '2026-12-12T17:00:00.000Z', fetchedAt },
        { pool: 'openai', kind: 'seven_day', remainingPercent: 90, resetsAt: '2026-12-12T18:00:00.000Z', fetchedAt },
      ],
    });
    const snapshot = buildSnapshot({ dir, now: NOW });
    const muse = pool(snapshot, 'meta-muse');
    assert.equal(muse.priceGBPPerMonth, 0);
    assert.equal(muse.remainingPercent, 74);
    assert.equal(muse.valueLeftGBP, 0);
    assert.equal(muse.hoursToReset, 1);
    assert.equal(muse.stale, false);
    assert.ok(pool(snapshot, 'grok').valueLeftGBP > 0);
    assert.ok(pool(snapshot, 'openai').valueLeftGBP > 0);
    assert.deepEqual(snapshot.pools.map(entry => entry.pool), [
      'grok', 'openai', 'meta-muse', 'anthropic', 'google-gemini', 'google-thirdparty',
    ]);
    assert.match(snapshot.summary, /meta-muse £0\.00 left, 1h \(74%, fresh\)/);
    assert.ok(snapshot.summary.indexOf('grok') < snapshot.summary.indexOf('meta-muse'));
    assert.ok(snapshot.summary.indexOf('openai') < snapshot.summary.indexOf('meta-muse'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('summary puts the soonest reset first and, at the same reset, the most money left', () => {
  const dir = tempDir();
  try {
    const fetchedAt = NOW.toISOString();
    writeJson(dir, 'manual.json', {
      pools: [
        { pool: 'grok', kind: 'seven_day', remainingPercent: 10, resetsAt: '2026-12-12T17:00:00.000Z', fetchedAt },
        { pool: 'openai', kind: 'seven_day', remainingPercent: 90, resetsAt: '2026-12-12T17:00:00.000Z', fetchedAt },
        { pool: 'google-gemini', kind: 'seven_day', remainingPercent: 80, resetsAt: '2026-12-14T15:00:00.000Z', fetchedAt },
        { pool: 'meta-muse', kind: 'seven_day', remainingPercent: 74, fetchedAt },
      ],
    });
    const names = buildSnapshot({ dir, now: NOW }).pools.map(entry => entry.pool);
    assert.deepEqual(names, [
      'openai', 'grok', 'google-gemini', 'meta-muse', 'anthropic', 'google-thirdparty',
    ]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a date that is not an instant is not turned into a reset time', () => {
  const dir = tempDir();
  try {
    writeJson(dir, 'manual.json', {
      pools: [{ pool: 'openai', remainingPercent: 98, resetsAt: '2026-12-19', fetchedAt: NOW.toISOString() }],
    });
    const row = pool(buildSnapshot({ dir, now: NOW }), 'openai');
    assert.equal(row.remainingPercent, 98);
    assert.equal(row.resetsAt, 'unknown');
    assert.equal(row.hoursToReset, 'unknown');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the default directory is the shared usage folder and bad arguments are refused', () => {
  assert.equal(usageDir([]), DEFAULT_USAGE_DIR);
  assert.equal(DEFAULT_USAGE_DIR, defaultUsageDir());
  const dir = tempDir();
  try {
    assert.equal(usageDir(['--dir', dir]), dir);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  assert.throws(() => usageDir(['--network']), /Invalid command-line arguments/);
  assert.throws(() => usageDir(['--dir']), /--dir needs a path/);
});

test('the script reads local files only', () => {
  const source = readFileSync(script, 'utf8');
  assert.doesNotMatch(source, /\bfetch\s*\(/);
  assert.doesNotMatch(source, /node:(http|https|net)\b/);
  assert.doesNotMatch(source, /\b(child_process|undici)\b/);
});

test('the command writes snapshot.json only inside --dir', () => {
  const dir = tempDir();
  try {
    writeJson(dir, 'anthropic.json', anthropic());
    const result = spawnSync(process.execPath, [script, '--dir', dir], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const written = JSON.parse(readFileSync(join(dir, 'snapshot.json'), 'utf8'));
    assert.equal(result.stdout, `${written.summary}\n`);
    assert.equal(written.summary.includes('\n'), false);
    assert.equal(written.pools[0].remainingPercent, 9);
    assert.equal(written.pools.filter(entry => entry.pool !== 'anthropic').every(entry => entry.remainingPercent === 'unknown'), true);
    const historyRaw = readFileSync(join(dir, USAGE_HISTORY_FILENAME), 'utf8');
    assert.equal(historyRaw.endsWith('\n'), true);
    const lines = historyRaw.trimEnd().split('\n').map(line => JSON.parse(line));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].timestamp, written.generatedAt);
    assert.deepEqual(lines[0].pools, [{
      pool: 'anthropic',
      usedPercent: 91,
      remainingPercent: 9,
      window: 'seven_day',
      resetsAt: '2026-12-13T16:00:00.000Z',
    }]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('invalid source JSON fails and does not write a snapshot', () => {
  const dir = tempDir();
  try {
    writeFileSync(join(dir, 'anthropic.json'), '{');
    const result = spawnSync(process.execPath, [script, '--dir', dir], { encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /anthropic\.json is not valid JSON/);
    assert.equal(existsSync(join(dir, 'snapshot.json')), false);
    assert.equal(existsSync(join(dir, USAGE_HISTORY_FILENAME)), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

function readerDoc(poolName, windows) {
  return {
    pool: poolName, source: 'reader', confidence: 'cli-reported',
    fetchedAt: new Date(NOW.getTime() - 10 * 60 * 1000).toISOString(), windows,
  };
}

test('a five_hour window is shown beside the seven_day figure, which stays the headline', () => {
  const dir = tempDir();
  try {
    writeJson(dir, 'openai.json', readerDoc('openai', [
      { kind: 'seven_day', usedPercent: 20, remainingPercent: 80, resetsAt: '2026-12-15T15:00:00.000Z' },
      { kind: 'five_hour', usedPercent: 95, remainingPercent: 5, resetsAt: '2026-12-12T17:00:00.000Z' },
    ]));
    const snapshot = buildSnapshot({ dir, now: NOW });
    const row = pool(snapshot, 'openai');
    assert.equal(row.window, 'seven_day');
    assert.equal(row.remainingPercent, 80);
    assert.deepEqual(row.fiveHour, { remainingPercent: 5, resetsAt: '2026-12-12T17:00:00.000Z', hoursToReset: 2 });
    assert.equal(row.bites, 'five_hour');
    assert.match(snapshot.summary, /openai £3\.70 left, 72h \(80%, fresh\) 5h 5% left, 2h/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('pools are ordered by the window that bites first, not by seven_day alone', () => {
  const dir = tempDir();
  try {
    // grok: lower seven_day figure and a sooner weekly reset, but a slack five_hour window, so the weekly bites.
    writeJson(dir, 'grok.json', readerDoc('grok', [
      { kind: 'seven_day', usedPercent: 60, remainingPercent: 40, resetsAt: '2026-12-13T15:00:00.000Z' },
      { kind: 'five_hour', usedPercent: 10, remainingPercent: 90, resetsAt: '2026-12-12T19:00:00.000Z' },
    ]));
    // openai: plenty of seven_day left, but five_hour nearly spent, and that is what stops Codex.
    writeJson(dir, 'openai.json', readerDoc('openai', [
      { kind: 'seven_day', usedPercent: 20, remainingPercent: 80, resetsAt: '2026-12-15T15:00:00.000Z' },
      { kind: 'five_hour', usedPercent: 95, remainingPercent: 5, resetsAt: '2026-12-12T17:00:00.000Z' },
    ]));
    const snapshot = buildSnapshot({ dir, now: NOW });
    assert.equal(pool(snapshot, 'grok').bites, 'seven_day');
    assert.equal(pool(snapshot, 'openai').bites, 'five_hour');
    assert.deepEqual(snapshot.pools.slice(0, 2).map(entry => entry.pool), ['openai', 'grok']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a pool with no five_hour window orders as before and shows fiveHour unknown', () => {
  const dir = tempDir();
  try {
    writeJson(dir, 'anthropic.json', anthropic());
    const snapshot = buildSnapshot({ dir, now: NOW });
    const row = pool(snapshot, 'anthropic');
    assert.equal(row.fiveHour, 'unknown');
    assert.equal(row.bites, 'seven_day');
    assert.equal(row.hoursToReset, 25);
    assert.doesNotMatch(snapshot.summary, /5h \d/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a five_hour window already past its reset is ignored, and an empty one takes the pool out of the order', () => {
  const dir = tempDir();
  try {
    writeJson(dir, 'grok.json', readerDoc('grok', [
      { kind: 'seven_day', usedPercent: 50, remainingPercent: 50, resetsAt: '2026-12-13T15:00:00.000Z' },
      { kind: 'five_hour', usedPercent: 99, remainingPercent: 1, resetsAt: '2026-12-12T14:00:00.000Z' },
    ]));
    writeJson(dir, 'openai.json', readerDoc('openai', [
      { kind: 'seven_day', usedPercent: 10, remainingPercent: 90, resetsAt: '2026-12-13T16:00:00.000Z' },
      { kind: 'five_hour', usedPercent: 100, remainingPercent: 0, resetsAt: '2026-12-12T17:00:00.000Z' },
    ]));
    const snapshot = buildSnapshot({ dir, now: NOW });
    assert.equal(pool(snapshot, 'grok').fiveHour, 'unknown');
    assert.equal(pool(snapshot, 'grok').bites, 'seven_day');
    assert.equal(snapshot.pools[0].pool, 'grok');
    assert.ok(snapshot.pools.findIndex(entry => entry.pool === 'openai') > 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('usage-history default path and parseSnapshotArgs handle overrides and flags cleanly', () => {
  assert.equal(USAGE_HISTORY_FILENAME, 'usage-history.jsonl');
  assert.equal(DEFAULT_USAGE_HISTORY, join(DEFAULT_USAGE_DIR, 'usage-history.jsonl'));
  assert.deepEqual(parseSnapshotArgs([]), {
    dir: DEFAULT_USAGE_DIR,
    historyPath: DEFAULT_USAGE_HISTORY,
    dryRun: false,
    appendHistory: true,
  });
  const dir = tempDir();
  try {
    const customHistory = join(dir, 'nested', 'history.jsonl');
    assert.deepEqual(parseSnapshotArgs(['--dir', dir, '--usage-history', customHistory, '--dry-run', '--no-history']), {
      dir,
      historyPath: customHistory,
      dryRun: true,
      appendHistory: false,
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
  assert.throws(() => parseSnapshotArgs(['--usage-history']), /--usage-history needs a path/);
  assert.throws(() => parseSnapshotArgs(['--usage-history', 'a', '--usage-history', 'b']), /--usage-history was given twice/);
  assert.throws(() => parseSnapshotArgs(['--unknown']), /Invalid command-line arguments/);
});

test('buildHistoryEntry handles empty, partial, unavailable, fractional, and missing-reset pools', () => {
  const emptyDir = tempDir();
  try {
    const emptySnap = buildSnapshot({ dir: emptyDir, now: NOW });
    assert.deepEqual(buildHistoryEntry(emptySnap), {
      timestamp: NOW.toISOString(),
      pools: [],
    });

    writeJson(emptyDir, 'manual.json', {
      pools: [
        { pool: 'openai', kind: 'seven_day', remainingPercent: 98.6724, fetchedAt: NOW.toISOString() },
        { pool: 'grok', kind: 'five_hour', usedPercent: 35, resetsAt: '2026-12-12T18:00:00.000Z', fetchedAt: NOW.toISOString() },
      ],
    });
    const partialSnap = buildSnapshot({ dir: emptyDir, now: NOW });
    const entry = buildHistoryEntry(partialSnap);
    assert.equal(entry.timestamp, NOW.toISOString());
    assert.equal(entry.pools.length, 2);
    assert.deepEqual(entry.pools.find(p => p.pool === 'grok'), {
      pool: 'grok',
      usedPercent: 35,
      remainingPercent: 65,
      window: 'five_hour',
      resetsAt: '2026-12-12T18:00:00.000Z',
    });
    assert.deepEqual(entry.pools.find(p => p.pool === 'openai'), {
      pool: 'openai',
      usedPercent: 1.3276,
      remainingPercent: 98.6724,
      window: 'seven_day',
      resetsAt: null,
    });
    assert.throws(() => buildHistoryEntry(null), /snapshot must be an object/);
    assert.throws(() => buildHistoryEntry({ pools: [] }), /valid timestamp/);
    assert.deepEqual(buildHistoryEntry({
      generatedAt: NOW.toISOString(),
      pools: [
        { pool: 'unknown-pool', remainingPercent: 50, window: 'seven_day' },
        { pool: 'anthropic', remainingPercent: 'unknown', window: 'unknown' },
        { pool: 'openai', remainingPercent: 120, window: 'seven_day' },
      ],
    }), { timestamp: NOW.toISOString(), pools: [] });
  } finally { rmSync(emptyDir, { recursive: true, force: true }); }
});

test('usage-history.jsonl appends one line per run, creates parent dirs, and preserves existing bytes', () => {
  const dir = tempDir();
  try {
    const historyPath = join(dir, 'nested', 'logs', 'usage-history.jsonl');
    const t1 = new Date('2026-12-12T15:00:00.000Z');
    const t2 = new Date('2026-12-12T17:00:00.000Z');
    const t3 = new Date('2026-12-12T18:00:00.000Z');

    writeJson(dir, 'anthropic.json', anthropic({ fetchedAt: t1.toISOString() }, {
      usedPercent: 10, remainingPercent: 90, resetsAt: '2026-12-19T00:00:00.000Z',
    }));
    const cliRun = spawnSync(process.execPath, [script, '--dir', dir, '--usage-history', historyPath], { encoding: 'utf8' });
    assert.equal(cliRun.status, 0, cliRun.stderr);
    const afterRun1 = readFileSync(historyPath, 'utf8');
    assert.equal(afterRun1.endsWith('\n'), true);
    assert.equal(afterRun1.trimEnd().split('\n').length, 1);

    writeJson(dir, 'anthropic.json', anthropic({ fetchedAt: t2.toISOString() }, {
      usedPercent: 24, remainingPercent: 76, resetsAt: '2026-12-19T00:00:00.000Z',
    }));
    writeJson(dir, 'openai.json', readerDoc('openai', [
      { kind: 'seven_day', usedPercent: 5, remainingPercent: 95, resetsAt: '2026-12-18T00:00:00.000Z' },
    ]));
    runSnapshot(['--dir', dir, '--usage-history', historyPath], { now: t2, log: () => {} });
    const afterRun2 = readFileSync(historyPath, 'utf8');
    assert.equal(afterRun2.startsWith(afterRun1), true, 'run 1 bytes must remain untouched');
    const lines2 = afterRun2.trimEnd().split('\n').map(l => JSON.parse(l));
    assert.equal(lines2.length, 2);
    assert.equal(lines2[1].timestamp, t2.toISOString());
    assert.equal(lines2[1].pools.find(p => p.pool === 'anthropic').usedPercent, 24);
    assert.equal(lines2[1].pools.find(p => p.pool === 'openai').usedPercent, 5);

    // Run 3 with all pools unavailable -> appends line with empty pools array, preserving lines 1-2.
    rmSync(join(dir, 'anthropic.json'));
    rmSync(join(dir, 'openai.json'));
    runSnapshot(['--dir', dir, '--usage-history', historyPath], { now: t3, log: () => {} });
    const afterRun3 = readFileSync(historyPath, 'utf8');
    assert.equal(afterRun3.startsWith(afterRun2), true, 'runs 1-2 bytes must remain untouched');
    const lines3 = afterRun3.trimEnd().split('\n').map(l => JSON.parse(l));
    assert.equal(lines3.length, 3);
    assert.deepEqual(lines3[2], { timestamp: t3.toISOString(), pools: [] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('appendUsageHistory handles empty files, CRLF, invalid lines, and missing trailing newlines safely', () => {
  const dir = tempDir();
  try {
    const emptyHistory = join(dir, 'empty.jsonl');
    writeFileSync(emptyHistory, '');
    const snap = buildSnapshot({ dir, now: NOW });
    appendUsageHistory(emptyHistory, snap);
    assert.equal(readFileSync(emptyHistory, 'utf8'), `${JSON.stringify({ timestamp: NOW.toISOString(), pools: [] })}\n`);

    const messyHistory = join(dir, 'messy.jsonl');
    const preexisting = `${JSON.stringify({ timestamp: '2026-12-12T12:00:00.000Z', pools: [] })}\r\n{not-valid-json`;
    writeFileSync(messyHistory, preexisting);
    appendUsageHistory(messyHistory, snap);
    const updated = readFileSync(messyHistory, 'utf8');
    assert.equal(updated.startsWith(preexisting), true);
    assert.equal(updated, `${preexisting}\n${JSON.stringify({ timestamp: NOW.toISOString(), pools: [] })}\n`);

    assert.throws(() => appendUsageHistory(dir, snap), /is a directory/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('dry-run and --no-history skip writes cleanly while buildSnapshot remains pure', () => {
  const dir = tempDir();
  try {
    writeJson(dir, 'anthropic.json', anthropic());
    const historyPath = join(dir, USAGE_HISTORY_FILENAME);
    buildSnapshot({ dir, now: NOW });
    assert.equal(existsSync(join(dir, 'snapshot.json')), false);
    assert.equal(existsSync(historyPath), false);

    const dry = spawnSync(process.execPath, [script, '--dir', dir, '--dry-run'], { encoding: 'utf8' });
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /^anthropic £4\.16 left, .* \(9%, .*\); openai unknown/);
    assert.equal(existsSync(join(dir, 'snapshot.json')), false);
    assert.equal(existsSync(historyPath), false);

    const noHist = spawnSync(process.execPath, [script, '--dir', dir, '--no-history'], { encoding: 'utf8' });
    assert.equal(noHist.status, 0, noHist.stderr);
    assert.equal(existsSync(join(dir, 'snapshot.json')), true);
    assert.equal(existsSync(historyPath), false);

    // Dry-run also never modifies a pre-existing history file.
    writeFileSync(historyPath, '{"keep":true}\n');
    const dryWithExisting = writeSnapshot({ dir, snapshot: buildSnapshot({ dir, now: NOW }), dryRun: true });
    assert.equal(dryWithExisting.written, false);
    assert.equal(readFileSync(historyPath, 'utf8'), '{"keep":true}\n');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('.gitignore explicitly ignores usage-history.jsonl', () => {
  const gitignore = readFileSync(join(repoRoot, '.gitignore'), 'utf8');
  assert.match(gitignore, /^usage-history\.jsonl$/m);
  for (const candidate of ['usage-history.jsonl', join('scripts', 'usage-history.jsonl')]) {
    const check = spawnSync('git', ['-C', repoRoot, 'check-ignore', '-v', candidate], { encoding: 'utf8' });
    assert.equal(check.status, 0, check.stderr);
    assert.match(check.stdout, /usage-history\.jsonl/);
  }
});
