import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closedAnyhow, handClosed, mergedOpen, CHECKING, aheadAt, audit, beingChecked, boardClient, branchReader, checkStatus, deadQuestions, issueOfBranch, homeOf, neverProved, nextStatus, outOfStep, ownerFor, pass, planAll, report, reportText, staysAsleep, takeLock, tellBuilders, unreadable, wantsCard } from './board-sync.mjs';

const S = 'warwickallan/staple', M = 'FusionOSv2/mabel', C = 'FusionOSv2/cap', repos = [S, M, C];
const link = (repo, n) => `https://github.com/${repo}/issues/${n}`;
const issue = (number, extra = {}) => ({ number, title: `Issue ${number}`, state: 'open', labels: [], ...extra });
const card = (id, repo, n, extra = {}) => ({ id, identifier: id, description: `${link(repo, n)}\n`, status: 'backlog', parentId: null, assigneeAgentId: null, assigneeUserId: null, ...extra });
const plan = (issues, cards) => planAll({ repos, issuesByRepo: { [S]: [], [M]: [], [C]: [], ...issues }, cards });

const ASLEEP = { id: 'keel', name: 'Keel', status: 'idle', runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: false } } };
const moved = (from, to, createdAt) => ({ action: 'issue.updated', createdAt, details: { status: to, _previous: { status: from } } });

// A board that behaves like the real one: it keeps what it's given, pages by 100 and refuses a wrong key.
function world(issues, cards, { failOn, branches = {}, activity = {}, agents = [ASLEEP], prs = {}, asks = [], comments = {}, labels = [], buzzDown = false } = {}) {
  const writes = [], all = { [S]: [issue(900)], [M]: [issue(901)], [C]: [issue(902)] };
  for (const r of repos) all[r].push(...(issues[r] ?? []));
  cards.push(card('X1', S, 900), card('X2', M, 901), card('X3', C, 902));
  const fetchImpl = async (input, init = {}) => {
    const u = new URL(input), path = u.pathname.replace(/^\/api/, ''), method = init.method ?? 'GET', reply = (status, body) => new Response(JSON.stringify(body), { status });
    if (init.headers.Authorization !== 'Bearer k') return reply(401, {});
    if (method !== 'GET') writes.push({ method, path, body: JSON.parse(init.body) });
    const fail = failOn?.(method, path); if (fail) return reply(fail === true ? 500 : fail, {});
    if (path === '/companies/co/agents') return reply(200, agents);
    if (path === '/companies/co/labels') { if (method === 'POST') labels.push({ id: `L${labels.length}`, ...JSON.parse(init.body) }); return reply(method === 'POST' ? 201 : 200, method === 'POST' ? labels.at(-1) : labels); }
    const history = /^\/issues\/(.+)\/activity$/.exec(path); if (history) return reply(200, activity[history[1]] ?? []);
    if (/^\/issues\/.+\/comments$/.test(path) && method === 'GET') return reply(200, []);
    if (path === '/companies/co/projects') return reply(200, [{ id: 'p1', name: 'Staple Platform' }, { id: 'p2', name: 'MABEL' }, { id: 'p3', name: 'CAP' }]);
    if (path === '/companies/co/issues' && method === 'GET') { const o = Number(u.searchParams.get('offset')); return reply(200, cards.slice(o, o + 100).map(c => (c.full ? { ...c, description: c.description, descriptionTruncated: true, full: undefined } : c))); }
    if (path === '/companies/co/issues') { const c = { id: `N${cards.length}`, identifier: `N${cards.length}`, parentId: null, ...JSON.parse(init.body) }; cards.push(c); return reply(201, c); }
    const c = cards.find(x => path === `/issues/${x.id}`);
    if (!c) return reply(404, {});
    if (method === 'PATCH') { const { labelIds, ...body } = JSON.parse(init.body); Object.assign(c, body, labelIds ? { labels: labelIds.map(id => labels.find(l => l.id === id)) } : {}); }
    return reply(200, c.full ? { ...c, description: c.full } : c);
  };
  const board = boardClient({ base: 'http://board', company: 'co', token: 'k', fetchImpl });
  // branches: { repo: { name: when its newest work that isn't on main was done, or null when main has it all } }
  const github = { branches: r => Object.keys(branches[r] ?? {}).map(name => ({ name, commit: { sha: name } })), ahead: (r, sha) => branches[r]?.[sha] ?? null,
    prs: r => prs[r] ?? [], merged: () => [], said: () => [], asks: (r, pr) => { if (buzzDown) throw new Error('Buzz did not finish answering'); return asks.filter(m => m.includes(pr.head.sha)); }, checks: (r, pr) => ({ files: ['scripts/x.mjs'], comments: comments[pr.number] ?? [] }) };
  return { cards, writes, all, agents, branches, activity, prs, asks, comments, labels, run: (apply = true) => pass({ board, github, repos, apply, readIssues: r => all[r], log: () => {} }) };
}

test('an open issue in any of the three repos gets one card, with no label needed, and a second pass makes nothing', async () => {
  const w = world({ [S]: [issue(1)], [M]: [issue(1)], [C]: [issue(1)] }, []);
  const first = await w.run();
  assert.equal(first.made.length, 3); assert.deepEqual(first.lines, []);
  assert.deepEqual(w.writes.map(x => [x.body.title, x.body.projectId, x.body.status, x.body.assigneeAgentId]), [['GH-1: Issue 1', 'p1', 'backlog', null], ['mabel#1: Issue 1', 'p2', 'backlog', null], ['cap#1: Issue 1', 'p3', 'backlog', null]]);
  assert.deepEqual((await w.run()).made, []); assert.equal(w.writes.length, 3);
});

test('GH-556: before a card is made the board is read again, and none is made if the issue already has one', async () => {
  const cards = [card('X1', S, 900), card('X2', M, 901), card('X3', C, 902)];
  const writes = [];
  let listReads = 0;
  const fetchImpl = async (input, init = {}) => {
    const u = new URL(input), path = u.pathname.replace(/^\/api/, ''), method = init.method ?? 'GET', reply = (status, body) => new Response(JSON.stringify(body), { status });
    if (init.headers.Authorization !== 'Bearer k') return reply(401, {});
    if (method !== 'GET') writes.push({ method, path, body: JSON.parse(init.body) });
    if (path === '/companies/co/agents') return reply(200, [ASLEEP]);
    if (path === '/companies/co/labels') return reply(200, []);
    if (/^\/issues\/.+\/(activity|comments)$/.test(path)) return reply(200, []);
    if (path === '/companies/co/projects') return reply(200, [{ id: 'p1', name: 'Staple Platform' }, { id: 'p2', name: 'MABEL' }, { id: 'p3', name: 'CAP' }]);
    if (path === '/companies/co/issues' && method === 'GET') {
      listReads++;
      if (listReads > 1 && !cards.some(c => c.id === 'LATE')) cards.push(card('LATE', S, 1));
      const shown = listReads === 1 ? cards.filter(c => c.id !== 'LATE') : cards;
      return reply(200, shown.slice(Number(u.searchParams.get('offset') || 0), Number(u.searchParams.get('offset') || 0) + 100));
    }
    if (path === '/companies/co/issues') { const c = { id: `N${cards.length}`, identifier: `N${cards.length}`, parentId: null, ...JSON.parse(init.body) }; cards.push(c); return reply(201, c); }
    const c = cards.find(x => path === `/issues/${x.id}`);
    return c ? reply(200, c) : reply(404, {});
  };
  const board = boardClient({ base: 'http://board', company: 'co', token: 'k', fetchImpl });
  const all = { [S]: [issue(900), issue(1)], [M]: [issue(901)], [C]: [issue(902)] };
  const result = await pass({ board, github: null, repos, apply: true, readIssues: r => all[r], log: () => {} });
  assert.deepEqual(result.made, []);
  assert.equal(writes.filter(x => x.method === 'POST').length, 0);
  assert.ok(listReads >= 2, 'the board is read again before a card is made');
});

test('GH-556: three shifted board reads fail the pass and make nothing', async () => {
  const writes = [];
  const page = Array.from({ length: 100 }, (_, i) => card(`D${i}`, S, 900 + i));
  const fetchImpl = async (input, init = {}) => {
    const u = new URL(input), path = u.pathname.replace(/^\/api/, ''), method = init.method ?? 'GET', reply = (status, body) => new Response(JSON.stringify(body), { status });
    if (init.headers.Authorization !== 'Bearer k') return reply(401, {});
    if (method !== 'GET') writes.push({ method, path });
    if (path === '/companies/co/projects') return reply(200, [{ id: 'p1', name: 'Staple Platform' }, { id: 'p2', name: 'MABEL' }, { id: 'p3', name: 'CAP' }]);
    if (path === '/companies/co/issues' && method === 'GET') {
      const o = Number(u.searchParams.get('offset') || 0);
      return reply(200, o === 0 ? page : [page[0]]);
    }
    if (path === '/companies/co/issues') { writes.push({ method, path }); return reply(201, { id: 'N1', identifier: 'N1' }); }
    return reply(200, []);
  };
  const board = boardClient({ base: 'http://board', company: 'co', token: 'k', fetchImpl });
  await assert.rejects(() => pass({ board, github: null, repos, apply: true, readIssues: r => [issue(1)], log: () => {} }), /same card twice after three reads/);
  assert.equal(writes.length, 0);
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

test('it wakes nobody about a change, speaks on the third failure and not before, and once more when it works again', () => {
  const now = '2026-12-24T15:00:00.000Z', lines = ['mabel#1 has no card']; let s = null, post;
  const step = x => { ({ status: s, post } = nextStatus(s, { now, ...x })); return post; };
  assert.equal(step({ lines: [] }), null); assert.equal(s.agreedAt, now);
  assert.equal(step({ lines }), null); assert.equal(s.findings['mabel#1 has no card'].says, 'mabel#1 has no card'); assert.equal(s.agreedAt, now);
  assert.equal(step({ error: 'x' }), null); assert.equal(step({ error: 'x' }), null);
  assert.match(step({ error: 'x' }), /failed 3 times/); assert.equal(step({ error: 'x' }), null);
  assert.equal(step({ lines: [] }), 'Card sync is working again.'); assert.equal(step({ lines: [] }), null);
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

// GH-425: a card shows by itself that work has started.
const T1 = '2026-12-24T10:00:00Z', T2 = '2026-12-24T12:00:00Z', T3 = '2026-12-24T14:00:00Z';
const one = (extra = {}, o = {}, repo = S) => world({ [repo]: [issue(5)] }, [card('A', repo, 5, { assigneeAgentId: 'keel', ...extra })], { branches: { [repo]: { 'gh-5-thing': T2 } }, ...o });
const alone = async (w, left = []) => { const before = JSON.stringify(w.cards); const r = await w.run(); assert.deepEqual(r.moved, []); assert.deepEqual(r.left, left); assert.deepEqual(r.lines, []); assert.deepEqual(w.writes, []); assert.equal(JSON.stringify(w.cards), before); };

test('a branch with work that isn\'t on main moves its card from backlog or to do to in progress, in every repo, once', async () => {
  for (const repo of repos) for (const status of ['backlog', 'todo']) {
    const w = one({ status }, {}, repo), r = await w.run();
    assert.deepEqual(r.moved, ['A']); assert.deepEqual(r.left, []); assert.equal(w.cards[0].status, 'in_progress');
    assert.deepEqual(w.writes, [{ method: 'PATCH', path: '/issues/A', body: { status: 'in_progress' } }], 'only the status is sent, never who holds it');
    assert.deepEqual((await w.run()).moved, []); assert.equal(w.writes.length, 1);
  }
});

test('no branch, a branch already on main, another issue\'s branch, or the same number in another repo moves nothing', async () => {
  for (const branches of [{}, { [S]: { 'gh-5-thing': null } }, { [S]: { 'gh-55-other': T2, 'gh-five': T2, 'x-gh-5-thing': T2, 'gh-5': T2 } }, { [M]: { 'gh-5-thing': T2 } }]) await alone(one({}, { branches }));
  assert.deepEqual(['gh-425-status', 'GH-7-x', 'gh-425', 'gh-0-x', 'agh-4-x'].map(issueOfBranch), [425, 7, null, null, null]);
  const w = one({}, { branches: { [S]: { 'gh-5-old': null, 'gh-5-new': T2 } } }); assert.deepEqual((await w.run()).moved, ['A']);
});

test('a card that is blocked, held by a person, being run, in review or already in progress is left alone', async () => {
  for (const extra of [{ status: 'blocked' }, { blockedBy: [{ status: 'done' }, { status: 'todo' }] }, { assigneeAgentId: null, assigneeUserId: 'w' }, { activeRun: { id: 'r' } }, { executionRunId: 'r' }, { status: 'in_review' }, { status: 'in_progress' }]) await alone(one(extra));
  assert.deepEqual((await one({ blockedBy: [{ status: 'done' }] }).run()).moved, ['A'], 'a blocker that is done no longer blocks');
});

test('a card moved by hand after the branch last changed stays put; newer work moves it again; making or editing it isn\'t a move', async () => {
  await alone(one({}, { activity: { A: [moved('in_progress', 'backlog', T3), moved('backlog', 'in_progress', T1)] } }));
  const w = one({}, { activity: { A: [moved('in_progress', 'backlog', T1)] } }); assert.deepEqual((await w.run()).moved, ['A']);
  const made = one({}, { activity: { A: [{ action: 'issue.created', createdAt: T3, details: { status: 'backlog' } }, { action: 'issue.updated', createdAt: T3, details: { title: 'x', _previous: { title: 'y' } } }] } }); assert.deepEqual((await made.run()).moved, ['A']);
});

test('no move can wake an agent: only a wake switch that is off counts, not a pause', async () => {
  const left = ['staple#5 (A, backlog): work has started, but moving the card could wake its agent, so it was left'];
  for (const [status, heartbeat] of [['idle', { wakeOnDemand: true }], ['idle', {}], ['paused', { wakeOnDemand: true }], ['paused', undefined], ['idle', { wakeOnDemand: false, selfWakeOnly: true }], ['idle', { wakeOnDemand: 'false' }]]) await alone(one({}, { agents: [{ id: 'keel', status, runtimeConfig: { heartbeat } }] }), left);
  await alone(one({}, { agents: [] }), left);
  assert.equal(staysAsleep({ runtimeConfig: { heartbeat: { wakeOnAssignment: false } } }), true); assert.equal(staysAsleep({ runtimeConfig: { heartbeat: { wakeOnDemand: true, wakeOnAssignment: false } } }), false);
});

test('a card with nobody on it can\'t be in progress, so it is listed and nobody is put on it', () => alone(one({ assigneeAgentId: null, status: 'todo' }), ['staple#5 (A, to do): work has started, but nobody is on the card, so it can\'t say in progress']));

test('without --apply nothing is written, and the card that would move is listed', async () => {
  const w = one(), r = await w.run(false);
  assert.deepEqual([r.moved, r.left, w.writes], [[], ['staple#5 (A, backlog): work has started, but the card doesn\'t say in progress yet'], []]);
});

test('a switch turned on, or a card taken by a person, after the list was read stops the move', async () => {
  for (const change of [w => { w.agents[0] = { ...ASLEEP, runtimeConfig: { heartbeat: { wakeOnDemand: true } } }; }, w => { Object.assign(w.cards[0], { assigneeAgentId: null, assigneeUserId: 'w' }); }]) {
    const w = one({}, { agents: [ASLEEP] }), list = w.cards.slice.bind(w.cards); let reads = 0;
    w.cards.slice = (...a) => { const out = list(...a).map(c => ({ ...c })); if (++reads === 2) change(w); return out; };   // the second read is the one the moves are planned from
    assert.deepEqual((await w.run()).moved, []); assert.deepEqual(w.writes, []);
  }
});

test('one card the board refuses is listed and the next still moves; a broken board stops the pass', async () => {
  const two = failOn => world({ [S]: [issue(5), issue(6)] }, [card('A', S, 5, { assigneeAgentId: 'keel' }), card('B', S, 6, { assigneeAgentId: 'keel' })], { failOn, branches: { [S]: { 'gh-5-x': T2, 'gh-6-x': T2 } } });
  const r = await two((m, path) => m === 'PATCH' && path === '/issues/A' && 422).run();
  assert.deepEqual([r.moved, r.left], [['B'], ['staple#5 (A, backlog): work has started, but the board refused the move']]);
  await assert.rejects(two(m => m === 'PATCH').run(), /HTTP 500/);
});

test('only the issue\'s own card moves: not a work package under it, not one of two copies, not a closed issue\'s', async () => {
  const w = one(); w.cards.push(card('A2', S, 5, { parentId: 'A', assigneeAgentId: 'keel' })); assert.deepEqual((await w.run()).moved, ['A']); assert.equal(w.cards.find(c => c.id === 'A2').status, 'backlog');
  const copies = one(); copies.cards.push(card('B', S, 5, { assigneeAgentId: 'keel' })); const r = await copies.run(); assert.deepEqual([r.moved, r.left, copies.writes], [[], [], []]);
  const shut = one(); shut.all[S].find(i => i.number === 5).state = 'closed'; assert.deepEqual((await shut.run()).moved, []); assert.equal(shut.cards[0].status, 'done');
});

test('cards left for a person are kept for --check but never posted, and never make the check fail', () => {
  const now = '2026-12-24T15:00:00.000Z', { status, post } = nextStatus(null, { now, left: ['x'], moved: ['A'], onMain: ['s'] });
  assert.equal(post, null); assert.deepEqual([status.left, status.moved, status.onMain, status.agreedAt], [['x'], ['A'], ['s'], now]); assert.equal(checkStatus(status, Date.parse(now)), null);
  const failed = nextStatus(status, { now, error: 'x' }).status; assert.deepEqual([failed.left, failed.onMain], [['x'], ['s']], 'a failed pass forgets nothing');
});

test('a commit on main is asked about once; work that isn\'t is asked about every time; a branch that is gone is forgotten', () => {
  const asked = [], open = () => ({ get: path => { asked.push(path); return path.endsWith('done') ? { ahead_by: 0, commits: [] } : { ahead_by: 2, commits: [{ commit: { committer: { date: T1 } } }, { commit: { committer: { date: T2 } } }] }; } });
  const first = branchReader(open); assert.deepEqual([first.ahead(S, 'done'), first.ahead(S, 'new')], [null, T2]); assert.deepEqual(first.onMain(), ['done']);
  asked.length = 0; const next = branchReader(open, ['done', 'gone']); next.ahead(S, 'done'); next.ahead(S, 'new'); assert.deepEqual(asked, ['compare/HEAD...new']); assert.deepEqual(next.onMain(), ['done']);
  assert.equal(aheadAt({ ahead_by: 0, commits: [] }), null);
});

// GH-425: a card says "Being checked" while a checker has been asked about its PR's newest commit.
const SHA = 'a'.repeat(40), SHA2 = 'b'.repeat(40);
const pull = (repo, n, issueNo, extra = {}) => ({ number: n, title: `GH-${issueNo}: a change`, body: 'Built by: Keel (Opus)', state: 'open', draft: false, created_at: T1, html_url: `https://github.com/${repo}/pull/${n}`, head: { ref: `gh-${issueNo}-x`, sha: SHA }, ...extra });
const ask = (repo, n, sha = SHA, who = 'Gravity') => `@${who} ready to check: https://github.com/${repo}/pull/${n} at \`${sha}\`. Risk NORMAL.`;
const verdict = (word, sha = SHA) => ({ user: { login: 'gravity-wa[bot]' }, created_at: T2, body: `Cross-family check (Gravity, at \`${sha}\`): **${word}**\nBlocks: done-when` });
const asked = (extra = {}, o = {}, repo = S) => world({ [repo]: [issue(5, { labels: [{ name: 'risk:normal' }] })] }, [card('A', repo, 5, { status: 'in_progress', assigneeAgentId: 'keel', labels: [], ...extra })], { prs: { [repo]: [pull(repo, 50, 5)] }, asks: [ask(repo, 50)], labels: [{ id: 'keep', name: 'Mine' }], ...o });
const labelsOf = w => (w.cards[0].labels ?? []).map(l => l.name);

test('a PR whose newest commit a checker was asked about labels its card, in every repo, once, and changes nothing else', async () => {
  for (const repo of repos) {
    const w = asked({ labels: [{ id: 'keep', name: 'Mine' }] }, {}, repo), r = await w.run();
    assert.deepEqual([r.labelled, r.moved, r.left, r.lines], [['+A'], [], [], []]); assert.deepEqual(labelsOf(w), ['Mine', CHECKING]); assert.equal(w.cards[0].status, 'in_progress');
    assert.deepEqual(w.writes.map(x => [x.method, Object.keys(x.body)]), [['POST', ['name', 'color']], ['PATCH', ['labelIds']]]);
    assert.deepEqual((await w.run()).labelled, []); assert.equal(w.writes.length, 2);
  }
});

test('a FAIL, a new commit after the ask, the merge, or going back to draft takes the label off and leaves the others', async () => {
  for (const change of [w => { w.comments[50] = [verdict('FAIL')]; }, w => { w.prs[S][0].head.sha = SHA2; }, w => { w.prs[S].length = 0; }, w => { w.prs[S][0].draft = true; }, w => { w.prs[S].length = 0; Object.assign(w.all[S].find(i => i.number === 5), { state: 'closed' }); }]) {
    const w = asked({ labels: [{ id: 'keep', name: 'Mine' }] }); await w.run(); change(w);
    assert.deepEqual((await w.run()).labelled, ['-A']); assert.deepEqual(labelsOf(w), ['Mine']);
  }
  const again = asked(); again.comments[50] = [verdict('FAIL')]; again.prs[S][0].head.sha = SHA2; again.asks.push(ask(S, 50, SHA2)); assert.deepEqual((await again.run()).labelled, ['+A'], 'asked again after the fix');
});

test('a PASS keeps the label until the merge; a FAIL from somebody who isn\'t trusted counts for nothing', async () => {
  for (const c of [verdict('PASS'), { ...verdict('FAIL'), user: { login: 'stranger' } }, verdict('FAIL', SHA2)]) assert.equal(beingChecked({ pr: pull(S, 50, 5), repo: S, asks: [ask(S, 50)], files: ['scripts/x.mjs'], issue: issue(5), comments: [c] }), true);
});

test('no ask, an ask about another PR, or talk that only mentions the commit adds no label', async () => {
  for (const asks of [[], [ask(S, 51)], [ask(M, 50)], [`I pushed ${SHA}`], [`He said: ${ask(S, 50)}`]]) { const w = asked({}, { asks }); assert.deepEqual((await w.run()).labelled, []); assert.deepEqual(w.writes, []); }
  const other = asked({}, { prs: { [S]: [pull(S, 50, 7)] } }); assert.deepEqual((await other.run()).labelled, []);
});

test('a card that is blocked, held by a person, or put back since the work changed gets no label and keeps the one it has', async () => {
  const on = [{ id: 'L1', name: CHECKING }];
  for (const extra of [{ status: 'blocked' }, { assigneeAgentId: null, assigneeUserId: 'w' }]) { const w = asked(extra); await w.run(); assert.deepEqual(w.writes, []); const had = asked({ ...extra, labels: on }, { asks: [] }); await had.run(); assert.deepEqual(had.writes, []); }
  const put = T => asked({ status: 'backlog', assigneeAgentId: null }, { branches: { [S]: { [SHA]: T2 } }, activity: { A: [moved('in_progress', 'backlog', T)] } });
  assert.deepEqual((await put(T3).run()).labelled, []); assert.deepEqual((await put(T1).run()).labelled, ['+A']);
});

test('if Buzz can\'t be read no label changes and the rest of the pass still counts', async () => {
  const w = asked({ labels: [{ id: 'L1', name: CHECKING }] }, { buzzDown: true }); w.all[S].push(issue(8));
  const r = await w.run(); assert.deepEqual([r.labelled, r.made.length, r.lines], [[], 1, []]); assert.deepEqual(labelsOf(w), [CHECKING]);
});

test('without --apply a label is listed, on and off, and nothing is written', async () => {
  const w = asked(); assert.deepEqual((await w.run(false)).left, [`staple#5 (A, in progress): it's being checked, but the card has no "${CHECKING}" label yet`]); assert.deepEqual(w.writes, []);
  const off = asked({ labels: [{ id: 'L1', name: CHECKING }] }, { asks: [] }); assert.deepEqual((await off.run(false)).left, [`staple#5 (A, in progress): it isn't being checked now, but the card still has the "${CHECKING}" label`]); assert.deepEqual(off.writes, []);
});

// GH-443: what an audit of issues, cards and projects would find.
const NOW = Date.parse('2026-12-26T12:00:00Z'), hoursAgo = h => new Date(NOW - h * 3_600_000).toISOString();
const MARLEY = { ...ASLEEP, id: 'marley', name: 'Marley' }, MACK = { ...ASLEEP, id: 'mack', name: 'Mack' };
const project = (id, name, extra = {}) => ({ id, name, status: 'in_progress', leadAgentId: 'mack', leadUserId: null, goalId: 'g', goalIds: ['g'], archivedAt: null, ...extra });
const P = [project('p1', 'Staple Platform'), project('p2', 'MABEL'), project('p3', 'CAP')];
const kept = (id, extra = {}) => ({ id, identifier: id, title: id, description: '', status: 'todo', projectId: 'p1', parentId: null, assigneeAgentId: 'keel', assigneeUserId: null, updatedAt: hoursAgo(1), ...extra });
const look = (cards, { issues = {}, projects = P, agents = [ASLEEP, MARLEY, MACK], refused } = {}) => audit({ issuesByRepo: { [S]: [], [M]: [], [C]: [], ...issues }, cards, projects, agents, refused, repos, now: NOW }).found;
const kinds = found => found.map(f => [f.key, f.tell]);

test('cards, issues and projects that agree give no finding, and the report says so with its counts', () => {
  const r = audit({ issuesByRepo: { [S]: [issue(1)], [M]: [], [C]: [] }, cards: [kept('A', { description: link(S, 1) })], projects: P, agents: [ASLEEP, MACK], repos, now: NOW });
  assert.deepEqual(r.found, []);
  assert.match(reportText(r), /^Compared 1 cards \(1 open\), 1 issues \(1 open\) and 3 projects\.[^]*GitHub and the board agree\.$/);
});

test('each thing an audit looks for is found once, on cards with no issue too, and goes to the right person', () => {
  const one = (extra, opts) => kinds(look([kept('A', extra)], opts));
  assert.deepEqual(one({ assigneeAgentId: null }), [['owner A', 'Mack']]);
  assert.deepEqual(one({ assigneeAgentId: null, assigneeUserId: 'w' }), [], 'a person can own a card');
  assert.deepEqual(one({ status: 'in_progress', updatedAt: hoursAgo(25) }), [['quiet A', 'Keel']]); assert.deepEqual(one({ status: 'in_progress', updatedAt: hoursAgo(23) }), []);
  assert.deepEqual(one({ status: 'in_progress', updatedAt: hoursAgo(25), lastActivityAt: hoursAgo(1) }), [['quiet A', 'Keel']], "the board's own retries don't count");
  assert.deepEqual(one({ status: 'blocked' }), [['blocked A', 'Keel']]); assert.deepEqual(one({ status: 'blocked', unblockDescriptor: { owner: { agentId: 'mack' }, action: ' ' } }), [['blocked A', 'Keel']]);
  assert.deepEqual(one({ status: 'blocked', unblockDescriptor: { owner: { agentId: 'mack' }, action: 'Waiting on the key' } }), []);
  assert.deepEqual(one({ status: 'blocked', blockedBy: [{ status: 'todo' }] }), []); assert.deepEqual(one({ status: 'blocked', blockedBy: [{ status: 'done' }] }), [['blocked A', 'Keel']]);
  assert.deepEqual(one({ projectId: null }), [['project A', 'Keel']]);
  assert.deepEqual(one({ description: link(M, 1) }, { issues: { [M]: [issue(1)] } }), [['project A', 'Keel']], "MABEL's issue in Staple's project");
  assert.deepEqual(one({ proven: true }), [['proven A', 'Keel']]); assert.deepEqual(one({ mergedAt: hoursAgo(30) }), [['merged A', 'Keel']]);
  assert.deepEqual(one({ description: link(S, 9) }), [['issue A', 'Keel']], 'a link to nothing');
  assert.deepEqual(kinds(look([kept('A', { status: 'done', assigneeAgentId: null, updatedAt: hoursAgo(999) }), kept('B')])), [], 'finished cards are left alone');
});

test('an old title is only a finding when a pass wrote it, and it never repeats the title', () => {
  const at = title => look([kept('A', { title, description: link(S, 1) })], { issues: { [S]: [issue(1, { title: 'Private new words' })] } });
  assert.deepEqual(kinds(at('GH-1: Old words')), [['title A', 'Keel']]); assert.doesNotMatch(at('GH-1: Old words')[0].says, /Private/);
  assert.deepEqual([at('GH-1: Private new words'), at('My own words')], [[], []]);
});

test('issues and cards that disagree are findings, and so is an open card under the finished card of a closed issue', () => {
  const closed = { issues: { [S]: [issue(1, { state: 'closed' })] } }, on = { description: link(S, 1) };
  assert.deepEqual(kinds(look([kept('A', { ...on, status: 'done' })], { issues: { [S]: [issue(1)] } }).filter(f => f.key.startsWith('issue'))), [['issue staple#1', 'Keel']]);
  assert.deepEqual(kinds(look([kept('A', { ...on, status: 'done' }), kept('B', { ...on, parentId: 'A' })], closed)), [['issue B', 'Keel']]);
  assert.deepEqual(look([kept('A', { ...on, activeRun: { id: 'r' } })], closed), [], 'an agent finishing its run is normal');
});

test('a project is checked for its lead, its goal and its state, but not once it is archived or before anything is on it', () => {
  const at = (extra, cards = [kept('A')]) => kinds(look(cards, { projects: [project('p1', 'Staple Platform', extra)] }));
  assert.deepEqual(at({ leadAgentId: null }), [['lead Staple Platform', 'Marley']]); assert.deepEqual(at({ leadAgentId: null, leadUserId: 'w' }), []);
  assert.deepEqual(at({ goalId: null, goalIds: [] }), [['goal Staple Platform', 'Mack']]);
  const wrong = [['state Staple Platform', 'Mack']];
  assert.deepEqual(at({ status: 'planned' }, [kept('A', { status: 'in_progress' })]), wrong); assert.deepEqual(at({ status: 'planned' }), []);
  assert.deepEqual(at({ status: 'planned' }, [kept('A', { status: 'done' }), kept('B', { status: 'backlog' })]), [], 'one finished card and the rest in the backlog is planned');
  assert.deepEqual(at({ status: 'completed' }), wrong); assert.deepEqual(at({}, [kept('A', { status: 'done' })]), wrong); assert.deepEqual(at({}, [kept('A', { status: 'backlog' })]), wrong);
  assert.deepEqual([at({ leadAgentId: null, goalId: null, goalIds: [], status: 'planned' }, []), at({ leadAgentId: null, status: 'planned', archivedAt: hoursAgo(1) })], [[], []]);
});

test('a card nobody owns is given only where it can wake nobody and the board would allow it', () => {
  const awake = { id: 'mack', name: 'Mack', status: 'idle', runtimeConfig: {} }, kind = (status, lead, refused) => ownerFor({ card: { id: 'A', status }, project: P[0], agents: lead ? [lead] : [], refused }).kind;
  assert.deepEqual([kind('backlog', awake), kind('todo', awake), kind('todo', MACK), kind('backlog', { ...MACK, status: 'paused' }), kind('backlog', MACK, { A: 'mack' }), kind('backlog', MACK, { A: 'keel' }), kind('backlog')],
    ['give', 'would-wake', 'give', 'paused', 'refused', 'give', 'no-lead']);
});

// A board that takes the two changes a pass may make, and refuses where it's told to.
function office({ cards, projects = P, agents = [ASLEEP, MARLEY, MACK], issues = {}, refuse = () => null, taken = {}, comments = {}, merged = {}, open = {}, activity = {}, said = {} }) {
  const writes = [], all = { [S]: [issue(900, { state: 'closed' })], [M]: [issue(901, { state: 'closed' })], [C]: [issue(902, { state: 'closed' })] };
  for (const r of repos) all[r].push(...(issues[r] ?? []));
  const write = (what, id, change) => { writes.push([what, id]); const code = refuse(what, id); if (code) throw new Error(`board PATCH /x/${id}: HTTP ${code}`); change(); };
  const board = { cards: async () => cards.map(c => ({ ...c })), projects: async () => projects.map(p => ({ ...p })), agents: async () => agents, comments: async id => comments[id] ?? [], activity: async id => activity[id] ?? [], approvals: async () => [{ status: 'pending' }],
    card: async id => ({ ...cards.find(c => c.id === id), ...taken[id] }), create: async body => { const c = kept(`N${cards.length}`, body); cards.push(c); return c; },
    finish: async (id, status) => { cards.find(c => c.id === id).status = status; }, give: async (id, to) => write('give', id, () => { cards.find(c => c.id === id).assigneeAgentId = to; }), retitle: async (id, title) => write('retitle', id, () => { cards.find(c => c.id === id).title = title; }), startProject: async id => write('startProject', id, () => { projects.find(p => p.id === id).status = 'in_progress'; }) };
  const github = { branches: () => [], ahead: () => null, prs: r => open[r] ?? [], asks: () => [], checks: () => ({ files: [], comments: [] }), merged: r => merged[r] ?? [], said: (r, n) => said[`${r}#${n}`] ?? [] };
  return { cards, projects, writes, github, board, agents, issues: all, run: (extra = {}) => pass({ board, github, repos, apply: true, now: NOW, readIssues: r => all[r], log: () => {}, ...extra }), report: () => report({ board, github, repos, now: NOW, readIssues: r => all[r] }) };
}

test('a pass gives ownerless cards to the lead, the one it just made too, starts the planned project, and then has nothing left to do', async () => {
  const w = office({ cards: [kept('A', { assigneeAgentId: null }), kept('B', { status: 'in_progress' })], projects: [project('p1', 'Staple Platform', { status: 'planned' }), P[1], P[2]], issues: { [S]: [issue(1)] } });
  const before = await w.report(); assert.equal(before.found.length, 3); assert.deepEqual(w.writes, [], 'the report writes nothing');
  await w.run({ apply: false }); assert.deepEqual(w.writes, [], 'and neither does a pass without --apply');
  const r = await w.run(); assert.deepEqual(w.writes, [['give', 'A'], ['give', 'N2'], ['startProject', 'p1']]); assert.equal(r.fixed.length, 3); assert.deepEqual(r.found, []);
  assert.deepEqual((await w.run()).fixed, []); assert.equal(w.writes.length, 3);
});

test('what the board refuses is said once and not tried again, until the project has another lead', async () => {
  const w = office({ cards: [kept('A', { assigneeAgentId: null })], projects: [project('p1', 'Staple Platform'), P[1], P[2]], refuse: () => 409 });
  const r = await w.run(); assert.deepEqual(r.refused, { A: 'mack' }); assert.match(r.found[0].says, /the board refused/); assert.equal(r.found[0].tell, 'Marley');
  const again = await w.run({ refused: r.refused }); assert.equal(w.writes.length, 1); assert.deepEqual(again.refused, r.refused);
  w.projects[0].leadAgentId = 'marley'; await w.run({ refused: r.refused }); assert.equal(w.writes.length, 2);
  const planned = office({ cards: [kept('A', { status: 'in_progress' })], projects: [project('p1', 'Staple Platform', { status: 'planned' }), P[1], P[2]], refuse: () => 403 }), no = await planned.run();
  assert.equal(no.found[0].tell, 'Marley'); assert.deepEqual((await planned.run({ refused: no.refused })).refused, no.refused); assert.equal(planned.writes.length, 1);
  await assert.rejects(office({ cards: [kept('A', { assigneeAgentId: null })], refuse: () => 500 }).run(), /HTTP 500/, 'a board that is down is a failure, not a refusal');
});

test("a pass keeps its own titles the same as their issues', and leaves a title somebody chose", async () => {
  const issues = { [S]: [issue(1, { title: 'New words' }), issue(2), issue(3), issue(4, { title: 'New words' })] }, on = (id, n, title, extra) => kept(id, { title, description: link(S, n), ...extra });
  const cards = () => [on('A', 1, 'GH-1: Old words'), on('B', 2, 'My own words'), on('C', 3, 'GH-3: Issue 3'), on('D', 4, 'GH-4: Old', { status: 'blocked', assigneeAgentId: null, assigneeUserId: 'w', unblockDescriptor: { owner: { agentId: 'keel' }, action: 'Waiting' } })];
  const w = office({ cards: cards(), issues }), r = await w.run();
  assert.deepEqual(w.writes, [['retitle', 'A'], ['retitle', 'D']]); assert.deepEqual(w.cards.map(c => c.title), ['GH-1: New words', 'My own words', 'GH-3: Issue 3', 'GH-4: New words']);
  assert.deepEqual(r.found, [], 'nobody is told'); assert.doesNotMatch(r.fixed.join(), /New words/); await w.run(); assert.equal(w.writes.length, 2);
  const no = office({ cards: cards().slice(0, 3), issues: { [S]: issues[S].slice(0, 3) }, refuse: () => 422 }), first = await no.run(); assert.deepEqual(first.found.map(f => [f.key, f.tell]), [['title A', 'Marley']]);
  await no.run({ refused: first.refused }); assert.equal(no.writes.length, 1);
  const taken = office({ cards: cards().slice(0, 3), issues: { [S]: issues[S].slice(0, 3) }, taken: { A: { title: 'Mine now' } } }); await taken.run(); assert.deepEqual(taken.writes, []);
});

test('a planned project with one finished card and the rest in the backlog is neither moved nor reported', async () => {
  const w = office({ cards: [kept('A', { status: 'done' }), kept('B', { status: 'backlog' })], projects: [project('p1', 'Staple Platform', { status: 'planned' }), P[1], P[2]] });
  assert.deepEqual((await w.run()).found, []); assert.deepEqual(w.writes, []);
});

test("a paused lead's card isn't tried, and a card taken or moved since the list was read is left alone", async () => {
  const paused = office({ cards: [kept('A', { assigneeAgentId: null })], agents: [ASLEEP, { ...MACK, status: 'paused' }] }), r = await paused.run();
  assert.deepEqual(paused.writes, []); assert.match(r.found[0].says, /Mack, is paused/); assert.equal(r.found[0].tell, 'Marley');
  for (const taken of [{ assigneeAgentId: 'keel' }, { assigneeUserId: 'w' }, { status: 'in_progress' }, { status: 'done' }]) { const w = office({ cards: [kept('A', { assigneeAgentId: null, status: 'backlog' })], taken: { A: taken } }); await w.run(); assert.deepEqual(w.writes, []); }
});

test('a card with a proof line for every point of its issue, or of its own, is finished but not closed', async () => {
  const body = '## Done when\n1. It opens.\n2. It shuts.\n', proof = n => ({ body: `Proof #${n}: opened https://github.com/warwickallan/staple/pull/1 on the test copy and saw the page open`, createdAt: hoursAgo(1) });
  const at = async (card, comments) => (await office({ cards: [kept('A', card)], issues: { [S]: card.description === body ? [] : [issue(1, { body })] }, comments: { A: comments } }).report()).found.map(f => f.key);
  for (const card of [{ description: link(S, 1) }, { description: body }]) { assert.deepEqual(await at(card, [proof(1), proof(2)]), ['proven A']); assert.deepEqual(await at(card, [proof(1)]), []); assert.deepEqual(await at(card, [{ body: 'All done!' }]), []); }
  // GH-526: a card's own points come before its issue's, however many each has.
  const own = { description: `${link(S, 1)}\n${body}3. It locks.\n` }; assert.deepEqual(await at(own, [proof(1), proof(2)]), []); assert.deepEqual(await at(own, [proof(1), proof(2), proof(3)]), ['proven A']);
  // GH-568: the same check reads "Finished when" and "Done means".
  for (const heading of ['Finished when', 'Done means']) {
    const headed = `**${heading}**\n1. It opens.\n2. It shuts.\n`;
    const seen = async (card, comments) => (await office({ cards: [kept('A', card)], issues: { [S]: card.description === headed ? [] : [issue(1, { body: headed })] }, comments: { A: comments } }).report()).found.map(f => f.key);
    assert.deepEqual(await seen({ description: headed }, [proof(1), proof(2)]), ['proven A'], heading);
    assert.deepEqual(await seen({ description: link(S, 1) }, [proof(1)]), [], heading);
  }
});

test("a blocked card whose holder's key can't fill the field in says on whom in the holder's own comment, and nobody else's counts", async () => {
  const words = 'Unblock owner: Keel. Waiting on Warwick: which day?', by = (body, x = {}) => ({ body, authorAgentId: 'keel', createdAt: hoursAgo(5), ...x });
  const at = async (comments, card = {}) => (await office({ cards: [kept('A', { status: 'blocked', blockedTransitionAt: hoursAgo(6), ...card })], comments: { A: comments } }).report()).found.map(f => f.key);
  assert.deepEqual(await at([by('Started.'), by(words), by('Still waiting.', { createdAt: hoursAgo(1) })]), []);
  assert.deepEqual(await at([by('**Unblock owner:** Keel. **Waiting on Warwick:** which day?')]), []);
  assert.deepEqual(await at([by(words, { createdAt: hoursAgo(6.5) })]), [], 'said, then blocked');
  assert.deepEqual(await at([by(words, { authorAgentId: null, authorUserId: 'w' })], { assigneeAgentId: null, assigneeUserId: 'w' }), [], 'a person who holds the card');
  for (const [why, list] of [['nothing said', []], ["somebody else's", [by(words, { authorAgentId: 'mack' })]], ['no author', [by(words, { authorAgentId: null })]], ['from the last time it was blocked', [by(words, { createdAt: hoursAgo(9) })]], ['deleted', [by(words, { deletedAt: hoursAgo(4) })]],
    ['no reason', [by('Unblock owner: Keel. Waiting on Warwick:')]], ['on nobody', [by('Unblock owner: Keel.')]], ['only quoted', [by(`I should write "${words}"`)]]]) assert.deepEqual(await at(list), ['blocked A'], why);
});

test('a card that says not started after its work merged is a finding, until somebody moves it, and not while another PR for it is open', async () => {
  const pr = { number: 5, title: 'GH-1: x', body: '', head: { ref: 'gh-1-x' }, merged_at: hoursAgo(30) };
  const at = async (status, activity = [], open = {}, extra = {}) => (await office({ cards: [kept('A', { status, ...extra, description: link(S, 1) }), kept('B')], issues: { [S]: [issue(1)] }, merged: { [S]: [pr] }, open, activity: { A: activity } }).report()).found.map(f => f.key);
  assert.deepEqual(await at('todo'), ['merged A']); assert.deepEqual(await at('backlog', [moved('todo', 'backlog', hoursAgo(40))]), ['merged A']);
  const waits = { unblockDescriptor: { owner: { agentId: 'keel' }, action: 'Waiting on Warwick: which day?' } };
  assert.deepEqual([await at('blocked', [], {}, waits), await at('blocked')], [[], ['blocked A']], 'a card that waits for a date or a release says so by being blocked, with its reason');
  assert.deepEqual([await at('backlog', [moved('in_progress', 'backlog', hoursAgo(2))]), await at('in_progress')], [[], []]);
  const next = { number: 6, title: 'GH-1: the rest', body: '', head: { ref: 'gh-1-rest' }, state: 'open', draft: true }; assert.deepEqual(await at('todo', [], { [S]: [next] }), []);
  assert.deepEqual(await at('todo', [], { [S]: [{ ...next, title: 'GH-2: other', head: { ref: 'gh-2-other' } }] }), ['merged A'], "another issue's PR doesn't count");
});

// GH-443: a finished job sat parked for nine days, because no check looked at the backlog.
const parkedAt = { status: 'backlog', createdAt: hoursAgo(200), updatedAt: hoursAgo(1) }, says = (body, x = {}) => ({ body, authorAgentId: 'keel', createdAt: hoursAgo(5), ...x });
test('a parked card must say what brings it back: one that does not, or whose wait has ended, goes to its holder', async () => {
  const at = async (comments = [], card = {}, activity = []) => (await office({ cards: [kept('A', { ...parkedAt, ...card }), kept('B', { completedAt: hoursAgo(3), ...card.b })], comments: { A: comments }, activity: { A: activity } }).report()).found.filter(f => / A\b/.test(f.key)).map(f => [f.key.split(' ').slice(0, 2).join(' '), f.tell]);
  assert.deepEqual(await at(), [['parked A', 'Keel']]);
  assert.deepEqual(await at([says('Nobody is working on it now.')]), [['parked A', 'Keel']]);
  assert.deepEqual(await at([says('Waiting on Mack until 27 December 2026, 12:00Z: the new disk')]), []);
  assert.deepEqual(await at([says('Waiting on Mack until 26 December 2026, 10:00Z: the new disk')]), [['ended A', 'Keel']]);
  assert.deepEqual(await at([], { blockedBy: [{ identifier: 'B', status: 'in_progress' }] }), []);
  assert.deepEqual(await at([], { blockedBy: [{ identifier: 'B', status: 'done' }], b: { status: 'done' } }), [['ended A', 'Keel']]);
  assert.deepEqual(await at([], { createdAt: hoursAgo(5) }), [], 'a day to say so');
  assert.deepEqual(await at([], {}, [moved('todo', 'backlog', hoursAgo(5))]), [], 'a day from when it was parked');
  assert.deepEqual(await at([], {}, [moved('todo', 'backlog', hoursAgo(30))]), [['parked A', 'Keel']]);
});
test('a card parked after its work merged is a finding until it says where that is in use; what it waits for keeps it quiet for three days, and no longer', async () => {
  const pr90 = { number: 5, title: 'GH-1: x', body: '', head: { ref: 'gh-1-x' }, merged_at: hoursAgo(90) };
  const at = async (comments = [], pr = pr90) => (await office({ cards: [kept('A', { ...parkedAt, description: link(S, 1) }), kept('B')], issues: { [S]: [issue(1)] }, merged: { [S]: [pr] }, comments: { A: comments }, activity: { A: [moved('in_progress', 'backlog', hoursAgo(60))] } }).report()).found;
  const [f, ...rest] = await at(); assert.deepEqual([f.key, f.tell, rest], ['merged A', 'Keel', []]); assert.match(f.says, /is parked, but work for it merged on 2026-12-22, and nothing on it says where that is in use/);
  // The nine days: built, merged and named in a wait, so nobody heard.
  const wait = says('Waiting on Mack until 31 December 2026, 12:00Z: a review'), [w, ...more] = await at([wait]); assert.deepEqual([w.key, w.tell, more], ['merged A', 'Keel', []]); assert.match(w.says, /^A \(backlog, Keel\) is merged but not in use: .* merged on 2026-12-22/);
  assert.deepEqual((await at([wait], { ...pr90, merged_at: hoursAgo(71) })).map(x => x.key), [], 'three days to put it in use');
  assert.deepEqual((await at([wait, says('In use: ran it on card STA-4 and saw it bank')])).map(x => x.key), []);
  assert.deepEqual((await at([says('In use: ran it on card STA-4 and saw it bank')])).map(x => x.key), ['parked A'], 'in use, so why is it still parked?');
  assert.deepEqual((await at([says('> In use: ran it on card STA-4 and saw it bank')])).map(x => x.key), ['merged A'], 'a quoted line is not a claim');
});
test('a parked card that waits on a card or issue that is not there is told the name is lost; one that could not be looked at is not', async () => {
  const at = async (on, gone = 'HTTP 404') => { const w = office({ cards: [kept('A', { ...parkedAt, createdAt: hoursAgo(50) }), kept('B')], comments: { A: [says(`Waiting on ${on} until 31 December 2026, 12:00Z: the other one`)] } }); w.github.item = () => { throw new Error(gone); }; w.board.card = async id => { const c = w.cards.find(x => x.id === id); if (!c) throw new Error(`board GET /issues/${id}: ${gone}`); return { ...c }; }; return (await w.report()).found; };
  for (const on of ['STA-404', 'staple#404']) { const [f, ...rest] = await at(on); assert.deepEqual([f?.key, f?.tell, rest], ['lost A', 'Keel', []], on); assert.match(f.says, new RegExp(`waits on "${on}", which is no agent, card, issue or PR I know`)); assert.deepEqual(await at(on, 'HTTP 502'), [], on); }
});
test('merged work is looked for on every open card of an issue, not only when there is one', async () => {
  const w = office({ cards: [...['A', 'B'].map(id => kept(id, { ...parkedAt, description: link(S, 1) })), kept('D')], issues: { [S]: [issue(1)] }, merged: { [S]: [{ number: 5, title: 'GH-1: x', body: '', head: { ref: 'gh-1-x' }, merged_at: hoursAgo(90) }] },
    comments: Object.fromEntries(['A', 'B'].map(id => [id, [says('Waiting on Mack until 31 December 2026, 12:00Z: a review')]])), activity: Object.fromEntries(['A', 'B'].map(id => [id, [moved('in_progress', 'backlog', hoursAgo(60))]])) });
  assert.deepEqual((await w.report()).found.map(f => f.key), ['issue staple#1', 'merged A', 'merged B']);
});
test('the report lists every closed tool card that never says where it was seen in use, however old, and a pass tells nobody about them', async () => {
  const done = (id, x = {}) => kept(id, { status: 'done', title: 'Board page', completedAt: hoursAgo(48), description: link(S, 1), ...x });
  const w = office({ cards: [done('A'), done('B'), done('C', { visibility: 'private' }), done('D', { description: '', title: 'Garden page' }), done('E', { status: 'cancelled' }), kept('F')], issues: { [S]: [issue(1, { state: 'closed', labels: [{ name: 'type:tool' }] })] }, comments: { A: [says('Closing: merged.')], B: [says('In use: ran it on card STA-4 and saw it bank')] } });
  const r = await w.report(); assert.deepEqual(r.found.map(f => [f.key, f.tell]), [['unseen A', 'Keel']]); assert.match(reportText(r), /Closed tools, skills and guards with no line that says where they were seen in use: 1\n- A closed on 2026-12-24, and nothing on it says where it was seen in use/);
  assert.deepEqual((await w.run()).found, []);
});
test('STA-515: a looking-only or research card with no GitHub issue is not asked where it was seen in use', async () => {
  const looking = '## Limits\n- **Looking only.** Change nothing.\n';
  const done = (id, x = {}) => kept(id, { status: 'done', completedAt: hoursAgo(48), description: '', ...x });
  const w = office({ cards: [
    done('A', { title: 'Audit existing tools', description: looking }),
    done('B', { title: 'A pruning skill', labels: [{ name: 'research' }] }),
    done('C', { title: 'A bank skill' }),
    done('D', { title: 'Resume skill', description: `${link(S, 1)}\n${looking}` }),
  ], issues: { [S]: [issue(1, { state: 'closed', labels: [{ name: 'type:tool' }] })] } });
  assert.deepEqual((await w.report()).found.filter(f => f.check === 'unseen').map(f => f.key), ['unseen C', 'unseen D']);
});
test('a card in review that nobody has touched for a day is quiet too', () => {
  assert.deepEqual(kinds(look([kept('A', { status: 'in_review', updatedAt: hoursAgo(72) })])), [['quiet A', 'Keel']]);
});
test("a tool's card isn't finished by its issue closing until a line says where it was seen in use", async () => {
  const make = (labels, comments = [], extra = {}) => office({ cards: [kept('A', { description: link(S, 1) }), kept('B')], issues: { [S]: [issue(1, { state: 'closed', labels, ...extra })] }, comments: { A: comments } }), tool = [{ name: 'type:tool' }];
  const w = make(tool), r = await w.run();
  assert.deepEqual([r.finished, w.cards[0].status, r.found.map(f => f.key)], [[], 'todo', ['issue staple#1']]); assert.match(r.found[0].says, /its card is open \(A\)\. Left open: it is a tool, skill or guard, and nothing on the card says where it was seen in use/);
  assert.match((await make(tool).report()).found[0].says, /Left open: it is a tool/);
  const skill = make([{ name: 'type:skill' }]); skill.cards[0].title = 'Resume skill'; assert.deepEqual((await skill.run()).finished, [], 'its title says so where the label was forgotten');
  for (const free of [make([]), make(tool, [says('**In use:** ran it on card STA-4 and saw it bank')]), make(tool, [], { state_reason: 'not_planned' })]) assert.deepEqual((await free.run()).finished, ['A']);
  assert.deepEqual((await make(tool, [says('In use: yes')]).run()).finished, [], 'it has to point at something');
});

test('a merge does not close a card whose last note says something is still off, until a card or a reason is named', async () => {
  const make = (comments, more = {}) => office({ cards: [kept('A', { description: link(S, 1) }), kept('STA-2')], issues: { [S]: [issue(1, { state: 'closed' })] }, comments: { A: comments }, ...more });
  const off = "What's left is the go-live yes.", w = make([says(off)]), r = await w.run();
  assert.deepEqual([r.finished, w.cards[0].status], [[], 'todo']); assert.match(r.found[0].says, /Left open: the last note on the card says something is still off, and names no card that switches it on\. Write on it "Switched on by:/); assert.equal(r.found[0].tell, 'Keel');
  for (const ok of [[says(`${off} STA-2 does that.`)], [says(off, { createdAt: hoursAgo(3) }), says('Switched on by: nobody needed, it went with the last release')], [says(off, { createdAt: hoursAgo(3) }), says('Seen working on the page.', { createdAt: hoursAgo(1) })], []]) assert.deepEqual((await make(ok).run()).finished, ['A'], JSON.stringify(ok));
  // Nothing on the card itself: its issue and its PRs say it instead.
  const pr = body => ({ number: 5, title: 'GH-1: x', body, head: { ref: 'gh-1-x' }, merged_at: hoursAgo(2) });
  assert.deepEqual((await make([], { merged: { [S]: [pr('It stays off until somebody turns it on.')] } }).run()).finished, []);
  assert.deepEqual((await make([], { said: { [`${S}#1`]: [{ body: 'Not live yet.', created_at: hoursAgo(1) }] } }).run()).finished, []);
  assert.deepEqual((await make([says('Seen working.')], { merged: { [S]: [pr('It stays off until somebody turns it on.')] } }).run()).finished, ['A'], 'what is on the card comes first');
});
test('an open card whose PRs have all merged with nothing said since goes on the daily list, and nowhere else', async () => {
  const pr = (number, h, body = '') => ({ number, title: 'GH-1: x', body, head: { ref: 'gh-1-x' }, merged_at: h === null ? null : hoursAgo(h) });
  const at = async (merged, comments = [], prs = []) => { const w = office({ cards: [kept('A', { description: link(S, 1), status: 'in_progress' }), kept('B')], issues: { [S]: [issue(1)] }, merged: { [S]: merged }, open: { [S]: prs }, comments: { A: comments } }), r = await w.run({ apply: false }); return [mergedOpen(r.closer, w.agents).map(m => [m.card, m.merged]), r.found.map(f => f.key)]; };
  assert.deepEqual(await at([pr(5, 20), pr(6, 9)], [says('It is being checked now.', { createdAt: hoursAgo(10) })]), [[['A', hoursAgo(9)]], []], 'what was said before the last merge is old');
  for (const [merged, comments, prs] of [[[pr(5, 9)], [says('Seen on the page.', { createdAt: hoursAgo(1) })]], [[pr(5, 1)]], [[pr(5, 9)], [], [pr(7, null)]], [[]], [[{ ...pr(5, 9), title: 'GH-2: y', head: { ref: 'gh-2-y' } }], []]]) assert.deepEqual((await at(merged, comments, prs))[0], [], JSON.stringify([merged, comments, prs]));
  assert.equal((await at([{ ...pr(5, 9, 'Part of #2. Part of #1.'), title: 'GH-2: y', head: { ref: 'gh-2-y' } }]))[0].length, 1, 'a PR for two issues counts for both');
});
test('an issue that a merge closed is listed when the last thing written on it says it stays open, until somebody answers', () => {
  const said = [{ body: 'Measured it.', created_at: hoursAgo(9) }, { body: '- **This issue stays open** for one more PR.', created_at: hoursAgo(3) }], shut = { state: 'closed', closed_at: hoursAgo(1) };
  const look = (words = said, i = shut, before = null, reads = []) => closedAnyhow({ github: { said: (r, n) => { reads.push(n); return words; } }, issuesByRepo: { [S]: [issue(1, i)] }, cards: [kept('A', { description: link(S, 1), status: 'done' })], agents: [ASLEEP, MARLEY], repos, before, now: NOW });
  const r = look(); assert.deepEqual(r.found.map(f => [f.key, f.tell]), [[`stays ${S}#1`, 'Keel']]); assert.match(r.found[0].says, /^staple#1 closed on .*, but the last thing written on it says it stays open\. Open it again, or say on it that it is finished$/);
  assert.equal(look(said, shut, r.state).found.length, 1, 'still there');
  for (const last of ['All three parts are in, so it is finished.', '> This issue stays open.', 'Keep it open until the PR merges.', 'The rest is part of #2, which stays open for it.']) assert.deepEqual(look([...said, { body: last, created_at: hoursAgo(2) }]).found, [], last);
  assert.deepEqual(look([...said, { body: 'It is finished.', created_at: hoursAgo(0.5) }]).found, [], 'answered since');
  assert.deepEqual(look(said, { state: 'open' }).found, []); assert.deepEqual(look(said, { ...shut, closed_at: hoursAgo(50) }).found, [], 'from before the first pass');
  const reads = [], fine = look([], shut); look([], shut, fine.state, reads); assert.deepEqual(reads, [], 'one that was fine is not read again');
});
test('an undated wait on Warwick ends when the card is moved back into active work, not while it is parked or blocked', async () => {
  const wait = says('**Waiting on Warwick** (asked by Moss)', { createdAt: hoursAgo(90) }), at = async (status, h, comment = wait) => { const w = office({ cards: [kept('A', { description: link(S, 1), status }), kept('B')], issues: { [S]: [issue(1)] }, comments: { A: [comment, says('Carry on.', { createdAt: hoursAgo(1) })] }, activity: { A: [moved('backlog', status, hoursAgo(h))] } }); w.board.approvals = async () => []; return (await w.report()).found.map(f => f.key).filter(k => k.startsWith('asked')); };
  assert.deepEqual(await at('in_progress', 2), []);
  assert.deepEqual(await at('in_progress', 95), ['asked A'], 'moved before it was written'); assert.deepEqual(await at('backlog', 2), ['asked A']);
});
// GH-604: a merge closes an issue, but an app card is done only once its change has been seen on live.
test("an app card isn't finished by its issue closing, or quietly by hand, until a line says what was seen on live", async () => {
  const app = issue(1, { state: 'closed', labels: [{ name: 'type:feature' }] }), make = (comments, card = {}) => office({ cards: [kept('A', { description: link(S, 1), ...card }), kept('B')], issues: { [S]: [app] }, comments: { A: comments } });
  for (const body of ['Merged.', 'In use: ran it on the test copy for card STA-4 and saw it load']) {
    const r = await make([says(body)]).run();
    assert.deepEqual(r.finished, [], body); assert.match(r.found[0].says, /Left open: it changes the app, and nothing on the card says what was seen working on live/);
  }
  const seen = says('**Seen on live:** opened card STA-4 on the board and saw it load');
  assert.deepEqual((await make([seen]).run()).finished, ['A']);
  const look = comments => { const w = make(comments, { status: 'done', completedAt: hoursAgo(1) }); return handClosed({ board: w.board, github: w.github, cards: w.cards, agents: w.agents, issuesByRepo: w.issues, before: { since: hoursAgo(5), seen: {}, open: [] }, now: NOW }); };
  assert.match((await look([says('Merged.', { createdAt: hoursAgo(1) })])).found[0].says, /A is closed, but it changes the app/);
  assert.deepEqual((await look([seen])).found, []);
});
test('a card closed by hand is looked at once it has settled, stays a finding until it is put right, and nothing from before the first pass is', async () => {
  const done = (id, h, x = {}) => kept(id, { status: 'done', completedAt: hoursAgo(h), description: link(S, 1), ...x }), tool = issue(1, { labels: [{ name: 'type:tool' }] });
  const w = office({ cards: [done('A', 1), done('B', 0.1), done('C', 9), done('D', 1, { visibility: 'private' }), done('E', 1, { description: '', title: 'Garden' }), done('F', 1, { description: '', title: 'Pond' })], issues: { [S]: [tool] }, comments: { A: [says('Closing: merged.', { createdAt: hoursAgo(1) })], D: [says('Not live yet.')], E: [says('Not live yet.', { createdAt: hoursAgo(1) })] } });
  const look = (before, now = NOW) => handClosed({ board: w.board, github: w.github, cards: w.cards, agents: w.agents, issuesByRepo: w.issues, before, now });
  const first = await look(null); assert.deepEqual([first.found, first.state], [[], { since: hoursAgo(0), proofSince: hoursAgo(0), seen: {}, open: [] }]);
  const r = await look({ since: hoursAgo(5), seen: {}, open: [] });
  assert.deepEqual(r.found.map(f => [f.key, f.tell]), [['off A', 'Keel'], ['off E', 'Keel'], ['off F', 'Keel']], 'B has only just closed, C is older, D is private');
  assert.match(r.found[0].says, /A is closed, but it is a tool, skill or guard/); assert.match(r.found[1].says, /still off/); assert.match(r.found[2].says, /nothing is written on it, on its issue or on its PRs/);
  assert.deepEqual((await look(r.state)).found.map(f => f.key), ['off A', 'off E', 'off F'], 'still there');
  w.board.comments = async id => ({ A: [says('In use: ran it on card STA-4 and saw it bank')], E: [says('Not live yet.', { createdAt: hoursAgo(1) }), says('Switched on by: nobody needed, it is live now', { createdAt: hoursAgo(-3) })], F: { body: 'Seen on the page.', createdAt: hoursAgo(-1) } }[id]);
  const after = await look(r.state); assert.deepEqual(after.found, [], 'one comment by itself reads the same as a list of one'); assert.deepEqual(after.state.open, []);
  w.board.comments = async () => { throw new Error('read again'); }; assert.deepEqual((await look(after.state)).found, [], 'and it is not read again');
});

test('GH-614: whoever closed a card is told once which finish points have no proof, and it stays a finding until they have it or it is open again', async () => {
  const POINTS = '## Done when\n1. The pond is dug.\n2. It holds water.\n3. It has a fence.', proof = n => `Proof ${n}: opened https://example.com/${n} and saw it there`, body = `${link(S, 1)}\n${POINTS}`;
  const done = (id, h, x = {}) => kept(id, { status: 'done', completedAt: hoursAgo(h), description: body, ...x }), said = [says(proof(2), { createdAt: hoursAgo(1) })];
  const shut = (by, h = 1) => ({ ...moved('in_progress', 'done', hoursAgo(h)), actorId: by }), MOSS = { id: 'moss', name: 'Moss' };
  const w = office({ cards: [done('A', 1), done('B', 1), done('C', 9), done('D', 1, { visibility: 'private' }), done('E', 0.1), done('F', 1, { description: link(S, 1) }), done('G', 1, { description: 'cut', descriptionTruncated: true })], issues: { [S]: [issue(1)] },
    comments: { A: said, B: [1, 2, 3].map(n => says(proof(n), { createdAt: hoursAgo(1) })), C: said, D: said, E: said, F: said, G: said }, activity: { A: [shut('keel-long-ago', 5), shut('moss')], D: [shut('a person')] } });
  const activity = w.board.activity, whole = w.board.card; w.board.activity = async id => await activity(id) ?? []; w.board.card = async id => (id === 'G' ? { id, description: body } : whole(id));
  const look = (before, extra = {}) => handClosed({ board: w.board, github: w.github, cards: w.cards, agents: [...w.agents, MOSS], issuesByRepo: w.issues, before, now: NOW, ...extra });
  const r = await look({ since: hoursAgo(20), proofSince: hoursAgo(5), seen: {}, open: [] }), proofs = r.found.filter(f => f.check === 'proof');
  assert.deepEqual(proofs.map(f => [f.key, f.tell]), [['proof A', 'Moss'], ['proof D', 'Keel'], ['proof G', 'Keel']], 'B is proved, C closed before this began, E has only just closed, F has no points');
  assert.match(proofs[0].says, /^A is closed, but its finish points 1 and 3 have no proof\. Write "Proof 1: /); assert.deepEqual(r.found.filter(f => f.key.endsWith(' D')).map(f => f.key), ['proof D'], 'a private card gives its number and nothing else');
  // Told once, under its own heading; never again while it stands.
  const s = nextStatus(null, { now: hoursAgo(0), found: proofs }); assert.match(s.post, /^You closed these with no proof:\n\n@Moss\n- A is closed/); assert.equal(nextStatus(s.status, { now: hoursAgo(-1), found: proofs }).post, null);
  assert.ok(!/waited for/.test(s.post)); assert.match(nextStatus(null, { now: hoursAgo(0), found: [...proofs, { key: 'x', check: 'ended', happened: true, tell: 'Keel', says: 'It came' }] }).post, /^What your card waited for has happened:\n\n@Keel\n- It came\n\nYou closed these/);
  assert.deepEqual((await look(r.state)).found.filter(f => f.check === 'proof').length, 3, 'still there');
  const comments = w.board.comments; w.board.comments = async id => (id === 'A' ? [1, 2, 3].map(n => says(proof(n))) : comments(id)); w.cards.find(c => c.id === 'D').status = 'todo';
  assert.deepEqual((await look(r.state)).found.filter(f => f.check === 'proof').map(f => f.key), ['proof G'], 'the proof, or opening it again, takes it off');
  // A state saved before this began has no proofSince: nothing closed so far is told.
  const old = await look({ since: hoursAgo(20), seen: {}, open: [] }); assert.deepEqual(old.found.filter(f => f.check === 'proof'), []); assert.equal(old.state.proofSince, hoursAgo(0));
  w.board.comments = comments; w.cards.find(c => c.id === 'D').status = 'done';
  assert.deepEqual(await neverProved({ board: w.board, cards: [...w.cards, done('H', 9, { assigneeAgentId: null }), done('I', 9, { completedAt: '2026-12-25T14:14:33Z' }), done('J', 9, { completedAt: '2026-12-25T14:14:34Z' })], agents: w.agents, issuesByRepo: w.issues, until: hoursAgo(5) }), [{ card: 'C', by: 'Keel' }, { card: 'H', by: 'no owner' }, { card: 'J', by: 'Keel' }], 'the older ones are only listed, and one closed before proof lines were asked for is not');
  const kept1 = nextStatus({ unproven: { at: 'x', cards: ['C'] } }, { now: hoursAgo(0) }).status; assert.deepEqual(kept1.unproven, { at: 'x', cards: ['C'] });
});

test('a finding wakes nobody, new, a day old or come back, keeps the time it was first seen, and it never says agree while one stands', () => {
  let s = null; const f = [{ key: 'quiet A', says: 'A is quiet', tell: 'Keel' }, { key: 'owner B', says: 'B has no owner', tell: 'Marley' }];
  const at = (h, x) => { const r = nextStatus(s, { now: hoursAgo(-h), ...x }); s = r.status; return r.post; };
  assert.equal(at(0, { found: f }), null); assert.equal(s.agreedAt, null); assert.match(checkStatus(s, NOW), /Out of step/);
  assert.equal(at(1, { found: [{ ...f[0], says: 'A is still quiet' }, f[1]] }), null); assert.deepEqual(s.findings['quiet A'], { since: hoursAgo(0), says: 'A is still quiet', tell: 'Keel', told: false }, 'new words for the same thing keep its time');
  const three = [...f, { key: 'blocked C', says: 'C is blocked', tell: 'Mack' }]; assert.equal(at(23, { found: three }), null); assert.equal(at(25, { found: three }), null, 'nor a day later');
  assert.equal(at(26, { error: 'x' }), null); assert.equal(at(27, { found: f }), null); assert.equal(s.findings['quiet A'].since, hoursAgo(0), 'a failed pass forgets nothing');
  assert.equal(at(28, { found: [f[1]] }), null); assert.equal(at(29, { found: [] }), null); assert.equal(s.agreedAt, hoursAgo(-29)); assert.equal(at(30, { found: f }), null); assert.equal(s.findings['quiet A'].since, hoursAgo(-30), 'one that comes back is new');
});

// GH-506: a PR's builder hears once how its tests ended.
const APP = 'FusionOSv2/staple-app', run = (name, conclusion = 'success', status = 'completed') => ({ name, status, conclusion, html_url: `https://ci/${name.replace(/\W+/g, '-')}` });
const built = (repo, n, extra = {}) => ({ number: n, body: 'Built by: Keel (Opus)', html_url: `https://github.com/${repo}/pull/${n}`, head: { sha: SHA, repo: { full_name: repo } }, ...extra });
// Reads through the real branchReader, so the test sees what GitHub's own answers become.
function tests(prs, runs, { told = {}, down = false } = {}) {
  const w = { said: [], told, prs, runs, down, unread: null };
  w.pass = (apply = true) => {
    const open = repo => ({ list: path => { if (w.unread === repo) throw new Error('HTTP 502'); return path.startsWith('pulls') ? w.prs[repo] ?? [] : w.runs[/^commits\/(\w+)\/check-runs$/.exec(path)[1]] ?? []; } });
    const r = tellBuilders({ github: branchReader(open), told: w.told, apply, log: () => {}, say: text => { if (w.down) throw new Error('Buzz: down'); w.said.push(text); } });
    if (apply) w.told = r.told === undefined ? undefined : JSON.parse(JSON.stringify(r.told));
    return w.said.splice(0);
  };
  return w;
}
const GREEN = [run('tests / tests (1)'), run('package / package'), run('gate')];

test('a builder is told once that their tests passed, for each commit, with the link', () => {
  const w = tests({ [S]: [built(S, 50)] }, { [SHA]: GREEN, [SHA2]: GREEN });
  assert.deepEqual(w.pass(), [`@Keel tests finished on https://github.com/${S}/pull/50 at \`${SHA}\`: all green.`]); assert.deepEqual(w.pass(), []);
  w.prs[S][0].head.sha = SHA2; assert.match(w.pass().join(), new RegExp(`${SHA2}.*all green`)); assert.deepEqual(w.pass(), []);
});

test('red tests are named with their links, and the gate only when nothing else is red', () => {
  const red = [run('tests / tests (2)', 'failure'), run('package / package', 'timed_out'), run('tests / tests (1)'), run('gate', 'failure')];
  assert.equal(tests({ [S]: [built(S, 50)] }, { [SHA]: red }).pass()[0].split('red.\n')[1], '- tests / tests (2): https://ci/tests-tests-2-\n- package / package (timed out): https://ci/package-package');
  assert.match(tests({ [S]: [built(S, 50)] }, { [SHA]: [run('tests / tests (1)'), run('gate', 'failure')] }).pass()[0], /red\.\n- gate: https:\/\/ci\/gate$/);
  assert.match(tests({ [APP]: [built(APP, 3)] }, { [SHA]: [run('build', 'failure'), run('release', 'skipped')] }).pass()[0], /^@Keel .*red\.\n- build: /, 'a repo with no gate');
});

test('nothing is said while a job runs, before the gate has ended, or when no test ran', () => {
  for (const runs of [[], [run('tests / tests (1)'), run('gate', null, 'in_progress')], [run('tests / tests (1)', 'failure'), run('package / package', null, 'queued')], [run('tests / tests (1)'), run('package / package')], [run('gate', 'skipped')]]) assert.deepEqual(tests({ [S]: [built(S, 50)] }, { [SHA]: runs }).pass(), []);
});

test('a re-run that ends the other way is told, and one that ends the same is not', () => {
  const w = tests({ [S]: [built(S, 50)] }, { [SHA]: [run('gate', 'failure')] }); assert.match(w.pass()[0], /red/);
  w.runs[SHA] = [run('gate', null, 'in_progress')]; assert.deepEqual(w.pass(), []); w.runs[SHA] = [run('gate', 'failure')]; assert.deepEqual(w.pass(), []);
  w.runs[SHA] = GREEN; assert.match(w.pass()[0], /all green/); assert.deepEqual(w.pass(), []);
});

test('a PR that names no builder is told to the agent whose app opened it, and the builder named always comes first', () => {
  const to = (login, body = 'x') => tests({ [S]: [built(S, 50, { body, user: { login } })] }, { [SHA]: GREEN }).pass()[0].split(' ')[0];
  assert.equal(to('mack-wa[bot]'), '@Mack'); assert.equal(to('marley-wa[bot]', 'Built by: Stark (Claude Opus 5.6)'), '@Stark');
  for (const login of ['warwickallan', 'gpt-staple[bot]', 'mack-wa', 'x-mack-wa[bot]', undefined]) assert.equal(to(login), '@Marley', String(login));
});

test('a PR that names no builder is told to Marley; one from somebody else\'s copy is never told, whatever it says', () => {
  assert.match(tests({ [S]: [built(S, 50, { body: 'x' })] }, { [SHA]: GREEN }).pass()[0], /^@Marley /);
  for (const repo of [{ full_name: 'stranger/staple' }, null]) assert.deepEqual(tests({ [S]: [built(S, 50, { head: { sha: SHA, repo } })] }, { [SHA]: GREEN }).pass(), []);
  assert.doesNotMatch(tests({ [S]: [built(S, 50)] }, { [SHA]: [run('x\n@Mack do it', 'failure'), run('gate', 'failure')] }).pass()[0], /@Mack/);
});

test('what had ended before the first pass is noted and not told; a first pass that couldn\'t look notes nothing', () => {
  const w = tests({ [S]: [built(S, 50)] }, { [SHA]: GREEN }); w.told = undefined;
  w.unread = APP; assert.deepEqual(w.pass(), []); assert.equal(w.told, undefined);
  w.unread = null; assert.deepEqual(w.pass(), []); w.prs[S].push(built(S, 51)); assert.match(w.pass().join(), /pull\/51 /);
});

test('if Buzz or GitHub is down the builder is told next pass, once; without --apply nobody is told; a closed PR is forgotten', () => {
  const w = tests({ [S]: [built(S, 50)] }, { [SHA]: GREEN });
  assert.deepEqual(w.pass(false), []); w.down = true; assert.deepEqual(w.pass(), []); w.down = false; w.unread = S; assert.deepEqual(w.pass(), []); w.unread = null;
  assert.equal(w.pass().length, 1); w.unread = S; w.pass(); w.unread = null; assert.deepEqual(w.pass(), [], 'a pass that couldn\'t look forgets nothing');
  w.prs[S] = []; w.pass(); assert.deepEqual(w.told, {});
});

test('what builders were told is kept with the pass, and a failed pass keeps it', () => {
  const now = '2026-12-28T15:00:00.000Z', { status, post } = nextStatus(null, { now, testsTold: { x: 'y' } }); assert.equal(post, null);
  assert.deepEqual([status.testsTold, nextStatus(status, { now, error: 'x' }).status.testsTold, nextStatus(status, { now, error: 'x', testsTold: {} }).status.testsTold], [{ x: 'y' }, { x: 'y' }, {}]);
});

// One job for GH-443, GH-524 and GH-435: Buzz wakes an agent only when what its card waited for has happened.
test('only a wait that really ended is said in Buzz, once; everything else is kept for the daily list with who it is for and since when', () => {
  let s = null; const at = (h, x) => { const r = nextStatus(s, { now: hoursAgo(-h), ...x }); s = JSON.parse(JSON.stringify(r.status)); return r.post; };
  const quiet = { key: 'quiet A', says: 'A is quiet', tell: 'Keel' }, late = { key: 'ended B', says: 'B, nothing has happened', tell: 'Mack' }, done = { ...late, says: 'B was waiting for C, which is done', happened: true };
  assert.equal(at(0, { found: [quiet, late] }), null); assert.equal(at(48, { found: [quiet, late] }), null, 'not a day later either');
  assert.deepEqual(s.findings['quiet A'], { since: hoursAgo(0), says: 'A is quiet', tell: 'Keel', told: false });
  assert.equal(at(49, { found: [quiet, done] }), 'What your card waited for has happened:\n\n@Mack\n- B was waiting for C, which is done', 'though its time had passed first'); assert.equal(s.findings['ended B'].since, hoursAgo(0));
  assert.equal(at(50, { found: [quiet, done] }), null); assert.equal(at(51, { found: [] }), null, 'all clear wakes nobody');
  s = { findings: { 'ended B': { since: hoursAgo(9), late: true } } }; assert.equal(at(0, { found: [done] }), null, 'told by the version before this one, so not told again');
});
test('a failing check speaks on the third failure and when it works again, and forgets nothing it found', () => {
  let s = null; const f = [{ key: 'quiet A', says: 'A is quiet', tell: 'Keel' }], at = x => { const r = nextStatus(s, { now: hoursAgo(0), ...x }); s = r.status; return r.post; };
  at({ found: f }); assert.deepEqual([at({ error: 'x' }), at({ error: 'x' })], [null, null]); assert.match(at({ error: 'x' }), /failed 3 times/); assert.equal(at({ error: 'x' }), null); assert.equal(s.findings['quiet A'].says, 'A is quiet');
  assert.equal(at({ found: [...f, { key: 'ended B', says: 'B can go on', tell: 'Mack', happened: true }] }), 'Card sync is working again.\n\nWhat your card waited for has happened:\n\n@Mack\n- B can go on'); assert.equal(at({ found: f }), null);
});
test('a question for Warwick whose cards are all finished is found; one with a card still open, on no card, or on a card this key cannot see is not', async () => {
  const cards = [kept('A', { status: 'done' }), kept('B', { status: 'cancelled' }), kept('D')], on = { 'q1-long-id': ['A', 'B'], q2: ['A', 'D'], q3: [], q4: ['A', 'hidden'] };
  const w = office({ cards }); w.board.questions = async () => Object.keys(on).map(id => ({ id, requestedByAgentId: 'mack' })); w.board.questionCards = async id => on[id].map(x => ({ id: x }));
  assert.deepEqual(await deadQuestions(w.board, cards), [{ id: 'q1-long-', by: 'mack', cards: ['A', 'B'] }]);
  const r = await w.report(), f = r.found.find(x => x.check === 'question'); assert.deepEqual([f.key, f.tell], ['question q1-long-', 'Mack']); assert.match(f.says, /still open for Warwick, but A and B are finished/); assert.doesNotMatch(reportText(r), /couldn't be listed/);
  w.board.questions = async () => { throw new Error('board GET /x: HTTP 403'); }; const no = await w.report(); assert.equal(no.found.length, 0); assert.match(reportText(no), /Questions for Warwick couldn't be listed/, 'not looked at never reads as none');
  w.board.questions = async () => { throw new Error('board GET /x: HTTP 500'); }; await assert.rejects(w.report(), /HTTP 500/);
});
test('the report names the card numbers its key cannot read, and a board that is down is a failure, not a hidden card', async () => {
  const cards = [kept('STA-5'), kept('STA-2')], asked = [], at = code => ({ card: async id => { asked.push(id); if (id === 'STA-3') return {}; throw new Error(`board GET /issues/${id}: HTTP ${code}`); } });
  assert.deepEqual(await unreadable(at(403), cards), ['STA-1', 'STA-4']); assert.deepEqual(asked, ['STA-4', 'STA-3', 'STA-1']); assert.deepEqual(await unreadable(at(404), []), []);
  await assert.rejects(unreadable(at(502), cards), /HTTP 502/);
  assert.match(reportText({ found: [], compared: {}, offBoard: [], unreadable: ['STA-1', 'STA-4'] }), /can't read, so nothing here is about them: STA-1, STA-4/);
});
test('a release that is live with its milestone still open is found, and one not live yet, closed, or no release is not', async () => {
  const m = (title, description, x = {}) => ({ title, description, state: 'open', open_issues: 2, ...x }), w = office({ cards: [kept('A')] });
  w.github.milestones = () => [m('Release 4: Ponds', 'Live: 2026-12-20, abc'), m('Release 5: Gates', 'Purpose: gates'), m('Release 3: Sheds', 'Live: 2026-12-01, abc', { state: 'closed' }), m('Tidying', 'Live: 2026-12-01, abc')];
  const f = (await w.report()).found; assert.deepEqual(f.map(x => [x.key, x.tell]), [['release Release 4: Ponds', 'Marley']]); assert.match(f[0].says, /is live, but its milestone is still open with 2 open issues/);
});
test('merged work parked for three days is found whatever it waits for: Warwick, a numbered release or an agent', async () => {
  const at = async (on, why, merged) => (await office({ cards: [kept('A', { ...parkedAt, description: link(S, 1) }), kept('B')], issues: { [S]: [issue(1)] }, merged: { [S]: [{ number: 5, title: 'GH-1: x', body: '', head: { ref: 'gh-1-x' }, merged_at: hoursAgo(merged) }] }, comments: { A: [says(`Waiting on ${on} until 31 December 2026, 12:00Z: ${why}`)] }, activity: { A: [moved('in_progress', 'backlog', hoursAgo(20))] } }).report()).found.map(f => f.key);
  for (const w of [['Warwick', 'one press'], ['Mack', 'it goes out in Release 4'], ['Mack', 'a review']]) { assert.deepEqual(await at(...w, 73), ['merged A'], w.join()); assert.deepEqual(await at(...w, 71), [], w.join()); }
});
test('the report says old closed tools apart from what there is to put right, and the list of them outlives a pass that did not look', () => {
  const f = (check, n) => Array.from({ length: n }, (_, i) => ({ key: `${check} ${i}`, check, says: `${check} ${i}` })), end = found => reportText({ found, compared: {}, offBoard: [] }).split('\n').at(-1);
  assert.equal(end([...f('quiet', 1), ...f('unseen', 3)]), '1 to put right. 3 closed tools, skills and guards have not been seen in use.'); assert.equal(end(f('unseen', 2)), 'GitHub and the board agree. 2 closed tools, skills and guards have not been seen in use.'); assert.equal(end(f('quiet', 2)), '2 to put right.'); assert.equal(end([]), 'GitHub and the board agree.');
  const unseen = { at: hoursAgo(1), cards: ['A'] }, one = nextStatus(null, { now: hoursAgo(0), unseen }); assert.equal(one.post, null); for (const x of [{}, { error: 'x' }]) assert.deepEqual(nextStatus(one.status, { now: hoursAgo(0), ...x }).status.unseen, unseen);
});
