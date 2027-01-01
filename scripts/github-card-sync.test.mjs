import test from 'node:test';
import assert from 'node:assert/strict';
import { firstIssueNumber, plan, sync } from './github-card-sync.mjs';

const config = { repo: 'owner/name', label: 'staple', company: 'company', paperclip: 'http://127.0.0.1:3200' };
const url = number => `https://github.com/owner/name/issues/${number}`;
const issue = (number, extra = {}) => ({ number, title: `Issue ${number}`, state: 'open', labels: [{ name: 'staple' }], ...extra });
const card = (id, number, extra = {}) => ({ id, description: `${url(number)}\nDetails`, status: 'backlog', assigneeAgentId: null, assigneeUserId: null, ...extra });

function fixture(issues, cards, patchStatus = 200, comments = {}) {
  const calls = [];
  const fetcher = async (input, init = {}) => {
    const path = new URL(input).pathname;
    const method = init.method ?? 'GET';
    calls.push({ method, path, body: init.body ? JSON.parse(init.body) : null, headers: init.headers });
    let body;
    if (path === '/repos/owner/name/issues') body = issues;
    else if (path === '/api/companies/company/issues' && method === 'GET') body = cards;
    else if (path === '/api/companies/company/issues' && method === 'POST') {
      const created = { id: `new-${cards.length + 1}`, ...JSON.parse(init.body) };
      cards.push(created);
      body = created;
    } else if (path.endsWith('/comments') && method === 'GET') {
      body = comments[path.split('/').at(-2)] ?? [];
    } else if (path.startsWith('/api/issues/') && method === 'PATCH') {
      if (patchStatus !== 200) return { ok: false, status: patchStatus, headers: new Headers(), json: async () => ({}) };
      const existing = cards.find(value => value.id === path.split('/').at(-1));
      if (!existing) throw new Error('Unknown card');
      Object.assign(existing, JSON.parse(init.body));
      body = existing;
    } else throw new Error(`${method} ${path}`);
    return { ok: true, status: 200, headers: new Headers(), json: async () => body };
  };
  const run = (apply = false) => sync({ ...config, apply }, { fetcher, env: { PAPERCLIP_API_KEY: 'secret' }, log: () => {} });
  return { calls, cards, run, fetcher };
}

test('matches canonical link anywhere in description and reports unlabelled links', async () => {
  const f = fixture([issue(1), issue(2, { labels: [] })], [card('a', 1, { description: `Read ${url(1)}.` }), card('b', 2)]);
  const plan = await f.run();
  assert.deepEqual(plan, [{ type: 'unlabelled', number: 2, card: 'b' }]);
  assert.equal(f.calls.filter(c => c.method !== 'GET').length, 0);
});

test('creates unassigned backlog card and rerun creates nothing', async () => {
  const f = fixture([issue(3)], []);
  assert.equal((await f.run()).at(0).type, 'create');
  assert.equal(f.cards.length, 0);
  await f.run(true);
  assert.deepEqual(f.calls.find(c => c.method === 'POST').body, {
    title: 'GH-3: Issue 3', description: `${url(3)}\n`, status: 'backlog', assigneeAgentId: null, assigneeUserId: null,
  });
  assert.deepEqual(await f.run(true), []);
  assert.equal(f.cards.length, 1);
});

test('duplicates are reported and neither is changed', async () => {
  const f = fixture([issue(4, { state: 'closed', state_reason: 'completed' })], [card('a', 4), card('b', 4)]);
  assert.equal((await f.run(true))[0].type, 'duplicate');
  assert.equal(f.calls.filter(c => c.method !== 'GET').length, 0);
});

test('closed reasons update unassigned cards; open and terminal cards stay unchanged', async () => {
  const f = fixture([
    issue(5, { state: 'closed', state_reason: 'completed' }),
    issue(6, { state: 'closed', state_reason: 'not_planned' }),
    issue(7),
    issue(8, { state: 'closed', state_reason: 'completed' }),
  ], [card('a', 5), card('b', 6), card('c', 7, { status: 'in_progress' }), card('d', 8, { status: 'cancelled' })]);
  await f.run(true);
  assert.deepEqual(f.cards.map(c => c.status), ['done', 'cancelled', 'in_progress', 'cancelled']);
  assert.equal(f.calls.filter(c => c.method === 'PATCH').length, 2);
});

test('assigned cards needing completion are skipped', async () => {
  const f = fixture([issue(9, { state: 'closed', state_reason: 'completed' })], [card('a', 9, { assigneeAgentId: 'agent' })]);
  assert.equal((await f.run(true))[0].type, 'assigned-skip');
  assert.equal(f.calls.filter(c => c.method !== 'GET').length, 0);
});

test('new closed card reaches terminal state in the same apply', async () => {
  const f = fixture([issue(10, { state: 'closed', state_reason: 'completed' })], []);
  await f.run(true);
  assert.equal(f.cards[0].status, 'done');
  assert.deepEqual(f.calls.filter(c => c.method !== 'GET').map(c => c.method), ['POST']);
});

test('a card belongs only to the first issue it links', async () => {
  const f = fixture([issue(11), issue(12, { state: 'closed', state_reason: 'completed' })],
    [card('a', 11, { description: `${url(11)}\nSee also ${url(12)}` })]);
  await f.run(true);
  assert.equal(f.cards.find(c => c.id === 'a').status, 'backlog');
  assert.equal(f.cards.filter(c => c.description.startsWith(url(12))).length, 1);
});

test('a refused status change (403) is reported and the run carries on; other failures stop it', async () => {
  const issues = [issue(12, { state: 'closed', state_reason: 'completed' })];
  const f = fixture(issues, [card('a', 12)], 403);
  const logged = [];
  await sync({ ...config, apply: true }, { fetcher: f.fetcher, env: { PAPERCLIP_API_KEY: 'secret' }, log: line => logged.push(JSON.parse(line)) });
  assert.ok(logged.some(entry => entry.type === 'update-refused'));
  const g = fixture(issues, [card('a', 12)], 500);
  await assert.rejects(g.run(true), /HTTP 500/);
});

test('plan reports reopened issues and compares all linked cards when label is omitted', () => {
  assert.equal(firstIssueNumber(`See ${url(7)} and ${url(8)}`, 'owner/name'), 7);
  const actions = plan(
    [issue(13, { state: 'open' }), issue(14, { state: 'closed', state_reason: 'completed', labels: [] })],
    [card('done-card', 13, { status: 'done' }), card('open-card', 14, { status: 'todo' })],
    { repo: 'owner/name' },
  );
  assert.deepEqual(actions, [
    { type: 'reopened', number: 13, card: 'done-card' },
    { type: 'update', number: 14, card: 'open-card', status: 'done' },
  ]);
});

test('a card whose last note says something is still off is left open by a merge, and the log says why (GH-443)', async () => {
  const closed = [issue(15, { state: 'closed', state_reason: 'completed' })], said = body => ({ a: [{ body, createdAt: '2026-01-01T00:00:00Z' }] }), logged = [];
  const f = fixture(closed, [card('a', 15)], 200, said("What's left is the go-live yes."));
  await sync({ ...config, apply: true }, { fetcher: f.fetcher, env: { PAPERCLIP_API_KEY: 'secret' }, log: line => logged.push(JSON.parse(line)) });
  assert.equal(f.cards[0].status, 'backlog'); assert.match(logged.find(x => x.type === 'left-open').why, /still off/);
  const g = fixture(closed, [card('a', 15)], 200, said('Built, merged and seen on the page.')); await g.run(true); assert.equal(g.cards[0].status, 'done');
  const tool = fixture([issue(15, { state: 'closed', state_reason: 'completed', labels: [{ name: 'type:tool' }, ...(issue(15).labels ?? [])] })], [card('a', 15)], 200, said('Merged.')); await tool.run(true); assert.equal(tool.cards[0].status, 'backlog', 'and so is a tool nobody has seen in use');
});
