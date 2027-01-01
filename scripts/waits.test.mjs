// GH-524: a waiting job is picked up when its wait ends. Every name, card and date here is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { datedWaits, endOf, nextStatus, pass, reportText, tellWaits, branchReader } from './board-sync.mjs';
import { main as brief, runWait } from './brief.mjs';
import { namedIn, readOn, readWaits, readWhen, sayWhen, waitsOf } from './waits.mjs';

const S = 'warwickallan/staple', M = 'FusionOSv2/mabel', C = 'FusionOSv2/cap', B = 'FusionOSv2/brain', repos = [S, M, C];
const NOW = Date.parse('2026-12-29T13:00:00Z'), ago = h => new Date(NOW - h * 3_600_000).toISOString();
const agent = (id, name) => ({ id, name, status: 'idle', runtimeConfig: { heartbeat: { wakeOnDemand: false } } });
const AGENTS = [agent('keel', 'Keel'), agent('mack', 'Mack'), agent('pax', 'Pax'), agent('marley', 'Marley'), agent('beast', 'Beast'), agent('llm', 'Beast LLM')];
const iso = s => (s === null ? null : new Date(s).toISOString().slice(0, 16));

test('a time is read as people write it, in UTC, and what is no real time is not', () => {
  for (const [text, want] of [['30 December 2026, 18:00Z', '2026-12-30T18:00'], ['30 December, 18:00Z', '2026-12-30T18:00'], ['30 Dec 9:05 Z', '2026-12-30T09:05'], ['2026-12-30T18:00:00.000Z', '2026-12-30T18:00'], ['2026-12-30 18:00Z', '2026-12-30T18:00'],
    ['30 December', '2026-12-30T23:59'], ['2 January, 08:00Z', '2027-01-02T08:00'], ['31 February, 18:00Z', null], ['30 Decimber, 18:00Z', null], ['30 December, 25:00Z', null], ['30 December, 10:75Z', null], ['30 December, 18:00', null], ['tomorrow', null], ['', null]]) assert.equal(iso(readWhen(text, NOW)), want, text);
  assert.equal(iso(readWhen('31 December, 18:00Z', Date.parse('2027-01-03T09:00:00Z'))), '2026-12-31T18:00', 'in the new year, last week is last week');
  assert.equal(sayWhen(readWhen('5 January 2027, 08:00Z')), '5 January 2027, 08:00Z');
});

test('who or what is waited on is an agent, a card, an issue, a PR or Warwick, and several can be named', () => {
  const kinds = text => readOn(text, AGENTS).map(o => `${o.kind} ${o.name}`);
  assert.deepEqual(kinds("Beast LLM and @mack, sta-12 & Warwick"), ['agent Beast LLM', 'agent Mack', 'card STA-12', 'warwick Warwick']);
  assert.deepEqual(kinds(`brain#95, staple#5, GH-7, https://github.com/${B}/pull/96`), ['github brain#95', 'github staple#5', 'github staple#7', 'github brain#96']);
  assert.deepEqual(kinds("Mack's practice board, Mackenzie, nowhere#4"), ['agent Mack', 'unknown Mackenzie', 'unknown nowhere#4']);
});

test('a wait is one line with who, until when and why; a quoted line, one with no time and one in the middle of a sentence are not', () => {
  const keys = text => readWaits(text, AGENTS, NOW).map(w => w.key);
  assert.deepEqual(keys('Waiting on Pax until 30 December, 18:00Z: which day?'), ['Pax 2026-12-30T18:00:00.000Z']);
  assert.deepEqual(keys('Merged.\n\n- **Waiting on Keel until 29 December, 18:00Z:** bring it up to date.\r\n- **Waiting on Mack until 31 December, 18:00Z:** one visit.'), ['Keel 2026-12-29T18:00:00.000Z', 'Mack 2026-12-31T18:00:00.000Z']);
  assert.deepEqual(keys(`Unblock owner: Keel. Waiting on https://github.com/${B}/pull/95 until 30 December, 18:00Z: the merge`), ['brain#95 2026-12-30T18:00:00.000Z']);
  // What it waits for comes first, and when to look again last (GH-443). The older way is still read.
  assert.deepEqual(keys('Waiting on Pax: which day? Looked at again on 30 December 2026, 18:00Z if nothing has happened.'), ['Pax 2026-12-30T18:00:00.000Z']); assert.deepEqual(keys('**Waiting on Pax and STA-9:** run until 28 December: x. Looked at again on 30 December, 18:00Z if nothing has happened.'), ['Pax+STA-9 2026-12-30T18:00:00.000Z']);
  assert.deepEqual(keys('Waiting on Warwick: one press. Looked at again on 30 December, 18:00Z if nothing has happened.'), ['Warwick 2026-12-30T18:00:00.000Z']); assert.deepEqual(keys('> Waiting on Pax: x. Looked at again on 30 December, 18:00Z'), []);
  assert.deepEqual(keys('- **Waiting on Warwick, with no question in the app:** STA-7 (Fern), STA-8 (Moss).'), [], "a list of other cards' waits"); assert.deepEqual(keys('Waiting on Warwick: STA-7 needs a day'), ['Warwick']);
  assert.deepEqual(keys('Waiting on Warwick: which day?'), ['Warwick']); assert.deepEqual(keys('Unblock owner: Pax. Waiting on Warwick: which day?'), ['Warwick']);
  assert.deepEqual(keys('Waiting for Pax until 30 December, 18:00Z: which day?'), ['Pax 2026-12-30T18:00:00.000Z']); assert.deepEqual(keys('Waiting for Warwick: which day?'), ['Warwick']);
  for (const no of ['> Waiting on Pax until 30 December, 18:00Z: x', 'Waiting on Pax: which day?', 'I am waiting on Pax until 30 December, 18:00Z: x', 'Waiting on Pax until Friday: x', 'Waiting on Pax until 30 December, 18:00Z:', 'Still open and waiting on Warwick', '', null]) assert.deepEqual(keys(no), [], String(no));
});

const said = (body, h = 1, extra = {}) => ({ body, createdAt: ago(h), authorAgentId: 'keel', ...extra });
const PAX = 'Waiting on Pax until 30 December, 18:00Z: which day?', MACK = 'Waiting on Mack until 31 December, 18:00Z: a visit';
test("the newest wait counts, in a comment or the board's own field, and a field set later with no wait in it replaces an old one", () => {
  const at = (comments, action, set = 3, status = 'blocked') => waitsOf({ card: { status, unblockDescriptor: action ? { action } : null }, comments, activity: action ? [{ createdAt: ago(set), agentId: 'mack', details: { changes: { unblockDescriptor: { to: {} } } } }, { createdAt: ago(0), agentId: 'keel', details: { changes: { title: {} } } }] : [], agents: AGENTS, now: NOW });
  const who = r => r && [r.waits.map(w => w.on[0].name).join(), r.by];
  assert.deepEqual(who(at([said(PAX, 5), said(MACK, 2), said('just a note', 1)])), ['Mack', 'keel']); assert.deepEqual(who(at([said(MACK, 2, { deletedAt: ago(1) }), said(PAX, 5)])), ['Pax', 'keel']);
  assert.deepEqual(who(at([said(PAX, 5)], MACK)), ['Mack', 'mack']); assert.deepEqual(who(at([said(PAX, 2)], MACK)), ['Pax', 'keel']);
  assert.equal(at([said(PAX, 5)], 'Goes out with the next one'), null); assert.deepEqual(who(at([said(PAX, 2)], 'Goes out with the next one')), ['Pax', 'keel']);
  assert.equal(at([], MACK, 3, 'todo'), null, 'the field only means something on a blocked card'); assert.equal(at([]), null);
});

const kept = (id, extra = {}) => ({ id, identifier: id, title: id, description: '', status: 'in_progress', projectId: 'p1', parentId: null, assigneeAgentId: 'keel', assigneeUserId: null, updatedAt: ago(1), ...extra });
const issue = (number, extra = {}) => ({ number, title: `Issue ${number}`, state: 'open', labels: [], ...extra });
function office({ cards, comments = {}, activity = {}, approvals = {}, issues = {}, items = {}, prs = {} }) {
  const reads = [], w = { cards, comments, activity, approvals, items, said: [], down: false, reads, log: [] };
  const all = { [S]: [issue(900, { state: 'closed' })], [M]: [issue(901, { state: 'closed' })], [C]: [issue(902, { state: 'closed' })] };
  for (const r of repos) all[r].push(...(issues[r] ?? []));
  const board = { cards: async () => cards.map(c => ({ ...c })), projects: async () => [{ id: 'p1', name: 'Staple Platform', status: 'in_progress', leadAgentId: 'marley', goalId: 'g' }], agents: async () => AGENTS, comments: async id => { reads.push(id); return comments[id] ?? []; }, activity: async id => activity[id] ?? [],
    card: async id => ({ ...cards.find(c => c.id === id) }), approvals: async id => { const a = approvals[id] ?? []; if (typeof a === 'number') throw new Error(`board GET /issues/${id}/approvals: HTTP ${a}`); return a; } };
  const github = { branches: () => [], ahead: () => null, prs: r => prs[r] ?? [], asks: () => [], checks: () => ({ files: [], comments: [] }), merged: () => [], item: (r, n) => { const i = items[`${r}#${n}`]; if (!i) throw new Error('HTTP 502'); return i; } };
  let status = null;
  w.look = async (now = NOW, told) => { const r = await pass({ board, github, repos, apply: true, now, told, readIssues: r => all[r], log: () => {} }); return { ...r, waits: r.found.filter(f => ['ended', 'asked', 'lost', 'quiet', 'blocked'].includes(f.check)) }; };
  w.keys = async now => (await w.look(now)).waits.map(f => [f.key, f.tell]);
  // One whole pass as main() runs it: what is found, then what is told to whoever is waited on.
  w.pass = async (now = NOW, apply = true) => {
    const r = await w.look(now, status?.endedTold), posts = []; w.said = posts;
    let told = {};
    try { const t = await tellWaits({ board, github, issuesByRepo: r.issuesByRepo, cards: r.closer, agents: r.agents, told: status?.waitsTold, since: status?.namesRead, now, apply, repos, log: l => w.log.push(l), say: text => { if (w.down) throw new Error('Buzz: down'); posts.push(text); } }); told = { waitsTold: t.told, namesRead: t.since }; } catch (e) { if (!/Buzz/.test(e.message)) throw e; }
    if (apply) { const n = nextStatus(status, { now: new Date(now).toISOString(), found: r.found, endedTold: r.endedTold, ...told }); status = JSON.parse(JSON.stringify(n.status)); if (n.post) posts.push(n.post); }
    return posts;
  };
  return w;
}
const at = h => NOW + h * 3_600_000, on = (h, body, by = 'keel') => ({ body, authorAgentId: by, createdAt: new Date(at(h)).toISOString() });

test('when the time passes nobody is woken, and it is found for the holder until they write on the card or move it', async () => {
  const w = office({ cards: [kept('A', { updatedAt: ago(-60) })], comments: { A: [said(PAX)] } });
  assert.deepEqual(await w.pass(), ['@Pax\n- A (Keel) waits on you. Looked at again on 30 December 2026, 18:00Z if nothing has happened']); assert.deepEqual(await w.pass(at(28.9)), []);
  assert.deepEqual(await w.pass(at(29)), []); const [first] = (await w.look(at(29))).waits; assert.deepEqual([first.tell, first.says], ['Keel', 'A (in progress, Keel) was waiting on Pax. It was to be looked at again on 30 December 2026, 18:00Z, and nothing has happened. Carry on with it, or say what it waits for now']); assert.doesNotMatch(first.says, /which day/, "never the card's own words");
  assert.deepEqual([await w.pass(at(30)), await w.pass(at(53)), await w.pass(at(54))], [[], [], []], 'nor a day later');
  w.comments.A.push(on(55, 'Pax said Tuesday, so I built it.')); assert.deepEqual(await w.keys(at(56)), []);
  w.comments.A.pop(); w.activity.A = [{ createdAt: new Date(at(55)).toISOString(), details: { status: 'in_progress', _previous: { status: 'blocked' } } }]; assert.deepEqual(await w.keys(at(56)), []);
  w.activity.A = []; w.comments.A.push(on(55, 'Waiting on Mack until 1 January, 18:00Z: a visit')); assert.deepEqual(await w.pass(at(56)), ['@Mack\n- A (Keel) waits on you. Looked at again on 1 January 2027, 18:00Z if nothing has happened']);
  assert.deepEqual(await w.keys(at(80)), [['ended A Mack 2027-01-01T18:00:00.000Z', 'Keel']], 'and the new wait ends in its turn');
});

test('a comment written after the wait but before it ended has not picked it up', async () => {
  const w = office({ cards: [kept('A')], comments: { A: [said(PAX), on(2, 'still working on the rest')] } });
  assert.deepEqual((await w.keys(at(30)))[0], ['ended A Pax 2026-12-30T18:00:00.000Z', 'Keel']);
});

test("only the holder's own word, a new wait or a move picks an ended wait up; a remark by anybody else does not, and a time that passed wakes nobody", async () => {
  // Written while the check was off, after the time had passed.
  const one = (by, extra) => office({ cards: [kept('A', { updatedAt: new Date(at(29.1)).toISOString() }), kept('STA-9', { status: 'done', completedAt: new Date(at(1)).toISOString() })], comments: { A: [said(PAX), on(29.1, 'still working on the rest', by)] }, ...extra });
  for (const by of ['mack', null]) assert.deepEqual(await one(by).keys(at(30)), [['ended A Pax 2026-12-30T18:00:00.000Z', 'Keel']], String(by));
  const lunch = one('mack'); lunch.comments.A = [said('Waiting on STA-9 until 31 December, 18:00Z: x'), on(2, 'lunch', 'mack')]; assert.match((await lunch.look(at(3))).waits[0].says, /was waiting for STA-9, which is done/);
  const w = one('keel'); w.comments.A.pop(); assert.equal((await w.pass()).length, 1); w.comments.A.push(on(29.1, 'still working on the rest'));
  assert.deepEqual([await w.pass(at(30)), await w.pass(at(30.1)), await w.pass(at(31))], [[], [], []]);
  const moved = one('mack', { activity: { A: [{ createdAt: new Date(at(29.5)).toISOString(), details: { status: 'in_progress', _previous: { status: 'blocked' } } }] } }); assert.deepEqual(await moved.keys(at(30)), []);
});

test('a first pass that has kept no list of who was told leaves what the holder already answered alone, and a failed pass keeps the list', async () => {
  const w = office({ cards: [kept('A', { updatedAt: new Date(at(29.1)).toISOString() })], comments: { A: [said(PAX), on(29.1, 'Built it.')] } }), key = 'A Pax 2026-12-30T18:00:00.000Z';
  assert.deepEqual([(await w.look(at(30))).endedTold, await w.pass(at(30)), await w.pass(at(31))], [[key], [], []]);
  const { status } = nextStatus(null, { now: ago(0), endedTold: [key] }); assert.deepEqual(nextStatus(status, { now: ago(0), error: 'x' }).status.endedTold, [key]);
});

test('an agent who writes on the card has answered, so the wait ends then, whatever its date says; the holder of the card does not end it', async () => {
  const w = office({ cards: [kept('A'), kept('B')], comments: { A: [said('@Keel an old note', 5, { authorAgentId: 'pax' }), said(PAX)], B: [said('Waiting on Keel until 30 December, 18:00Z: x', 1, { authorAgentId: 'marley' }), on(0.5, 'half done')] } });
  assert.deepEqual(await w.keys(at(1)), []); assert.deepEqual(datedWaits((await w.look(at(1))).closer), [{ card: 'A', on: 'Pax', set: ago(1), until: '2026-12-30T18:00:00.000Z' }, { card: 'B', on: 'Keel', set: ago(1), until: '2026-12-30T18:00:00.000Z' }]);
  w.comments.A.push(on(2, 'Tuesday.', 'pax')); assert.deepEqual((await w.look(at(3))).waits.map(f => [f.tell, f.says]), [['Keel', 'A (in progress, Keel) was waiting for Pax, who has written on it since. Carry on with it, or say what it waits for now']]);
  assert.deepEqual(datedWaits((await w.look(at(3))).closer).map(x => x.card), ['B']);
  w.comments.A.push(on(4, 'Thanks, Tuesday it is.')); assert.deepEqual(await w.keys(at(5)), []);
  w.comments.A.at(-2).deletedAt = ago(0); assert.deepEqual(await w.keys(at(5)), []); assert.equal(datedWaits((await w.look(at(5))).closer).length, 2, 'a comment taken away answers nothing');
});

test('the waits the daily list reads hold only those with a time, and a failed pass keeps the last ones', () => {
  const wait = (name, until) => ({ on: [{ name }], at: Date.parse(ago(1)), until }), until = Date.parse('2026-12-30T18:00:00Z');
  const waits = datedWaits([{ identifier: 'A', live: [wait('Warwick', null), wait('Pax', until)] }, { identifier: 'B', live: [wait('STA-9', null)] }, { identifier: 'C' }]);
  assert.deepEqual(waits, [{ card: 'A', on: 'Pax', set: ago(1), until: '2026-12-30T18:00:00.000Z' }]);
  const { status } = nextStatus(null, { now: ago(0), waits }); assert.deepEqual(status.waits, waits);
  assert.deepEqual(nextStatus(status, { now: ago(0), error: 'x' }).status.waits, waits); assert.deepEqual(nextStatus(status, { now: ago(0), waits: [] }).status.waits, []);
});

test('a card, an issue or a PR that finishes ends the wait before its time, and the message names what ended', async () => {
  const w = office({ cards: [kept('A'), kept('D'), kept('E'), kept('STA-9', { status: 'todo', assigneeAgentId: 'mack' })], issues: { [S]: [issue(5, { labels: [{ name: 'no-card' }] })] }, items: { [`${B}#95`]: issue(95, { pull_request: { merged_at: null }, body: 'Built by: Pax (Opus)' }) },
    comments: { A: [said('Waiting on STA-9 until 31 December, 18:00Z: the key')], D: [said('Waiting on staple#5 until 31 December, 18:00Z: x')], E: [said('Waiting on brain#95 and STA-9 until 31 December, 18:00Z: x')] } });
  assert.deepEqual(await w.pass(), ['@Mack\n- A (Keel) waits for STA-9, which is yours. Looked at again on 31 December 2026, 18:00Z if nothing has happened\n- E (Keel) waits for STA-9, which is yours. Looked at again on 31 December 2026, 18:00Z if nothing has happened\n\n@Pax\n- E (Keel) waits for brain#95, which is yours. Looked at again on 31 December 2026, 18:00Z if nothing has happened']);
  assert.deepEqual(await w.keys(at(1)), []);
  Object.assign(w.cards[3], { status: 'done', completedAt: new Date(at(1)).toISOString() });
  let r = (await w.look(at(2))).waits; assert.deepEqual(r.map(f => f.says), ['A (in progress, Keel) was waiting for STA-9, which is done. Carry on with it, or say what it waits for now'], 'E waits for both');
  w.items[`${B}#95`] = issue(95, { state: 'closed', closed_at: new Date(at(2)).toISOString(), pull_request: { merged_at: new Date(at(2)).toISOString() } });
  r = (await w.look(at(3))).waits; assert.match(r.find(f => f.key.startsWith('ended E')).says, /brain#95, which is merged, and STA-9, which is done/);
  w.comments.A.push(on(1.5, 'Got it, carrying on.')); assert.deepEqual((await w.keys(at(3))).map(k => k[0].slice(0, 7)), ['ended E']);
  w.comments.A.push(on(2.5, 'Waiting on STA-9 until 31 December, 18:00Z: x')); assert.equal((await w.keys(at(3))).length, 2, 'a wait for something already finished is told, not lost');
});

test('how it ended is said as it was, and one that cannot be read has not ended, but its time still ends it', async () => {
  const end = (on, more = {}) => endOf(on, { cards: [], issuesByRepo: {}, log: () => {}, ...more }), gh = i => ({ github: { item: () => i } }), PR = { kind: 'github', repo: B, number: 9, name: 'brain#9' };
  assert.equal(end(PR, gh(issue(9, { state: 'closed', closed_at: ago(1), pull_request: { merged_at: null } }))).how, 'closed without merging'); assert.equal(end(PR, gh(issue(9, { state: 'closed', closed_at: ago(1) }))).how, 'closed'); assert.equal(end(PR, gh(issue(9))), null);
  assert.equal(end({ kind: 'card', name: 'STA-1' }, { cards: [kept('STA-1', { status: 'cancelled', cancelledAt: ago(2) })] }).how, 'cancelled'); assert.equal(end({ kind: 'agent', name: 'Pax' }), null);
  const w = office({ cards: [kept('A')], comments: { A: [said('Waiting on brain#95 until 30 December, 18:00Z: x')] } }); assert.deepEqual(await w.keys(), []); assert.match((await w.look(at(30))).waits[0].says, /and nothing has happened/);
});

test('a day with nothing written and no wait is put to the holder, in progress, blocked or to do, and never when something is still waited for', async () => {
  const at = async (extra, more = {}) => office({ cards: [kept('A', { updatedAt: ago(25), ...extra })], ...more }).keys();
  for (const status of ['in_progress', 'todo']) assert.deepEqual(await at({ status }), [['quiet A', 'Keel']], status);
  assert.deepEqual(await at({ status: 'blocked', unblockDescriptor: { owner: { agentId: 'keel' }, action: 'Waiting on Pax: which day?' } }), [['quiet A', 'Keel']], 'nothing says when to look again');
  assert.deepEqual(await at({ status: 'blocked' }), [['blocked A', 'Keel']], 'said once, not twice'); assert.deepEqual(await at({ status: 'backlog' }, { comments: { A: [said('Waiting on Pax until 28 December, 08:00Z: x', 40)] } }), [['ended A Pax 2026-12-28T08:00:00.000Z', 'Keel']], 'a parked card is told its wait has ended too (GH-443)'); assert.deepEqual(await at({ updatedAt: ago(23) }), []);
  assert.deepEqual(await at({ assigneeAgentId: null, assigneeUserId: 'w' }), [], "a person's own card"); assert.deepEqual(await at({ status: 'blocked', blockedBy: [{ status: 'todo' }] }), []);
  assert.deepEqual(await at({}, { comments: { A: [said(PAX, 25)] } }), []); assert.deepEqual(await at({ status: 'blocked' }, { comments: { A: [said(PAX, 25, { authorAgentId: 'marley' })] } }), [], 'whoever wrote it');
  const spent = office({ cards: [kept('A', { updatedAt: ago(25) })], comments: { A: [said('Waiting on Pax until 28 December, 08:00Z: x', 40), said('Pax answered.', 25)] } }); assert.deepEqual(await spent.keys(), [['quiet A', 'Keel']], 'a wait that ended and was picked up no longer covers it');
});

test('STA-468: a recorded approval decision after the wait was written ends it and its holder is told once', async () => {
  const yes = (h, extra = {}) => ({ status: 'approved', decidedByUserId: 'w', decidedAt: new Date(at(h)).toISOString(), ...extra }), open = { status: 'pending' };
  const blocked = a => office({ cards: [kept('A', { status: 'blocked', updatedAt: ago(1) })], comments: { A: [said('Unblock owner: Warwick. Waiting on Warwick: which day?')] }, approvals: { A: a } });
  for (const [a, outcome] of [[[yes(1)], 'a yes on the approval'], [[yes(1, { status: 'rejected' })], 'a no on the approval'], [[yes(1), yes(1, { status: 'rejected' })], 'both a yes and a no on its approvals']]) {
    const w = blocked(a), [post] = await w.pass(at(2));
    assert.ok(post.includes(`@Keel\n- A (blocked, Keel) was waiting for Warwick, and the board records ${outcome}. Read the decision there. Don't ask again.`));
    assert.doesNotMatch(post, /no open question|Ask it there|@Warwick|Staple App/);
    assert.deepEqual(await w.pass(at(3)), []); w.comments.A.push(on(4, 'Read it, carrying on.')); assert.deepEqual((await w.look(at(5))).waits.filter(f => f.check === 'ended'), []);
  }
  for (const [why, a, want] of [['another question is still open', [yes(1), open], []], ['answered before the wait was written', [yes(-5)], ['asked A']], ['taken back by its asker', [yes(1, { status: 'cancelled', decidedByUserId: null })], ['asked A']], ['settled by an agent', [yes(1, { decidedByUserId: null })], ['asked A']]]) assert.deepEqual((await blocked(a).keys(at(2))).map(k => k[0]), want, why);
  // The same with a date on it, and beside something else that is still waited for.
  const dated = (text, a) => office({ cards: [kept('A'), kept('STA-9', { status: 'todo', assigneeAgentId: 'mack' })], comments: { A: [said(text)] }, approvals: { A: a } }).keys(at(2));
  assert.deepEqual((await dated('Waiting on Warwick until 31 December, 18:00Z: one press', [yes(1)])).map(k => k[1]), ['Keel']); assert.deepEqual(await dated('Waiting on Warwick until 31 December, 18:00Z: one press', []), []);
  assert.deepEqual(await dated('Waiting on Warwick and STA-9 until 31 December, 18:00Z: x', [yes(1)]), []);
});

test('a wait on Warwick is never chased and tells nobody; one with nothing open in the Staple App is found for its holder', async () => {
  const cards = () => [kept('A', { status: 'blocked', updatedAt: ago(900), unblockDescriptor: { owner: { agentId: 'keel' }, action: 'Waiting on Warwick: which day?' } })];
  for (const [why, a, want] of [['asked', [{ status: 'pending' }], []], ['never asked', [], [['asked A', 'Keel']]], ['answered', [{ status: 'approved' }], [['asked A', 'Keel']]], ['not allowed to look', 403, []]]) {
    const w = office({ cards: cards(), approvals: { A: a } }); assert.deepEqual(await w.keys(), want, why);
    assert.deepEqual([await w.pass(), await w.pass(at(1)), await w.pass(at(500))], [[], [], []], why);
  }
  await assert.rejects(office({ cards: cards(), approvals: { A: 500 } }).keys(), /HTTP 500/);
  const dated = office({ cards: [kept('A')], comments: { A: [said('Waiting on Warwick until 30 December, 18:00Z: one press')] } });
  assert.deepEqual([await dated.pass(), await dated.keys(at(28))], [[], []], 'with a date it needs no question');
  assert.deepEqual(await dated.pass(at(29)), []); assert.match((await dated.look(at(29))).waits[0].says, /^A \(in progress, Keel\) was waiting on Warwick\. It was to be looked at again on 30 December/);
});

test("the board's own blocker is a wait with no date: its holder is told, and the card's holder as soon as the last one finishes", async () => {
  const blockedBy = [{ identifier: 'STA-8', status: 'todo' }, { identifier: 'STA-9', status: 'todo' }], own = { owner: { agentId: 'keel' }, action: 'Waits for both' };
  const w = office({ cards: [kept('A', { status: 'blocked', updatedAt: ago(90), blockedTransitionAt: ago(90), blockedBy, unblockDescriptor: own }), kept('STA-8', { status: 'todo' }), kept('STA-9', { status: 'todo', assigneeAgentId: 'mack' })] });
  assert.deepEqual(await w.pass(), ["@Mack\n- A (Keel) waits for STA-9, which is yours, until it's finished"]);
  const finish = (i, h) => { Object.assign(w.cards[i], { status: 'done', completedAt: new Date(at(h)).toISOString() }); blockedBy[i - 1].status = 'done'; };
  finish(1, 1); assert.deepEqual(await w.pass(at(2)), []); finish(2, 3);
  const [post] = await w.pass(at(3.1)); assert.match(post, /@Keel\n- A \(blocked, Keel\) was waiting for STA-8, which is done, and STA-9, which is done\./); assert.deepEqual(await w.pass(at(4)), []);
  w.cards[0].unblockDescriptor = null; assert.deepEqual((await w.keys(at(4))).map(k => k[0]), ['ended A blocked by STA-8+STA-9'], 'and it is said once, not twice');
});

test('a name nobody knows is found for the holder, because nobody was told', async () => {
  const w = office({ cards: [kept('A')], comments: { A: [said('Waiting on @the supplier until 30 December, 18:00Z: x')] } });
  assert.deepEqual(await w.pass(), []); const [f] = (await w.look()).waits; assert.equal(f.tell, 'Keel'); assert.match(f.says, /^A \(in progress, Keel\) waits on "the supplier", which is no agent/);
});

test('whoever is waited on is told once, in one message, not about a wait they wrote, and again next pass if Buzz was down', async () => {
  const w = office({ cards: [kept('A'), kept('B', { assigneeAgentId: 'marley' }), kept('D')], comments: { A: [said(PAX)], B: [said(PAX, 1, { authorAgentId: 'pax' })], D: [said('Waiting on Keel until 30 December, 18:00Z: x', 1, { authorAgentId: 'marley' })] } });
  assert.deepEqual(await w.pass(NOW, false), []); assert.match(w.log.join(), /^would tell in Buzz/);
  w.down = true; assert.deepEqual(await w.pass(), []); w.down = false;
  assert.deepEqual(await w.pass(), ['@Keel\n- D (Keel) waits on you. Looked at again on 30 December 2026, 18:00Z if nothing has happened\n\n@Pax\n- A (Keel) waits on you. Looked at again on 30 December 2026, 18:00Z if nothing has happened']); assert.deepEqual(await w.pass(), []);
  w.down = true; await w.pass(); w.down = false; w.cards.push(kept('Z')); w.comments.Z = [on(1, '@Mack', 'pax')]; w.cards.at(-1).updatedAt = new Date(at(1)).toISOString();
  w.down = true; await w.pass(at(2)); w.down = false; assert.deepEqual(await w.pass(at(2)), ['@Mack\n- Pax wrote to you on Z'], 'a pass that failed to speak forgets nobody');
  w.comments.A.push(said(PAX.replace('30', '31'), 0.5)); assert.deepEqual(await w.pass(), ['@Pax\n- A (Keel) waits on you. Looked at again on 31 December 2026, 18:00Z if nothing has happened'], 'a new time is a new wait');
});

test('an issue waited for is told to the holder of its card', async () => {
  const w = office({ cards: [kept('A'), kept('F', { assigneeAgentId: 'mack', description: `https://github.com/${S}/issues/5` })], issues: { [S]: [issue(5)] }, comments: { A: [said('Waiting on GH-5 until 31 December, 18:00Z: x')] } });
  assert.deepEqual(await w.pass(), ['@Mack\n- A (Keel) waits for staple#5, which is yours. Looked at again on 31 December 2026, 18:00Z if nothing has happened']);
});

test("an @name in a new comment rings that agent once, on a finished card too, and never for a quote, code, a package or one's own name", async () => {
  assert.deepEqual(namedIn('@Beast LLM, and @mack. mail@pax.example @keel/tools `@Pax` @Paxton\n> @Marley said\n```\n@Marley\n```', AGENTS).map(a => a.name), ['Beast LLM', 'Mack']);
  const w = office({ cards: [kept('A', { status: 'done' }), kept('B')], comments: { A: [said('@Mack old', 1)], B: [] } }); assert.deepEqual(await w.pass(), [], 'what was there before the first pass is left alone');
  w.comments.A.push(on(1, '@Pax and @Keel: secret words'), on(1.5, '@Pax again')); w.cards[0].updatedAt = new Date(at(1.5)).toISOString();
  w.down = true; assert.deepEqual(await w.pass(at(2)), []); w.down = false;
  assert.deepEqual(await w.pass(at(2)), ['@Pax\n- Keel wrote to you on A']); assert.deepEqual(await w.pass(at(3)), []);
  w.comments.B.push(on(5, '@Mack not yet')); w.cards[1].updatedAt = new Date(at(5)).toISOString(); assert.deepEqual(await w.pass(at(4)), []); assert.deepEqual(await w.pass(at(6)), ['@Mack\n- Keel wrote to you on B'], 'one that arrives during a pass is for the next');
  w.reads.length = 0; w.cards[0].updatedAt = ago(1); await w.pass(at(7)); assert.ok(!w.reads.includes('A'), 'a card nobody touched is not read again');
});

test('the report names each kind, and GitHub is asked for an issue or PR once a pass', async () => {
  const w = office({ cards: [kept('A')], comments: { A: [said('Waiting on Pax until 28 December, 18:00Z: x', 30)] } }), r = await w.look();
  assert.match(reportText({ found: r.found, compared: {}, offBoard: [] }), /Waits that have ended: 1\n- A \(in progress/);
  let asked = 0; const gh = branchReader(() => ({ get: p => { asked++; return p; } })); assert.equal(gh.item(B, 4), 'issues/4'); gh.item(B, 4); assert.equal(asked, 1);
});

// brief.mjs wait
function desk({ comments = [], activity = [], me = 'keel', status = 'in_progress', refuse = 0, github = {}, approvals = [], now = NOW } = {}) {
  const writes = [], cards = { 'STA-1': { id: 'c1', identifier: 'STA-1', status, assigneeAgentId: 'keel' }, 'STA-2': { id: 'c2', identifier: 'STA-2', status: 'todo' }, 'STA-3': { id: 'c3', identifier: 'STA-3', status: 'done' } };
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname.replace('/api', ''), reply = (s, b) => new Response(JSON.stringify(b), { status: s });
    if (init.method && init.method !== 'GET') { writes.push([init.method, path, JSON.parse(init.body)]); return init.method === 'PATCH' && refuse ? reply(refuse, { error: 'no' }) : reply(200, { id: 'x1' }); }
    if (path === '/agents/me') return reply(200, { id: me, name: AGENTS.find(a => a.id === me).name, companyId: 'co' });
    if (path === '/issues/c1/comments') return reply(200, comments); if (path === '/issues/c1/activity') return reply(200, activity);
    if (path === '/companies/co/agents') return reply(200, AGENTS); if (path === '/companies/co/goals') return reply(200, []);
    if (path === '/issues/c1/approvals') return reply(200, approvals);
    const c = cards[path.split('/')[2]]; return c ? reply(200, c) : reply(404, {});
  };
  const ghReader = async ref => github[`${ref.fullRepo}#${ref.number}`] ?? { ok: false, kind: 'missing', message: 'missing' };
  const deps = { fetchImpl, ghReader, token: 'k', board: 'http://127.0.0.1:1', env: {}, clock: { now: () => now } };
  return { writes, deps, wait: (card, x) => runWait(card, { ...deps, on: 'Pax', until: '30 December, 18:00Z', why: 'which day?', ...x }) };
}
const LINE = 'Waiting on Pax: which day? Looked at again on 30 December 2026, 18:00Z if nothing has happened.';

test("one command writes the line, with its year, and on a blocked card in the board's field too, in one write", async () => {
  const d = desk(); assert.equal((await d.wait('STA-1')).line, LINE); assert.deepEqual(d.writes, [['POST', '/issues/c1/comments', { body: LINE }]]);
  const b = desk({ status: 'blocked' }); await b.wait('STA-1'); assert.deepEqual(b.writes, [['PATCH', '/issues/c1', { unblockDescriptor: { owner: { agentId: 'keel' }, action: LINE }, comment: LINE }]]);
  const no = desk({ status: 'blocked', refuse: 403 }); assert.equal((await no.wait('STA-1')).ok, true); assert.deepEqual(no.writes[1], ['POST', '/issues/c1/comments', { body: LINE }], "a key that can't fill the field in still writes the comment");
  for (const [until, want] of [['2h', '15:00Z'], ['+90 min', '14:30Z'], ['1.5 hours', '14:30Z']]) { const r = await desk().wait('STA-1', { until }); assert.equal(r.line, `Waiting on Pax: which day? Looked at again on 29 December 2026, ${want} if nothing has happened.`); assert.deepEqual(r.notes, []); }
  assert.deepEqual((await desk({ now: NOW + 1000 }).wait('STA-1', { until: '24h' })).notes, []); assert.match((await desk().wait('STA-1', { until: '26h' })).text, /more than a day away.*not how long the work takes/); assert.match((await desk().wait('STA-1', { until: '0h' })).text, /already passed/);
  await assert.rejects(desk({ status: 'blocked', refuse: 500 }).wait('STA-1'), /HTTP 500/);
  const out = []; const c = desk(); assert.equal(await brief(['wait', 'STA-1', '--on', 'pax', '--until', '30 December, 18:00Z', '--why', 'which day?'], c.deps, { write: t => out.push(t) }), 0); assert.match(out.join(''), /^Written on STA-1: Waiting on Pax: which day\? Looked at again on 30 December/);
  await assert.rejects(brief(['wait', 'STA-1', '--on', 'Pax'], c.deps), /usage: brief\.mjs wait/);
});

test('a second wait does not drop the first: one that still stands is written again beside it, unless told --instead, and the command says which', async () => {
  const NINE = 'Waiting on STA-2 until 31 December, 18:00Z: the key', on = 'Mack', both = `Waiting on Mack: which day? Looked at again on 30 December 2026, 18:00Z if nothing has happened.\n${NINE}`;
  const d = desk({ comments: [said(`- ${NINE}`)] }), r = await d.wait('STA-1', { on }); assert.deepEqual(d.writes, [['POST', '/issues/c1/comments', { body: both }]]); assert.match(r.text, /Kept beside it: its wait on STA-2\. To drop that one, write this again with --instead\./); assert.equal(readWaits(d.writes[0][2].body, AGENTS, NOW).length, 2);
  const no = desk({ comments: [said(NINE)] }), n = await no.wait('STA-1', { on, instead: true }); assert.equal(no.writes[0][2].body, both.split('\n')[0]); assert.match(n.text, /Dropped, as you asked: its wait on STA-2\./);
  const b = desk({ status: 'blocked', comments: [said(NINE)] }); await b.wait('STA-1', { on }); assert.deepEqual([b.writes[0][2].comment, b.writes[0][2].unblockDescriptor.action], [both, both], "in the board's own field too");
  const same = desk({ comments: [said('Waiting on Mack until 29 December, 18:00Z: x')] }), s = await same.wait('STA-1', { on }); assert.equal(same.writes[0][2].body.split('\n').length, 1); assert.match(s.text, /takes the place of its earlier wait on Mack/);
  // STA-3 is already done: its holder hears so from the command, and if somebody else wrote this, from the board check.
  const DONE = 'Waiting on STA-3 until 31 December, 18:00Z: the key', mine = desk({ comments: [said(DONE)] }), m = await mine.wait('STA-1', { on }); assert.equal(mine.writes[0][2].body.split('\n').length, 1); assert.match(m.text, /Its wait on STA-3 has ended: STA-3, which is done\./);
  const theirs = desk({ me: 'marley', comments: [said(DONE)] }); await theirs.wait('STA-1', { on }); assert.ok(theirs.writes[0][2].body.endsWith(DONE));
  const c = desk({ comments: [said(NINE)] }), out = []; await brief(['wait', 'STA-1', '--on', 'Mack', '--until', '30 December, 18:00Z', '--why', 'which day?', '--instead'], c.deps, { write: t => out.push(t) }); assert.equal(c.writes[0][2].body, both.split('\n')[0]);
});

test('the command writes nothing it could not read back, or that would never end', async () => {
  const open = { [`${B}#9`]: { ok: true, issue: issue(9) }, [`${B}#8`]: { ok: true, issue: issue(8, { state: 'closed' }) }, [`${B}#7`]: { ok: false, kind: 'access_denied', message: "I can't read this" } };
  for (const [x, why, card = 'STA-1'] of [[{ on: 'the supplier' }, /no agent, card/], [{ on: 'Pax, the supplier' }, /"the supplier"/], [{ on: 'STA-1' }, /wait for itself/], [{ on: 'STA-3' }, /already done/], [{ on: 'STA-99' }, /no card STA-99/], [{ on: 'brain#8' }, /already closed/], [{ on: 'brain#1' }, /no issue or PR/], [{ on: ' ' }, /--on/],
    [{ until: 'soon' }, /can't read "soon"/], [{ until: '29 December, 12:00Z' }, /already passed/], [{ why: ' ' }, /--why/], [{ why: 'a\nb' }, /--why/], [{}, /it is done/, 'STA-3']]) {
    const d = desk({ github: open }), r = await d.wait(card, x); assert.equal(r.ok, false); assert.match(r.text, why); assert.deepEqual(d.writes, [], String(why));
  }
  const d = desk({ github: open }); assert.equal((await d.wait('STA-1', { on: 'brain#9 and STA-2' })).line, 'Waiting on brain#9 and STA-2: which day? Looked at again on 30 December 2026, 18:00Z if nothing has happened.');
  assert.match((await d.wait('STA-1', { on: 'brain#7' })).text, /I couldn't check brain#7/);
  // Nobody has to make a date up: with none given, it is looked at again in a day.
  for (const on of ['Pax', 'Warwick, Pax']) assert.match((await d.wait('STA-1', { on, until: undefined })).line, /: which day\? Looked at again on 30 December 2026, 13:00Z if nothing has happened\.$/);
  const none = desk(), no = await none.wait('STA-1', { on: 'Warwick', until: undefined }); assert.match(no.text, /no question for Warwick is open/); assert.deepEqual(none.writes, []);
  const q = desk({ approvals: [{ status: 'pending' }] }), w = await q.wait('STA-1', { on: 'Warwick', until: undefined }); assert.equal(w.line, 'Waiting on Warwick: which day?'); assert.match(w.text, /Nobody chases Warwick/); assert.equal(q.writes.length, 1);
  assert.equal((await none.wait('STA-1', { on: 'Warwick', why: 'one press' })).line, 'Waiting on Warwick: one press. Looked at again on 30 December 2026, 18:00Z if nothing has happened.');
});

test("--as finds the key for the board the waiting card is on, by the card's own letters", async t => {
  const root = mkdtempSync(join(tmpdir(), 'waits-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'Keel')); writeFileSync(join(root, 'Keel', 'staple-key.json'), JSON.stringify({ token: 'k' }));
  const d = desk(), other = async (url, init) => (/\/companies\/co$/.test(new URL(url).pathname) ? new Response(JSON.stringify({ issuePrefix: 'OTH' })) : d.deps.fetchImpl(String(url).replace('OTH-1', 'STA-1'), init));
  const args = card => ['wait', card, '--on', 'Pax', '--until', '30 December, 18:00Z', '--why', 'which day?', '--as', 'Keel'], out = { write() {} }, deps = { ...d.deps, fetchImpl: other, env: { STAPLE_AGENT_ROOT: root } };
  assert.equal(await brief(args('OTH-1'), deps, out), 0); assert.equal(d.writes.length, 1); await assert.rejects(brief(args('STA-1'), deps, out), /STA cards belong to another company.*only for OTH\. Nothing is wrong with Keel's key/);
});

// Warwick, 31 Dec 2026: "The whole point of buzz is to wake agents as required".
test('a time that passes wakes nobody, and when the thing really finishes after that its holder is told, once', async () => {
  const w = office({ cards: [kept('A'), kept('STA-9', { status: 'todo', assigneeAgentId: 'mack' })], comments: { A: [said('Waiting on STA-9 until 30 December, 18:00Z: the key')] } });
  await w.pass(); assert.deepEqual([await w.pass(at(30)), await w.pass(at(60))], [[], []]); assert.match((await w.look(at(60))).waits[0].says, /was waiting on STA-9\. .* and nothing has happened/);
  Object.assign(w.cards[1], { status: 'done', completedAt: new Date(at(61)).toISOString() });
  assert.deepEqual(await w.pass(at(62)), ['What your card waited for has happened:\n\n@Keel\n- A (in progress, Keel) was waiting for STA-9, which is done. Carry on with it, or say what it waits for now']); assert.deepEqual(await w.pass(at(63)), []);
});
test('when the agent waited on writes, the holder is told once: with an @ by that ring alone, without one by the wait ending', async () => {
  const start = async () => { const w = office({ cards: [kept('A')], comments: { A: [said(PAX)] } }); await w.pass(); return w; }, write = (w, h, body, by = 'pax') => { w.comments.A.push(on(h, body, by)); w.cards[0].updatedAt = new Date(at(h)).toISOString(); };
  const ended = 'What your card waited for has happened:\n\n@Keel\n- A (in progress, Keel) was waiting for Pax, who has written on it since. Carry on with it, or say what it waits for now', ring = '@Keel\n- Pax wrote to you on A';
  const bare = await start(); write(bare, 2, 'Tuesday.'); assert.deepEqual(await bare.pass(at(3)), [ended]); assert.deepEqual([await bare.pass(at(4)), await bare.pass(at(60))], [[], []]);
  write(bare, 61, 'And bring boots.'); assert.deepEqual(await bare.pass(at(62)), [], 'a second remark is not news'); write(bare, 63, '@Keel and a hat'); assert.deepEqual(await bare.pass(at(64)), [ring], 'a new call by name still is');
  const named = await start(); write(named, 2, '@Keel Tuesday.'); assert.deepEqual(await named.pass(at(3)), [ring]); assert.deepEqual([await named.pass(at(4)), await named.pass(at(60))], [[], []]); assert.equal((await named.look(at(4))).waits[0].key, 'ended A Pax 2026-12-30T18:00:00.000Z', 'and it is on the list until it is picked up');
  const both = await start(); write(both, 2, '@Mack Tuesday.'); assert.deepEqual((await both.pass(at(3))).sort(), ['@Mack\n- Pax wrote to you on A', ended].sort(), 'calling somebody else by name does not count');
  const other = await start(); write(other, 2, 'Lunch.', 'mack'); assert.deepEqual(await other.pass(at(3)), [], 'nor does anybody else writing');
});
test('a wait on two agents ends when both have written, and the holder is told once', async () => {
  const w = office({ cards: [kept('A')], comments: { A: [said('Waiting on Pax and Mack until 30 December, 18:00Z: which day?')] } }), write = (h, body, by) => { w.comments.A.push(on(h, body, by)); w.cards[0].updatedAt = new Date(at(h)).toISOString(); }; await w.pass();
  write(2, '@Keel Tuesday.', 'pax'); assert.deepEqual(await w.pass(at(3)), ['@Keel\n- Pax wrote to you on A']); write(4, 'Fine by me.', 'mack'); assert.match((await w.pass(at(5))).join(), /^What your card waited for has happened:\n\n@Keel\n- A \(in progress, Keel\) was waiting for Pax, who has written on it since, and Mack, who has written on it since\./); assert.deepEqual(await w.pass(at(6)), []);
  w.comments.A.pop(); assert.match((await w.look(at(30))).waits[0].says, /looked at again on 30 December 2026, 18:00Z, and Pax has written on it since/, 'with one still silent when the time passes, it says who wrote');
});
test('a new wait does not carry an earlier one whose time has passed, whoever writes it', async () => {
  for (const me of ['keel', 'marley']) { const d = desk({ me, comments: [said('Waiting on STA-2 until 28 December, 18:00Z: the key', 30)] }), r = await d.wait('STA-1', { on: 'Mack' }); assert.equal(d.writes[0][2].body.split('\n').length, 1, me); assert.match(r.text, /Its wait on STA-2 has ended: it was to be looked at again on 28 December/); }
});
