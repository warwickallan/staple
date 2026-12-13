// GH-21 gap 2. A delivered wake with no posted reply within N minutes is logged once.
// N is unansweredMinutes from the bridge config. These tests fail until unanswered.mjs exists.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { DEFAULT_UNANSWERED_MINUTES, minutesFromConfig, recordUnanswered } from './unanswered.mjs';

const MINUTE = 60_000;
const AT = '2026-12-13T12:00:00.000Z';
const atMs = Date.parse(AT);

function line(event) {
  return JSON.stringify(event);
}

test('N comes from config, and a missing value uses the default', () => {
  assert.equal(DEFAULT_UNANSWERED_MINUTES, 10);
  assert.equal(minutesFromConfig({ unansweredMinutes: 5 }), 5);
  assert.equal(minutesFromConfig({ unansweredMinutes: '15' }), 15);
  assert.equal(minutesFromConfig({}), 10);
  assert.equal(minutesFromConfig({ unansweredMinutes: 0 }), null);
  assert.equal(minutesFromConfig({ unansweredMinutes: -1 }), null);
  assert.equal(minutesFromConfig({ unansweredMinutes: 'nope' }), null);
});

test('shipped bridge configs set a positive unansweredMinutes', () => {
  for (const name of ['config.json', 'config.gravity.json']) {
    const cfg = JSON.parse(readFileSync(new URL(`./${name}`, import.meta.url), 'utf8'));
    assert.equal(minutesFromConfig(cfg), cfg.unansweredMinutes);
    assert.ok(cfg.unansweredMinutes > 0);
  }
});

test('a wake with no reply is UNANSWERED exactly when N minutes have passed', () => {
  const text = `${line({ at: AT, ev: 'woke', id: 'wake-1' })}\n${line({ at: AT, ev: 'listening', rooms: 1 })}\n`;
  const early = [];
  recordUnanswered({ text, nowMs: atMs + 5 * MINUTE - 1, minutes: 5, append: (item) => early.push(item) });
  assert.deepEqual(early, []);
  const due = [];
  recordUnanswered({ text, nowMs: atMs + 5 * MINUTE, minutes: 5, append: (item) => due.push(item) });
  assert.deepEqual(due, [{ ev: 'UNANSWERED', id: 'wake-1', minutes: 5 }]);
  const longer = [];
  recordUnanswered({ text, nowMs: atMs + 5 * MINUTE, minutes: 30, append: (item) => longer.push(item) });
  assert.deepEqual(longer, []);
});

test('a posted reply means that wake is not UNANSWERED, and another wake still is', () => {
  const text = [
    line({ at: AT, ev: 'woke', id: 'wake-1' }),
    line({ at: '2026-12-13T12:04:00.000Z', ev: 'posted', id: 'post-1', replyTo: 'wake-1' }),
    line({ at: AT, ev: 'woke', id: 'wake-2' }),
    line({ at: '2026-12-13T12:04:00.000Z', ev: 'posted', id: 'post-2', replyTo: 'someone-else' }),
  ].join('\n') + '\n';
  const added = [];
  const result = recordUnanswered({ text, nowMs: atMs + 60 * MINUTE, minutes: 10, append: (item) => added.push(item) });
  assert.deepEqual(added, [{ ev: 'UNANSWERED', id: 'wake-2', minutes: 10 }]);
  assert.deepEqual(result, added);
});

test('two overdue wakes are logged once each, in order, and a second scan adds nothing', () => {
  const text = [line({ at: AT, ev: 'woke', id: 'a' }), line({ at: AT, ev: 'woke', id: 'a' }), line({ at: AT, ev: 'woke', id: 'b' })].join('\n');
  const added = [];
  recordUnanswered({ text, nowMs: atMs + 10 * MINUTE, minutes: 10, append: (item) => added.push(item) });
  assert.deepEqual(added, [
    { ev: 'UNANSWERED', id: 'a', minutes: 10 },
    { ev: 'UNANSWERED', id: 'b', minutes: 10 },
  ]);
  const again = `${text}\n${line({ at: '2026-12-13T12:10:00.000Z', ev: 'UNANSWERED', id: 'a', minutes: 10 })}\n${line({ at: '2026-12-13T12:10:00.000Z', ev: 'UNANSWERED', id: 'b', minutes: 10 })}\n`;
  const more = [];
  recordUnanswered({ text: again, nowMs: atMs + 24 * 60 * MINUTE, minutes: 10, append: (item) => more.push(item) });
  assert.deepEqual(more, []);
});

test('a disabled window or a broken log line does not invent an UNANSWERED', () => {
  const text = `not json\n${line({ ev: 'woke', id: 'no-time' })}\n${line({ at: 'yesterday', ev: 'woke', id: 'bad-time' })}\n${line({ at: AT, ev: 'woke', id: 'wake-1' })}\n{`;
  for (const minutes of [0, -5, null, Number.NaN]) {
    const added = [];
    assert.deepEqual(recordUnanswered({ text, nowMs: atMs + 60 * MINUTE, minutes, append: (item) => added.push(item) }), []);
    assert.deepEqual(added, []);
  }
  const added = [];
  recordUnanswered({ text, nowMs: atMs + 10 * MINUTE, minutes: 10, append: (item) => added.push(item) });
  assert.deepEqual(added, [{ ev: 'UNANSWERED', id: 'wake-1', minutes: 10 }]);
});

test('bridge.mjs logs UNANSWERED from its own function, and N comes from config', () => {
  const src = readFileSync(new URL('./bridge.mjs', import.meta.url), 'utf8');
  assert.match(src, /function logUnanswered\(/);
  assert.match(src, /logUnanswered\(\);/);
  assert.match(src, /minutesFromConfig\(cfg\)/);
  assert.match(src, /recordUnanswered\(/);
  assert.match(src, /from '\.\/unanswered\.mjs'/);
  assert.equal(src.includes('UNANSWERED'), false);
});
