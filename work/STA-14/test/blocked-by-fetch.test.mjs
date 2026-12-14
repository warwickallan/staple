import test from 'node:test';
import assert from 'node:assert/strict';
import { STAPLE_COMPANY_ID, loadStapleBoardSnapshot } from '../lib/paperclip-client.mjs';
import { buildBuildView } from '../lib/build-view.mjs';

const memReadFile = () => JSON.stringify({ token: 'pcp_test_token_0001' });
const NOW = '2026-12-14T10:00:00.000Z';
const card = (id, identifier, extra = {}) => ({
  id, identifier, title: `Title ${identifier}`, status: 'todo', parentId: null, description: '', updatedAt: NOW, ...extra,
});
// the list endpoint returns parentId but NOT blockedBy / blockedByIssueIds
const list = [
  card('p', 'STA-52', { description: 'https://github.com/warwickallan/staple/issues/52', status: 'in_progress' }),
  card('b1', 'STA-61', { parentId: 'p', status: 'blocked' }),
  card('b2', 'STA-62', { parentId: 'p', status: 'blocked' }),
  card('t1', 'STA-63', { parentId: 'p', status: 'todo' }),
];

function makeFetch(calls, { failIds = [] } = {}) {
  return async (u) => {
    const p = new URL(u).pathname.replace(/^\/api/, '');
    calls.push(p);
    if (p === '/agents/me') return new Response(JSON.stringify({ companyId: STAPLE_COMPANY_ID }));
    if (p.endsWith('/issues')) return new Response(JSON.stringify(list));
    const m = p.match(/^\/issues\/([^/]+)$/);
    if (m) {
      if (failIds.includes(m[1])) return new Response('boom', { status: 500 });
      return new Response(JSON.stringify({
        ...list.find((c) => c.id === m[1]),
        blockedBy: [{ id: 't1', identifier: 'STA-63', title: 'Title STA-63', status: 'todo' }],
      }));
    }
    return new Response(JSON.stringify([]));
  };
}

const load = (calls, opts) => loadStapleBoardSnapshot({ readFile: memReadFile, keyFile: 'mem', fetchImpl: makeFetch(calls, opts), now: NOW });

test('blocked cards get blockedBy from the single-issue view; other cards are not fetched', async () => {
  const calls = [];
  const snap = await load(calls);
  assert.deepEqual(calls.filter((c) => /^\/issues\/[^/]+$/.test(c)).sort(), ['/issues/b1', '/issues/b2']);
  const view = buildBuildView(snap, 'STA-52');
  const b = view.blocked.find((s) => s.identifier === 'STA-61');
  assert.deepEqual(b.waitingOn.map((w) => `${w.identifier} ${w.title}`), ['STA-63 Title STA-63']);
});

test('a failing single-issue fetch does not break the snapshot or the page', async () => {
  const calls = [];
  const snap = await load(calls, { failIds: ['b1'] });
  const view = buildBuildView(snap, 'STA-52');
  assert.equal(view.blocked.length, 2);
  assert.deepEqual(view.blocked.find((s) => s.identifier === 'STA-61').waitingOn, []);
  assert.equal(view.blocked.find((s) => s.identifier === 'STA-62').waitingOn.length, 1);
});
