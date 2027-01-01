// GH-497. Everything here is made up: no real card, name, address or key, and nothing leaves this file.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { ownKey } from './board-read.mjs';
import { main as brief } from './brief.mjs';
import { boardGet, commercialQuestions, ghFor, main, print, settledBy, sitrep, waitsOn } from './sitrep.mjs';

const NOW = Date.parse('2030-01-10T12:00:00Z'), LIVE = 'a'.repeat(40), URL_ = 'https://board.example';
const ann = 'ag-ann', bob = 'ag-bob';
const issue = (points) => `## Done when\n${points.map((p, i) => `${i + 1}. ${p}`).join('\n')}\n`;
const note = (authorAgentId, body, createdAt = '2030-01-10T09:00:00Z') => ({ authorAgentId, body, createdAt });
const card = (n, more) => ({ id: `c${n}`, identifier: `TST-${n}`, title: `Shed job ${n}`, projectId: 'p-shed', assigneeAgentId: ann, updatedAt: '2030-01-10T08:00:00Z', completedAt: '2030-01-10T08:00:00Z', ...more });
const ask = (id, more) => ({ id, kind: 'approval', title: `May we ${id}?`, about: null, why: null, who: 'Ann', since: '2030-01-09T10:00:00Z', card: 'TST-1', link: `${URL_}/TST/approvals/${id}`, ...more });

/** A made-up board, GitHub and cockpit. `over` replaces any answer; an Error is thrown. */
function world({ needs = [], blocked = [], done = [], going = [], review = [], others = [], agents = [], merged = [], prs = {}, status = 'ahead', unread = [], map = '- **First in the order: the shed (10 Jan).** Paint it.\n- **Beside the order:** the gate.', over = {}, now = () => NOW } = {}) {
  const asked = [], answers = {
    '/agents/me': { companyId: 'co', name: 'Ann' }, '/companies/co/agents': [{ id: ann, name: 'Ann' }, { id: bob, name: 'Bob' }],
    '/companies/co/projects?includeArchived=true': [{ id: 'p-cap', name: 'CAP' }, { id: 'p-shed', name: 'Shed' }], '/health': { version: '9.9', commit: LIVE }, ...over,
  };
  const lists = { blocked, done, in_progress: going, in_review: review }, every = [...Object.entries(lists).flatMap(([status, l]) => l.map(c => ({ ...c, status }))), ...others];
  const get = async (path) => {
    asked.push(path);
    const status_ = /\/issues\?status=(\w+)/.exec(path)?.[1], v = path in answers ? answers[path] : status_ ? lists[status_] : /\/issues\?limit=/.test(path) ? every : /\/(?:comments|approvals)$/.test(path) ? [] : every.find(c => path === `/issues/${c.id}`);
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
    boardReader: () => ({ needsYou: reader(needs instanceof Error ? needs : { items: needs, notRead: unread }), happening: reader({ agents }) }),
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
  assert.deepEqual(r.parts.map(p => p.title.split(',')[0]), ['Waiting on Warwick', 'Answered on the board or marked settled by the asker', 'Live now', 'Delivered: merged', 'Delivered: finished cards', 'Proved when Warwick next uses it', 'Blocked on somebody else', 'In review', 'Who is on what', 'What comes next', 'Every other card']);
  assert.equal(new Date(r.from).toISOString(), '2030-01-09T00:00:00.000Z');
  for (const l of text.split('\n').filter(l => l.startsWith('- ') && !/^- (?:None|NOT KNOWN|UNKNOWN)/.test(l))) assert.match(l, / \| https:\/\/\S+ \| read \d\d:\d\d$/);
  assert.match(text, /^WHERE WE ARE: .*\(London time\), as Ann$/m, 'whose key was used'); assert.match(text, /No card in progress: Bob/); assert.match(text, /First in the order: the shed/); assert.doesNotMatch(text, /Beside the order/);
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
  // GH-526: the same rule as `finish`. Where the card's points and its issue's differ, the line says which were counted, so an older copy on the card shows.
  const others = / \(counted on the card's own points; warwickallan\/staple#9 has different ones, not counted here\)/;
  assert.match(said(5), /PROVEN: a proof line for each of its 2 points \(counted/); assert.match(said(5), others);
  const both = `https://github.com/warwickallan/staple/issues/9\n`, again = await world({ over: { ...over, 'issue 9': two, '/issues/c2/comments': [note(ann, proof(1))], '/issues/c7/comments': over['/issues/c5/comments'], '/issues/c8/comments': over['/issues/c5/comments'] }, done: [card(2, { description: `${both}${issue(['Wet', 'Open'])}` }), card(7, { description: `${both}${two}` }), card(8, { description: both })] }).run(), then = n => lineOf(again, 'Delivered: finished', `TST-${n} `);
  assert.match(then(2), /proof not shown for 1 of 2 points \(counted on the card's own points/);
  for (const n of [7, 8]) { assert.match(then(n), /PROVEN: a proof line for each of its 2 points/); assert.doesNotMatch(then(n), /counted on/, 'the same points, or none on the card'); }
  assert.equal(said(6), undefined);
});

test('a question is settled only by whoever asked it, only with the agreed openings, and only while nothing is said after', () => {
  const ok = (...notes) => settledBy(ann, notes).settled;
  assert.ok(ok(note(ann, 'Already answered: yes, in Bob\'s chat'))); assert.ok(ok(note(ann, '**No longer needed:** it rained')));
  for (const bad of ['This was already answered: yes', 'Already answered yes', 'Done, nothing left to do', 'Not already answered: still waiting']) assert.ok(!ok(note(ann, bad)), bad);
  assert.ok(!ok(note(bob, 'Already answered: yes')), 'somebody else');
  assert.ok(!ok({ ...note(null, 'Already answered: yes'), authorUserId: ann }), 'a board-user field does not identify the asking agent');
  assert.ok(!settledBy(undefined, [{ body: 'Already answered: yes', createdAt: '2030-01-10T09:00:00Z' }]).settled, 'nobody knows who asked');
  assert.ok(!ok(note(ann, 'No longer needed: it rained'), note(bob, 'It is not', '2030-01-10T10:00:00Z')), 'something was said after');
  assert.ok(!ok({ ...note(ann, 'No longer needed: it rained'), deletedAt: '2030-01-10T09:30:00Z' }), 'deleted');
  // STA-436: "overtaken" settles it too, and somebody else saying the same afterwards doesn't put it back.
  for (const over of ['Overtaken, no answer needed: please press Reject.', '**Overtaken:** it rained', 'Overtaken. It rained']) assert.ok(ok(note(ann, over)), over);
  for (const bad of ['Overtaken by the rain? No, still needed', 'Not overtaken: still waiting']) assert.ok(!ok(note(ann, bad)), bad);
  assert.ok(!ok(note(bob, 'Overtaken, do not act on this')), 'somebody else'); assert.ok(ok(note(ann, 'No longer needed: it rained'), note(bob, 'Overtaken, do not act on this', '2030-01-10T10:00:00Z')));
  assert.equal(settledBy(ann, [note(ann, 'No longer needed: it rained'), note(bob, 'Overtaken, do not act', '2030-01-10T10:00:00Z')]).note.authorAgentId, ann, 'the asker\'s own words are the ones shown');
  assert.ok(!ok(note(ann, 'Overtaken: it rained'), note(ann, 'It is needed after all', '2030-01-10T10:00:00Z')), 'taken back by the asker');
});

test('only the asking agent can mark their report entry settled, with the clipped note attributed to that agent', async () => {
  const body = `Already answered: yes, in Bob's chat. ${'More context. '.repeat(20)}End of note.`;
  const from = { requestedByAgentId: ann }, over = {
    '/approvals/paint': from, '/approvals/paint/comments': [note(ann, body)],
    '/approvals/dig': from, '/approvals/dig/comments': [note(bob, 'Already answered: yes')], '/approvals/mow': from, '/approvals/mow/comments': new Error('no'), '/approvals/sow': from,
    '/approvals/plant': from, '/approvals/plant/comments': [{ ...note(null, 'Already answered: yes'), authorUserId: ann }],
  };
  const r = await world({ over, needs: ['paint', 'dig', 'mow', 'sow', 'plant'].map(i => ask(i)) }).run();
  assert.equal(partOf(r, 'Waiting').lines.length, 4);
  const painted = lineOf(r, 'Answered', 'paint');
  assert.match(painted, /marked settled in a note by Ann \| "Already answered: yes, in Bob's chat\..*…"/);
  assert.doesNotMatch(painted, /End of note|Warwick|the board records|Staple App/);
  assert.equal(lineOf(r, 'Waiting', 'paint'), undefined);
  assert.equal(lineOf(r, 'Answered', 'dig'), undefined); assert.equal(lineOf(r, 'Answered', 'plant'), undefined);
  assert.match(lineOf(r, 'Waiting', 'plant'), /has a later note, 10 Jan 09:00: look/);
  assert.match(lineOf(r, 'Waiting', 'dig'), /has a later note, 10 Jan 09:00: look/); assert.match(lineOf(r, 'Waiting', 'mow'), /couldn't be read/); assert.doesNotMatch(lineOf(r, 'Waiting', 'sow'), /note/);
});

/** A made-up Commercial board. */
const shop = ({ pending = [], questions = [], over = {} } = {}) => {
  const asked = [], answers = { '/agents/me': { companyId: 'shop' }, '/companies/shop/agents': [{ id: ann, name: 'Ann' }], '/companies/shop/approvals?status=pending': pending.map(([id, title]) => ({ id, type: 'x', payload: { title }, requestedByAgentId: ann, createdAt: '2030-01-09T10:00:00Z' })), '/companies/shop/owner-questions': { questions }, '/companies/shop/issues?status=blocked&limit=1000&offset=0': [], ...over };
  for (const [id, , identifier, notes = []] of pending) { answers[`/approvals/${id}/issues`] ??= [{ identifier, title: 'A shop job' }]; answers[`/approvals/${id}/comments`] ??= notes; }
  return { asked, commercial: { prefix: 'COM', origin: URL_, get: async (path) => { asked.push(path); const v = answers[path]; if (v instanceof Error) throw v; if (v === undefined) throw new Error('the board answered 404'); return v; } } };
};

test('STA-436: Commercial\'s questions are listed with an agent\'s own seat there, and nothing from its closed card', async () => {
  const open = (card, question) => ({ id: card, state: 'open', card, cardTitle: 'A shop job', question, askedBy: { name: 'Ann' }, askedAt: '2030-01-09T10:00:00Z' });
  const s = shop({ pending: [['sell', 'May we sell?', 'COM-2'], ['seal', 'Sealed words', 'COM-38'], ['old', 'May we rent?', 'COM-3', [note(ann, 'Already answered: yes')]], ['hat', 'The CAP hush words', 'COM-4']], questions: [open('COM-5', 'Which sign?'), open('COM-38', 'Sealed ask'), { ...open('COM-6', 'Gone'), state: 'answered' }] });
  const r = await world({ needs: [ask('paint')] }).run({ commercial: s.commercial }), text = print(r, NOW);
  assert.match(lineOf(r, 'Waiting', 'sell'), /^Commercial: May we sell\? \| COM-2 \| asked by Ann \| since 9 Jan/); assert.ok(lineOf(r, 'Waiting', 'Which sign')); assert.ok(lineOf(r, 'Waiting', 'May we paint'), 'Staple\'s own are still there');
  assert.match(lineOf(r, 'Answered', 'May we rent'), /marked settled in a note by Ann \| "Already answered: yes"/); assert.equal(lineOf(r, 'Waiting', 'May we rent'), undefined);
  assert.ok(lineOf(r, 'Waiting', 'a CAP question')); assert.doesNotMatch(text, /hush|sealed|COM-38|Gone/i); assert.ok(!s.asked.includes('/approvals/seal/comments'));
  assert.match(text, /Commercial: its questions and blocked cards were read, 3 waiting for Warwick, and 2 more on a card that is closed/);
});

test('STA-436: without a seat there, or when that board fails, the answer says so and Staple\'s own list still stands', async () => {
  const w = world({ needs: [ask('paint')], unread: ['The Commercial board can\'t be read yet.'] }), said = async (commercial) => partOf(await w.run({ commercial }), 'Waiting');
  assert.deepEqual((await said(null)).unknown, ['The Commercial board can\'t be read yet.']);
  assert.deepEqual((await said(shop().commercial)).unknown, ['Commercial: its questions and blocked cards were read, 0 waiting for Warwick. Its blocked cards were read.']);
  for (const over of [{ '/companies/shop/owner-questions': new Error('the board answered 500') }, { '/approvals/sell/issues': new Error('the board answered 500') }]) {
    const down = await said(shop({ pending: [['sell', 'May we sell?', 'COM-2']], over }).commercial);
    assert.deepEqual(down.unknown, ['Commercial\'s questions: the board answered 500']); assert.equal(down.lines.length, 1);
  }
  await assert.rejects(commercialQuestions({ get: async () => ({}), prefix: 'COM', origin: URL_ }), /didn't say whose key/);
});

test('a card still blocked after a recorded yes stays owed, and one blocked on a listed question is not counted twice', async () => {
  const wait = (n, why) => ({ id: `c${n}`, kind: 'blocked', title: `Shed job ${n}`, about: null, why, who: 'Ann', since: '2030-01-09T10:00:00Z', card: `TST-${n}`, link: `${URL_}/TST/issues/TST-${n}` });
  const past = { id: 'aaaaaaaa-1', status: 'approved', decidedByUserId: 'w', decidedAt: '2030-01-09T11:00:00Z' }, open = { id: 'bbbbbbbb-1', status: 'pending' };
  const over = { '/issues/c1/approvals': [past], '/issues/c2/approvals': [open], '/issues/c3/approvals': [past], '/issues/c4/approvals': [{ ...past, decidedByUserId: null, decidedByAgentId: bob }], '/issues/c5/approvals': new Error('no'), '/issues/c6/approvals': [open], '/approvals/bbbbbbbb-1': { requestedByAgentId: ann } };
  const r = await world({ over, needs: [ask('bbbbbbbb-1'), wait(1, 'approval aaaaaaaa'), wait(2, 'app bbbbbbbb'), wait(3, 'paint it?'), wait(4, 'approval aaaaaaaa'), wait(5, ''), wait(6, 'dry it?')] }).run(), owed = (n) => lineOf(r, 'Waiting', `job ${n}`);
  assert.equal(partOf(r, 'Answered').lines.length, 0); assert.match(owed(1), /the board records a yes \(approved\), 9 Jan 11:00, and the card still waits on Warwick/);
  assert.equal(owed(2), undefined); assert.match(lineOf(r, 'Waiting', 'bbbbbbbb'), /TST-2 is blocked on this/);
  assert.match(owed(3), /the board records a yes on a question on this card, 9 Jan 11:00: look/); assert.ok(owed(4), 'an agent does not decide the approval'); assert.match(owed(5), /couldn't be read/); assert.equal(owed(6), undefined);
  assert.match(lineOf(r, 'Waiting', 'bbbbbbbb'), /also waiting, from TST-6: "Shed job 6 dry it\?" \(https:\/\/\S+TST-6\)/, 'one line, and its own words are kept');
});

test('a card shares a question\'s line only while that question is owed, whichever of its cards the question is on', async () => {
  const wait = { id: 'c7', kind: 'blocked', title: 'Shed job 7', about: null, why: 'which lock?', who: 'Ann', since: '2030-01-09T10:00:00Z', card: 'TST-7', also: [{ card: 'TST-1' }], link: `${URL_}/TST/issues/TST-7` };
  const run = (body) => world({ needs: [ask('paint'), wait], over: { '/approvals/paint': { requestedByAgentId: ann }, '/approvals/paint/comments': [note(ann, body)] } }).run();
  const still = await run('A thought'), over = await run('No longer needed: it rained');
  assert.equal(partOf(still, 'Waiting').lines.length, 1); assert.match(lineOf(still, 'Waiting', 'paint'), /from TST-7 and TST-1: "Shed job 7 which lock\?"/);
  assert.match(lineOf(over, 'Waiting', 'job 7'), /TST-7/, 'its own question may not be the answered one'); assert.doesNotMatch(lineOf(over, 'Answered', 'paint'), /which lock/);
});

test('a yes that still needs Warwick\'s hands stays owed, with what the card says and what was said since; a no doesn\'t', async () => {
  const wait = (n, more) => ({ id: `c${n}`, kind: 'blocked', title: `Shed job ${n} (app aaaaaaaa)`, about: null, why: 'On yes: Warwick turns the key', who: 'Ann', since: '2030-01-08T10:00:00Z', card: `TST-${n}`, link: `${URL_}/TST/issues/TST-${n}`, ...more });
  const said = (status) => [{ id: 'aaaaaaaa-1', status, decidedByUserId: 'w', decidedAt: '2030-01-09T11:00:00Z' }];
  const over = {
    '/issues/c1/approvals': said('approved'), '/issues/c1/comments': [note(ann, 'Before', '2030-01-09T10:00:00Z'), note(ann, 'Two presses left', '2030-01-10T07:00:00Z')], '/issues/c2/approvals': said('rejected'),
    '/issues/c3/approvals': said('approved'), '/issues/c3/comments': new Error('no'), '/issues/c4/approvals': said('approved'), '/issues/c4/comments': [note(ann, 'Hush note')],
    '/issues/c6/approvals': said('approved'), '/issues/c6/comments': [note(ann, 'Before', '2030-01-09T10:00:00Z')],
    '/issues/c5/approvals': [{ id: 'paint', status: 'pending' }], '/approvals/paint': { requestedByAgentId: ann }, '/approvals/paint/comments': [note(ann, 'No longer needed: it rained')],
  };
  const r = await world({ over, needs: [wait(1), wait(2), wait(3), wait(4, { title: 'A CAP card needs you', why: 'aaaaaaaa hush' }), wait(5, { title: 'Shed job 5, paint' }), wait(6), ask('paint')] }).run(), owed = (n) => lineOf(r, 'Waiting', `job ${n}`);
  assert.match(owed(1), /the board records a yes \(approved\), 9 Jan 11:00.*the card says: "On yes: Warwick turns the key" \| since then, Ann, 10 Jan 07:00: "Two presses left"/);
  assert.equal(owed(2), undefined); assert.match(lineOf(r, 'Answered', 'job 2'), /the board records a no \(rejected\)/); assert.doesNotMatch(owed(6), /since then/, 'nothing was'); assert.match(owed(3), /what was said since couldn't be read/);
  assert.doesNotMatch([owed(1), lineOf(r, 'Answered', 'job 2')].join('\n'), /Warwick said|Staple App/);
  assert.match(lineOf(r, 'Waiting', 'CAP'), /TST-4.*records a yes/); assert.doesNotMatch(print(r, NOW), /hush/i);
  assert.match(owed(5), /the asker marked the question it names as settled, and the card still waits on Warwick/); assert.ok(lineOf(r, 'Answered', 'paint'));
});

test('a card in review is with Warwick when Warwick holds or reviews it, and otherwise says whom it waits on', async () => {
  const by = (p) => ({ executionState: { status: 'pending', currentParticipant: p } }), mine = { assigneeAgentId: null, assigneeUserId: 'w' };
  const review = [card(1, mine), card(2, by({ type: 'user', userId: 'w' })), card(3, by({ type: 'agent', agentId: bob })), card(4), card(5), card(6), card(7, { title: 'Hush words', projectId: 'p-cap' }), card(8, { ...mine, title: 'Hush words', projectId: 'p-cap' }), card(9)];
  const over = { '/issues/c4/comments': [note(ann, 'Unblock owner: Ann. Waiting on Warwick: try the door')], '/issues/c6/comments': new Error('no'), '/approvals/paint': { requestedByAgentId: ann } };
  const r = await world({ review, over, needs: [ask('paint', { card: 'TST-9' })] }).run(), owed = (n) => lineOf(r, 'Waiting', `job ${n}`), other = (n) => lineOf(r, 'In review', `TST-${n} `);
  for (const n of [1, 2, 4]) { assert.match(owed(n), new RegExp(`TST-${n} is in review`)); assert.equal(other(n), undefined); }
  assert.match(owed(4), /Waiting on Warwick: try the door/); assert.equal(owed(3), undefined);
  assert.match(other(3), /held by Ann \| waits on Bob/); assert.match(other(5), /DOESN'T SAY on whom/); assert.match(other(6), /on whom: unknown/); assert.match(other(9), /a question on it waits on Warwick, above/);
  assert.match(other(7), /TST-7 A CAP card/); assert.match(lineOf(r, 'Waiting', 'A CAP card'), /TST-8/); assert.doesNotMatch(print(r, NOW), /hush/i);
  const down = await world({ needs: [ask('paint')], over: { '/companies/co/issues?status=in_review&limit=1000&offset=0': new Error('the board answered 500') } }).run();
  assert.match(partOf(down, 'Waiting').unknown[0], /^Cards in review: /); assert.equal(partOf(down, 'In review').lines, null);
});

test('a card no part names is counted by its status, even one with a status nobody has met', async () => {
  const at = (n, status, more) => card(n, { status, ...more });
  const r = await world({ going: [card(1), card(2, { updatedAt: '2030-01-02T06:00:00Z' })], blocked: [card(3)], review: [card(4)], done: [card(5), card(6, { completedAt: '2030-01-01T00:00:00Z' })], others: [at(7, 'todo', { assigneeUserId: 'w' }), at(8, 'todo'), at(9, 'on_the_moon'), at(10, 'cancelled', { assigneeUserId: 'w' })],
    agents: [{ name: 'Ann', state: 'quiet', card: 'TST-1', title: 'Shed job 1', link: `${URL_}/TST/issues/TST-1`, moved: '2030-01-10T08:00:00Z' }] }).run();
  assert.deepEqual(partOf(r, 'Every other').lines.map(l => [l.text, ...l.facts.filter(Boolean)].join(' | ')).sort(), ['1 cancelled', '1 done before this began', '1 on the moon', '2 todo | with Warwick: TST-7']);
  assert.match(print(r, NOW), /^EVERY OTHER CARD, ONLY COUNTED \(5\)$/m);
});

test('a blocked card says who and why, or that it doesn\'t', async () => {
  const name = (id) => ({ [ann]: 'Ann', [bob]: 'Bob' })[id] ?? null, c = card(1, { blockedTransitionAt: '2030-01-10T08:00:00Z' });
  assert.deepEqual(waitsOn({ ...c, unblockDescriptor: { owner: { agentId: bob }, action: 'Bring the paint' } }, [], name), { who: 'Bob', why: 'Bring the paint' });
  assert.match(waitsOn(c, [note(ann, 'Unblock owner: Bob. Waiting on Bob: the paint')], name).why, /Waiting on Bob: the paint/);
  assert.equal(waitsOn(c, [note(bob, 'Unblock owner: Bob. Waiting on Bob: the paint')], name), null, 'only the holder can say');
  assert.deepEqual(waitsOn({ ...c, blockedBy: [{ identifier: 'TST-8', status: 'todo' }, { identifier: 'TST-9', status: 'done' }] }, [], name), { who: null, why: 'waits for TST-8' });
  const r = await world({ blocked: [card(1), card(2)], needs: [{ ...ask('x', { kind: 'blocked', card: 'TST-2' }), id: 'c2' }] }).run();
  assert.match(lineOf(r, 'Blocked', 'TST-1'), /DOESN'T SAY on whom/); assert.equal(lineOf(r, 'Blocked', 'TST-2'), undefined, 'it is with the decisions');
  // STA-436: its own question to Warwick is what it waits on, beside anything else it says.
  const own = await world({ blocked: [card(1), card(3, { unblockDescriptor: { owner: { agentId: bob }, action: 'Bring the paint' } })], needs: [ask('x'), ask('y', { card: 'TST-9', also: [{ card: 'TST-3' }] })] }).run();
  assert.match(lineOf(own, 'Blocked', 'TST-1'), /held by Ann \| a question on it waits on Warwick, above$/); assert.match(lineOf(own, 'Blocked', 'TST-3'), /waits on Bob: Bring the paint \| a question on it waits on Warwick, above$/);
});

test('every card in progress is named, each person\'s together, and whoever moved one last comes first', async () => {
  const at = (n, d, more) => card(n, { updatedAt: `2030-01-${d}T06:00:00Z`, ...more });
  const going = [at(1, '08'), at(2, '10'), at(3, '02'), at(4, '09', { assigneeAgentId: bob }), at(5, '07', { assigneeAgentId: null, assigneeUserId: 'w' }), at(6, '06', { assigneeAgentId: null }), at(7, '05', { assigneeAgentId: 'ag-gone' })];
  const r = await world({ going, agents: [{ name: 'Ann', state: 'quiet' }, { name: 'Bob', state: 'working' }, { name: 'Cat', state: 'quiet' }] }).run();
  assert.deepEqual(partOf(r, 'Who').lines.map(l => l.text), ['Ann: TST-2 Shed job 2', 'Ann, also: TST-1 Shed job 1', 'Ann, also: TST-3 Shed job 3', 'Bob: TST-4 Shed job 4', 'Warwick: TST-5 Shed job 5', 'Nobody: TST-6 Shed job 6', 'Somebody the board doesn\'t name: TST-7 Shed job 7', 'No card in progress: Cat']);
  assert.match(lineOf(r, 'Who', 'TST-2'), /quiet for over an hour \| moved 10 Jan/); assert.match(lineOf(r, 'Who', 'TST-3'), /3 \| moved 2 Jan/); assert.match(lineOf(r, 'Who', 'TST-4'), /working/);
});

test('GitHub is read as the agent named, then as plain gh where that agent has no access, and never more than eight at a time', async () => {
  const seen = []; let now = 0, most = 0, mine = true, plain = true;
  const exec = async (file, args) => { seen.push(file === 'gh' ? ['gh', ...args] : args); most = Math.max(most, ++now); await new Promise(r => setTimeout(r, 1)); now--; if (file === 'gh' ? !plain : !mine) throw new Error('no'); return 'ok'; };
  const as = (me, there = true) => ghFor(me, { exec, helper: 'h.mjs', there: () => there }), view = ['pr', 'view', '1', '--repo', 'o/shed'], api = ['api', 'repos/o/shed/compare/a...b'];
  await as('Ann')(view); await as('Ann')(api);
  assert.deepEqual(seen.splice(0), [['h.mjs', 'Ann', '--repo', 'o/shed', 'gh', ...view], ['h.mjs', 'Ann', '--repo', 'o/shed', 'gh', ...api]]);
  await as(null)(view); await as('Ann', false)(view); assert.deepEqual(seen.splice(0), [['gh', ...view], ['gh', ...view]], 'with --key, or no helper here');
  mine = false; const once = as('Ann'); await once(view); await once(view); await once(['pr', 'view', '1', '--repo', 'o/gate']);
  assert.deepEqual(seen.splice(0).map(a => a[0]), ['h.mjs', 'gh', 'gh', 'h.mjs', 'gh'], 'each repo is tried once');
  plain = false; await assert.rejects(as('Ann')(view), 'neither works');
  mine = plain = true; most = 0; const many = as('Ann'); await Promise.all(Array.from({ length: 30 }, () => many(view))); assert.equal(most, 8);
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
  for (const t of ['Waiting', 'Answered', 'Delivered: merged', 'Proved', 'Blocked', 'What comes next']) { assert.equal(partOf(r, t).lines, null, t); assert.ok(partOf(r, t).unknown[0], t); }
  assert.equal(text.match(/^- UNKNOWN: this couldn't be read/gm).length, 6); assert.ok(lineOf(r, 'Delivered: finished', 'TST-1'));
  assert.match(text, /^LIVE NOW\n- Staple version 9\.9 \| https:/m, 'GitHub failing doesn\'t hide it');
  const quiet = await world({ over: { '/health': { version: '9.9' } } }).run();
  assert.match(partOf(quiet, 'Live').unknown[0], /didn't say which version/); assert.ok(partOf(quiet, 'Delivered: merged').lines);
  const none = await world({ over: { '/companies/co/projects?includeArchived=true': [] } }).run();
  assert.match(partOf(none, 'Who').unknown[0], /CAP project can't be found/);
});

test('what was read over an hour ago is called stale', async () => {
  const r = await world().run();
  assert.doesNotMatch(print(r, NOW + 3_599_000), /STALE/); assert.equal(print(r, NOW + 3_601_000).match(/STALE: read over an hour ago/g).length, 11);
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
  await assert.rejects(main([]), /usage: sitrep/); await assert.rejects(main(['--as', 'Ann', '--key', 'k']), /usage: sitrep/, 'one or the other'); await assert.rejects(main(['--key', 'k', '--what', 'x']), /usage: sitrep/);
  for (const s of ['soon', '2999-01-01T00:00Z']) await assert.rejects(main(['--key', 'k', '--since', s]), /has passed/);
  await assert.rejects(main(['--key', 'k', '--cockpit', 'no-such-folder']), /readers can't be loaded/);
});

/** Made-up agents' folders, and a made-up board that knows some of their keys. */
function folders(t) {
  const root = mkdtempSync(join(tmpdir(), 'own-key-')), asked = []; t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, body) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), body); }, key = (token) => JSON.stringify({ token });
  put('Ann/staple-key.json', key('old-made-up')); put('Ann/claim-response.json', key('other-made-up')); put('Ann/staple/claim-response.json', key('good-made-up'));
  put('Bob/staple-key.json', '{ odd-made-up'); put('Bob/claim-response.json', key('old-made-up')); put('Cat/notes.md', 'no key'); put('Dan/staple-key.json', key('down-made-up')); put('Eve/staple-key.json', key('sick-made-up'));
  put('Fay/paperclip-key.json', key('good-made-up')); put('Gus/staple-key.json', key('good-made-up')); put('Gus/paperclip-key.json', key('other-made-up')); put('Fay/shop/key.json', key('other-made-up'));
  const prefix = { 'good-made-up': 'STA', 'other-made-up': 'OTH' };
  const fetchImpl = async (u, { method, headers }) => {
    const token = headers.Authorization.slice(7), path = u.slice(URL_.length + 4); asked.push([method, token, path]);
    if (token === 'down-made-up') throw new Error(`${u} ${token}`);
    const body = !prefix[token] ? null : path === '/agents/me' ? { id: ann, companyId: 'co', name: 'Ann' } : path === '/companies/co' ? { issuePrefix: prefix[token] } : null;
    return { ok: Boolean(body), status: body ? 200 : token === 'sick-made-up' ? 500 : 401, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body ?? {}) };
  };
  return { root, asked, env: { STAPLE_AGENT_ROOT: root }, fetchImpl };
}

test('--as finds that agent\'s own key, the first the board accepts for this company, and never says a path or what a file holds', async (t) => {
  const { root, env, fetchImpl, asked } = folders(t), find = (me) => ownKey({ me, url: URL_, prefix: 'STA', env, fetchImpl });
  const says = (words) => (e) => words.test(e.message) && !/made-up|board\.example|\.json/.test(e.message) && !e.message.includes(root);
  assert.deepEqual(await find('Ann'), { keyFile: join(root, 'Ann', 'staple/claim-response.json'), name: 'Ann' }, 'past an old key and another company\'s');
  assert.equal((await find('Fay')).keyFile, join(root, 'Fay', 'paperclip-key.json'), 'STA-499: a runner agent\'s key has its own file name');
  asked.length = 0; await find('Gus'); assert.deepEqual([...new Set(asked.map(a => a[1]))], ['good-made-up'], 'and that name is the last one tried');
  assert.equal((await ownKey({ me: 'Fay', url: URL_, prefix: 'OTH', names: ['shop/claim-response.json', 'shop/key.json'], env, fetchImpl })).keyFile, join(root, 'Fay', 'shop/key.json'), 'STA-436: a seat on another board, by its own file names');
  for (const me of ['Cat', 'Nobody']) await assert.rejects(find(me), says(new RegExp(`${me} has no board key.*Ask Mack`)));
  await assert.rejects(find('Bob'), says(/doesn't accept any key in Bob's own folder.*Mack/));
  await assert.rejects(ownKey({ me: 'Ann', url: URL_, prefix: 'NEW', env, fetchImpl }), says(/^NEW cards belong to another company.*only for OTH and STA\. Nothing is wrong with Ann's key/), 'GH-435: a good key for another company is not a bad key');
  for (const me of ['Dan', 'Eve']) await assert.rejects(find(me), says(/didn't answer.*Try again/), 'a board that is down is not a missing key');
  assert.deepEqual([...new Set(asked.map(a => a[0]))], ['GET']); asked.length = 0;
  for (const bad of ['../Ann', 'Ann/staple', 'Ann\\staple', '..', 'Ann.old', 'C:', '', undefined]) await assert.rejects(find(bad), says(/letters, numbers and dashes only/), String(bad));
  assert.equal(asked.length, 0);
});

test('brief.mjs takes --as for a card and for finish, uses that key and no other, and says whose it was', async (t) => {
  const { env, fetchImpl, asked } = folders(t);
  const run = async (...argv) => { let said = ''; const io = { write: (s) => { said += s; } }; asked.length = 0; try { await brief([...argv, '--board', URL_], { env: { ...env, STAPLE_BOARD_KEY: 'env-made-up' }, fetchImpl }, io, io); } catch (e) { said += e.message; } return said; };
  for (const argv of [['STA-1'], ['finish', 'STA-1'], ['serves', 'STA-1', '1', 'paint it']]) {
    const said = await run(...argv, '--as', 'Ann'), at = asked.findIndex(a => a[1] === 'good-made-up');
    assert.match(said, /^as Ann\n/, argv[0]); assert.doesNotMatch(said, /made-up/); assert.ok(asked.length > at + 2, 'it went on to read the card'); assert.deepEqual([...new Set(asked.slice(at).map(a => a[1]))], ['good-made-up']);
  }
  for (const argv of [['OTH-1'], ['finish', 'OTH-1']]) { assert.match(await run(...argv, '--as', 'Ann'), /^as Ann\n/); assert.equal(asked.at(-1)[1], 'other-made-up', 'the card\'s own letters say which board'); }
  assert.match(await run('STA-1', '--as', 'Ann', '--key', 'k'), /not both/); assert.match(await run('finish', 'STA-1', '--as', '../Ann'), /dashes only/); assert.equal(asked.length, 0);
});


test('GPT resolves only its designated folder', async (t) => {
  const { root, env, fetchImpl } = folders(t);
  mkdirSync(join(root, 'GPT-STA')); writeFileSync(join(root, 'GPT-STA', 'staple-key.json'), JSON.stringify({ token: 'good-made-up' }));
  mkdirSync(join(root, 'GPT')); writeFileSync(join(root, 'GPT', 'staple-key.json'), JSON.stringify({ token: 'other-made-up' }));
  assert.equal((await ownKey({ me: 'GPT', url: URL_, prefix: 'STA', env, fetchImpl })).keyFile, join(root, 'GPT-STA', 'staple-key.json'));
});

test('Commercial blocked cards use the seat and omit the excluded card', async () => {
  const c = { id: 'x', identifier: 'COM-9', title: 'Open shop', unblockDescriptor: { owner: 'board', action: 'Warwick signs' } };
  const s = shop({ over: { '/companies/shop/issues?status=blocked&limit=1000&offset=0': [c, { id: 'secret', identifier: 'COM-38' }], '/issues/x': c, '/issues/x/comments': [] } });
  const out = await commercialQuestions(s.commercial);
  assert.match(out.owed[0].text, /Open shop/); assert.equal(out.closed, 1); assert.ok(!s.asked.some(p => p.includes('secret')));
});

test('passive proof wording is not a request for Warwick to act', async () => {
  const passive = { id: 'c1', kind: 'blocked', title: 'Passive', why: 'Proved when Warwick next uses it', card: 'TST-1', link: URL_ };
  const active = { ...passive, id: 'c2', title: 'Active', why: 'Waiting on Warwick: sign it', card: 'TST-2' };
  const r = await world({ needs: [passive, active] }).run();
  assert.equal(lineOf(r, 'Waiting', 'Passive'), undefined); assert.ok(lineOf(r, 'Waiting', 'Active'));
});


test('passive wait variations remain distinct from requests to act', async () => {
  const phrases = ['Proved when Warwick next uses it.', 'Will be verified once Warwick tries this', 'PROVEN WHEN WARWICK USES IT'];
  const items = phrases.map((why, n) => ({ id: `p${n}`, kind: 'blocked', title: `Passive ${n}`, why, card: `TST-${n}`, link: URL_ }));
  items.push({ ...items[0], title: 'Mixed action', why: 'Proved when Warwick next uses it; Warwick must approve first' });
  const r = await world({ needs: items }).run();
  for (let n = 0; n < phrases.length; n++) assert.equal(lineOf(r, 'Waiting', `Passive ${n}`), undefined);
  assert.ok(lineOf(r, 'Waiting', 'Mixed action'));
});

test('Commercial folds a blocked card into its open question without dropping the wait', async () => {
  const c = { id: 'x', identifier: 'COM-9', title: 'Shop job', unblockDescriptor: { owner: 'board', action: 'Sign the form' } };
  const s = shop({ pending: [['sign', 'May we sign?', 'COM-9']], over: { '/companies/shop/issues?status=blocked&limit=1000&offset=0': [c], '/issues/x': c, '/issues/x/comments': [] } });
  const out = await commercialQuestions(s.commercial);
  assert.equal(out.owed.length, 1); assert.match(out.owed[0].facts.join(' '), /blocked card also says: Sign the form/);
});


test('passive blocked and review waits appear once in the dedicated section; mixed waits remain actionable', async () => {
  const passive = card(11, { unblockDescriptor: { owner: 'board', action: 'Proved when Warwick next uses it' } });
  const review = card(12, { unblockDescriptor: { owner: 'board', action: 'Will be verified once Warwick tries this' } });
  const mixed = card(13, { unblockDescriptor: { owner: 'board', action: 'Proved when Warwick next uses it; Warwick must approve first' } });
  const items = [11, 13].map(n => ({ id: `c${n}`, kind: 'blocked', title: `Shed job ${n}`, why: n === 11 ? 'Waiting on Warwick: Proved when Warwick next uses it' : mixed.unblockDescriptor.action, card: `TST-${n}`, link: `${URL_}/TST/issues/TST-${n}` }));
  const r = await world({ needs: items, blocked: [passive, mixed], review: [review] }).run();
  const section = partOf(r, 'Proved'); assert.equal(section.lines.length, 2);
  assert.ok(lineOf(r, 'Proved', 'TST-11')); assert.ok(lineOf(r, 'Proved', 'TST-12'));
  assert.equal(lineOf(r, 'Blocked', 'TST-11'), undefined); assert.equal(lineOf(r, 'In review', 'TST-12'), undefined);
  assert.ok(lineOf(r, 'Waiting', 'Shed job 13'));
});

test('Commercial passive wait is shown once and excluded card is not fetched', async () => {
  const c = { id: 'x', identifier: 'COM-9', title: 'Shop job', unblockDescriptor: { owner: 'board', action: 'Proved when Warwick next uses it' } };
  const s = shop({ over: { '/companies/shop/issues?status=blocked&limit=1000&offset=0': [c, { id: 'secret', identifier: 'COM-38' }], '/issues/x': c, '/issues/x/comments': [] } });
  const r = await world().run({ commercial: s.commercial });
  assert.ok(lineOf(r, 'Proved', 'Shop job')); assert.equal(lineOf(r, 'Waiting', 'Shop job'), undefined);
  assert.ok(!s.asked.some(p => p.includes('secret')));
});


test('holder comment wait-line syntax is classified without hiding a mixed action', async () => {
  const c = card(20), d = card(21);
  const over = { '/issues/c20/comments': [note(ann, 'Unblock owner: Warwick. Waiting on Warwick: Proved when Warwick next uses it')], '/issues/c21/comments': [note(ann, 'Unblock owner: Warwick. Waiting on Warwick: Proved when Warwick next uses it; approve the change') ] };
  const r = await world({ blocked: [c, d], over }).run();
  assert.ok(lineOf(r, 'Proved', 'TST-20')); assert.equal(lineOf(r, 'Blocked', 'TST-20'), undefined);
  assert.equal(lineOf(r, 'Proved', 'TST-21'), undefined); assert.ok(lineOf(r, 'Blocked', 'TST-21'));
});


test('cockpit split ask and holder names classify the entire wait', async () => {
  const i = { id: 'c31', kind: 'blocked', title: 'Proved when Warwick next uses it', ask: 'Proved when Warwick next uses it', why: null, card: 'TST-31', link: URL_ };
  const c = card(31), d = card(32);
  const over = { '/issues/c31/comments': [note(ann, 'Unblock owner: Ann. Waiting on Warwick: Proved when Warwick next uses it')], '/issues/c32/comments': [note(ann, 'Unblock owner: Ann. Waiting on Warwick: Proved when Warwick next uses it; approve first')] };
  const r = await world({ needs: [i], blocked: [c, d], over }).run();
  assert.ok(lineOf(r, 'Proved', 'TST-31')); assert.equal(lineOf(r, 'Waiting', 'Proved when Warwick'), undefined);
  assert.equal(lineOf(r, 'Blocked', 'TST-31'), undefined); assert.ok(lineOf(r, 'Blocked', 'TST-32'));
});


test('natural-use wait is passive only when it contains no additional action', async () => {
  const base = 'Warwick using the dashboard and pressing an answer on a real item. Everything built for it is live and checked. Nobody asks Warwick to try it. Looked at again on 3 January 2027, 16:00Z if nothing has happened.';
  const passive = card(41, { unblockDescriptor: { owner: 'board', action: `Waiting on Warwick: ${base}` } });
  const action = card(42, { unblockDescriptor: { owner: 'board', action: `Waiting on Warwick: ${base} Warwick must approve the release.` } });
  const items = [passive, action].map(c => ({ id: c.id, kind: 'blocked', title: c.title, ask: c.unblockDescriptor.action.replace('Waiting on Warwick: ', ''), why: null, card: c.identifier, link: URL_ }));
  const r = await world({ needs: items, blocked: [passive, action] }).run();
  assert.ok(lineOf(r, 'Proved', 'TST-41')); assert.equal(lineOf(r, 'Waiting', 'Shed job 41'), undefined);
  assert.equal(lineOf(r, 'Proved', 'TST-42'), undefined); assert.ok(lineOf(r, 'Waiting', 'Shed job 42'));
});


test('ordinary use waits are passive while a specific remote access action remains owed', async () => {
  const waits = [
    'Waiting on Warwick: Pass back pressed once on a real phone, in ordinary use. It needs app version there first. Nobody chases Warwick for it. Marley tells Keel when one comes in. Looked at again on 3 January 2027.',
    'Waiting on Warwick until 3 January: one typed and one spoken conversation with a helper, on the PC and on the phone, in ordinary use',
    'Waiting on Warwick until 3 January: a short look at older chats and at what the helper says it is doing, in ordinary use',
    'Waiting on Warwick: one thing left: Warwick opens the new PC from one of their own machines. Looked at again on 3 January 2027.',
    'Waiting on Warwick: Warwick must use the phone in ordinary use.',
    'Waiting on Warwick: Warwick opens the new PC in ordinary use.'
  ];
  const cards = waits.map((action, n) => card(50+n, { unblockDescriptor: { owner: 'board', action } }));
  const needs = cards.map(c => ({ id: c.id, kind: 'blocked', title: c.title, ask: c.unblockDescriptor.action, card: c.identifier, link: URL_ }));
  const r = await world({ needs, blocked: cards }).run();
  for (const n of [50, 51, 52]) { assert.ok(lineOf(r, 'Proved', `TST-${n}`)); assert.equal(lineOf(r, 'Waiting', `Shed job ${n}`), undefined); }
  for (const n of [53, 54, 55]) { assert.equal(lineOf(r, 'Proved', `TST-${n}`), undefined); assert.ok(lineOf(r, 'Waiting', `Shed job ${n}`)); }
});


test('cockpit drops ask: full board wait determines passive section and retains follow-up', async () => {
  const action = 'Waiting on Warwick: Pass back pressed once on a real phone, in ordinary use. It needs app version there first. Nobody chases Warwick for it. Marley tells Keel when one comes in.';
  const c = card(61, { unblockDescriptor: { owner: 'board', action } });
  const item = { id: c.id, kind: 'blocked', title: 'Pass back pressed once on a real phone, in ordinary use.', why: 'It needs app version there first.', card: c.identifier, link: URL_ };
  const r = await world({ needs: [item], blocked: [c] }).run();
  assert.match(lineOf(r, 'Proved', 'TST-61'), /Marley tells Keel when one comes in/);
  assert.equal(lineOf(r, 'Waiting', 'Pass back'), undefined); assert.equal(lineOf(r, 'Blocked', 'TST-61'), undefined);
});
