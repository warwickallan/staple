import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import {
  KINDS,
  MAX_STEPS,
  MAX_STORED_CHARS,
  diffSince,
  loadSeen,
  saveSeen,
  snapshotOf,
  storageKey,
} from '../public/changed-since-view.mjs';
import { createStapleServer } from '../server.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const view = (steps) => ({ steps: steps.map(([identifier, status]) => ({ identifier, title: 't', status })) });
const fakeStorage = (init = {}) => {
  const m = new Map(Object.entries(init));
  return { m, getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); } };
};
const NOW = new Date('2026-12-14T10:00:00.000Z');

test('snapshotOf is compact: ISO time plus identifier to status only', () => {
  const s = snapshotOf(view([['STA-1', 'done'], ['STA-2', 'blocked']]), NOW);
  assert.deepEqual(s, { at: '2026-12-14T10:00:00.000Z', steps: { 'STA-1': 'done', 'STA-2': 'blocked' } });
});

test('first visit (no prev) gives no marks at all', () => {
  const d = diffSince(null, view([['STA-1', 'done'], ['STA-2', 'blocked']]));
  assert.deepEqual(d.marks, {});
  assert.deepEqual(d.counts, { new: 0, done: 0, blocked: 0, unblocked: 0 });
  assert.equal(d.firstVisit, true);
});

test('the four change kinds and the no-change case', () => {
  const prev = snapshotOf(view([['STA-1', 'todo'], ['STA-2', 'in_progress'], ['STA-3', 'blocked'], ['STA-4', 'done'], ['STA-5', 'blocked']]), NOW);
  const now = view([
    ['STA-1', 'done'],        // done
    ['STA-2', 'blocked'],     // blocked
    ['STA-3', 'in_progress'], // unblocked
    ['STA-4', 'done'],        // none
    ['STA-5', 'done'],        // blocked -> done is "done", not unblocked
    ['STA-6', 'todo'],        // new
  ]);
  const d = diffSince(prev, now);
  assert.deepEqual(d.marks, { 'STA-1': 'done', 'STA-2': 'blocked', 'STA-3': 'unblocked', 'STA-5': 'done', 'STA-6': 'new' });
  assert.deepEqual(d.counts, { new: 1, done: 2, blocked: 1, unblocked: 1 });
  assert.equal(d.firstVisit, false);
  assert.equal(d.since, prev.at);
  assert.deepEqual(KINDS, ['new', 'done', 'blocked', 'unblocked']);
});

test('a step removed since the last view is ignored without a crash', () => {
  const prev = snapshotOf(view([['STA-1', 'todo'], ['STA-2', 'done']]), NOW);
  const d = diffSince(prev, view([['STA-1', 'todo']]));
  assert.deepEqual(d.marks, {});
});

test('malformed view or prev never throws', () => {
  assert.doesNotThrow(() => diffSince({ at: 'x', steps: 5 }, view([['STA-1', 'done']])));
  assert.doesNotThrow(() => diffSince(snapshotOf(view([]), NOW), null));
  assert.doesNotThrow(() => diffSince(snapshotOf(view([]), NOW), { steps: [null, {}, { identifier: 3 }] }));
  assert.equal(diffSince({ at: NOW.toISOString(), steps: 5 }, view([['STA-1', 'done']])).firstVisit, true);
});

test('storageKey validates the identifier', () => {
  assert.equal(storageKey('STA-14'), 'staple.build.lastSeen.STA-14');
  for (const bad of ['', 'sta-1', 'STA-', 'STA-1/../x', '../STA-1', 'STA-1 ', 'STA-1\n', null, undefined, 5, {}, 'STA-' + '9'.repeat(40)]) {
    assert.equal(storageKey(bad), null, String(bad));
  }
});

test('invalid identifier: no storage key, no read, no write', () => {
  const calls = [];
  const st = { getItem: (k) => { calls.push(['get', k]); return null; }, setItem: (k) => { calls.push(['set', k]); } };
  assert.equal(loadSeen(st, '../evil'), null);
  assert.equal(saveSeen(st, '../evil', snapshotOf(view([['STA-1', 'done']]), NOW)), false);
  assert.deepEqual(calls, []);
});

test('save then load round-trips', () => {
  const st = fakeStorage();
  const snap = snapshotOf(view([['STA-1', 'done'], ['STA-2', 'blocked']]), NOW);
  assert.equal(saveSeen(st, 'STA-14', snap), true);
  assert.ok(st.m.has('staple.build.lastSeen.STA-14'));
  assert.deepEqual(loadSeen(st, 'STA-14'), snap);
});

test('missing or corrupt stored JSON is treated as a first visit', () => {
  assert.equal(loadSeen(fakeStorage(), 'STA-14'), null);
  const k = 'staple.build.lastSeen.STA-14';
  for (const raw of ['{not json', 'null', '[]', '"x"', '{"at":"nope","steps":{}}', '{"at":"2026-12-14T10:00:00.000Z"}', '{"at":"2026-12-14T10:00:00.000Z","steps":[1]}', '']) {
    assert.equal(loadSeen(fakeStorage({ [k]: raw }), 'STA-14'), null, raw);
  }
});

test('stored values are sanitised on load: bad entries dropped', () => {
  const k = 'staple.build.lastSeen.STA-14';
  const raw = JSON.stringify({ at: NOW.toISOString(), steps: { 'STA-1': 'done', '<img>': 'done', 'STA-2': { x: 1 }, 'STA-3': 'x'.repeat(200) } });
  assert.deepEqual(loadSeen(fakeStorage({ [k]: raw }), 'STA-14').steps, { 'STA-1': 'done' });
});

test('storage that throws on get or set: no throw, first visit', () => {
  const boom = () => { throw new Error('SecurityError'); };
  const st = { getItem: boom, setItem: boom };
  assert.equal(loadSeen(st, 'STA-14'), null);
  assert.equal(saveSeen(st, 'STA-14', snapshotOf(view([['STA-1', 'done']]), NOW)), false);
  assert.equal(loadSeen(undefined, 'STA-14'), null);
  assert.equal(saveSeen(null, 'STA-14', snapshotOf(view([]), NOW)), false);
});

test('size cap: snapshotOf limits steps and saveSeen/loadSeen refuse oversized data', () => {
  const many = view(Array.from({ length: MAX_STEPS + 50 }, (_, i) => [`STA-${i + 1}`, 'todo']));
  const snap = snapshotOf(many, NOW);
  assert.equal(Object.keys(snap.steps).length, MAX_STEPS);
  assert.ok(JSON.stringify(snap).length <= MAX_STORED_CHARS);
  const st = fakeStorage();
  // an oversized snapshot is truncated to the cap, never stored whole
  saveSeen(st, 'STA-14', { at: NOW.toISOString(), steps: Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`STA-${i + 1}`, 'todo'])) });
  const stored = st.m.get('staple.build.lastSeen.STA-14');
  assert.ok(stored.length <= MAX_STORED_CHARS);
  assert.equal(Object.keys(JSON.parse(stored).steps).length, MAX_STEPS);
  st.m.set('staple.build.lastSeen.STA-14', 'x'.repeat(MAX_STORED_CHARS + 1));
  assert.equal(loadSeen(st, 'STA-14'), null);
});

test('server serves /changed-since-view.mjs as JavaScript and the build page may load it', async () => {
  const app = createStapleServer({ host: '127.0.0.1' });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const { port } = app.server.address();
  const get = (path, method = 'GET') => new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path, method }, (res) => {
      let body = ''; res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject); req.end();
  });
  try {
    const r = await get('/changed-since-view.mjs');
    assert.equal(r.status, 200);
    assert.match(r.headers['content-type'], /^text\/javascript/);
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.match(r.body, /export function snapshotOf/);
    const head = await get('/changed-since-view.mjs', 'HEAD');
    assert.equal(head.status, 200);
    assert.equal(head.body, '');
    const page = await get('/build/STA-14');
    assert.match(page.headers['content-security-policy'], /script-src[^;]*'self'/);
    assert.equal((await get('/other.mjs')).status, 404);
  } finally {
    await new Promise((r) => app.server.close(r));
  }
});

test('build.html wires the module and writes badge and summary text with textContent only', () => {
  const html = readFileSync(join(__dirname, '..', 'public', 'build.html'), 'utf8');
  assert.match(html, /from '\/changed-since-view\.mjs'/);
  assert.match(html, /<script type="module">/);
  assert.doesNotMatch(html, /innerHTML|insertAdjacentHTML|outerHTML|document\.write/);
  const m = html.match(/\/\/ BEGIN changed-since-view\r?\n([\s\S]*?)\/\/ END changed-since-view/);
  assert.ok(m, 'build.html must mark its changed-since-view rendering block');
  for (const fn of ['loadSeen', 'diffSince', 'saveSeen', 'snapshotOf']) assert.match(html, new RegExp(fn + '\\('), fn + ' is used by the page');
  assert.match(m[1], /textContent/);
  assert.match(m[1], /Mark all seen/);
  assert.match(m[1], /Changed since your last visit/);
});
