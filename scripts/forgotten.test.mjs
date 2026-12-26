import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { main, readChat, report, stoppedCards, typed } from './forgotten.mjs';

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
  assert.match(await list([said()]), /STA-8 Pond \| waits on WARWICK: which day\?/);
  assert.match(await list([said({ body: 'Unblock owner: Moss. Waiting on Moss: the liner' })]), /STA-8 Pond \| waits on an agent: Waiting on Moss: the liner/);
  assert.match(await list([said(), said({ body: 'Unblock owner: Fern. Waiting on Warwick: how deep?' })]), /WARWICK: how deep\?/, 'the last one said');
  for (const m of [[], [said({ authorAgentId: 'x' })], [said({ deletedAt: ago(0) })], [said({ createdAt: ago(9 * HOUR) })]]) assert.match(await list(m), /STA-8 Pond \| who it waits on is not filled in/);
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
  return { root, out, key };
}
const cards = [
  { id: 'p', identifier: 'STA-1', title: 'Shed', status: 'blocked', updatedAt: ago(HOUR), unblockDescriptor: { owner: { agentId: 'x' }, action: 'More nails' } },
  { id: 'q', identifier: 'STA-2', title: 'Gate', status: 'blocked', updatedAt: ago(HOUR), unblockDescriptor: { owner: { userId: 'w' }, action: 'Pick a colour' } },
  { id: 's', identifier: 'STA-4', title: 'Fence', status: 'blocked', updatedAt: ago(HOUR), unblockDescriptor: { owner: { agentId: 'x' }, action: 'Waiting on Warwick: high or low' } },
  { id: 'u', identifier: 'STA-5', title: 'Path', status: 'blocked', updatedAt: ago(HOUR), unblockDescriptor: null },
  { id: 'r', identifier: 'STA-7', title: 'Zebra house', visibility: 'private', status: 'in_progress', updatedAt: ago(5 * DAY) },
];
const board = async (url) => ({ ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify(/agents\/me/.test(url) ? { companyId: 'c' } : cards), json: async () => [] });

test('the list goes to the one folder, the screen shows counts, and private words stay out of both', async (t) => {
  const { root, out, key } = world(t), said = [];
  assert.equal(await main(['--key', key], { root, out, now: NOW, env: {}, fetchImpl: board, say: (s) => said.push(s) }), 0);
  const [file] = readdirSync(out).filter(f => f.endsWith('.md')), text = readFileSync(join(out, file), 'utf8');
  assert.match(text, /Fern the gardener: please paint the shed door green/);
  assert.match(text, /Alfie: \(private chat, words left out\)/);
  assert.match(text, /Travers: \(private chat, words left out\)/);
  assert.match(text, /Warwick typed in the last 24 hours: 5\. A card was named after 1, 1 were only a few words, and 3 are listed/);
  assert.ok(text.indexOf('NOT here: the Hermes agents, GPT') < text.indexOf('## '), 'what it cannot see is said before the list');
  assert.match(text, /STA-2 Gate \| waits on WARWICK: Pick a colour\n- STA-4 Fence \| waits on WARWICK: high or low\n- STA-1 Shed \| waits on an agent: More nails\n- STA-5 Path \| who it waits on is not filled in: read the card/);
  assert.match(text, /STA-7 \(private\) \(last moved/);
  assert.match(text, /- Moss: \d\d:\d\dZ STA-3/);
  assert.doesNotMatch(text, /Zebra|Secret|CAP questions|move the bins/);
  assert.doesNotMatch(said.join('\n'), /shed|Zebra|Gate/i);
  assert.match(said[0], /^3 of 5 messages/);
});

test('a board that cannot be read is said plainly, and the messages are still listed', async (t) => {
  const { root, out, key } = world(t), said = [];
  assert.equal(await main(['--key', key], { root, out, now: NOW, env: {}, fetchImpl: async () => { throw new Error('off'); }, say: (s) => said.push(s) }), 1);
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
