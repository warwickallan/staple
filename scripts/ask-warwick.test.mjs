import test from 'node:test';
import assert from 'node:assert/strict';
import { carry, check, client, messageFor, parseArgs, questionFrom, run } from './ask-warwick.mjs';

const T0 = Date.parse('2026-12-28T09:00:00Z'), MIN = 60_000, iso = ms => new Date(ms).toISOString();
const q = (over = {}) => ({ id: 'q1', issueId: 'i1', card: 'STA-1', private: false, askedBy: { id: 'a', name: 'Beast LLM' }, question: 'Can it go live?', askedAt: iso(T0 - MIN), state: 'open', answer: null, why: null, closedAt: null, ...over });
const words = '  Not tonight.\nUse C:\\new first';
const answered = (over = {}) => q({ state: 'answered', answer: { words, by: 'Warwick', at: iso(T0), choice: null }, ...over });

// Passes against one list, keeping the notes between them as the file would.
function world(list, { buzzDown = false } = {}) {
  const w = { list, posts: [], notes: null, buzzDown, boardDown: false };
  w.pass = (at, apply = true) => carry({ now: at, apply, before: w.notes, log: () => {}, save: s => { w.notes = structuredClone(s); },
    board: { waiting: async () => { if (w.boardDown) throw new Error('board GET: HTTP 503'); return w.list; } },
    say: t => { if (w.buzzDown) throw new Error('relay down'); w.posts.push(t); } });
  return w;
}

test('the asker gets the answer word for word on the next pass, again every 15 minutes, and nothing once it is acted on', async () => {
  const w = world([q()]);
  await w.pass(T0 - MIN); assert.deepEqual(w.posts, []);
  w.list = [answered()];
  await w.pass(T0 + 4 * MIN);
  assert.equal(w.posts.length, 1); assert.ok(w.posts[0].startsWith('@BeastLLM ')); assert.ok(w.posts[0].includes(`\n${words}\n`)); assert.ok(w.posts[0].includes('Can it go live?'));
  await w.pass(T0 + 9 * MIN); assert.equal(w.posts.length, 1);
  await w.pass(T0 + 19 * MIN); assert.equal(w.posts.length, 2);
  w.list = []; await w.pass(T0 + 40 * MIN); assert.equal(w.posts.length, 2); assert.deepEqual(w.notes.told, {});
});

test('structured answers preserve their words without inferring an app or a person', () => {
  for (const words of ['Yes', 'No']) {
    const recorded = messageFor(answered({ answer: { words, by: null, at: iso(T0), choice: null } }));
    assert.match(recorded, /the board recorded an answer/);
    assert.ok(recorded.includes(`\n${words}\n`));
    assert.doesNotMatch(recorded, /Warwick|Staple App/);
  }
});

test('an hour without acting raises one alarm to Marley, and --check fails until it is done', async () => {
  const w = world([answered()]);
  await w.pass(T0 + MIN); assert.equal(check(w.notes, T0 + MIN), null);
  await w.pass(T0 + 61 * MIN); await w.pass(T0 + 66 * MIN);
  assert.equal(w.posts.filter(p => p.startsWith('@Marley')).length, 1);
  assert.match(check(w.notes, T0 + 66 * MIN), /over an hour[\s\S]*STA-1/);
  w.list = []; await w.pass(T0 + 70 * MIN); assert.equal(check(w.notes, T0 + 70 * MIN), null);
});

test('--check says so when it has never run, or has stopped', async () => {
  assert.match(check(null), /never/);
  const w = world([]); await w.pass(T0);
  assert.equal(check(w.notes, T0 + 9 * MIN), null); assert.match(check(w.notes, T0 + 11 * MIN), /last carried/);
});

test('nothing on a private card is said in Buzz but where to read it', () => {
  const said = messageFor(answered({ private: true }));
  assert.ok(said.includes('STA-1')); assert.ok(!said.includes('Not tonight')); assert.ok(!said.includes('go live'));
});

test('if Buzz is down the answer is not counted as told, and goes out when it is back', async () => {
  const w = world([answered()], { buzzDown: true });
  const s = await w.pass(T0 + MIN); assert.match(s.error, /relay down/); assert.match(check(w.notes, T0 + MIN), /failing/);
  w.buzzDown = false; await w.pass(T0 + 2 * MIN); assert.equal(w.posts.length, 1); assert.equal(check(w.notes, T0 + 2 * MIN), null);
});

test('three failed passes are said once, then once when it works again, and what was told is remembered', async () => {
  const w = world([answered()]); await w.pass(T0);
  w.boardDown = true; for (const m of [1, 2, 3, 4]) await w.pass(T0 + m * MIN);
  assert.equal(w.posts.filter(p => /aren't being carried/.test(p)).length, 1);
  w.boardDown = false; await w.pass(T0 + 5 * MIN);
  assert.equal(w.posts.filter(p => /again\.$/.test(p)).length, 1); assert.equal(w.posts.filter(p => p.startsWith('@BeastLLM')).length, 1);
});

test('a question closed without an answer is told too, and a later answer to it is told afresh', async () => {
  const w = world([q({ state: 'closed', why: 'Its card was finished before anyone answered.', closedAt: iso(T0) })]);
  await w.pass(T0 + MIN); assert.match(w.posts[0], /closed without an answer\. Its card was finished/);
  w.list = [answered()]; await w.pass(T0 + 2 * MIN); assert.ok(w.posts[1].includes(words));
});

test('without --apply nothing is posted or saved', async () => {
  const w = world([answered()]); await w.pass(T0 + MIN, false); assert.deepEqual(w.posts, []); assert.equal(w.notes, null);
});

const ASK = ['ask', '--as', 'Keel', '--card', 'STA-1', '--question', 'Can it go live?', '--choice', 'Yes | Down for two minutes', '--choice', 'Wait', '--pick', '1', '--because', 'All checks passed'];
const without = flag => { const at = ASK.indexOf(flag); return ASK.filter((_, i) => i !== at && i !== at + 1); };

test('a question missing anything is refused before the board is asked, naming all that is missing', async () => {
  for (const flag of ['--card', '--question', '--choice', '--pick', '--because']) await assert.rejects(run(without(flag), { boardFor: () => assert.fail('asked') }), /Not asked/, flag);
  assert.throws(() => questionFrom({ choice: ['One'] }), e => ['--card', '--question', 'two to four', '--pick', '--because'].every(x => e.message.includes(x)));
  assert.throws(() => parseArgs(['--because', '--pick'], ['because', 'pick']), /needs something/);
  await assert.rejects(run([...ASK, 'stray']), /stray/);
});

test('the board gets the question as typed; one like it is shown with its answer and how to ask anyway', async () => {
  let sent; const said = [];
  const go = reply => run(ASK, { log: t => said.push(t), boardFor: () => ({ ask: async (card, body) => { sent = { card, body }; return reply; } }) });
  assert.equal(await go(q()), 0);
  assert.deepEqual(sent, { card: 'STA-1', body: { question: 'Can it go live?', choices: [{ label: 'Yes', detail: 'Down for two minutes' }, { label: 'Wait' }], pick: 1, because: 'All checks passed' } });
  assert.equal(await go({ alike: [answered(), { id: 'q2', private: true, askedBy: { name: 'Mack' }, state: 'open' }] }), 1);
  assert.ok(said[1].includes('Not tonight')); assert.ok(said[1].includes('--seen q1,q2')); assert.ok(said[1].includes("asked by Mack on a private card you can't open"));
});

test('done and withdraw go to the right question on the board, with the key only in the header', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push([init.method, url, init.body, init.headers.Authorization]); return new Response(JSON.stringify(url.endsWith('/agents/me') ? { companyId: 'co' } : init.method === 'GET' ? { questions: [answered()] } : {}), { status: 200 }); };
  const boardFor = () => client({ base: 'http://b', token: 'k', fetchImpl });
  await run(['done', 'q1', 'Waited', '--as', 'Keel'], { boardFor, log: () => {} });
  assert.equal(calls[1][1], 'http://b/api/companies/co/owner-questions');
  assert.deepEqual(calls.at(-1), ['POST', 'http://b/api/issues/i1/owner-questions/q1/acted-on', '{"did":"Waited"}', 'Bearer k']);
  await run(['withdraw', 'q1', 'Settled', '--as', 'Keel'], { boardFor, log: () => {} });
  assert.equal(calls.at(-1)[1], 'http://b/api/issues/i1/owner-questions/q1/withdraw');
  await assert.rejects(run(['done', 'nope', 'x', '--as', 'Keel'], { boardFor }), /No question nope/);
});

test('a board without this yet, or one that refuses, is an error and never "nothing waiting"', async () => {
  const board = (status, body) => client({ base: 'http://b', token: 'k', fetchImpl: async () => new Response(JSON.stringify(body), { status }) });
  await assert.rejects(board(404, { error: 'API route not found' }).waiting(), /404 \(API route not found\)/);
  await assert.rejects(board(200, { companyId: 'co' }).waiting(), /no list/);
});

test('an ordinary question is marked only when asked for, in one way', () => {
  const flags = more => ({ card: 'STA-1', question: 'Blue or green?', choice: ['Blue', 'Green'], pick: '1', because: 'It is in the shed.', ...more });
  assert.equal('ordinary' in questionFrom(flags()), false);
  assert.equal(questionFrom(flags({ ordinary: 'yes' })).ordinary, true);
  for (const bad of ['no', 'true', '']) assert.throws(() => questionFrom(flags({ ordinary: bad })), /--ordinary/);
});

test('the asker is told which screen an answer came through, and nothing extra when it came from the phone', () => {
  const via = answered(); via.answer.through = "JARVIS's screen";
  assert.ok(messageFor(via).startsWith("@BeastLLM the board recorded an answer to your question on STA-1 (display name: Warwick), through JARVIS's screen.\n"));
  assert.ok(messageFor(answered()).startsWith('@BeastLLM the board recorded an answer to your question on STA-1 (display name: Warwick).\n'));
});

// GH-504: passed back.
const passed = (over = {}) => q({ state: 'closed', passedBack: true, why: 'wtf you talking about lol', closedAt: iso(T0), ...over });
const approval = (over = {}) => passed({ id: 'a1', approval: true, card: 'STA-2', question: 'May I switch it on?', ...over });
function both(questions, approvals) {
  const w = { questions, approvals, posts: [], notes: null };
  const read = name => async () => { if (!w[name]) throw new Error(`board ${name}: HTTP 503`); return w[name]; };
  w.pass = at => carry({ now: at, apply: true, before: w.notes, log: () => {}, save: s => { w.notes = structuredClone(s); }, board: { waiting: read('questions'), passedBack: read('approvals') }, say: t => { w.posts.push(t); } });
  return w;
}

test('the asker is told once that a question or an approval was passed back, with the reason word for word, and Marley is not alarmed', async () => {
  const w = both([passed()], [approval({ why: 'Passed back, no reason given' })]);
  await w.pass(T0 + MIN);
  assert.equal(w.posts.length, 2);
  assert.ok(w.posts[0].startsWith('@BeastLLM ')); assert.ok(w.posts[0].includes('\nwtf you talking about lol\n')); assert.ok(w.posts[0].includes('Can it go live?')); assert.ok(w.posts[0].includes('--again q1'));
  assert.ok(w.posts[1].includes('\nPassed back, no reason given\n')); assert.ok(w.posts[1].includes('May I switch it on?')); assert.ok(w.posts[1].includes('again a1 --title'));
  for (const said of w.posts) { assert.match(said, /the board shows.*passed back to you for revision/); assert.doesNotMatch(said, /answered|Warwick/); }
  await w.pass(T0 + 20 * MIN); await w.pass(T0 + 90 * MIN);
  assert.equal(w.posts.length, 2); assert.equal(check(w.notes, T0 + 90 * MIN), null);
});

test('an approval passed back a second time is told again, and one unreadable list never forgets what the other was told', async () => {
  const w = both([], [approval()]);
  await w.pass(T0 + MIN); w.approvals = null; await w.pass(T0 + 2 * MIN);
  w.approvals = [approval()]; await w.pass(T0 + 3 * MIN); assert.equal(w.posts.length, 1);
  w.approvals = [approval({ closedAt: iso(T0 + 5 * MIN), why: 'Still no' })]; await w.pass(T0 + 6 * MIN);
  assert.equal(w.posts.length, 2); assert.ok(w.posts[1].includes('Still no'));
});

test('a private card\'s question and reason are never said in Buzz when it is passed back', () => {
  for (const said of [messageFor(passed({ private: true })), messageFor(approval({ private: true }))]) { assert.ok(!/lol|go live|switch it on/.test(said)); assert.match(said, /The card is private/); }
});

test('passed-back approvals are read with their asker, card and reason; asking again and withdrawing go to the right place', async () => {
  const calls = [], me = { id: 'a', companyId: 'co' };
  const row = { id: 'a1', type: 'request_board_approval', requestedByAgentId: 'a', payload: { title: 'Old words', summary: 'Old', risks: ['r'] }, decisionNote: null, decidedAt: iso(T0), createdAt: iso(T0 - MIN) };
  const replies = { '/agents/me': me, '/companies/co/approvals?status=revision_requested': [row, { ...row, id: 'a2', requestedByAgentId: 'b' }, { ...row, id: 'a3', requestedByAgentId: null }], '/companies/co/agents': [{ id: 'a', name: 'Keel' }], '/companies/co/owner-questions': { questions: [] },
    '/approvals/a1/issues': [{ identifier: 'STA-2', visibility: 'private' }], '/approvals/a2/issues': [], '/approvals/a1': row };
  const fetchImpl = async (url, init) => { const path = url.slice('http://b/api'.length); calls.push([init.method, path, init.body]); return new Response(JSON.stringify(init.method === 'GET' ? replies[path] : {}), { status: 200 }); };
  const boardFor = () => client({ base: 'http://b', token: 'k', fetchImpl }), said = [], log = t => said.push(t);
  const all = await boardFor().passedBack();
  assert.deepEqual(all.map(a => [a.id, a.card, a.private, a.askedBy.name, a.question, a.why]), [['a1', 'STA-2', true, 'Keel', 'Old words', 'Passed back, no reason given'], ['a2', 'no card', false, undefined, 'Old words', 'Passed back, no reason given']]);
  await run(['waiting', '--as', 'Keel'], { boardFor, log }); assert.match(said[0], /a1 on STA-2[\s\S]*Passed back at/); assert.ok(!said[0].includes('a2'));
  await run(['again', 'a1', '--title', 'New words', '--summary', 'New', '--as', 'Keel'], { boardFor, log });
  assert.deepEqual(calls.at(-1), ['POST', '/approvals/a1/resubmit', JSON.stringify({ payload: { title: 'New words', summary: 'New', risks: ['r'] } })]);
  await run(['withdraw', 'a1', 'Settled', '--as', 'Keel'], { boardFor, log });
  assert.deepEqual(calls.at(-1), ['POST', '/approvals/a1/cancel', '{"reason":"Settled"}']);
  await assert.rejects(run(['again', 'a1', '--title', 'Only a title', '--as', 'Keel'], { boardFor, log }), /new words/);
});

test('asking a question again names the one that was passed back', () => {
  assert.equal(questionFrom({ card: 'STA-1', question: 'Q', choice: ['A', 'B'], pick: '1', because: 'x', again: 'q1' }).again, 'q1');
});
