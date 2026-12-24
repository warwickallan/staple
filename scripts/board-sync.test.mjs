import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boardClient, checkStatus, homeOf, nextStatus, outOfStep, pass, planAll, takeLock, wantsCard } from './board-sync.mjs';

const S = 'warwickallan/staple', M = 'FusionOSv2/mabel', C = 'FusionOSv2/cap', repos = [S, M, C];
const link = (repo, n) => `https://github.com/${repo}/issues/${n}`;
const issue = (number, extra = {}) => ({ number, title: `Issue ${number}`, state: 'open', labels: [], ...extra });
const card = (id, repo, n, extra = {}) => ({ id, identifier: id, description: `${link(repo, n)}\n`, status: 'backlog', parentId: null, assigneeAgentId: null, assigneeUserId: null, ...extra });
const plan = (issues, cards) => planAll({ repos, issuesByRepo: { [S]: [], [M]: [], [C]: [], ...issues }, cards });

// A board that behaves like the real one: it keeps what it's given, pages by 100 and refuses a wrong key.
function world(issues, cards, { failOn } = {}) {
  const writes = [], all = { [S]: [issue(900)], [M]: [issue(901)], [C]: [issue(902)] };
  for (const r of repos) all[r].push(...(issues[r] ?? []));
  cards.push(card('X1', S, 900), card('X2', M, 901), card('X3', C, 902));
  const fetchImpl = async (input, init = {}) => {
    const u = new URL(input), path = u.pathname.replace(/^\/api/, ''), method = init.method ?? 'GET', reply = (status, body) => new Response(JSON.stringify(body), { status });
    if (init.headers.Authorization !== 'Bearer k') return reply(401, {});
    if (method !== 'GET') writes.push({ method, path, body: JSON.parse(init.body) });
    if (failOn?.(method, path)) return reply(500, {});
    if (path === '/companies/co/projects') return reply(200, [{ id: 'p1', name: 'Staple Platform' }, { id: 'p2', name: 'MABEL' }, { id: 'p3', name: 'CAP' }]);
    if (path === '/companies/co/issues' && method === 'GET') { const o = Number(u.searchParams.get('offset')); return reply(200, cards.slice(o, o + 100).map(c => (c.full ? { ...c, description: c.description, descriptionTruncated: true, full: undefined } : c))); }
    if (path === '/companies/co/issues') { const c = { id: `N${cards.length}`, identifier: `N${cards.length}`, parentId: null, ...JSON.parse(init.body) }; cards.push(c); return reply(201, c); }
    const c = cards.find(x => path === `/issues/${x.id}`);
    if (!c) return reply(404, {});
    if (method === 'PATCH') Object.assign(c, JSON.parse(init.body));
    return reply(200, c.full ? { ...c, description: c.full } : c);
  };
  const board = boardClient({ base: 'http://board', company: 'co', token: 'k', fetchImpl });
  return { cards, writes, all, run: (apply = true) => pass({ board, repos, apply, readIssues: r => all[r], log: () => {} }) };
}

test('an open issue in any of the three repos gets one card, with no label needed, and a second pass makes nothing', async () => {
  const w = world({ [S]: [issue(1)], [M]: [issue(1)], [C]: [issue(1)] }, []);
  const first = await w.run();
  assert.equal(first.made.length, 3); assert.deepEqual(first.lines, []);
  assert.deepEqual(w.writes.map(x => [x.body.title, x.body.projectId, x.body.status, x.body.assigneeAgentId]), [['GH-1: Issue 1', 'p1', 'backlog', null], ['mabel#1: Issue 1', 'p2', 'backlog', null], ['cap#1: Issue 1', 'p3', 'backlog', null]]);
  assert.deepEqual((await w.run()).made, []); assert.equal(w.writes.length, 3);
});

test('without --apply nothing is written, and the gap is still reported', async () => {
  const w = world({ [M]: [issue(7)] }, []);
  assert.deepEqual((await w.run(false)).lines, ['mabel#7 has no card']); assert.equal(w.writes.length, 0);
});

test('only the map, no-card, and decision or parked issues without the card label stay off the board', () => {
  const l = (...labels) => wantsCard(issue(1, { labels: labels.map(name => ({ name })) }));
  assert.deepEqual([l(), l('type:tool'), l('card', 'decision'), l('card', 'parked')], [true, true, true, true]);
  assert.deepEqual([l('wayfinder:map'), l('no-card'), l('no-card', 'card'), l('decision'), l('parked')], [false, false, false, false, false]);
});

test('a card under a different card is the issue\'s card, so no copy is made; the copy already there is reported', () => {
  const parent = { id: 'P', identifier: 'P', description: 'No link', status: 'todo', parentId: null }, child = card('A', S, 341, { parentId: 'P' });
  assert.deepEqual(plan({ [S]: [issue(341)] }, [parent, child]), { actions: [], problems: [] });
  const two = plan({ [S]: [issue(341)] }, [parent, child, card('B', S, 341)]);
  assert.deepEqual(two.actions, []); assert.deepEqual(outOfStep(two), ['staple#341 has more than one open card (A, B)']);
  // Once the copy is cancelled it stays gone.
  assert.deepEqual(plan({ [S]: [issue(341)] }, [parent, child, card('B', S, 341, { status: 'cancelled' })]), { actions: [], problems: [] });
});

test('work packages under an issue\'s own card are not second cards, at any depth, and a loop of parents ends', () => {
  const cards = [card('A', S, 5), card('B', S, 5, { parentId: 'A' }), card('C', S, 5, { parentId: 'B' })];
  assert.deepEqual(plan({ [S]: [issue(5)] }, cards), { actions: [], problems: [] });
  const loop = [card('A', S, 6, { parentId: 'B' }), { id: 'B', description: '', status: 'todo', parentId: 'A' }];
  assert.deepEqual(plan({ [S]: [issue(6)] }, loop), { actions: [], problems: [] });
});

test('a cancelled only card is never made again while the issue is open; it is reported', () => {
  const p = plan({ [S]: [issue(8)] }, [card('A', S, 8, { status: 'cancelled' })]);
  assert.deepEqual(p.actions, []); assert.deepEqual(outOfStep(p), ['staple#8 is open but its card was cancelled (A)']);
});

test('closing an issue finishes its card: done, or cancelled when it was not planned; closed issues never get new cards', async () => {
  const w = world({ [M]: [issue(2, { state: 'closed', state_reason: 'completed' }), issue(3, { state: 'closed', state_reason: 'not_planned' }), issue(4, { state: 'closed' })] }, [card('A', M, 2, { assigneeAgentId: 'percy' }), card('B', M, 3)]);
  const r = await w.run();
  assert.deepEqual(r.finished, ['A', 'B']); assert.deepEqual(r.lines, []); assert.deepEqual(r.made, []);
  assert.deepEqual(w.cards.slice(0, 2).map(c => c.status), ['done', 'cancelled']);
});

test('a card held by a person or with a live run is left alone; only the person\'s is an alarm', () => {
  const closed = [issue(2, { state: 'closed' }), issue(3, { state: 'closed' })];
  const p = plan({ [S]: closed }, [card('A', S, 2, { assigneeUserId: 'w' }), card('B', S, 3, { activeRun: { id: 'r' } })]);
  assert.deepEqual(p.actions, []); assert.deepEqual(p.problems.map(x => x.kind), ['held-by-person', 'agent-running']);
  assert.deepEqual(outOfStep(p), ['staple#2 is closed but a person holds its open card (A)']);
});

test('a card picked up by a person after the list was read is not closed', async () => {
  const w = world({ [S]: [issue(2, { state: 'closed' })] }, [card('A', S, 2)]);
  const list = w.cards.slice.bind(w.cards); let reads = 0;
  w.cards.slice = (...a) => { const out = list(...a).map(c => ({ ...c })); if (++reads === 1) w.cards[0].assigneeUserId = 'w'; return out; };
  const r = await w.run();
  assert.deepEqual(r.finished, []); assert.equal(w.cards[0].status, 'backlog');
  assert.deepEqual(r.lines, ['staple#2 is closed but a person holds its open card (A)']);
});

test('an open issue whose only card is finished is reported, not reopened', () => {
  const p = plan({ [M]: [issue(9)] }, [card('A', M, 9, { status: 'done' })]);
  assert.deepEqual(p.actions, []); assert.deepEqual(outOfStep(p), ['mabel#9 is open but its card is finished (A)']);
  assert.deepEqual(plan({ [M]: [issue(9)] }, [card('A', M, 9, { status: 'done' }), card('B', M, 9)]), { actions: [], problems: [] });
});

test('the first issue linked is the card\'s issue; other repos, longer numbers and pull requests don\'t count', () => {
  assert.deepEqual(homeOf(`See https://github.com/other/x/issues/1 then ${link(M, 12)} and ${link(S, 3)}`, repos), { repo: M, number: 12 });
  assert.equal(homeOf('https://github.com/warwickallan/staple/pull/3', repos), null);
  const p = plan({ [S]: [issue(1, { pull_request: {} }), issue(12)] }, [card('A', S, 120)]);
  assert.deepEqual(p.actions.map(a => a.number), [12]);
});

test('a card whose link was cut off in the list is read whole before anything is made', async () => {
  const w = world({ [M]: [issue(5)] }, [{ ...card('A', M, 5), description: 'A long description, cut', full: `A long description, cut\n${link(M, 5)}` }]);
  const r = await w.run();
  assert.deepEqual(r.made, []); assert.deepEqual(r.lines, []);
});

test('nothing is written when a list comes back empty, or when far too many cards look missing', async () => {
  const w = world({ [S]: Array.from({ length: 31 }, (_, i) => issue(i + 1)) }, []);
  await assert.rejects(w.run(), /31 new cards/); assert.equal(w.writes.length, 0);
  w.all[M] = []; await assert.rejects(w.run(), /no issues at all for FusionOSv2\/mabel/);
  const bare = world({}, []); bare.cards.length = 0;
  await assert.rejects(bare.run(), /no cards at all/); assert.equal(bare.writes.length, 0);
});

test('a refused write stops the pass, and the next pass finishes the job without a second card', async () => {
  let n = 0; const w = world({ [S]: [issue(1), issue(2)] }, [], { failOn: method => method === 'POST' && ++n === 2 });
  await assert.rejects(w.run(), /HTTP 500/);
  const r = await w.run();
  assert.equal(r.made.length, 1); assert.deepEqual(r.lines, []);
});

test('it speaks once about each change, on the third failure and not before, and again when all is well', () => {
  const now = '2026-12-24T15:00:00.000Z', lines = ['mabel#1 has no card']; let s = null, post;
  const step = x => { ({ status: s, post } = nextStatus(s, { now, ...x })); return post; };
  assert.equal(step({ lines: [] }), null); assert.equal(s.agreedAt, now);
  assert.match(step({ lines }), /mabel#1 has no card/); assert.equal(step({ lines }), null);
  assert.equal(step({ error: 'x' }), null); assert.equal(step({ error: 'x' }), null);
  assert.match(step({ error: 'x' }), /failed 3 times/); assert.equal(step({ error: 'x' }), null);
  assert.match(step({ lines: [] }), /agree again/); assert.equal(step({ lines: [] }), null);
});

test('the check notices a pass that stopped running, is failing, or left something out of step', () => {
  const now = Date.parse('2026-12-24T15:00:00Z'), ok = { at: '2026-12-24T14:55:00Z', failures: 0, outOfStep: [] };
  assert.equal(checkStatus(ok, now), null); assert.match(checkStatus(null, now), /never run/);
  assert.match(checkStatus({ ...ok, at: '2026-12-24T14:30:00Z' }, now), /last ran/);
  assert.match(checkStatus({ ...ok, failures: 1, error: 'boom' }, now), /boom/); assert.match(checkStatus({ ...ok, outOfStep: ['a'] }, now), /Out of step/);
});

test('two passes never overlap, and a dead pass doesn\'t block the next for long', () => {
  const dir = mkdtempSync(join(tmpdir(), 'board-sync-')), file = join(dir, 'lock');
  try {
    assert.equal(takeLock(file), true); assert.equal(takeLock(file), false);
    writeFileSync(file, ''); utimesSync(file, new Date(Date.now() - 700_000), new Date(Date.now() - 700_000));
    assert.equal(takeLock(file), true); assert.equal(takeLock(file), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
