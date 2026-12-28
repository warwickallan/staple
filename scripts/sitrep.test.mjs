// GH-497. Everything here is made up: no real card, name, address or key, and nothing leaves this file.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { boardGet, main, print, settledBy, sitrep, waitsOn } from './sitrep.mjs';

const NOW = Date.parse('2030-01-10T12:00:00Z'), LIVE = 'a'.repeat(40), URL_ = 'https://board.example';
const ann = 'ag-ann', bob = 'ag-bob';
const issue = (points) => `## Done when\n${points.map((p, i) => `${i + 1}. ${p}`).join('\n')}\n`;
const note = (authorAgentId, body, createdAt = '2030-01-10T09:00:00Z') => ({ authorAgentId, body, createdAt });
const card = (n, more) => ({ id: `c${n}`, identifier: `TST-${n}`, title: `Shed job ${n}`, projectId: 'p-shed', assigneeAgentId: ann, updatedAt: '2030-01-10T08:00:00Z', completedAt: '2030-01-10T08:00:00Z', ...more });
const ask = (id, more) => ({ id, kind: 'approval', title: `May we ${id}?`, about: null, why: null, who: 'Ann', since: '2030-01-09T10:00:00Z', card: 'TST-1', link: `${URL_}/TST/approvals/${id}`, ...more });

/** A made-up board, GitHub and cockpit. `over` replaces any answer; an Error is thrown. */
function world({ needs = [], blocked = [], done = [], going = [], agents = [], merged = [], prs = {}, status = 'ahead', map = '- **First in the order: the shed (10 Jan).** Paint it.\n- **Beside the order:** the gate.', over = {}, now = () => NOW } = {}) {
  const asked = [], answers = {
    '/agents/me': { companyId: 'co' }, '/companies/co/agents': [{ id: ann, name: 'Ann' }, { id: bob, name: 'Bob' }],
    '/companies/co/projects?includeArchived=true': [{ id: 'p-cap', name: 'CAP' }, { id: 'p-shed', name: 'Shed' }], '/health': { version: '9.9', commit: LIVE }, ...over,
  };
  const lists = { blocked, done, in_progress: going };
  const get = async (path) => {
    asked.push(path);
    const status_ = /\/issues\?status=(\w+)/.exec(path)?.[1], v = path in answers ? answers[path] : status_ ? lists[status_] : /\/(?:comments|approvals)$/.test(path) ? [] : [...blocked, ...done, ...going].find(c => path === `/issues/${c.id}`);
    if (v instanceof Error) throw v;
    if (v === undefined) throw new Error('the board answered 404');
    return v;
  };
  const gh = async (args) => {
    asked.push(args.join(' '));
    if (args[0] === 'issue') return JSON.stringify(args[2] === '6' ? { body: map, url: 'https://github.example/6' } : { body: answers[`issue ${args[2]}`] ?? '' });
    if (args[0] === 'pr') return JSON.stringify(prs[args[2]]);
    if (args[0] === 'api') return JSON.stringify({ status });
    throw new Error('not asked for');
  };
  const reader = (v) => async () => { if (v instanceof Error) throw v; return v; };
  const cockpit = {
    boardReader: () => ({ needsYou: reader(needs instanceof Error ? needs : { items: needs, notRead: [] }), happening: reader({ agents }) }),
    githubReader: ({ repos }, { now: day }) => { asked.push(`repos ${repos.join(' ')}`, `day ${day()}`); return reader(merged instanceof Error ? merged : { open: [], merged, notRead: [] }); },
    panel: ({ read }) => ({ get: async () => { try { return { state: 'ok', data: await read() }; } catch (e) { return { state: 'down', why: e.message, data: null }; } } }),
    londonMidnight: (t) => new Date(Math.floor(t / 86_400_000) * 86_400_000),
  };
  return { asked, run: (more) => sitrep({ cockpit, settings: { board: { url: URL_, prefix: 'TST' } }, keyFile: 'made-up', get, gh, now, ...more }) };
}
const partOf = (r, start) => r.parts.find(p => p.title.startsWith(start));
const lineOf = (r, start, words) => { const l = partOf(r, start).lines.find(x => x.text.includes(words)); return l && [l.text, ...l.facts.filter(Boolean)].join(' | '); };

test('the parts come in the order Warwick cares about, every line has a link and the time it was read, and it starts yesterday', async () => {
  const w = world({ needs: [ask('paint')], done: [card(1)], going: [card(2)], agents: [{ name: 'Ann', state: 'working', card: 'TST-2', title: 'Shed job 2', link: `${URL_}/TST/issues/TST-2`, moved: '2030-01-10T08:00:00Z' }, { name: 'Bob', state: 'quiet', card: null }], blocked: [card(3)] }), r = await w.run(), text = print(r, NOW);
  assert.deepEqual(r.parts.map(p => p.title.split(',')[0]), ['Decisions Warwick owes', 'Answered already', 'Delivered: merged', 'Delivered: finished cards', 'Blocked on somebody else', 'Who is on what', 'What comes next']);
  assert.equal(new Date(r.from).toISOString(), '2030-01-09T00:00:00.000Z');
  for (const l of text.split('\n').filter(l => l.startsWith('- ') && !/^- (?:None|NOT KNOWN|UNKNOWN)/.test(l))) assert.match(l, / \| https:\/\/\S+ \| read \d\d:\d\d$/);
  assert.match(text, /No card in progress: Bob/); assert.match(text, /First in the order: the shed/); assert.doesNotMatch(text, /Beside the order/);
});

test('merged, live and proven are never mistaken for each other', async () => {
  const pr = (number, repo = 'staple') => ({ repo, number, title: `Change ${number}`, link: `https://github.example/${repo}/${number}`, at: '2030-01-10T07:00:00Z' });
  const files = (...f) => ({ files: f.map(path => ({ path })), changedFiles: f.length, mergeCommit: { oid: 'b'.repeat(40) } });
  const merged = [pr(1), pr(2), pr(3), pr(4), pr(5, 'mabel'), pr(7), { ...pr(6), at: '2030-01-08T07:00:00Z' }], prs = { 1: files('app/server/a.ts', 'scripts/a.mjs'), 2: files('scripts/a.mjs', 'docs/a.md'), 3: files('jarvis/a.py', 'scripts/a.test.mjs'), 4: { ...files('docs/a.md'), changedFiles: 101 }, 7: files('app/ui/a.test.tsx') };
  const said = async (more) => { const r = await world({ merged, prs, ...more }).run(); return Object.fromEntries([1, 2, 3, 4, 5, 6, 7].map(n => [n, lineOf(r, 'Delivered: merged', `#${n} `)?.split(' | ').at(-1)])); };
  const got = await said();
  assert.equal(got[1], 'LIVE'); for (const n of [2, 7]) assert.equal(got[n], 'not part of the app: in use once merged');
  for (const n of [3, 4, 5]) assert.match(got[n], /^live: unknown/, `PR ${n}`);
  assert.equal(got[6], undefined, 'merged before the time asked about');
  assert.match(print(await world({ merged, prs }).run(), NOW), /^DELIVERED: MERGED \(6: staple 5, mabel 1\)$/m);
  for (const status of ['behind', 'diverged']) assert.equal((await said({ status }))[1], 'NOT live yet');
  assert.equal((await said({ status: 'odd' }))[1], 'live: unknown');
  assert.equal((await said({ over: { '/health': { version: '9.9' } } }))[1], 'live: unknown', 'a version with no commit proves nothing');
});

test('a finished card is proven only with an accepted proof line for every point', async () => {
  const proof = (n) => `Proof ${n}: opened https://example.com/shed/${n} and saw the door painted green on both sides`;
  const over = {
    '/issues/c1/comments': [note(ann, `${proof(1)}\n${proof(2)}`)], '/issues/c2/comments': [note(ann, proof(1))], '/issues/c4/comments': new Error('no'),
    'issue 9': issue(['Painted', 'Dry', 'Locked']), '/issues/c5/comments': [note(ann, `${proof(1)}\n${proof(2)}`)],
  };
  const two = issue(['Painted', 'Dry']), r = await world({ over, done: [card(1, { description: two }), card(2, { description: two }), card(3), card(4, { description: two }), card(5, { description: `https://github.com/warwickallan/staple/issues/9\n${two}` }), card(6, { completedAt: '2030-01-08T00:00:00Z' })] }).run();
  const said = (n) => lineOf(r, 'Delivered: finished', `TST-${n} `);
  assert.match(said(1), /PROVEN: a proof line for each of its 2 points/);
  assert.match(said(2), /proof not shown for 1 of 2/); assert.match(said(3), /proof not shown \(it has no numbered/); assert.match(said(4), /proof unknown/);
  assert.match(said(5), /proof not shown for 1 of 3/, 'the issue\'s own points count, not an older copy on the card');
  assert.equal(said(6), undefined);
});

test('a question is settled only by whoever asked it, only with the two openings, and only while nothing is said after', () => {
  const ok = (...notes) => settledBy(ann, notes).settled;
  assert.ok(ok(note(ann, 'Already answered: yes, in Bob\'s chat'))); assert.ok(ok(note(ann, '**No longer needed:** it rained')));
  for (const bad of ['This was already answered: yes', 'Already answered yes', 'Done, nothing left to do', 'Not already answered: still waiting']) assert.ok(!ok(note(ann, bad)), bad);
  assert.ok(!ok(note(bob, 'Already answered: yes')), 'somebody else');
  assert.ok(!settledBy(undefined, [{ body: 'Already answered: yes', createdAt: '2030-01-10T09:00:00Z' }]).settled, 'nobody knows who asked');
  assert.ok(!ok(note(ann, 'Already answered: yes'), note(bob, 'It is not', '2030-01-10T10:00:00Z')), 'something was said after');
  assert.ok(!ok({ ...note(ann, 'Already answered: yes'), deletedAt: '2030-01-10T09:30:00Z' }), 'deleted');
});

test('an answered question moves to its own list with where; any other note leaves it owed; an unread one says so', async () => {
  const from = { requestedByAgentId: ann }, over = {
    '/approvals/paint': from, '/approvals/paint/comments': [note(ann, 'Already answered: yes, in Bob\'s chat')],
    '/approvals/dig': from, '/approvals/dig/comments': [note(bob, 'Already answered: yes')], '/approvals/mow': from, '/approvals/mow/comments': new Error('no'), '/approvals/sow': from,
  };
  const r = await world({ over, needs: ['paint', 'dig', 'mow', 'sow'].map(i => ask(i)) }).run();
  assert.equal(partOf(r, 'Decisions').lines.length, 3);
  assert.match(lineOf(r, 'Answered', 'paint'), /in Bob's chat.*said by Ann, in a note on the question/);
  assert.match(lineOf(r, 'Decisions', 'dig'), /has a later note, 10 Jan 09:00: look/); assert.match(lineOf(r, 'Decisions', 'mow'), /couldn't be read/); assert.doesNotMatch(lineOf(r, 'Decisions', 'sow'), /note/);
});

test('a card still blocked on a question Warwick has answered in the app is not owed, and one blocked on a listed question is not counted twice', async () => {
  const wait = (n, why) => ({ id: `c${n}`, kind: 'blocked', title: `Shed job ${n}`, about: null, why, who: 'Ann', since: '2030-01-09T10:00:00Z', card: `TST-${n}`, link: `${URL_}/TST/issues/TST-${n}` });
  const past = { id: 'aaaaaaaa-1', status: 'approved', decidedByUserId: 'w', decidedAt: '2030-01-09T11:00:00Z' }, open = { id: 'bbbbbbbb-1', status: 'pending' };
  const over = { '/issues/c1/approvals': [past], '/issues/c2/approvals': [open], '/issues/c3/approvals': [past], '/issues/c4/approvals': [{ ...past, decidedByUserId: null, decidedByAgentId: bob }], '/issues/c5/approvals': new Error('no'), '/issues/c6/approvals': [open], '/approvals/bbbbbbbb-1': { requestedByAgentId: ann } };
  const r = await world({ over, needs: [ask('bbbbbbbb-1'), wait(1, 'approval aaaaaaaa'), wait(2, 'app bbbbbbbb'), wait(3, 'paint it?'), wait(4, 'approval aaaaaaaa'), wait(5, ''), wait(6, 'dry it?')] }).run(), owed = (n) => lineOf(r, 'Decisions', `job ${n}`);
  assert.match(lineOf(r, 'Answered', 'job 1'), /approved in the Staple App, 9 Jan 11:00/); assert.equal(owed(1), undefined);
  assert.equal(owed(2), undefined); assert.match(lineOf(r, 'Decisions', 'bbbbbbbb'), /TST-2 is blocked on this/);
  assert.match(owed(3), /was answered 9 Jan 11:00: look/); assert.ok(owed(4), 'an agent\'s answer isn\'t Warwick\'s'); assert.match(owed(5), /couldn't be read/); assert.equal(owed(6), undefined);
  assert.match(lineOf(r, 'Decisions', 'bbbbbbbb'), /also waiting, from TST-6: "Shed job 6 dry it\?" \(https:\/\/\S+TST-6\)/, 'one line, and its own words are kept');
});

test('a card shares a question\'s line only while that question is owed, whichever of its cards the question is on', async () => {
  const wait = { id: 'c7', kind: 'blocked', title: 'Shed job 7', about: null, why: 'which lock?', who: 'Ann', since: '2030-01-09T10:00:00Z', card: 'TST-7', also: [{ card: 'TST-1' }], link: `${URL_}/TST/issues/TST-7` };
  const run = (body) => world({ needs: [ask('paint'), wait], over: { '/approvals/paint': { requestedByAgentId: ann }, '/approvals/paint/comments': [note(ann, body)] } }).run();
  const still = await run('A thought'), over = await run('Already answered: yes');
  assert.equal(partOf(still, 'Decisions').lines.length, 1); assert.match(lineOf(still, 'Decisions', 'paint'), /from TST-7 and TST-1: "Shed job 7 which lock\?"/);
  assert.match(lineOf(over, 'Decisions', 'job 7'), /TST-7/, 'its own question may not be the answered one'); assert.doesNotMatch(lineOf(over, 'Answered', 'paint'), /which lock/);
});

test('a blocked card says who and why, or that it doesn\'t', async () => {
  const name = (id) => ({ [ann]: 'Ann', [bob]: 'Bob' })[id] ?? null, c = card(1, { blockedTransitionAt: '2030-01-10T08:00:00Z' });
  assert.deepEqual(waitsOn({ ...c, unblockDescriptor: { owner: { agentId: bob }, action: 'Bring the paint' } }, [], name), { who: 'Bob', why: 'Bring the paint' });
  assert.match(waitsOn(c, [note(ann, 'Unblock owner: Bob. Waiting on Bob: the paint')], name).why, /Waiting on Bob: the paint/);
  assert.equal(waitsOn(c, [note(bob, 'Unblock owner: Bob. Waiting on Bob: the paint')], name), null, 'only the holder can say');
  assert.deepEqual(waitsOn({ ...c, blockedBy: [{ identifier: 'TST-8', status: 'todo' }, { identifier: 'TST-9', status: 'done' }] }, [], name), { who: null, why: 'waits for TST-8' });
  const r = await world({ blocked: [card(1), card(2)], needs: [{ ...ask('x', { kind: 'blocked', card: 'TST-2' }), id: 'c2' }] }).run();
  assert.match(lineOf(r, 'Blocked', 'TST-1'), /DOESN'T SAY on whom/); assert.equal(lineOf(r, 'Blocked', 'TST-2'), undefined, 'it is with the decisions');
});

test('each person\'s cards that moved the same day are all shown', async () => {
  const going = [card(1), card(2, { updatedAt: '2030-01-10T06:00:00Z' }), card(3, { updatedAt: '2030-01-08T06:00:00Z' }), card(4, { assigneeAgentId: bob })];
  const r = await world({ going, agents: [{ name: 'Ann', state: 'quiet', card: 'TST-1', title: 'Shed job 1', link: `${URL_}/x`, moved: '2030-01-10T08:00:00Z' }] }).run();
  assert.deepEqual(partOf(r, 'Who').lines.map(l => l.text), ['Ann: TST-1 Shed job 1', 'Ann, also: TST-2 Shed job 2']);
});

test('a CAP card is a number and a link everywhere, and its repo is never read', async () => {
  const hush = (n) => card(n, { title: 'Hush words', projectId: 'p-cap', unblockDescriptor: { owner: { agentId: bob }, action: 'Hush reason' } }), needs = [ask('hush', { title: 'A CAP card needs you' })];
  const w = world({ needs, blocked: [hush(1)], done: [{ ...hush(2), description: 'https://github.com/fusionosv2/CAP/issues/77' }], going: [hush(4), card(3)], agents: [{ name: 'Ann', state: 'quiet', card: 'TST-3', title: 'x', link: `${URL_}/x`, moved: '2030-01-10T08:00:00Z' }], over: { '/approvals/hush': { requestedByAgentId: ann }, '/approvals/hush/comments': [note(ann, 'Already answered: hush answer')] } }), text = print(await w.run(), NOW);
  assert.doesNotMatch(text, /hush (?:words|reason|answer)/i); assert.equal(text.match(/TST-\d A CAP card/g).length, 3);
  assert.ok(!w.asked.some(a => /^issue view 77/.test(a)), 'however its link is written');
  const repos = w.asked.find(a => a.startsWith('repos ')); assert.doesNotMatch(repos, /\/(?:cap|commercial)\b/); assert.match(text, /cap and commercial: not read here/);
});

test('a source that can\'t be read is named as unknown in its place, and the others still answer', async () => {
  const r = await world({ needs: new Error('The board can\'t be reached.'), merged: new Error('GitHub couldn\'t be read.'), done: [card(1)], map: 'nothing here' }).run(), text = print(r, NOW);
  for (const t of ['Decisions', 'Answered', 'Delivered: merged', 'Blocked', 'What comes next']) { assert.equal(partOf(r, t).lines, null, t); assert.ok(partOf(r, t).unknown[0], t); }
  assert.equal(text.match(/^- UNKNOWN: this couldn't be read/gm).length, 5); assert.ok(lineOf(r, 'Delivered: finished', 'TST-1'));
  const none = await world({ over: { '/companies/co/projects?includeArchived=true': [] } }).run();
  assert.match(partOf(none, 'Who').unknown[0], /CAP project can't be found/);
});

test('what was read over an hour ago is called stale', async () => {
  const r = await world().run();
  assert.doesNotMatch(print(r, NOW + 3_599_000), /STALE/); assert.equal(print(r, NOW + 3_601_000).match(/STALE: read over an hour ago/g).length, 7);
});

test('it only reads: GETs to the board, and nothing said about the key or the address', async () => {
  const calls = [], get = boardGet({ url: URL_, token: 'made-up-token', fetchImpl: async (u, o) => { calls.push(o.method); return u.endsWith('/no') ? { ok: false, status: 403 } : u.endsWith('/down') ? Promise.reject(new Error(`${URL_} made-up-token`)) : { ok: true, json: async () => ({ ok: 1 }) }; } });
  await get('/yes');
  for (const p of ['/no', '/down']) await assert.rejects(get(p), (e) => !/made-up-token|board\.example/.test(e.message));
  assert.deepEqual([...new Set(calls)], ['GET']);
  const w = world({ merged: [{ repo: 'staple', number: 1, title: 'x', link: 'https://github.example/1', at: '2030-01-10T07:00:00Z' }], prs: { 1: { files: [{ path: 'app/a.ts' }], changedFiles: 1, mergeCommit: { oid: LIVE } } } });
  await w.run();
  assert.deepEqual(w.asked.filter(a => /^(?:pr|issue|api) /.test(a) && !/^(?:pr view|issue view|api repos\/\S+\/compare\/\S+ --jq)/.test(a)), []);
});

test('it stops, and says why, without a key, with a time to come, or without the cockpit', async () => {
  await assert.rejects(main([]), /usage: sitrep/); await assert.rejects(main(['--key', 'k', '--what', 'x']), /usage: sitrep/);
  for (const s of ['soon', '2999-01-01T00:00Z']) await assert.rejects(main(['--key', 'k', '--since', s]), /has passed/);
  await assert.rejects(main(['--key', 'k', '--cockpit', 'no-such-folder']), /readers can't be loaded/);
});
