import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHECKING, aheadAt, beingChecked, boardClient, branchReader, checkStatus, issueOfBranch, homeOf, nextStatus, outOfStep, pass, planAll, staysAsleep, takeLock, wantsCard } from './board-sync.mjs';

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
    prs: r => prs[r] ?? [], asks: (r, pr) => { if (buzzDown) throw new Error('Buzz did not finish answering'); return asks.filter(m => m.includes(pr.head.sha)); }, checks: (r, pr) => ({ files: ['scripts/x.mjs'], comments: comments[pr.number] ?? [] }) };
  return { cards, writes, all, agents, branches, activity, prs, asks, comments, labels, run: (apply = true) => pass({ board, github, repos, apply, readIssues: r => all[r], log: () => {} }) };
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
