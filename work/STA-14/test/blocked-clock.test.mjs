import test from 'node:test';
import assert from 'node:assert/strict';
import { STAPLE_COMPANY_ID, loadStapleBoardSnapshot, blockedSinceFromActivity } from '../lib/paperclip-client.mjs';
import { summarizeBuilds } from '../lib/build-view.mjs';

const NOW = '2026-12-14T10:00:00.000Z';
const NOW_MS = Date.parse(NOW);
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const ago = (ms) => new Date(NOW_MS - ms).toISOString();
const upd = (createdAt, status, prev) => ({
  action: 'issue.updated', createdAt, details: { status, ...(prev === undefined ? {} : { _previous: { status: prev } }) },
});
const comment = (createdAt) => ({ action: 'issue.comment_added', createdAt, details: {} });

// Shape of live STA-81's log (read 14 Dec, newest first). It was blocked at 21:55:03, went back to
// in_progress through an unlogged change, and was blocked again at 22:33:38; comments came after.
const STA81 = [
  upd('2026-12-13T22:33:38.000Z', 'blocked', 'in_progress'),
  comment('2026-12-13T22:33:36.000Z'),
  comment('2026-12-13T22:32:58.000Z'),
  upd('2026-12-13T21:55:03.000Z', 'in_progress'),
  upd('2026-12-13T21:55:03.000Z', 'blocked', 'in_progress'),
  comment('2026-12-13T21:53:54.000Z'),
  { action: 'issue.created', createdAt: '2026-12-13T20:28:40.000Z', details: { status: 'todo' } },
];

test('blockedSinceFromActivity: real STA-81 shape gives the latest move into blocked', () => {
  assert.equal(blockedSinceFromActivity(STA81), '2026-12-13T22:33:38.000Z');
});

test('blockedSinceFromActivity: comments and a re-sent "blocked" with no change do not restart the clock', () => {
  const log = [
    comment(ago(1 * HOUR)),
    upd(ago(2 * HOUR), 'blocked'), // status re-sent, nothing changed: no _previous
    comment(ago(1 * DAY)),
    upd(ago(3 * DAY), 'blocked', 'in_progress'),
    upd(ago(4 * DAY), 'in_progress', 'todo'),
  ];
  assert.equal(blockedSinceFromActivity(log), ago(3 * DAY));
});

test('blockedSinceFromActivity: blocked, unblocked, blocked again counts from the last block', () => {
  const log = [
    upd(ago(2 * HOUR), 'blocked', 'in_progress'),
    upd(ago(1 * DAY), 'in_progress', 'blocked'),
    upd(ago(5 * DAY), 'blocked', 'todo'),
  ];
  assert.equal(blockedSinceFromActivity(log), ago(2 * HOUR));
});

test('blockedSinceFromActivity: same-instant entries put blocked first; order of input does not matter', () => {
  const t = ago(DAY);
  assert.equal(blockedSinceFromActivity([upd(t, 'in_progress'), upd(t, 'blocked', 'in_progress')]), t);
  assert.equal(blockedSinceFromActivity([upd(t, 'blocked', 'in_progress'), upd(t, 'in_progress')]), t);
  // oldest-first input gives the same answer as newest-first
  assert.equal(blockedSinceFromActivity([...STA81].reverse()), '2026-12-13T22:33:38.000Z');
});

test('blockedSinceFromActivity: created blocked counts from creation', () => {
  const log = [comment(ago(HOUR)), { action: 'issue.created', createdAt: ago(2 * DAY), details: { status: 'blocked' } }];
  assert.equal(blockedSinceFromActivity(log), ago(2 * DAY));
});

test('blockedSinceFromActivity: no answer when the log cannot say', () => {
  assert.equal(blockedSinceFromActivity(null), null);
  assert.equal(blockedSinceFromActivity({}), null);
  assert.equal(blockedSinceFromActivity([]), null);
  assert.equal(blockedSinceFromActivity([comment(ago(HOUR))]), null);
  assert.equal(blockedSinceFromActivity([upd(ago(HOUR), 'in_progress', 'blocked')]), null); // newest says not blocked
  assert.equal(blockedSinceFromActivity([{ action: 'issue.updated', createdAt: 'not a date', details: { status: 'blocked' } }]), null);
});

const card = (id, identifier, extra = {}) => ({
  id, identifier, title: `T ${identifier}`, status: 'todo', parentId: null, description: '', updatedAt: NOW, ...extra,
});
const build = (steps) => [
  card('p1', 'STA-1', { description: 'https://github.com/warwickallan/staple/issues/1', status: 'in_progress' }),
  ...steps,
];
const one = (issues) => summarizeBuilds({ fetchedAt: NOW, issues, commentsByIssueId: {} }, { now: NOW })[0];

test('summarizeBuilds: blockedFor counts from blockedSince, not from a later updatedAt', () => {
  const b = one(build([card('s2', 'STA-2', { parentId: 'p1', status: 'blocked', blockedSince: ago(3 * DAY), updatedAt: ago(HOUR) })]));
  assert.equal(b.health, 'blocked');
  assert.equal(b.blockedFor, 3 * DAY);
});

test('summarizeBuilds: oldest blocked step is chosen by blockedSince; updatedAt only when blockedSince is missing or bad', () => {
  const b = one(build([
    card('s2', 'STA-2', { parentId: 'p1', status: 'blocked', blockedSince: ago(4 * DAY), updatedAt: ago(HOUR),
      blockedBy: [{ id: 'x', identifier: 'STA-9', title: 'Old blocker', status: 'todo' }] }),
    card('s3', 'STA-3', { parentId: 'p1', status: 'blocked', updatedAt: ago(2 * DAY) }),
    card('s4', 'STA-4', { parentId: 'p1', status: 'blocked', blockedSince: 'garbage', updatedAt: ago(3 * DAY) }),
  ]));
  assert.equal(b.blockedFor, 4 * DAY);
  assert.deepEqual(b.waitingOn.map((w) => w.identifier), ['STA-9']);
});

// Loader: the blocked card's activity is fetched and becomes blockedSince.
const list = [
  card('p', 'STA-52', { description: 'https://github.com/warwickallan/staple/issues/52', status: 'in_progress' }),
  card('b1', 'STA-61', { parentId: 'p', status: 'blocked', updatedAt: ago(HOUR) }),
  card('t1', 'STA-63', { parentId: 'p', status: 'todo' }),
];
function makeFetch(calls, { failActivity = false } = {}) {
  return async (u) => {
    const p = new URL(u).pathname.replace(/^\/api/, '');
    calls.push(p);
    if (p === '/agents/me') return new Response(JSON.stringify({ companyId: STAPLE_COMPANY_ID }));
    if (p.endsWith('/issues')) return new Response(JSON.stringify(list));
    if (p === '/issues/b1/activity') {
      if (failActivity) return new Response('boom', { status: 500 });
      return new Response(JSON.stringify([comment(ago(2 * HOUR)), upd(ago(2 * DAY), 'blocked', 'in_progress')]));
    }
    if (p === '/issues/b1') {
      return new Response(JSON.stringify({ ...list[1], blockedBy: [{ id: 't1', identifier: 'STA-63', title: 'T STA-63', status: 'todo' }] }));
    }
    return new Response(JSON.stringify([]));
  };
}
const load = (calls, opts) => loadStapleBoardSnapshot({
  readFile: () => JSON.stringify({ token: 'pcp_test_token_0001' }), keyFile: 'mem', fetchImpl: makeFetch(calls, opts), now: NOW,
});

test('loader: only blocked cards get an activity fetch, and the builds index counts from the real block time', async () => {
  const calls = [];
  const snap = await load(calls);
  assert.deepEqual(calls.filter((c) => c.endsWith('/activity') && c.startsWith('/issues/')), ['/issues/b1/activity']);
  assert.equal(snap.issues.find((c) => c.id === 'b1').blockedSince, ago(2 * DAY));
  const row = summarizeBuilds(snap, { now: NOW })[0];
  assert.equal(row.blockedFor, 2 * DAY);
  assert.deepEqual(row.waitingOn.map((w) => w.identifier), ['STA-63']);
});

test('loader: a failed activity fetch keeps blockedBy and falls back to updatedAt', async () => {
  const calls = [];
  const snap = await load(calls, { failActivity: true });
  const b1 = snap.issues.find((c) => c.id === 'b1');
  assert.equal('blockedSince' in b1, false);
  assert.equal(b1.blockedBy.length, 1);
  assert.equal(summarizeBuilds(snap, { now: NOW })[0].blockedFor, HOUR);
});
