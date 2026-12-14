import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildSnapshot } from './usage-snapshot.mjs';

const NOW = new Date('2026-12-12T15:00:00.000Z');
const fetchedAt = new Date(NOW.getTime() - 10 * 60 * 1000).toISOString();

function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'usage-manual-prec-'));
  try { fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}
function writeJson(dir, name, value) {
  writeFileSync(join(dir, name), `${JSON.stringify(value)}\n`);
}
const metered = [{
  id: 'x-1',
  model: 'unknown',
  windows: [{ kind: 'five_hour', remainingPercent: 65, resetsAt: '2026-12-12T18:00:00.000Z' }],
}];
function readerFile(extra = {}) {
  return {
    pool: 'openai', source: 'codex-app-server', confidence: 'provider-reported', fetchedAt, windows: [], meteredLimits: metered, ...extra,
  };
}
const manual = {
  pools: [{
    pool: 'openai', kind: 'seven_day', remainingPercent: 98, resetsAt: '2026-12-12T16:30:00.000Z', fetchedAt, source: 'chatgpt-app',
  }],
};
const row = (dir) => buildSnapshot({ dir, now: NOW }).pools.find(p => p.pool === 'openai');

test('no-window reader file with buckets plus a manual reading: manual wins and keeps bucket limits', () => {
  withDir((dir) => {
    writeJson(dir, 'openai.json', readerFile());
    writeJson(dir, 'manual.json', manual);
    const r = row(dir);
    assert.equal(r.remainingPercent, 98);
    assert.equal(r.source, 'chatgpt-app');
    assert.equal(r.confidence, 'manual-entry');
    assert.equal(Array.isArray(r.meteredLimits), true);
    assert.equal(r.meteredLimits[0].id, 'x-1');
    assert.equal(r.meteredLimits[0].windows[0].remainingPercent, 65);
  });
});

test('no-window reader file with buckets and no manual reading stays unknown', () => {
  withDir((dir) => {
    writeJson(dir, 'openai.json', readerFile());
    const r = row(dir);
    assert.equal(r.remainingPercent, 'unknown');
    assert.equal(r.meteredLimits[0].id, 'x-1');
  });
});

test('reader file with a shared window still beats manual.json', () => {
  withDir((dir) => {
    writeJson(dir, 'openai.json', readerFile({
      windows: [{ kind: 'seven_day', remainingPercent: 9, resetsAt: '2026-12-13T16:00:00.000Z' }],
    }));
    writeJson(dir, 'manual.json', manual);
    const r = row(dir);
    assert.equal(r.remainingPercent, 9);
    assert.equal(r.source, 'codex-app-server');
  });
});
