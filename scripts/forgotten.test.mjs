import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HOW_CARRIED, ownLines, asksIn, carriedOut, main, quotedIn, quotesOf, readChat, readDecisions, recorded, report, speakAs, stoppedCards, toTell, typed, unrecorded, unnamedAnswers, yesesAdrift } from './forgotten.mjs';

const NOW = Date.now(), HOUR = 3_600_000, DAY = 24 * HOUR;
const ago = (ms) => new Date(NOW - ms).toISOString();
let n = 0;
const row = (o) => ({ type: 'user', uuid: `u${n += 1}`, timestamp: ago(HOUR), origin: { kind: 'human' }, message: { content: 'x' }, ...o });
const says = (words, o = {}) => row({ message: { content: words }, ...o });
const waiting = (words, o = {}) => row({ type: 'attachment', message: undefined, origin: undefined, attachment: { type: 'queued_command', origin: { kind: 'human' }, prompt: words }, ...o });
const reply = (words, o = {}) => ({ type: 'assistant', timestamp: ago(HOUR), message: { content: [{ type: 'text', text: words }] }, ...o });
const lines = (...rows) => rows.map(r => JSON.stringify(r));
const chat = async (...rows) => (await readChat(lines(...rows), NOW - DAY)).asks.map(a => a.card);
const ASK = 'please paint the shed door green';

test('only words a person typed count, however they are kept', () => {
  assert.equal(typed(says(ASK)), ASK);
  assert.equal(typed(says([{ type: 'text', text: ASK }, { type: 'image' }])), ASK);
  assert.equal(typed(waiting(ASK)), ASK);
  assert.equal(typed(says(`<system-reminder>the time is late</system-reminder><!-- reply 2 -->${ASK}`)), ASK);
  assert.equal(typed(says('look <pasted_content id="1">a long paste</pasted_content id="1">')), 'look [pasted text]');
  for (const r of [
    ...['peer', 'plugin', 'task-notification'].map(kind => says(ASK, { origin: { kind } })), says(ASK, { origin: undefined }),
    says(ASK, { isMeta: true }), says(ASK, { isSidechain: true }), says(ASK, { isCompactSummary: true }),
    says([{ type: 'tool_result', content: ASK }]), says('<command-name>/compact</command-name>'), waiting(ASK, { attachment: { type: 'queued_command', prompt: ASK } }), reply(ASK),
  ]) assert.equal(typed(r), null, JSON.stringify(r));
});

test('a card counts only when a reply names it before the next message', async () => {
  assert.deepEqual(await chat(says(ASK), reply('On it.'), reply('That is STA-12.')), ['STA-12']);
  assert.deepEqual(await chat(says(ASK), reply('On it.'), says('and the gate as well please'), reply('Both are on STA-12.')), [null, 'STA-12']);
  assert.deepEqual(await chat(says(`${ASK} STA-9`), reply('Will do.')), [null]);
  assert.deepEqual(await chat(says(ASK), reply('STA-12', { isSidechain: true }), { type: 'assistant', message: { content: [{ type: 'tool_use', input: { a: 'STA-12' } }] } }), [null]);
});

test('what is a card and what only looks like one', async () => {
  for (const c of ['STA-1', 'GH-420', 'staple#420', '[shed#4](x)', '#7', 'https://github.com/warwickallan/staple/issues/3', '/STA/issues/STA-4']) assert.notDeepEqual(await chat(says(ASK), reply(`see ${c}, thanks`)), [null], c);
  for (const c of ['GPT-5', 'UTF-8', 'https://github.com/warwickallan/staple/pull/3', 'https://github.com/a/b/issues/3', 'PR 421', 'colour &#39;', 'page.html#4x']) assert.deepEqual(await chat(says(ASK), reply(`see ${c}, thanks`)), [null], c);
});

test('a message kept twice is listed once, and half a line stops nothing', async () => {
  const { asks } = await readChat([...lines(waiting(ASK), says(ASK)), '{"type":"user","origin":{"kind":"human"', ...lines(says('and the gate too please'))], NOW - DAY);
  assert.deepEqual(asks.map(a => a.words), [ASK, 'and the gate too please']);
});

test('a card is still only when nobody has touched it, whatever the board did to it', async () => {
  const cards = [
    { id: 'a', identifier: 'STA-1', status: 'in_progress', updatedAt: ago(3 * DAY), lastActivityAt: ago(HOUR) },
    { id: 'b', identifier: 'STA-2', status: 'in_progress', updatedAt: ago(3 * DAY) },
    { id: 'c', identifier: 'STA-3', status: 'in_progress', updatedAt: ago(HOUR) },
    { id: 'd', identifier: 'STA-4', status: 'blocked', updatedAt: ago(HOUR) },
    { id: 'e', identifier: 'STA-5', status: 'in_review', assigneeUserId: 'w', updatedAt: ago(HOUR) },
    { id: 'f', identifier: 'STA-6', status: 'done', assigneeUserId: 'w', updatedAt: ago(9 * DAY) },
  ];
  const asked = [], comments = async (c) => { asked.push(c.id); return c.id === 'a' ? [{ createdAt: ago(HOUR) }] : [{ authorAgentId: 'x', createdAt: ago(HOUR) }]; };
  const r = await stoppedCards(cards, { now: NOW, comments });
  assert.deepEqual([r.still, r.blocked, r.theirs].map(l => l.map(c => c.identifier)), [['STA-1'], ['STA-4'], ['STA-5']]);
  assert.deepEqual(asked, ['a', 'b']);
});

test("a blocked card says who it waits on in its holder's comment too, by board-sync's rule", async () => {
  const card = { id: 'g', identifier: 'STA-8', title: 'Pond', status: 'blocked', assigneeAgentId: 'h', updatedAt: ago(HOUR), blockedTransitionAt: ago(2 * HOUR), unblockDescriptor: null };
  const list = async (m) => report({ chats: [], unread: [], now: NOW, hours: 24, board: await stoppedCards([card], { now: NOW, comments: async () => m }) }).text;
  const said = (o = {}) => ({ authorAgentId: 'h', createdAt: ago(HOUR), body: 'Unblock owner: Fern. Waiting on Warwick: which day?', ...o });
  assert.match(await list([said()]), /STA-8 Pond \| since \d{4}-\d\d-\d\d \d\d:\d\dZ \| waits on WARWICK: which day\?/);
  assert.match(await list([said({ body: 'Unblock owner: Moss. Waiting on Moss: the liner' })]), /STA-8 Pond \| since [^|]+ \| waits on an agent: Waiting on Moss: the liner/);
  assert.match(await list([said(), said({ body: 'Unblock owner: Fern. Waiting on Warwick: how deep?' })]), /WARWICK: how deep\?/, 'the last one said');
  for (const m of [[], [said({ authorAgentId: 'x' })], [said({ deletedAt: ago(0) })], [said({ createdAt: ago(9 * HOUR) })]]) assert.match(await list(m), /STA-8 Pond \| since [^|]+ \| who it waits on is not filled in/);
});

// GH-524, point 5.
test('a message that asks for more than one thing is counted by its questions and orders, not by what it quotes or tells', () => {
  for (const [n, text] of [[2, 'please paint the shed and then fix the gate'], [2, 'Paint is dry. Why is the gate open?! Fern, check the hinges'], [2, '- find the key\n- open the shed'], [2, 'Can you look at the pond and can you ask Moss about the liner?'], [3, 'I want a new fence. We need nails. Make sure it is level'],
    [3, 'Paint the shed. Fix the gate. Oil the hinge.'], [3, 'please paint the shed, fix the gate and oil the hinge'], [3, 'Can you paint the shed, fix the gate, and oil the hinge?'], [2, 'Paint the shed and fix the gate please'], [0, 'What the hinge needs, and what the gate needs. It was the shed. Painted the shed'],
    [1, '> can you do this?\n> check that\nyes, build it'], [1, 'fix the gate and the hinge'], [0, 'the shed is green. I like it'], [0, ''], [0, null]]) assert.equal(asksIn(text), n, String(text));
});

test('it is listed when the replies before the next message name one card, however often and however written', async () => {
  const TWO = 'please paint the shed. Then fix the gate', at = async (...said) => (/more than one ask, but[^#]*?\n(- [^\n]*|None\.)/.exec(report({ chats: [{ name: 'Fern', asks: (await readChat(lines(...said), NOW - DAY)).asks }], unread: [], board: null, boardError: 'off', now: NOW, hours: 24 }).text))[1];
  assert.match(await at(says(TWO), reply('That is STA-12.'), reply('STA-12 again')), /Fern, STA-12: please paint/); assert.match(await at(says(TWO), reply('GH-4, staple#4, https://github.com/warwickallan/staple/issues/4 and #4')), /Fern, GH-4: /);
  for (const said of [[says(TWO), reply('STA-12.'), reply('and STA-13')], [says(TWO), reply('GH-4 and STA-4')], [says(TWO), reply('mabel#4 and staple#4')], [says(TWO), reply('Yes.')], [says(ASK), reply('STA-12')]]) assert.equal(await at(...said), 'None.');
  const hidden = report({ chats: [{ name: 'Alfie', hidden: true, asks: (await readChat(lines(says(TWO), reply('STA-12')), NOW - DAY)).asks }], unread: [], board: null, now: NOW, hours: 24 }).text; assert.match(hidden, /Alfie, STA-12: \(private chat, words left out\)/); assert.doesNotMatch(hidden, /shed/);
  assert.match(await at(says(TWO), reply('STA-12'), says('thanks a lot'), reply('STA-13')), /STA-12: /, "the next message's card is its own");
});

test("Warwick's words on a card are what stands in quotes close behind the name, or in the lines quoted just below", () => {
  const Q = 'paint the shed door green', R = 'and leave the gate';
  assert.deepEqual(quotesOf(`Warwick, Fern's chat, 29 Dec 2026, 12:23Z: "${Q}". And on 28 Dec, in Moss's chat: “${R}”`), [Q, R]);
  assert.deepEqual(quotesOf(`**Warwick said:**\n\n> ${Q}\n> ${R}\n\n> somebody else entirely now`), [`${Q} ${R}`]); assert.deepEqual(quotesOf(`Warwick, 29 Dec:\n> "${Q}"`), [Q]);
  assert.deepEqual(quotesOf(`Warwick: "${Q}". Tell Warwick. Fern wrote: "${R}"`), [Q]);
  for (const no of [`"${Q}" is what Fern wrote`, `Fern said to me: "${Q}"`, `It goes to Warwick. Fern wrote: "${Q}"`, `Warwick ${'x '.repeat(70)}"${Q}"`, 'Warwick: "Yes, test it"', `Fern:\n> ${Q}`, null]) assert.deepEqual(quotesOf(no), [], String(no));
});

test('a quote is in the list when its words are, though a typo was put right or the middle left out', () => {
  const list = ['## Words\n> I do not want children carrying buckts up and down the hill for other children, it gets muddy'].map(s => s.toLowerCase().replace(/[^a-z]+/g, ' '));
  for (const q of ['I do not want children carrying buckets up and down the hill for other children', 'I do not want children [...] it gets muddy', "I don't want children carrying buckts up and down the hill for other children", 'up and down']) assert.equal(recorded(q, list), true, q);
  assert.equal(recorded("don't lock it", ['dont lock it now']), true);
  for (const q of ['I do not want a green shed door', 'I do not want children ... and paint the shed green', 'paint the shed']) assert.equal(recorded(q, list), false, q);
});

test('only new words on a card touched since then are looked at, once each, and those in the house rules are counted', async () => {
  const w = (words, o = {}) => ({ createdAt: ago(HOUR), body: `Warwick: "${words}"`, ...o }), said = { a: [w('paint the shed door green'), w('Paint the shed door GREEN!'), w('move the bins to the back'), w('never lock the garden gate'), w('an old one from last week', { createdAt: ago(3 * DAY) }), w('one that was taken away', { deletedAt: ago(0) })] };
  const card = (id, o) => ({ id, identifier: id, title: id, createdAt: ago(9 * DAY), updatedAt: ago(HOUR), description: 'Warwick: "an old description on a card"', ...o }), read = [];
  const r = await unrecorded([card('a'), card('b', { createdAt: ago(HOUR), description: 'Warwick: "a new card for the pond"' }), card('c', { updatedAt: ago(3 * DAY) })], { since: NOW - DAY, comments: async c => { read.push(c.id); return said[c.id] ?? []; }, decisions: ['> move the bins to the back'], rules: 'We never lock the garden gate.' });
  assert.deepEqual([r.lost.map(o => [o.card.id, o.words]), r.inRules, read], [[['a', 'paint the shed door green'], ['b', 'a new card for the pond']], 1, ['a', 'b']]);
});

test('an answered question no decision note names is listed, with its words only when its card is open to all', async () => {
  const ask = (id, o = {}) => ({ id: `${id}-1111-2222`, type: 'request_board_approval', status: 'approved', decidedByUserId: 'w', decidedAt: ago(9 * DAY), requestedByAgentId: 'x', payload: { title: `Paint the ${id}?` }, ...o });
  const on = { aaaa1111: [{ id: 'p' }], bbbb1111: [{ id: 'r' }], cccc1111: [], dddd1111: [{ id: 'p' }, { id: 'r' }], eeee1111: [{ id: 'unknown' }] };
  const go = (approvals, decisions = ['# x']) => unnamedAnswers({ approvals, decisions, agents: [{ id: 'x', name: 'Fern' }], cards: [{ id: 'p', identifier: 'STA-1', title: 'Shed', visibility: 'open' }, { id: 'r', identifier: 'STA-7', title: 'House', visibility: 'private' }], cardsOf: async a => on[a.id.slice(0, 8)] ?? [{ id: 'p' }] });
  const all = await go(Object.keys(on).map(k => ask(k)));
  assert.deepEqual(all.map(a => a.title), ['Paint the aaaa1111?', null, null, null, null]);
  assert.deepEqual(all[0], { id: 'aaaa1111', at: NOW - 9 * DAY, yes: true, by: 'Fern', cards: ['STA-1'], title: 'Paint the aaaa1111?' });
  for (const note of ['proof: approval AAAA1111-1111-2222', 'answered in approval aaaa1111.']) assert.deepEqual(await go([ask('aaaa1111')], [note]), [], note);
  assert.equal((await go([ask('aaaa1111')], ['commit 9aaaa1111f'])).length, 1, 'part of a longer number is not its name');
  for (const o of [{ status: 'pending', decidedAt: null }, { payload: { kind: 'device', title: 'A phone' } }, { type: 'hire_agent' }, { decidedByUserId: null }, { decidedByUserId: 'board' }, { decidedAt: 'unknown' }]) assert.deepEqual(await go([ask('aaaa1111', o)]), []);
  const list = (answers, answersError) => /in no decision note[^\n]*\n([^#]*)\n\n##/.exec(report({ chats: [], unread: [], board: null, answers, answersError, now: NOW, hours: 24 }).text)[1];
  assert.match(list([all[0], all[1]]), /, yes, STA-1, asked by Fern, approval aaaa1111: Paint the aaaa1111\?\n- .*, STA-7, .* bbbb1111: \(words left out/);
  assert.equal(list([]), 'None.'); assert.equal(list(null, 'off'), 'NOT checked: off');
});

test('lines that need Warwick with no source go in the list with their file and owner, and what was not looked at is said', () => {
  const page = (more) => report({ chats: [], unread: [], board: null, now: NOW, hours: 24, ...more }).text;
  const x = (owner, says) => ({ where: 'a/b.md', line: 3, owner, says }), pages = { needs: [x('Fern', 'It needs a yes.'), x('Travers', 'private words')], dead: [{ where: 'a/b.md', line: 9, owner: 'Moss', path: 'C:/x.md', why: 'is gone' }], unread: [{ where: 'g/down', why: 'HTTP 404' }] };
  const text = page({ pages });
  for (const s of ['- a/b.md:3 (Fern): It needs a yes.', '- a/b.md:3 (Travers): (words left out)', '- a/b.md:9 (Moss): C:/x.md is gone', '- g/down: HTTP 404']) assert.ok(text.includes(s), s);
  assert.ok(text.includes('It needs a yes. To do: add the source or take it out.')); assert.doesNotMatch(text, /Not checked here/);
  const far = page({ pages: { ...pages, needs: [{ ...x('Fern', 'Live needs a yes.'), guards: true }], elsewhere: [{ where: 'a/b.md', line: 4, owner: 'Moss', path: 'C:/y.md', elsewhere: 'Beast' }] } });
  for (const s of ['Live needs a yes. To do: add the best source we have, and mark it second-hand if it is.', '## Not checked here: the page says its paths are on another machine', '- a/b.md:4 (Moss): C:/y.md (on the Beast)']) assert.ok(far.includes(s), s);
  assert.doesNotMatch(text, /private words/); assert.match(page({ pagesError: 'off' }), /with no source beside it\nNOT checked: off/);
});

test('a yes to one job is listed under whoever asked when its card is parked, dropped, gone, quiet, or silent about it', async () => {
  const now = Date.parse('2026-12-20T12:00:00Z'), ago = d => new Date(now - d * 86_400_000).toISOString(), AP = '0a1b2c3d-1111-4222-8333-444455556666';
  const note = (id, card, more = {}) => ({ id, text: ['---', ...Object.entries({ date: '2026-12-18T09:00:00Z', chat: 'Fern', answer: 'yes', lasts: 'once', ...(card === null ? {} : { card }), replaces: '', proof: 'c1 m1', ...more }).map(([k, v]) => `${k}: ${v}`), '---', '', 'card: STA-99 in the text is not the line'].join('\r\n') });
  const c = (n, status, more = {}) => ({ id: `c${n}`, identifier: `STA-${n}`, status, description: '', updatedAt: ago(0.5), ...more }), says = (body, d = 0.5) => ({ body, createdAt: ago(d) });
  const go = (notes, cards, comments = {}, more = {}) => yesesAdrift({ notes, cards: [c(50, 'done'), ...cards], comments: async x => comments[x.identifier] ?? [], agents: [{ id: 'm', name: 'Moss' }, { id: 'f', name: 'Fern' }], now, ...more });
  const why = async (...x) => (await go(...x)).found.map(f => `${f.by} ${f.card} ${f.why}`);
  const N = '2026-12-18-dig-pond', named = { 'STA-1': [says(`The yes: ${N}`)] };
  assert.deepEqual(await why([note(N, 'STA-1')], [c(1, 'todo')], named), []);
  assert.deepEqual(await why([note(N, 'STA-1')], [c(1, 'todo')], { 'STA-1': says(`The yes: ${N}`) }), [], 'one comment by itself reads the same');
  assert.deepEqual(await why([note(N, 'STA-1')], [c(1, 'todo')]), ["Fern STA-1 doesn't mention the yes, so whoever has it may not know"]);
  // The card may carry the yes in Warwick's own words instead. Too few words, or a pressed button's, tie it to nothing.
  for (const [words, body, ok] of [['Yes, paint all four', 'Warwick\'s yes: "Yes, paint all four", in Fern\'s chat', true], ['Yes, paint all four', 'Shall we paint all four?', false], ['Yes all', 'yes all of it', false], ['Yes (pressed, with nothing typed)', 'Yes (pressed, with nothing typed)', false]]) {
    const n = note(N, 'STA-1'); n.text += `\n## Warwick's words\n> ${words}\n\n## What it covers\nPaint\n`;
    assert.equal((await why([n], [c(1, 'todo')], { 'STA-1': [says(body)] })).length, ok ? 0 : 1, words);
  }
  assert.deepEqual(await why([note(N, 'STA-1')], [c(1, 'todo', { description: 'cut', descriptionTruncated: true })], {}, { whole: async x => ({ ...x, description: `long text ${N}` }) }), [], 'the whole text is read');
  assert.deepEqual(await why([note(N, 'STA-1')], [c(1, 'backlog')], named), ['Fern STA-1 is parked']);
  assert.deepEqual(await why([note(N, 'STA-1')], [c(1, 'backlog')], named, { waits: [{ card: 'STA-1', on: 'Moss', until: ago(-1) }] }), ['Fern STA-1 is parked, waiting on Moss']);
  assert.deepEqual(await why([note(N, 'STA-1')], [c(1, 'cancelled')]), ['Fern STA-1 was cancelled']);
  assert.deepEqual(await why([note(N, 'STA-9')], []), ["Fern STA-9 isn't on the board"]);
  assert.deepEqual(await why([note(N, 'MAB-9')], []), [], "another board's card can't be looked up here");
  const old = [c(1, 'in_progress', { updatedAt: ago(5) })], quiet = { 'STA-1': [says(N, 3)] };
  assert.deepEqual(await why([note(N, 'STA-1')], old, quiet), ['Fern STA-1 has had nothing on it for 3 days']);
  assert.deepEqual(await why([note(N, 'STA-1')], old, quiet, { waits: [{ card: 'STA-1', on: 'Moss', until: ago(-1) }] }), [], 'it says what it waits for');
  // Carried out, a no, replaced since, or with nothing to do: there is no job to lose.
  const over = { 'STA-50': [says(`Carried out: ${N} | dug`), says('Carried out: e | dug')] };
  assert.deepEqual(await go([note(N, 'STA-50'), note('a', null, { answer: 'no' }), note('b', null, { lasts: 'standing' }), note('c', 'none, it was a look'), note('d', null), note('e', 'STA-50', { replaces: 'd' })], [], over), { found: [], unlinked: [] });
  assert.deepEqual((await go([note(N, null)], [])).unlinked, [N]);
  // One answered in the app belongs to whoever asked there, and its card names it by the question's id, or by holding the question itself.
  const app = [note(N, 'STA-1, STA-2', { chat: 'the Staple App', proof: `answered in the Staple App: approval ${AP}` })], approvals = [{ id: AP, requestedByAgentId: 'm' }];
  assert.deepEqual(await why(app, [c(1, 'todo'), c(2, 'todo')], { 'STA-1': [says('approval 0a1b2c3d')] }, { approvals }), ["Moss STA-2 doesn't mention the yes, so whoever has it may not know"]);
  assert.deepEqual(await why(app, [c(1, 'todo'), c(2, 'todo')], { 'STA-1': [says('approval 0a1b2c3d')] }, { approvals, cardsOf: async () => [{ id: 'c2' }] }), []);
});
test('GH-614: a yes whose card closed without saying it was carried out is listed, and so is a standing yes that asks for something', async () => {
  const now = Date.parse('2026-12-20T12:00:00Z'), N = '2026-12-18-dig-pond', POINTS = '## Done when\n1. The pond is dug.\n2. It holds water.', CLOSED = '2026-12-20T10:00:00.000Z';
  const note = (card, lasts = 'once', asked = 'Shall Moss dig the pond?', more = '') => ({ id: N, text: `---\ndate: 2026-12-18T09:00:00Z\nchat: Fern\nanswer: yes\nlasts: ${lasts}\n${card === null ? '' : `card: ${card}\n`}replaces:\nproof: c1 m1\n---\n\n## What was asked\n${asked}\n${more}` });
  const go = (n, status, bodies = [], description = POINTS) => yesesAdrift({ notes: [n], cards: [{ id: 'c1', identifier: 'STA-1', status, description, updatedAt: '2026-12-20T11:00:00Z', completedAt: status === 'done' ? CLOSED : null }], agents: [{ id: 'f', name: 'Fern' }], now, comments: async () => bodies.map(body => ({ body, createdAt: '2026-12-20T09:00:00Z' })) });
  const WHY = ['Fern STA-1 closed without saying the yes was carried out'], why = async (...x) => (await go(...x)).found.map(f => `${f.by} ${f.card} ${f.why}`);
  const one = 'Proof 1: opened https://example.com/pond and saw the pond dug', two = 'Proof 2: opened https://example.com/water and saw it full';
  for (const lasts of ['once', 'standing']) {
    const n = note('STA-1', lasts);
    assert.deepEqual(await why(n, 'done', ['All done, nothing left.']), WHY, lasts);
    assert.deepEqual(await why(n, 'done', [one, two]), WHY, 'proved, but it never names the yes');
    assert.deepEqual(await why(n, 'done', [`The yes: ${N}`, one]), WHY, 'it names the yes, with a point not proved');
    assert.deepEqual(await why(n, 'done', [`The yes: ${N}`], ''), WHY, 'it names the yes, and has no points to prove');
    assert.deepEqual(await why(n, 'done', [`The yes: ${N}`, one, two]), []);
    assert.deepEqual(await why(n, 'done', [`Carried out: ${N} | dug on 19 December`]), []);
    assert.deepEqual(await why(n, 'backlog', [`The yes: ${N}`]), ['Fern STA-1 is parked'], lasts);
    assert.deepEqual(await why(n, 'todo', [`The yes: ${N}`]), []);
  }
  assert.equal((await go(note('STA-1'), 'done')).found[0].closed, CLOSED, 'so an older one can be listed and not told');
  // A standing yes with no card: one that asks for something is listed under who asked, one that only gives leave or settles a choice isn't.
  for (const q of ['Shall Moss dig the pond each spring?', 'Put a pond in the garden?', '(Unprompted.) Keep the pond full?']) assert.deepEqual((await go(note(null, 'standing', q), 'todo')).loose, [{ note: N, by: 'Fern' }], q);
  for (const q of ['May agents use the pond?', '(Unprompted.) Who may use the pond?']) assert.deepEqual(await go(note(null, 'standing', q), 'todo'), { found: [], unlinked: [] }, q);
  assert.deepEqual(await go(note('none, it only gives leave', 'standing'), 'todo'), { found: [], unlinked: [] });
  const text = report({ chats: [], unread: [], board: null, boardError: 'off', now, hours: 24, yeses: { found: [], unlinked: [], loose: [{ note: 'b', by: 'Moss' }, { note: 'a', by: 'Fern' }, { note: 'c', by: 'Moss' }] }, unproven: { at: CLOSED, cards: [{ card: 'STA-7', by: 'Moss' }, { card: 'STA-8', by: 'Fern' }] } }).text;
  assert.match(text, /3 standing yeses ask for something and name no card.*Fern: a; Moss: b, c\)/); assert.match(text, /no proof for a finish point\n2, closed since proof lines were first asked for on 25 December, but before anybody was told \(looked at 2026-12-20 10:00Z\): Fern: STA-8; Moss: STA-7/);
  assert.match(report({ chats: [], unread: [], board: null, boardError: 'off', now, hours: 24 }).text, /no proof for a finish point\nNOT known/);
  assert.deepEqual(toTell([{ card: 'a' }, { card: 'b', closed: '2026-12-20T09:59:00Z' }, { card: 'c', closed: CLOSED }], CLOSED).map(y => y.card), ['a', 'c'], 'one closed before the check began telling is only listed');
  assert.deepEqual(toTell([{ card: 'a' }, { card: 'c', closed: CLOSED }], undefined).map(y => y.card), ['a'], 'nor one when that time is not known');
});
test('GH-614: the morning notice rings nobody about a yes whose card closed before this began, and the list still shows it', async (t) => {
  const { root, out, key, decisions, rules } = world(t), sync = join(out, 'sync.json'), began = ago(2 * DAY), posts = [], shut = (n, d, x = {}) => ({ id: `d${n}`, identifier: `STA-${n}`, title: 'Pond', status: 'done', description: '', updatedAt: ago(HOUR), completedAt: ago(d * DAY), ...x });
  const all = [shut(81, 3), shut(82, 1), shut(83, 3, { status: 'cancelled', completedAt: null, cancelledAt: ago(3 * DAY) })];
  for (const [n, lasts] of [[81, 'once'], [82, 'once'], [83, 'standing'], [81, 'standing']]) writeFileSync(join(decisions, `2026-12-01-pond-${n}-${lasts}.md`), `---\ndate: 2026-12-01T09:00:00Z\nchat: Fern\nanswer: yes\nlasts: ${lasts}\ncard: STA-${n}\nreplaces:\nproof: c1 m1\n---\n`);
  const go = async (off) => { posts.length = 0; writeFileSync(sync, JSON.stringify({ off })); await main(['--key', key, '--tell', 'Fern'], { root, out, decisions, rules, sync, now: NOW, env: {}, say: () => {}, post: s => posts.push(s), fetchImpl: async url => ({ ...await board(url), text: async () => JSON.stringify(/agents\/me/.test(url) ? { companyId: 'c' } : all) }) }); return readFileSync(join(out, readdirSync(out).find(f => f.endsWith('.md'))), 'utf8'); };
  const text = await go({ proofSince: began }); for (const s of ['STA-81 closed without', 'STA-82 closed without', 'STA-83 was cancelled']) assert.ok(text.includes(s), s);
  assert.equal(posts.length, 2); assert.match(posts[1], /STA-82 closed without/); assert.doesNotMatch(posts.join(), /STA-8[13]/);
  for (const off of [undefined, {}]) { assert.ok((await go(off)).includes('STA-82 closed without')); assert.equal(posts.length, 1, 'when that time is not known, nobody is rung'); assert.doesNotMatch(posts[0], /STA-8/); }
});
test('GH-569: a line on its card saying it was carried out takes that one yes off, whatever happened to the card', async () => {
  const now = Date.parse('2026-12-20T12:00:00Z'), AP = '0a1b2c3d-1111-4222-8333-444455556666', N = '2026-12-18-dig-pond', M = '2026-12-18-dig-pond-again';
  const note = (id, card, proof = 'c1 m1') => ({ id, text: `---\ndate: 2026-12-18T09:00:00Z\nchat: Fern\nanswer: yes\nlasts: once\ncard: ${card}\nreplaces:\nproof: ${proof}\n---\n` });
  const go = async (notes, status, body, more = {}) => [...new Set((await yesesAdrift({ notes, cards: ['STA-1', 'STA-2'].map(x => ({ id: x, identifier: x, status, description: '', updatedAt: new Date(now - 5 * 86_400_000).toISOString() })), agents: [{ id: 'f', name: 'Fern' }], now,
    comments: async c => (c.id === 'STA-1' ? [{ createdAt: new Date(now - 4 * 86_400_000).toISOString(), body, ...more }] : []), ...more })).found.map(f => `${f.note} ${f.card}`))];
  const done = `Carried out: ${N} | dug on 19 December`, app = note(N, 'STA-1', `answered in the Staple App: approval ${AP}`);
  for (const status of ['todo', 'in_progress', 'in_review', 'backlog', 'blocked', 'cancelled']) {
    assert.deepEqual(await go([note(N, 'STA-1')], status, done), [], status);
    if (status !== 'blocked') assert.ok((await go([note(N, 'STA-1')], status, `The yes: ${N}`)).length, `${status}: still named without the line`);
  }
  for (const line of [`- **Carried out:** \`${N}\` | dug`, `Pond.\r\n\r\ncarried out: ${N}.md | dug\r\nMore.`]) assert.deepEqual(await go([note(N, 'STA-1')], 'backlog', line), [], line);
  for (const id of ['0a1b2c3d', '0A1B2C3D-1111', `approval ${AP}`]) assert.deepEqual(await go([app], 'backlog', `Carried out: ${id} | dug`), [], id);
  // It counts only for the yes it names, on that yes's own card, and only when it says what was done.
  for (const line of ['Carried out: | dug', 'Carried out: dug on 19 December', 'Carried out: 2026-12-18-dig | dug', 'Carried out: 0a1b2c3 | dug', 'Carried out: 0a1b2c3e | dug', `Carried out: ${M} | dug`, `> ${done}`, `- > ${done}`, `Not carried out: ${N} | rain`, `It says "${done}"`,
    `Carried out: ${N}`, `Carried out: ${N} |`, `Carried out: ${N} | .`, `Carried out: ${N} | <what was done, and when>`, `\`\`\`\n${done}\n\`\`\``, `~~~\n${done}`, HOW_CARRIED])
    assert.deepEqual(await go([app], 'backlog', line), [`${N} STA-1`], line);
  assert.deepEqual(await go([note(N, 'STA-1')], 'backlog', 'Carried out: 0a1b2c3d | dug'), [`${N} STA-1`], 'a yes given in a chat has no approval number');
  assert.deepEqual(await go([note(N, 'STA-1'), note(M, 'STA-1')], 'backlog', done), [`${M} STA-1`], 'the other yes on that card stays');
  assert.deepEqual(await go([note(N, 'STA-2')], 'backlog', done), [`${N} STA-2`], 'on another card it clears nothing');
  assert.deepEqual(await go([note(N, 'STA-1, STA-2')], 'backlog', done), [`${N} STA-2`], 'a yes with two cards is cleared card by card');
  assert.deepEqual(await go([note(N, 'STA-1')], 'backlog', done, { deletedAt: '2026-12-19' }), [`${N} STA-1`], 'a deleted comment says nothing');
  assert.deepEqual(await go([note(N, 'STA-1')], 'cancelled', '', { whole: async c => ({ ...c, description: done }) }), [], 'the card\'s own text counts, whole');
  assert.equal(carriedOut(null, { note: N }), false);
});
test('GH-569: the list says once how to take a yes off it, and --tell needs no sign-in set beside it', () => {
  const at = found => report({ chats: [], unread: [], board: { still: [], blocked: [], theirs: [] }, now: 0, hours: 24, yeses: { found, unlinked: [] } }).text.split(HOW_CARRIED).length - 1, y = { note: '2026-12-18-dig-pond', at: 0, by: 'Fern', card: 'STA-1', why: 'is parked' };
  assert.equal(at([y, { ...y, card: 'STA-2' }]), 1); assert.equal(at([]), 0);
  assert.match(speakAs('Fern', { A: '1' }).STAPLE_GH, /85-gh-as\.mjs Fern gh$/); assert.match(speakAs('Fern').STAPLE_BUZZ_IDENTITY, /\/Fern\//);
  assert.equal(speakAs('Fern', { STAPLE_GH: 'node own.mjs' }).STAPLE_GH, 'node own.mjs');
});
test('the list shows yeses that could be lost and cards whose work has all merged, and says plainly when either is not known', () => {
  const at = more => report({ chats: [], unread: [], board: { still: [], blocked: [], theirs: [] }, now: Date.parse('2026-12-20T12:00:00Z'), hours: 24, ...more }).text;
  const text = at({ yeses: { found: [{ note: '2026-12-18-dig-pond', at: 0, by: 'Fern', card: 'STA-1', why: 'is parked' }], unlinked: ['x'] }, merged: [{ card: 'STA-3', status: 'in_progress', holder: 'Moss', merged: '2026-12-19T09:00:00Z' }] });
  assert.match(text, /- Fern: STA-1 is parked\. The yes: 2026-12-18-dig-pond\n\(1 more don't say which card does the job: x\)/); assert.match(text, /- STA-3 \(in progress, Moss\), merged 2026-12-19 09:00Z/);
  assert.match(at({ yesesError: 'it broke' }), /could be lost\nNOT checked: it broke[\s\S]*nothing said since\nNOT known/);
});
test('a wait set more than a day ahead is listed, a shorter one is not, and no list from the board check is said plainly', (t) => {
  const at = (waits) => /more than a day ahead\n([^#]*)\n\n##/.exec(report({ chats: [], unread: [], board: null, waits, now: NOW, hours: 24 }).text)[1], w = (card, set, until) => ({ card, on: 'Fern', set, until });
  assert.equal(at([w('STA-2', '2026-12-20T10:00:00Z', '2026-12-25T10:00:00Z'), w('STA-1', '2026-12-20T10:00:00Z', '2026-12-21T11:00:00Z'), w('STA-3', '2026-12-20T10:00:01Z', '2026-12-21T10:01:00Z')]), '- STA-1 waits on Fern, looked at again 2026-12-21 11:00Z, set 2026-12-20 10:00Z\n- STA-2 waits on Fern, looked at again 2026-12-25 10:00Z, set 2026-12-20 10:00Z');
  assert.equal(at([]), 'None.'); assert.match(at(null), /NOT known/);
});

function world(t) {
  const dir = mkdtempSync(join(tmpdir(), 'forgotten-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'chats'), out = join(dir, 'out'), key = join(dir, 'key');
  for (const [folder, rows] of Object.entries({
    'C--Fern': [{ type: 'custom-title', customTitle: 'Fern the gardener' }, says(ASK), reply('Done.'), says('yes'), reply('Good.'), says('move the bins to the back', { timestamp: ago(2 * DAY) })],
    'C--Agents-Alfie': [says('the customer called Zebra wants a refund'), reply('Yes.')],
    'C--Travers': [{ type: 'custom-title', customTitle: 'Secret topic' }, says('write up the hazard called Zebra now'), reply('Yes.')],
    'C--Moss': [{ type: 'custom-title', customTitle: 'CAP questions' }, says('the thing called Zebra needs checking'), reply('STA-3')],
  })) { mkdirSync(join(root, folder), { recursive: true }); writeFileSync(join(root, folder, 's.jsonl'), lines(...rows).join('\n')); }
  writeFileSync(key, 'made-up-key');
  mkdirSync(out);
  writeFileSync(join(out, 'settings.json'), '{"url":"http://board.test","names":{"C--Moss":"Moss"}}');
  const decisions = join(dir, 'decisions'); mkdirSync(decisions); writeFileSync(join(decisions, '2026-01-01-bins.md'), '> move the bins to the back');
  return { root, out, key, decisions, rules: join(dir, 'none'), sync: join(dir, 'none') };
}
test("GH-599: skills nobody uses are listed by owner with what is known, and what couldn't be read is said", () => {
  const page = (more) => report({ chats: [], unread: [], board: null, now: NOW, hours: 24, ...more }).text, at = Date.parse('2026-11-02T10:00:00Z'), s = (o) => ({ owner: 'Moss', name: 'oiling', added: at, used: null, opened: null, unsure: null, ...o });
  const text = page({ skills: { idle: [s(), s({ name: 'raking', used: at + DAY }), s({ name: 'digging', opened: at + DAY }), s({ name: 'sowing', unsure: "Codex chats couldn't all be read" })], unread: [{ kind: 'Codex', bad: 1, why: 'EBUSY' }] } });
  for (const x of ['- Moss: oiling, never used (added 2026-11-02)', '- Moss: raking, last used 2026-11-03 (added 2026-11-02)', '- Moss: digging, never used (added 2026-11-02; its file was opened in a Claude chat 2026-11-03,', "- Moss: sowing, can't tell: no use seen, but Codex chats couldn't all be read", 'NOT all read: Codex chats (1: EBUSY).', 'Chats on the Beast,']) assert.ok(text.includes(x), x);
  assert.match(page({ skills: { idle: [], unread: [] } }), /## Skills nobody uses[^\n]*\nNone\./); assert.match(page({ skillsError: 'off' }), /## Skills nobody uses\nNOT checked: off/);
});

const cards = [
  { id: 'p', identifier: 'STA-1', title: 'Shed', status: 'blocked', updatedAt: ago(HOUR), unblockDescriptor: { owner: { agentId: 'x' }, action: 'More nails' } },
  { id: 'q', identifier: 'STA-2', title: 'Gate', status: 'blocked', updatedAt: ago(HOUR), unblockDescriptor: { owner: { userId: 'w' }, action: 'Pick a colour' } },
  { id: 's', identifier: 'STA-4', title: 'Fence', status: 'blocked', updatedAt: ago(HOUR), unblockDescriptor: { owner: { agentId: 'x' }, action: 'Waiting on Warwick: high or low' } },
  { id: 'u', identifier: 'STA-5', title: 'Path', status: 'blocked', updatedAt: ago(HOUR), unblockDescriptor: null },
  { id: 'r', identifier: 'STA-7', title: 'Zebra house', visibility: 'private', status: 'in_progress', updatedAt: ago(5 * DAY) },
];
const board = async (url) => ({ ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify(/agents\/me/.test(url) ? { companyId: 'c' } : cards), json: async () => [] });

test('the list goes to the one folder, the screen shows counts, and private words stay out of both', async (t) => {
  const { root, out, key, decisions, rules, sync } = world(t), said = [];
  assert.equal(await main(['--key', key], { root, out, decisions, rules, sync, now: NOW, env: {}, fetchImpl: board, say: (s) => said.push(s) }), 0);
  const [file] = readdirSync(out).filter(f => f.endsWith('.md')), text = readFileSync(join(out, file), 'utf8');
  assert.match(text, /Fern the gardener: please paint the shed door green/);
  assert.match(text, /Alfie: \(private chat, words left out\)/);
  assert.match(text, /Travers: \(private chat, words left out\)/);
  assert.match(text, /Warwick typed in the last 24 hours: 5\. A card was named after 1, 1 were only a few words, and 3 are listed/);
  assert.ok(text.indexOf('NOT here: the Hermes agents, GPT') < text.indexOf('## '), 'what it cannot see is said before the list');
  assert.match(text, /STA-1 Shed \| since [^|]+ \| waits on an agent: More nails\n- STA-2 Gate \| since [^|]+ \| waits on WARWICK: Pick a colour\n- STA-4 Fence \| since [^|]+ \| waits on WARWICK: high or low\n- STA-5 Path \| since [^|]+ \| who it waits on is not filled in: read the card/);
  assert.match(text, /STA-7 \(private\) \(last moved/);
  assert.match(text, /- Moss: \d\d:\d\dZ STA-3/);
  assert.doesNotMatch(text, /Zebra|Secret|CAP questions|move the bins/);
  assert.doesNotMatch(said.join('\n'), /shed|Zebra|Gate/i);
  assert.match(said[0], /^3 of 5 messages/);
});

test('a board that cannot be read is said plainly, and the messages are still listed', async (t) => {
  const { root, out, key, decisions, rules, sync } = world(t), said = [];
  assert.equal(await main(['--key', key], { root, out, decisions, rules, sync, now: NOW, env: {}, fetchImpl: async () => { throw new Error('off'); }, say: (s) => said.push(s) }), 1);
  assert.match(said[0], /THE BOARD WAS NOT READ/);
  const text = readFileSync(join(out, readdirSync(out).find(f => f.endsWith('.md'))), 'utf8');
  assert.match(text, /NOT in this list: off/);
  assert.match(text, /paint the shed door/);
});

test('nobody can send the list somewhere else, and a chat that fails is named', async () => {
  await assert.rejects(main(['--key', 'k', '--out', 'x']), /don't know --out/);
  await assert.rejects(main(['--key', 'k', '--hours', 'soon']), /usage/);
  assert.match(report({ chats: [], unread: [{ name: 'Fern', why: 'EBUSY' }], board: null, boardError: 'off', now: NOW, hours: 24 }).text, /could not be read\n- Fern: EBUSY/);
});

test("the list shows unrecorded words, hides a private card's, and says so in Buzz with counts only when asked to", async (t) => {
  const { root, out, key, decisions, rules, sync } = world(t), posts = [], counts = () => posts.findLast(p => p.startsWith('@Marley the daily list')), words = 'Warwick: "plant the roses by the wall"';
  const fetchImpl = async (url) => (/comments$/.test(url) ? { ok: true, status: 200, json: async () => (/\/(p|r)\//.test(url) ? [{ authorAgentId: 'x', createdAt: ago(HOUR), body: words }] : []) } : { ...await board(url), text: async () => JSON.stringify(/agents\/me/.test(url) ? { companyId: 'c' } : cards.map(c => ({ ...c, updatedAt: ago(HOUR) }))) });
  const go = (args, extra = {}) => main(['--key', key, ...args], { root, out, decisions, rules, sync, now: NOW, env: {}, fetchImpl, say: () => {}, post: (s) => posts.push(s), ...extra }), text = () => readFileSync(join(out, readdirSync(out).find(f => f.endsWith('.md'))), 'utf8');
  assert.equal(await go([]), 0); assert.deepEqual(posts, []); assert.match(text(), /## Unverified card quotes attributed to Warwick and not in the decisions list\n- STA-1: "plant the roses by the wall"\n- STA-7: \(private, words left out\)/);
  assert.equal(await go(['--tell', 'Fern']), 0); assert.equal(posts.length, 1); assert.match(posts[0], /0 answered questions in no decision note\./); assert.match(posts[0], /^@Marley the daily list .* ready\. 3 of 5 messages .* 2 unverified card quotes attributed to Warwick/); assert.doesNotMatch(posts[0], /roses|shed|Zebra/);
  // A page that couldn't be read, or a check that failed, is never a clean run.
  const seen = { needs: [{ where: 'a.md', line: 1, owner: 'Fern', says: 'secret words' }], dead: [], unread: [] };
  assert.equal(await go(['--tell', 'Fern'], { look: () => seen }), 0); assert.match(counts(), /1 lines say something needs Warwick with no source, 0 point/); assert.doesNotMatch(counts(), /secret words/);
  assert.equal(await go(['--tell', 'Fern'], { look: () => ({ ...seen, unread: [{ where: 'b', why: 'off' }] }) }), 1); assert.equal(await go(['--tell', 'Fern'], { look: () => { throw new Error('off'); } }), 1); assert.match(counts(), /RULES AND NOTES WERE NOT CHECKED/);
  // The same for skills.
  assert.equal(await go(['--tell', 'Fern'], { idle: () => ({ idle: [{ owner: 'Moss', name: 'oiling', added: NOW, used: null }], unread: [] }) }), 0); assert.match(counts(), /1 skills nobody seems to use\./); assert.doesNotMatch(counts(), /oiling/);
  assert.equal(await go(['--tell', 'Fern'], { idle: () => ({ idle: [], unread: [{ kind: 'Codex', bad: 1, why: 'off' }] }) }), 1); assert.match(counts(), /Codex CHATS NOT ALL READ/); assert.equal(await go(['--tell', 'Fern'], { idle: () => { throw new Error('off'); } }), 1); assert.match(counts(), /SKILLS WERE NOT CHECKED/);
  posts.splice(1);
  assert.equal(await go(['--tell', 'Fern'], { decisions: join(out, 'nowhere') }), 1); assert.match(posts[1], /THE DECISIONS LIST WAS NOT CHECKED/); assert.match(text(), /NOT checked: /);
  await assert.rejects(go(['--tell', '../Fern']), /usage/); await assert.rejects(go(['--tell', 'Fern'], { post: () => { throw new Error('Buzz: down'); } }), /Buzz: down/);
  const last = join(out, 'sync.json'); writeFileSync(last, JSON.stringify({ waits: [{ card: 'STA-9', on: 'Moss', set: ago(DAY), until: ago(-DAY) }] })); await go([], { sync: last }); assert.match(text(), /- STA-9 waits on Moss, looked at again/);
  mkdirSync(join(out, 'empty')); assert.throws(() => readDecisions(join(out, 'empty')), /is empty/);
});

test('the daily list shows what the board check found by who it is for, how old its pass is, and says plainly when it failed or has no list', async (t) => {
  const { root, out, key, decisions } = world(t), sync = join(out, 'sync.json'), said = [], f = (tell, says, since) => ({ tell, says, since, told: false });
  const go = async (status) => { if (status) writeFileSync(sync, JSON.stringify(status)); const code = await main(['--key', key], { root, out, decisions, sync, now: NOW, env: {}, fetchImpl: board, say: (s) => said.push(s) }); return [code, readFileSync(join(out, readdirSync(out).find(x => x.endsWith('.md'))), 'utf8'), said.at(-1)]; };
  const findings = { a: f('Moss', 'STA-4 is quiet', '2026-12-20T09:00:00Z'), b: f('Fern', 'STA-5 has no owner', '2026-12-20T10:00:00Z'), c: f('Fern', 'STA-1 waits on nobody', '2026-12-19T10:00:00Z') }, at = '2026-12-20T11:00:00Z';
  let [code, text, counts] = await go({ at, findings }); assert.equal(code, 0); assert.match(counts, /3 things the board check found\./); assert.doesNotMatch(counts, /undefined|STA-/);
  assert.match(text, /## What the board check found, by who it is for\n- Fern: STA-1 waits on nobody \(since 2026-12-19 10:00Z\)\n- Fern: STA-5 has no owner \(since 2026-12-20 10:00Z\)\n- Moss: STA-4 is quiet \(since 2026-12-20 09:00Z\)\n\(From its pass at 2026-12-20 11:00Z\.\)/);
  [, text, counts] = await go({ at, error: 'HTTP 502', findings }); assert.match(text, /ITS LAST PASS FAILED, so this may be old: HTTP 502/); assert.match(counts, /WHAT THE BOARD CHECK FOUND IS NOT KNOWN/);
  for (const old of [{ at }, { at, findings: { a: { since: at, late: false } } }]) { [, text] = await go(old); assert.match(text, /## What the board check found\nNOT known/, 'kept by an older version, which wrote no words'); }
});
test('the list says in one line how many closed tools were never seen in use and which, and says so when that is not known', () => {
  const at = unseen => /never seen in use\n([^#]*)\n\n##/.exec(report({ chats: [], unread: [], board: null, unseen, now: NOW, hours: 24 }).text)[1];
  assert.equal(at({ at: '2026-12-20T06:00:00Z', cards: ['STA-4', 'STA-2'] }), '2, with nothing on the card that says where it was seen in use (looked at 2026-12-20 06:00Z): STA-4, STA-2'); assert.equal(at({ at: '2026-12-20T06:00:00Z', cards: [] }), 'None.'); assert.match(at(null), /^NOT known/);
});
test("words given as Warwick's own are told from a quote that only stands near the name", () => {
  const Q = 'paint the shed door green', R = 'and leave the gate open', at = text => quotedIn(text).map(q => q.said);
  for (const yes of [`Warwick, Fern's chat, 29 Dec 2026, 12:23Z: "${Q}"`, `**Asked for by Warwick, 11 Dec 2026:** "${Q}"`, `Warwick's words, Fern's chat: "${Q}"`, `Warwick asked for it ("${Q}")`, `Warwick through GPT, 30 Dec: "${Q}"`, `**Warwick said:**\n\n> ${Q}`, `Warwick told me in my chat: "${Q}"`]) assert.deepEqual(at(yes), [true], yes);
  for (const no of [`I asked Warwick at 10:54: "${Q}"`, `Warwick's chat box now reads "${Q}"`, `Warwick can leave the page | \`ask.js\`: "${Q}"`, `a rebuild keeping Warwick's decisions: "${Q}"`, `if Warwick wants, so "${Q}"`]) assert.deepEqual(at(no), [false], no);
  assert.deepEqual(at(`the line \`Warwick, Fern's chat: "${Q}"\` is an example`), [false]); assert.deepEqual(at(`Warwick told Fern in "the long pond chat", 29 Dec 2026: "${Q}"`), [false, true], 'after the name of a chat');
  assert.deepEqual(at(`Warwick, Fern's chat: "yes" to the pond, then "${Q}"`), [true], 'after a short answer'); assert.deepEqual(at(`To replace what quotes Warwick, on the page itself\n\n> ${Q}`), []);
  assert.deepEqual(at(`Warwick, Fern's chat: "${Q}" and "${R}"`), [true, true]); assert.deepEqual(at(`Warwick, Fern's chat: "${Q}". The page now says "${R}"`), [true, false]);
});
test('an order on several cards is one line, and a question or a passing quote is counted with its card, never dropped', async () => {
  const w = words => ({ createdAt: ago(HOUR), body: words }), said = { a: [w('Warwick, 09:00Z: "paint the shed door green"'), w('Warwick, 09:01Z: "where are you up to with the pond?"')], b: [w('Warwick, 09:00Z: "Paint the shed door GREEN!"'), w('Warwick, 09:02Z: "can you look at the pond today?"')], c: [w('It sits by Warwick\'s gate "push it hard to open"')], d: [w('Warwick, 09:03Z: "a very private order here"')] };
  const card = (id, o) => ({ id, identifier: `STA-${id}`, title: id, createdAt: ago(9 * DAY), updatedAt: ago(HOUR), description: '', ...o });
  const orders = await unrecorded([card('a'), card('b'), card('c'), card('d', { visibility: 'private' })], { since: NOW - DAY, comments: async c => said[c.id], decisions: [] });
  assert.match(report({ chats: [], unread: [], board: null, orders, now: NOW, hours: 24 }).text, /not in the decisions list\n- STA-a, STA-b: "paint the shed door green"\n- STA-b: "can you look at the pond today\?"\n- STA-d: \(private, words left out\)\n\(2 more are questions, or quoted in passing: STA-a, STA-c\)\n/);
});
test('blocked cards are listed the longest first, each with since when, and a long reason is cut short', () => {
  const c = (n, h, action) => ({ identifier: `STA-${n}`, title: `Bed ${n}`, status: 'blocked', blockedTransitionAt: h === null ? null : new Date(Date.parse('2026-12-20T12:00:00Z') - h * HOUR).toISOString(), unblockDescriptor: { owner: { agentId: 'x' }, action } });
  const text = report({ chats: [], unread: [], now: NOW, hours: 24, board: { still: [], theirs: [], blocked: [c(1, 1, 'Waiting on Fern: a hose'), c(2, 50, 'Waiting on Warwick: which day?'), c(3, null, `Waiting on Moss: ${'word '.repeat(60)}`)] } }).text;
  assert.match(text, /## Blocked, the longest first\n- STA-3 Bed 3 \| since a time the board does not say \| waits on an agent: Waiting on Moss: (?:word )+w?o?r?d?…\n- STA-2 Bed 2 \| since 2026-12-18 10:00Z \| waits on WARWICK: which day\?\n- STA-1 Bed 1 \| since 2026-12-20 11:00Z \| waits on an agent: Waiting on Fern: a hose/);
});

test('GH-620: each agent is given the names of their own lines and what to do about each, and nothing private', () => {
  const at = NOW, agents = [{ id: 'f', name: 'Fern' }, { id: 'm', name: 'Moss' }], ask = (words, more = {}) => ({ at, words, card: null, cards: new Set(), wants: 1, ...more }), c = (n, who, more = {}) => ({ identifier: `STA-${n}`, title: 'Secret shed', assigneeAgentId: who, ...more });
  const all = {
    agents, chats: [{ name: 'Fern', asks: [ask('paint the secret shed door green'), ask('ok'), ask('two secret jobs here please', { card: 'STA-1', cards: new Set(['STA-1']), wants: 2 })] }, { name: 'Moss', hidden: true, asks: [ask('a secret thing in a private chat')] }, { name: 'Somebody else', asks: [ask('words in a chat that is no agent')] }],
    orders: { lost: [{ card: c(2, 'm', { visibility: 'private' }), words: 'a secret order', order: true }, { card: c(3, 'm'), words: 'in passing', order: false }, { card: c(4, null), words: 'nobody has it', order: true }] },
    answers: [{ id: '0a1b2c3d', at, by: 'Fern', cards: ['STA-5'], title: 'A secret question?' }, { id: '1a1b2c3d', at, by: null, cards: [], title: null }],
    yeses: [{ by: 'Moss', card: 'STA-6', why: 'is parked', at, note: '2026-12-01-secret-pond' }], loose: [{ by: 'Moss', note: '2026-12-02-secret-well' }],
    merged: [{ card: 'STA-7', holder: 'Fern' }, { card: 'STA-8', holder: 'Moss' }, { card: 'STA-9', holder: null }, { card: 'STA-11', holder: 'Fern' }], check: { found: [{ tell: 'Moss', key: 'proven STA-8', says: 'STA-8 (to do, Moss) has proof for every one of its points, but is still open' }, { tell: 'Warwick', says: 'x' }] },
    pages: { needs: [{ where: 'a.md', line: 3, owner: 'Fern', says: 'secret words' }, { where: 'b.md', line: 4, owner: 'Travers', says: 'secret words' }], dead: [{ where: 'c.md', line: 5, owner: 'Moss', path: 'secret/path', why: 'is gone' }] },
    skills: { idle: [{ owner: 'Moss', name: 'oiling' }, { owner: 'Moss', name: 'sowing', unsure: 'its chats are elsewhere' }] }, board: { still: [c(10, 'f')] },
  };
  const own = ownLines(all), when = '\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\dZ';
  assert.equal(own.length, 2); assert.doesNotMatch(own.join(), /secret|private|Travers|Warwick\n|Somebody|STA-[349]\b/i);
  assert.match(own[0], new RegExp(`^@Fern
- ${when}: your replies named no card for what Warwick wrote in your chat then\\. Find or make its card, unless it asked for nothing
- STA-1: what Warwick wrote at ${when} looks like more than one job\\. Check each has a card
- question 0a1b2c3d on STA-5: answered, but in no decision note\\. Record it: decisions\\.mjs add <file> --approval <that number>
- STA-7, STA-11: all the work has merged, and nothing was said since\\. Close it, or say what is left
- a\\.md:3: something said to need Warwick, with no source\\. To do: add the source or take it out
- STA-10: in progress, with nothing on it for 2 days\\. Carry on with it, or say what it waits for$`));
  assert.match(own[1], new RegExp(`^@Moss
- STA-2: words given as Warwick's that the decisions list doesn't have\\. Find where Warwick typed them and record them, or mark them unconfirmed
- STA-6 is parked \\(a yes recorded ${when}\\)\\. Check the source on the decision note and update the card
- the standing yes of 2026-12-02: names no card\\. Put the job's card on the note's card line
- STA-8 \\(to do, Moss\\) has proof for every one of its points, but is still open\\. Close it, or say what is left
- c\\.md:5: points to a file that is gone or retired\\. Point it at the right one, or take it out
- the skill oiling: nobody uses it\\. Put it to use, or retire it
- the skill sowing: can't tell whether anybody uses it\\. Say where it is used, or retire it$`), 'a card the board check already names is named once');
  assert.deepEqual(ownLines({ agents, check: { ...all.check, error: 'HTTP 502' } }), [], 'what a failed pass left may be old'); assert.deepEqual(ownLines({}), []);
});
test('GH-620: the morning notice carries those lines, and without --tell nothing is sent', async (t) => {
  const { root, out, key, decisions, rules } = world(t), sync = join(out, 'sync.json'), posts = [];
  writeFileSync(sync, JSON.stringify({ at: ago(HOUR), findings: { a: { tell: 'Moss', says: 'STA-4 is quiet. Say what it waits for', since: ago(HOUR) } } }));
  const go = args => main(['--key', key, ...args], { root, out, decisions, rules, sync, now: NOW, env: {}, fetchImpl: board, say: () => {}, post: s => posts.push(s), idle: () => ({ idle: [{ owner: 'Fern', name: 'oiling', added: NOW, used: null }], unread: [] }) });
  await go([]); assert.deepEqual(posts, []);
  await go(['--tell', 'Fern']); assert.equal(posts.length, 2); assert.match(posts[0], /^@Marley the daily list/); assert.doesNotMatch(posts[0], /oiling|STA-4/);
  assert.equal(posts[1], "What today's list has under your name, and what to do about each:\n\n@Fern\n- the skill oiling: nobody uses it. Put it to use, or retire it\n\n@Moss\n- STA-4 is quiet. Say what it waits for");
});
