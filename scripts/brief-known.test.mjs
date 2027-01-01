// GH-517: what a job's brief may ask Staple's Brain, and what it says when it can't. Every card, decision and report here is invented.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ALREADY_KNOWN_LINES, KNOWN_LIMITS, allOpenAbove, alreadyKnownAbout, askBrain, decisionsByWords, knownLines, mayAsk, questionFor, shortKnown } from './brief-known.mjs';

const me = { name: 'Fern', companyId: 'c1' }, card = (over = {}) => ({ identifier: 'STA-7', companyId: 'c1', visibility: 'open', projectId: 'p1', title: 'GH-7: Water the ferns', description: '', ...over });
const about = (over = {}) => ({ card: card(over), project: { name: 'Garden' }, me, words: async () => [] });
const text = (k, n) => knownLines(k, n).map(l => l.quote ?? l).join('\n');
const nothing = { now: [], found: [], history: [], unread: [], more: 'ask more' };

test("only Staple's own open cards are asked about; for any other nothing is asked and nothing is said", async () => {
  assert.equal(mayAsk(about()), true);
  const no = {
    'a private card': about({ visibility: 'private' }), 'a card under a private one': about({ privacyRootIssueId: 'x' }), 'a card beside a private parent': about({ privacyParentIssueId: 'x' }),
    'a card that does not say': about({ visibility: undefined }), "another company's card": about({ companyId: 'c2' }), "another company's reader": { ...about(), me: { ...me, companyId: 'c2' } },
    "another board's letters": about({ identifier: 'COM-7' }), 'no company at all': { card: card({ companyId: undefined }), me: { name: 'Fern' } },
    "CAP's project": { ...about(), project: { name: ' cap ' } }, "CAP's repo": { ...about(), linkedRepo: 'someone/cap' }, "CAP's title": about({ title: 'cap#6: x' }), 'CAP named on a card in no project': about({ projectId: null, description: 'for CAP' }), 'a project that could not be read': { ...about(), project: null, projectUnread: true },
  };
  for (const [what, a] of Object.entries(no)) {
    let asked = 0;
    assert.equal(await alreadyKnownAbout({ ...a, ask: async () => { asked++; return nothing; } }), null, what); assert.equal(asked, 0, what);
  }
  assert.equal(mayAsk(about({ title: 'A cap for the water butt' })), true, 'the word in a project of its own is only a word');
});

test('a card under other cards is asked about only when every one of them was read and may be asked about too', async () => {
  const up = (id, over = {}) => ({ ...card({ identifier: `STA-${id.slice(1)}`, project: { name: 'Garden' }, ...over }), id }), mine = card({ privacyParentIssueId: 'u1' });
  const go = async (...cards) => { const read = []; return [await allOpenAbove({ card: mine, me, repoOf: c => c.repo ?? null, read: async id => { read.push(id); const c = cards.find(x => x.id === id); if (!c) throw new Error('403'); return c; } }), read]; };
  assert.deepEqual(await go(up('u1')), [true, ['u1']]); assert.deepEqual(await go(up('u1', { privacyParentIssueId: 'u2' }), up('u2')), [true, ['u1', 'u2']]);
  assert.equal(await allOpenAbove({ card: card(), me, read: () => assert.fail('nothing to read') }), true);
  const no = { private: { visibility: 'private' }, 'under a private one': { privacyRootIssueId: 'x' }, "another company's": { companyId: 'c2' }, "CAP's": { project: { name: 'CAP' } }, "in CAP's repo": { repo: 'someone/cap' }, 'in a project that was not read': { project: undefined }, 'under itself': { privacyParentIssueId: 'u1' } };
  for (const [what, over] of Object.entries(no)) { assert.equal((await go(up('u1', over)))[0], false, what); assert.equal((await go(up('u1', { privacyParentIssueId: 'u2' }), up('u2', { ...over, ...(over.privacyParentIssueId ? { privacyParentIssueId: 'u2' } : {}) })))[0], false, `${what}, two up`); }
  assert.equal((await go())[0], false, 'refused by the board'); assert.equal((await go({ ...up('u1'), id: 'other' }))[0], false, 'a different card came back');
  assert.equal(mayAsk({ ...about({ privacyParentIssueId: 'u1' }), openAbove: true }), true); assert.equal(mayAsk({ ...about({ privacyParentIssueId: 'u1', visibility: 'private' }), openAbove: true }), false, 'open cards above never open a private one');
});

test("the question is the card's title and outcome, cut to a length, and asked in the reader's own name", async () => {
  assert.equal(questionFor('GH-7: Water  the ferns', 'They are\ngreen'), 'Water the ferns They are green'); assert.equal(questionFor('--as Moss', null), 'as Moss');
  assert.ok(questionFor('t', 'x'.repeat(5_000)).length <= KNOWN_LIMITS.outcome + 2);
  let got; await alreadyKnownAbout({ ...about(), outcome: 'They are green', env: {}, ask: async a => { got = a; return nothing; } });
  assert.deepEqual([got.question, got.who, got.ms], ['Water the ferns They are green', 'Fern', KNOWN_LIMITS.ask]);
});

test('the time left for asking shrinks with what the board took, and with too little left it is not asked', async () => {
  const ms = []; const run = spentMs => alreadyKnownAbout({ ...about(), env: {}, spentMs, ask: async a => { ms.push(a.ms); return nothing; } });
  await run(0); await run(4_000); const late = await run(6_000);
  assert.deepEqual(ms, [KNOWN_LIMITS.ask, 2_500]); assert.match(late.unread.join(), /took too long to leave time/);
});

test('decisions come first with dates and sources, a replaced one only as history, and nothing known is said', () => {
  const k = {
    now: [{ answer: 'yes', state: 'stands, but replaced in part', date: '2026-12-02', title: 'May Fern water?', says: 'Yes she can', covers: 'Watering', not: 'The pond', for: 'Fern', partly: ['at noon'], source: 'note-1' }],
    found: [{ kind: 'a report, not a decision', date: '2026-12-03', title: 'Ferns', says: 'They drink', newer: '2026-12-09', source: 'https://x.example/r' }],
    history: [{ state: 'replaced by note-1', date: '2026-12-01', title: 'May Moss water?', source: 'note-0' }], unread: ['the shelf'], more: 'ask more',
  }, all = text(k);
  let at = -1;
  for (const m of ['7. Already known', 'decisions that hold', '2026-12-02 YES (stands, but replaced in part): May Fern water?', 'Warwick said: "Yes she can"', 'Covers: Watering | Not: The pond', 'For: Fern', 'HISTORY, at noon', 'Source: note-1', 'Reports, lessons', '2026-12-03, a report, not a decision: Ferns', 'newer report on the same card, from 2026-12-09', 'Source: https://x.example/r', 'history, not an answer', '2026-12-01 (replaced by note-1): May Moss water? | Source: note-0', 'NOT READ', 'the shelf', 'Ask more: ask more']) { const i = all.indexOf(m, at + 1); assert.ok(i > at, `${m} in\n${all}`); at = i; }
  assert.match(text(nothing), /Nothing close to this job was found\. Open cards aren't searched\./); assert.match(text({ ...nothing, unread: ['x'] }), /Nothing found in what could be read/); assert.doesNotMatch(text({ ...nothing, unread: ['x'] }), /Nothing close|aren't searched/);
  const one = text(k, 1); assert.match(one, /May Fern water/); assert.doesNotMatch(one, /Ferns|May Moss/); assert.match(one, /2 more not shown/); assert.match(one, /the shelf/); assert.match(one, /Ask more/);
  assert.equal(text(k, ALREADY_KNOWN_LINES.all), all);
});

test('the asking tool is run with the reader\'s name and time, and gets none of our other keys', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'known-')); t.after(() => rmSync(dir, { recursive: true, force: true })); mkdirSync(join(dir, 'src/bin'), { recursive: true });
  const env = { ...process.env, STAPLE_BRAIN_DIR: dir, STAPLE_BOARD_KEY: 'k1', PAPERCLIP_API_KEY: 'k2', STAPLE_GH_TOKEN: 'k3' }, tool = body => writeFileSync(join(dir, 'src/bin/ask-staple.mjs'), body);
  const ask = (over = {}) => askBrain({ question: 'water "the" ferns; & $HOME', who: 'Fern', ms: 2_000, env, ...over });
  await assert.rejects(ask(), /no copy of the Brain's asking tool/);
  tool('console.log(JSON.stringify({ args: process.argv.slice(2), keys: [process.env.STAPLE_BOARD_KEY, process.env.PAPERCLIP_API_KEY, process.env.STAPLE_GH_TOKEN].filter(Boolean) }))');
  assert.deepEqual(await ask(), { args: ['--as', 'Fern', '--known', '--within', '2', 'water "the" ferns; & $HOME'], keys: [] });
  tool('console.log("not json")'); await assert.rejects(ask(), /couldn't be read/);
  tool('console.error("broken at /home/somebody"); process.exit(1)'); await assert.rejects(ask(), e => /gave an error/.test(e.message) && !/somebody/.test(e.message));
  tool('setInterval(() => {}, 1000)'); const s = Date.now(); await assert.rejects(ask({ ms: 100 }), /didn't answer in time/); assert.ok(Date.now() - s < 3_000);
});

test('whatever goes wrong, the brief gets a line that says so', async () => {
  const run = (ask, over = {}) => alreadyKnownAbout({ ...about(), env: {}, ask, ...over });
  assert.match((await run(async () => { throw new Error('it is off'); })).unread.join(), /it is off/); assert.match((await run(async () => { throw null; })).unread.join(), /couldn't be asked/);
  for (const bad of [null, 7, {}, { now: 'x', found: [], history: [], unread: [] }, { now: [], found: [], history: [] }]) assert.match((await run(async () => bad)).unread.join(), /couldn't be read/, JSON.stringify(bad));
  assert.match((await run(async () => nothing, { me: { ...me, name: 'Two Words' } })).unread.join(), /name/);
});

const pond = { answer: 'no', state: 'stands', date: '2026-12-04', title: 'May Moss fill the pond?', says: 'No, never', covers: 'The pond', not: '', for: 'everyone', partly: [], source: '2026-12-04-pond' };
const LATE = "Warwick's decisions: they couldn't be compared with this job in time";

test('when the Brain is off, slow or cannot compare them, the decisions are still there, by their words, with what to run first', async () => {
  const run = (ask, over = {}) => alreadyKnownAbout({ ...about(), env: {}, ask, words: async ({ question }) => { assert.equal(question, 'Water the ferns'); return [pond]; }, ...over });
  const off = async () => { throw new Error('no reply'); }, part = async () => ({ ...nothing, found: [{ kind: 'a report', date: '2026-12-03', title: 'Ferns', says: 'They drink', source: 'r' }], unread: [LATE] });
  for (const [what, k, answered] of [['off', await run(off), false], ['no time left', await run(off, { spentMs: 6_000 }), false], ['unreadable', await run(async () => 7), false], ['not compared', await run(part), true],
    ['off, said by the tool', await run(async () => ({ ...nothing, unread: ["Staple's Brain can't be reached (no usable reply). That is not the same as it not knowing", LATE] })), false]]) {
    const all = text(k); assert.match(all, /found by their words alone, so they may not be about this[^\n]*\n2026-12-04 NO \(stands\): May Moss fill the pond\?/, what); assert.match(all, /Ask it yourself before you start: node .*ask-staple/, what);
    assert.equal(k.byWords, true, what); assert.equal(k.asked.answered, answered, what); assert.equal(typeof k.asked.ms, 'number', what);
  }
  assert.match(text(await run(part)), /They drink/, 'what the Brain did find stays');
  // A Brain that compared them is believed, "nothing close" included, and the list isn't searched again.
  let words = 0; const well = async () => { words++; return [pond]; };
  for (const ask of [async () => nothing, async () => ({ ...nothing, now: [{ ...pond, source: 'by-meaning' }], unread: [LATE] })]) { const k = await run(ask, { words: well }); assert.equal(k.byWords, undefined); assert.doesNotMatch(text(k), /words alone|before you start/); assert.equal(k.asked.answered, true); }
  assert.equal(words, 0);
  for (const bad of [async () => { throw new Error('secret place'); }, () => new Promise(() => {})]) { const all = text(await run(off, { words: bad })); assert.match(all, /by their words either: the list couldn't be read/); assert.match(all, /before you start/); assert.doesNotMatch(all, /secret place/); }
});

test('a start that can spare longer gives the Brain longer, and what the board took still comes off it', async () => {
  const ms = [], run = (within, spentMs = 0, patient = false) => alreadyKnownAbout({ ...about(), env: {}, within, spentMs, patient, ask: async a => { ms.push(a.ms); return nothing; } });
  await run(20_000); await run(20_000, 4_000); await run(90_000); await run(9_000, 0, true);
  assert.deepEqual(ms, [20_000 - KNOWN_LIMITS.margin, 16_000 - KNOWN_LIMITS.margin, KNOWN_LIMITS.askByHand, 9_000 - KNOWN_LIMITS.margin]);
});

test("the list is read with the Brain's own code, so what was replaced never shows as holding", async t => {
  const dir = mkdtempSync(join(tmpdir(), 'words-')); t.after(() => rmSync(dir, { recursive: true, force: true })); mkdirSync(join(dir, 'src/core'), { recursive: true });
  const put = (f, body) => writeFileSync(join(dir, 'src/core', f), body), n = "{ id: 'n1', answer: 'yes', date: '2026-12-02T09:00Z', question: 'Ferns?', words: 'Yes', covers: 'Ferns', not: 'Moss', for: 'Fern', partly: [{ x: 1 }] }";
  put('decisionRegister.mjs', `export const folderHere = async (d, v) => (d === 'none' ? null : v), readRegister = async () => ({ notes: [${n}, { id: 'old' }] }), textsOf = x => x, nearestFirst = ({ items, question }) => ({ ids: question === 'ferns' ? items.map(x => x.id) : [] }), stateOf = () => 'stands', partLine = () => 'at noon';`);
  put('whatHolds.mjs', "export const sortDecisions = (notes, ids) => ({ now: notes.filter(x => ids.includes(x.id) && x.id !== 'old'), history: [{ id: 'old' }] });");
  const ask = (question, DECISIONS_DIR) => decisionsByWords({ question, env: { STAPLE_BRAIN_DIR: dir, DECISIONS_DIR } });
  assert.deepEqual(await ask('ferns'), [{ answer: 'yes', state: 'stands', date: '2026-12-02', title: 'Ferns?', says: 'Yes', covers: 'Ferns', not: 'Moss', for: 'Fern', partly: ['at noon'], source: 'n1' }]);
  assert.deepEqual(await ask('gates'), []); await assert.rejects(ask('ferns', 'none'), /no list here/);
  await assert.rejects(decisionsByWords({ question: 'ferns', env: { STAPLE_BRAIN_DIR: join(dir, 'none') } }));
});

test('the local fallback uses the installed proof formatter, with older formatters still supported', async () => {
  const words = 'Use the sample timetable for the fixture.';
  const makeNote = proof => ({ id: proof, date: '2026-12-02T09:00Z', question: 'Which timetable?', words, proof });
  const notes = ['forwarded', 'direct'].map(makeNote);
  const register = { folderHere: async () => 'fixture', readRegister: async () => ({ notes }), textsOf: x => x,
    nearestFirst: () => ({ ids: notes.map(n => n.id) }), stateOf: () => 'stands', partLine: () => '',
    quotedMark: n => n.proof === 'forwarded' ? 'quoted by Crumpet, not read in the chat' : '' };
  const sortDecisions = (rows, ids) => ({ now: rows.filter(n => ids.includes(n.id)) });
  const local = formatter => decisionsByWords({ question: 'Which timetable?', env: {}, load: async file =>
    file === 'decisionRegister.mjs' ? { ...register, ...formatter } : { sortDecisions } });
  for (const [formatter, expected] of [
    [{ decisionProvenanceMark: n => n.proof === 'forwarded' ? 'QUOTED BY GPT, NOT READ IN THE CHAT' : '' }, 'QUOTED BY GPT, NOT READ IN THE CHAT'],
    [{}, 'quoted by Crumpet, not read in the chat'],
  ]) {
    const [forwarded, direct] = await local(formatter);
    assert.equal(forwarded.provenanceMark, expected);
    assert.equal(forwarded.says, words);
    assert.equal(direct.says, words);
    assert.equal(Object.hasOwn(direct, 'provenanceMark'), false);
  }
});

test('the short form gives each decision a line, says how it was found and what to run, and says when none was read', () => {
  const short = (k, n) => shortKnown({ ...nothing, ...k }, n)?.map(l => l.quote ?? l).join('\n'), two = [pond, { ...pond, title: 'x'.repeat(900), source: 'n2' }];
  assert.match(short({}), /the list was read, and none in it is plainly about this job\.$/);
  assert.match(short({ now: two }), /^7\. Warwick's decisions that hold, nearest first[^\n]*\n2026-12-04 NO \(stands\): May Moss fill the pond\? \| 2026-12-04-pond\n[^\n]{100,260} \| n2\n   Before you start, ask it yourself: ask more$/);
  assert.match(short({ now: two, byWords: true, failed: true }, 1), /words alone[\s\S]*fill the pond[\s\S]*1 more not shown/);
  assert.match(short({ failed: true }), /NOT READ/); assert.match(short({ failed: true, byWords: true }), /none shares a word/);
});

test('asked by hand it waits as long as the Brain needs; when that fails it says so and gives the command, question and all', async () => {
  const ms = []; await alreadyKnownAbout({ ...about(), env: {}, patient: true, spentMs: 6_000, ask: async a => { ms.push(a.ms); return nothing; } }); assert.deepEqual(ms, [KNOWN_LIMITS.askByHand]); assert.ok(ms[0] >= 15_000);
  const off = text(await alreadyKnownAbout({ ...about({ title: 'GH-7: Water "the" $ferns' }), env: {}, ask: async () => { throw new Error('no reply'); } }));
  assert.match(off, /NOT READ:\n.*no reply\n   Ask it yourself before you start: node .*ask-staple\.mjs --as Fern "Water the ferns"$/); assert.doesNotMatch(off, /Nothing close/);
});
