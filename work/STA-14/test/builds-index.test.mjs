import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBuildView, summarizeBuilds, BUILD_STALL_WINDOW_MS } from '../lib/build-view.mjs';
import { createStapleServer } from '../server.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const NOW = '2026-12-14T10:00:00.000Z';
const NOW_MS = Date.parse(NOW);
const ago = (ms) => new Date(NOW_MS - ms).toISOString();
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const gh = (n) => `https://github.com/warwickallan/staple/issues/${n}`;
const card = (id, identifier, extra = {}) => ({
  id, identifier, title: `T ${identifier}`, status: 'todo', parentId: null, description: '', updatedAt: NOW, ...extra,
});
// One build "STA-<n>" (id p<n>) with the given step cards (ids derived from identifier).
function build(n, steps, extra = {}) {
  return [
    card(`p${n}`, `STA-${n}`, { description: `${gh(n)}\nbuild ${n}`, status: 'in_progress', ...extra }),
    ...steps.map(([ident, status, more = {}]) => card(`s${ident}`, `STA-${ident}`, { parentId: `p${n}`, status, ...more })),
  ];
}
const snap = (issues, extra = {}) => ({ fetchedAt: NOW, issues, commentsByIssueId: {}, ...extra });
const sum = (issues, opts = {}) => summarizeBuilds(snap(issues), { now: NOW, ...opts });
const one = (issues) => sum(issues)[0];

test('constant: stall window is 3 days', () => {
  assert.equal(BUILD_STALL_WINDOW_MS, 3 * 24 * 60 * 60 * 1000);
});

test('health: not started when the build has no steps', () => {
  const b = one(build(1, []));
  assert.equal(b.health, 'not started');
  assert.deepEqual(b.progress, { done: 0, total: 0, label: '0 of 0 steps done' });
  assert.equal(b.lastOutcomeAt, null);
});

test('health: done when every step is done; lastOutcomeAt is the newest done time', () => {
  const b = one(build(1, [
    [2, 'done', { completedAt: ago(2 * DAY) }],
    [3, 'done', { completedAt: ago(1 * DAY) }],
  ]));
  assert.equal(b.health, 'done');
  assert.equal(b.lastOutcomeAt, ago(1 * DAY));
  assert.equal(b.progress.label, '2 of 2 steps done');
});

test('health: moving when a step finished within the window', () => {
  const b = one(build(1, [[2, 'done', { completedAt: ago(1 * DAY) }], [3, 'in_progress']]));
  assert.equal(b.health, 'moving');
  assert.equal(b.progress.label, '1 of 2 steps done');
});

test('health: stalled when open steps and no recent outcome (or none at all)', () => {
  assert.equal(one(build(1, [[2, 'done', { completedAt: ago(10 * DAY) }], [3, 'todo']])).health, 'stalled');
  const none = one(build(1, [[2, 'todo'], [3, 'in_progress']]));
  assert.equal(none.health, 'stalled');
  assert.equal(none.lastOutcomeAt, null);
});

test('health: moving vs stalled at exactly the 3-day boundary', () => {
  const at = (ms) => one(build(1, [[2, 'done', { completedAt: ago(ms) }], [3, 'todo']])).health;
  assert.equal(at(BUILD_STALL_WINDOW_MS - 1), 'moving');
  assert.equal(at(BUILD_STALL_WINDOW_MS), 'moving'); // inclusive
  assert.equal(at(BUILD_STALL_WINDOW_MS + 1), 'stalled');
});

test('blocked: health wins over a recent outcome; carries blockedFor and waitingOn of the OLDEST blocked step', () => {
  const issues = build(1, [
    [2, 'done', { completedAt: ago(1 * HOUR) }],
    [3, 'blocked', { updatedAt: ago(1 * DAY), blockedBy: [{ id: 'x', identifier: 'STA-90', title: 'Newer blocker', status: 'todo' }] }],
    [4, 'blocked', { updatedAt: ago(2 * DAY + 3 * HOUR), blockedBy: [
      { id: 'y', identifier: 'STA-91', title: 'Oldest blocker', status: 'in_progress' },
      { id: 'z', identifier: 'STA-92', title: 'Closed blocker', status: 'done' },
    ] }],
  ]);
  const b = one(issues);
  assert.equal(b.health, 'blocked');
  assert.equal(b.blockedFor, 2 * DAY + 3 * HOUR);
  assert.deepEqual(b.waitingOn, [{ identifier: 'STA-91', title: 'Oldest blocker', status: 'in_progress' }]);
});

test('blocked: displayStatus blocked counts, and non-blocked rows carry no blocked fields', () => {
  const b = one(build(1, [[2, 'todo', { displayStatus: 'blocked', updatedAt: ago(DAY) }]]));
  assert.equal(b.health, 'blocked');
  assert.equal(b.blockedFor, DAY);
  const m = one(build(1, [[2, 'in_progress']]));
  assert.equal('blockedFor' in m, false);
  assert.equal('waitingOn' in m, false);
});

test('done time: completedAt is preferred, updatedAt is the fallback for done steps only', () => {
  // completedAt old, updatedAt fresh: completedAt wins -> stalled
  const pref = one(build(1, [[2, 'done', { completedAt: ago(10 * DAY), updatedAt: ago(1 * HOUR) }], [3, 'todo']]));
  assert.equal(pref.health, 'stalled');
  assert.equal(pref.lastOutcomeAt, ago(10 * DAY));
  // no completedAt on a done step: updatedAt is used
  const fb = one(build(1, [[2, 'done', { completedAt: null, updatedAt: ago(1 * DAY) }], [3, 'todo']]));
  assert.equal(fb.health, 'moving');
  assert.equal(fb.lastOutcomeAt, ago(1 * DAY));
  // a non-done step with a fresh updatedAt is never an outcome
  const open = one(build(1, [[2, 'done', { completedAt: ago(10 * DAY) }], [3, 'in_progress', { updatedAt: ago(1 * HOUR) }], [4, 'todo', { updatedAt: NOW }]]));
  assert.equal(open.health, 'stalled');
  assert.equal(open.lastOutcomeAt, ago(10 * DAY));
});

test('activity does not count: fresh comments, updatedAt and lastActivityAt on open steps leave it stalled', () => {
  const issues = build(1, [
    [2, 'done', { completedAt: ago(9 * DAY) }],
    [3, 'in_progress', { updatedAt: ago(1 * HOUR), lastActivityAt: ago(1 * HOUR) }],
  ], { updatedAt: ago(1 * HOUR), lastActivityAt: ago(1 * HOUR) });
  const s = {
    ...snap(issues),
    commentsByIssueId: { s3: [{ id: 'c', createdAt: ago(1 * HOUR), body: 'working hard' }], p1: [{ id: 'c2', createdAt: ago(1 * HOUR), body: 'hi' }] },
  };
  assert.equal(summarizeBuilds(s, { now: NOW })[0].health, 'stalled');
});

test('non-build parents and cancelled steps are ignored', () => {
  const issues = [
    ...build(1, [[2, 'done', { completedAt: ago(DAY) }], [3, 'cancelled'], [4, 'todo']]),
    card('p70', 'STA-70', { description: 'ops, no github link' }),
    card('s71', 'STA-71', { parentId: 'p70', status: 'done' }),
    card('sub', 'STA-72', { parentId: 'p70', description: gh(5) }), // a sub-card is not a build
    card('p80', 'STA-80', { description: gh(80), status: 'cancelled' }), // cancelled build
  ];
  const out = sum(issues);
  assert.deepEqual(out.map((b) => b.identifier), ['STA-1']);
  assert.equal(out[0].progress.total, 2); // cancelled step not counted
});

test('row shape: identifier, title, build page url, github url, progress without a percentage', () => {
  const b = one(build(7, [[8, 'done', { completedAt: ago(DAY) }]]));
  assert.equal(b.identifier, 'STA-7');
  assert.equal(b.title, 'T STA-7');
  assert.equal(b.url, '/build/STA-7');
  assert.equal(b.githubIssueUrl, gh(7));
  assert.ok(!JSON.stringify(b).includes('%'));
});

test('sort: blocked (longest first), stalled, moving, not started, done; ties by identifier', () => {
  const issues = [
    ...build(10, [[11, 'done']]), // done (updatedAt NOW)
    ...build(20, []), // not started
    ...build(30, [[31, 'done', { completedAt: ago(DAY) }], [32, 'todo']]), // moving
    ...build(25, [[26, 'done', { completedAt: ago(DAY) }], [27, 'todo']]), // moving, ties by id with 30
    ...build(40, [[41, 'todo']]), // stalled
    ...build(35, [[36, 'todo']]), // stalled, sorts before 40
    ...build(50, [[51, 'blocked', { updatedAt: ago(1 * DAY) }]]), // blocked 1d
    ...build(60, [[61, 'blocked', { updatedAt: ago(5 * DAY) }]]), // blocked 5d: first
  ];
  assert.deepEqual(sum(issues).map((b) => b.identifier), ['STA-60', 'STA-50', 'STA-35', 'STA-40', 'STA-25', 'STA-30', 'STA-20', 'STA-10']);
});

test('buildBuildView output is unchanged (deepEqual snapshot)', () => {
  const ui = 'http://127.0.0.1:3100';
  const step = (id, status, waitingOn = []) => ({
    identifier: `STA-${id}`, title: `T STA-${id}`, status,
    url: `${ui}/STA/issues/STA-${id}`, evidenceUrl: `${ui}/STA/issues/STA-${id}`, waitingOn,
  });
  const s2 = step(2, 'done');
  const s3 = step(3, 'in_progress');
  const s4 = step(4, 'blocked', [{ identifier: 'STA-3', title: 'T STA-3', status: 'in_progress' }]);
  const issues = build(1, [
    [2, 'done', { completedAt: ago(DAY) }], [3, 'in_progress'], [4, 'blocked', { blockedByIssueIds: ['s3'] }], [5, 'cancelled'],
  ]);
  assert.deepEqual(buildBuildView(snap(issues), 'STA-1', { boardUiBaseUrl: ui }), {
    ok: true,
    identifier: 'STA-1',
    title: 'T STA-1',
    githubIssueUrl: gh(1),
    url: `${ui}/STA/issues/STA-1`,
    evidenceUrl: `${ui}/STA/issues/STA-1`,
    progress: { done: 1, total: 3, label: '1 of 3 steps done' },
    current: [s3],
    blocked: [s4],
    steps: [s2, s3, s4],
    fetchedAt: NOW,
  });
});

// ---- server ----
async function serve(options) {
  const { server } = createStapleServer({ nowFn: () => new Date(NOW), ...options });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

test('server: /api/builds returns {ok, builds, fetchedAt} using the injected clock', async () => {
  const issues = [
    ...build(1, [[2, 'done', { completedAt: ago(DAY) }], [3, 'todo']]),
    ...build(4, [[5, 'blocked', { updatedAt: ago(2 * DAY) }]]),
    card('p70', 'STA-70', { description: 'ops' }),
  ];
  const app = await serve({ loadSnapshot: async () => snap(issues) });
  try {
    const res = await fetch(`${app.base}/api/builds`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /application\/json/);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.fetchedAt, NOW);
    assert.deepEqual(body.builds.map((b) => [b.identifier, b.health]), [['STA-4', 'blocked'], ['STA-1', 'moving']]);
    assert.equal(body.builds[0].blockedFor, 2 * DAY);
    const head = await fetch(`${app.base}/api/builds`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
  } finally {
    await app.close();
  }
});

test('server: /api/builds is 503 when the loader throws or /issues did not load', async () => {
  const thrown = await serve({ loadSnapshot: async () => { throw new Error('Cannot connect to Paperclip'); } });
  try {
    const res = await fetch(`${thrown.base}/api/builds`);
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.status, 'offline');
  } finally {
    await thrown.close();
  }
  const partial = await serve({
    loadSnapshot: async () => ({ ...snap([]), availability: { issues: false }, warnings: ['Could not load cards.'] }),
  });
  try {
    assert.equal((await fetch(`${partial.base}/api/builds`)).status, 503);
  } finally {
    await partial.close();
  }
});

test('server: /builds serves builds.html with the page CSP; HEAD has headers and no body', async () => {
  const app = await serve({ loadSnapshot: async () => snap([]) });
  try {
    const page = await fetch(`${app.base}/builds`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /text\/html/);
    const csp = page.headers.get('content-security-policy');
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /connect-src 'self'/);
    assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(page.headers.get('cache-control'), 'no-store');
    assert.match(await page.text(), /\/api\/builds/);
    const buildPage = await fetch(`${app.base}/build/STA-1`);
    assert.equal(csp, buildPage.headers.get('content-security-policy'));
    const head = await fetch(`${app.base}/builds`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-security-policy'), csp);
    assert.equal(await head.text(), '');
  } finally {
    await app.close();
  }
});

test('static: builds.html and index.html wire the Builds page without innerHTML', () => {
  const html = readFileSync(join(here, '..', 'public', 'builds.html'), 'utf8');
  assert.doesNotMatch(html, /innerHTML|insertAdjacentHTML|outerHTML|document\.write/);
  assert.match(html, /textContent/);
  assert.match(html, /createElement/);
  assert.match(html, /\/\/ BEGIN safeGithubUrl\r?\n[\s\S]*?\/\/ END safeGithubUrl/);
  assert.match(html, /\^STA-\[1-9\]/); // identifier validated before building /build/ links
  const index = readFileSync(join(here, '..', 'public', 'index.html'), 'utf8');
  assert.match(index, /href="\/builds"/);
});

test('static: builds.html safeGithubUrl matches the one in build.html', () => {
  const grab = (f) => readFileSync(join(here, '..', 'public', f), 'utf8').match(/\/\/ BEGIN safeGithubUrl\r?\n([\s\S]*?)\/\/ END safeGithubUrl/)?.[1];
  assert.ok(grab('builds.html'));
  assert.equal(grab('builds.html'), grab('build.html'));
});
