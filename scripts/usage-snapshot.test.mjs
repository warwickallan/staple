import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_USAGE_DIR, POOLS, STALE_AFTER_MS, buildSnapshot, usageDir, valueLeftGBP,
} from './usage-snapshot.mjs';

const script = fileURLToPath(new URL('./usage-snapshot.mjs', import.meta.url));
const NOW = new Date('2026-12-12T15:00:00.000Z');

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
    assert.equal(row.valueLeftGBP, valueLeftGBP(20, 47));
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
  assert.equal(DEFAULT_USAGE_DIR, 'C:\\ClaudeStuff\\Shared\\usage');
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
