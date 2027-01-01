import test from 'node:test';
import assert from 'node:assert/strict';
import { sync } from './github-card-sync.mjs';

// Only live parent cards (no parentId, not cancelled) match a GitHub issue.
const config = { repo: 'owner/name', label: 'staple', company: 'company', paperclip: 'http://127.0.0.1:3200' };
const url = number => `https://github.com/owner/name/issues/${number}`;
const issue = (number, extra = {}) => ({ number, title: `Issue ${number}`, state: 'open', labels: [{ name: 'staple' }], ...extra });
const card = (id, number, extra = {}) => ({ id, description: `${url(number)}\nDetails`, status: 'backlog', parentId: null, assigneeAgentId: null, assigneeUserId: null, ...extra });

function fixture(issues, cards) {
  const calls = [];
  const fetcher = async (input, init = {}) => {
    const path = new URL(input).pathname;
    const method = init.method ?? 'GET';
    calls.push({ method, path });
    let body;
    if (path === '/repos/owner/name/issues') body = issues;
    else if (path === '/api/companies/company/issues' && method === 'GET') body = cards;
    else if (path.endsWith('/comments') && method === 'GET') body = [];
    else if (path === '/api/companies/company/issues' && method === 'POST') {
      body = { id: `new-${cards.length + 1}`, parentId: null, ...JSON.parse(init.body) };
      cards.push(body);
    } else if (path.startsWith('/api/issues/') && method === 'PATCH') {
      body = cards.find(value => value.id === path.split('/').at(-1));
      Object.assign(body, JSON.parse(init.body));
    } else throw new Error(`${method} ${path}`);
    return { ok: true, status: 200, headers: new Headers(), json: async () => body };
  };
  const run = (apply = false) => sync({ ...config, apply }, { fetcher, env: { PAPERCLIP_API_KEY: 'secret' }, log: () => {} });
  const writes = () => calls.filter(c => c.method !== 'GET').length;
  return { cards, run, calls, writes };
}

test('a sub-card with the same issue URL neither matches nor counts as a duplicate', async () => {
  const f = fixture([issue(1, { state: 'closed', state_reason: 'completed' })], [card('parent', 1), card('sub', 1, { parentId: 'parent' })]);
  assert.deepEqual(await f.run(), [{ type: 'update', number: 1, card: 'parent', status: 'done' }]);
});

test('a sub-card alone does not match: the issue gets its own parent card', async () => {
  const f = fixture([issue(2)], [card('sub', 2, { parentId: 'other' })]);
  assert.equal((await f.run())[0].type, 'create');
});

test('a cancelled card with the same issue URL neither matches nor counts as a duplicate', async () => {
  const f = fixture([issue(3, { state: 'closed', state_reason: 'completed' })], [card('old', 3, { status: 'cancelled' }), card('live', 3)]);
  assert.deepEqual(await f.run(), [{ type: 'update', number: 3, card: 'live', status: 'done' }]);
});

test('an open issue with only a cancelled card gets a new live card', async () => {
  const f = fixture([issue(4)], [card('old', 4, { status: 'cancelled' })]);
  assert.equal((await f.run())[0].type, 'create');
});

test('two live parent cards with the same URL are still a duplicate and are left alone', async () => {
  const f = fixture([issue(5, { state: 'closed', state_reason: 'completed' })], [card('a', 5), card('b', 5), card('sub', 5, { parentId: 'a' })]);
  assert.deepEqual(await f.run(true), [{ type: 'duplicate', number: 5, cards: ['a', 'b'] }]);
  assert.equal(f.writes(), 0);
});

test('idempotent: a second run over the same state changes nothing (dry run and apply)', async () => {
  const f = fixture([
    issue(6, { state: 'closed', state_reason: 'completed' }),
    issue(7, { state: 'closed', state_reason: 'not_planned' }),
    issue(8),
  ], [card('p6', 6), card('s6', 6, { parentId: 'p6' }), card('x6', 6, { status: 'cancelled' }), card('c7', 7, { status: 'cancelled' })]);
  const first = await f.run(true);
  assert.deepEqual(first.map(a => a.type).sort(), ['create', 'update']);
  const writesAfterFirst = f.writes();
  const dry = await f.run(false);
  assert.deepEqual(dry, [], 'dry run after first apply plans nothing');
  assert.deepEqual(await f.run(true), []);
  assert.equal(f.writes(), writesAfterFirst, 'no further writes (so no wakes) on the second run');
});

// A closed issue maps by state_reason: not_planned is cancelled, every other reason (completed, duplicate, reopened, null, missing, unknown) is done.
for (const [reason, status] of [['not_planned', 'cancelled'], ['completed', 'done'], ['duplicate', 'done'], ['reopened', 'done'], [null, 'done'], [undefined, 'done'], ['something_new', 'done']]) {
  test(`closed issue with state_reason ${String(reason)} creates a ${status} card`, async () => {
    const f = fixture([issue(20, { state: 'closed', state_reason: reason })], []);
    assert.deepEqual((await f.run()).map(a => [a.type, a.status]), [['create', status]]);
  });
  test(`closed issue with state_reason ${String(reason)} updates a backlog card to ${status}`, async () => {
    const f = fixture([issue(21, { state: 'closed', state_reason: reason })], [card('c', 21)]);
    assert.deepEqual(await f.run(), [{ type: 'update', number: 21, card: 'c', status }]);
  });
  test(`closed issue with state_reason ${String(reason)} and a cancelled parent does not create a card`, async () => {
    const f = fixture([issue(22, { state: 'closed', state_reason: reason })], [card('old', 22, { status: 'cancelled' })]);
    assert.deepEqual(await f.run(), []);
  });
}
