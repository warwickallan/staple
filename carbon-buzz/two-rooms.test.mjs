// GH-298. One bridge serves every Buzz room its agent is a member of: a mention in either room wakes the agent, and the
// reply, the finish message and the "no answer" notice go back to the room (and thread) the mention came from.
// Real bridge process, temp dirs, a pretend Buzz library and a pretend agent. Nothing real is contacted.
// Run: node --test carbon-buzz/two-rooms.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const FROM = '22'.repeat(32), A = 'room-staple', B = 'room-mabel', NOT_MINE = 'room-other';

// The pretend relay delivers a message only if its room is in the bridge's own '#h' subscription, as the real one does.
const LIB = `import { appendFileSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
let n = 0;
export function loadIdentity() { return { pk: '11'.repeat(32) }; }
export async function query() { return []; }
export async function publish(_ws, _id, ev) {
  const id = (++n).toString(16).padStart(64, 'e');
  appendFileSync(process.env.PUB, JSON.stringify({ ...ev, id }) + '\\n');
  return { ok: true, id, msg: '' };
}
export async function connect(_id, { onEvent }) {
  const on = {}; let rooms = null;
  const emit = (m) => { for (const fn of [...(on.message || [])]) fn(Buffer.from(JSON.stringify(m))); if (m[1] === 'ch') onEvent('ch', m[0] === 'EVENT' ? m[2] : null); };
  const sock = { readyState: 1, on(e, fn) { (on[e] ||= []).push(fn); }, off(e, fn) { on[e] = (on[e] || []).filter((x) => x !== fn); },
    send(raw) { const [type, sub, f] = JSON.parse(String(raw)); if (type !== 'REQ') return;
      if (f.kinds[0] === 39000) for (const d of JSON.parse(process.env.ROOMS)) emit(['EVENT', sub, { kind: 39000, tags: [['d', d], ['name', d.replace('room-', '')]] }]);
      else rooms = f['#h'];
      emit(['EOSE', sub]); },
    ping() { for (const fn of on.pong || []) fn(); }, terminate() { this.readyState = 3; } };
  setInterval(() => { if (!rooms) return;
    for (const f of readdirSync(process.env.INJECT).filter((x) => x.endsWith('.json')).sort()) {
      const p = join(process.env.INJECT, f); let ev; try { ev = JSON.parse(readFileSync(p, 'utf8')); } catch { continue; }
      unlinkSync(p); if (rooms.includes(ev.tags.find((t) => t[0] === 'h')[1])) emit(['EVENT', 'ch', ev]); } }, 20);
  return sock;
}
`;
const AGENT = `import { appendFileSync } from 'node:fs';
appendFileSync(process.env.WOKE, JSON.stringify(process.argv.at(-1)) + '\\n');
`;
const jsonl = (f) => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const waitFor = async (fn, what, ms = 8000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 30))) { const v = fn(); if (v) return v; } throw new Error('timed out: ' + what); };
const room = (ev) => ev.tags.find((t) => t[0] === 'h')[1], thread = (ev) => ev.tags.find((t) => t[0] === 'e')?.[1];

async function withBridge({ rooms, cfg = {} }, fn) {
  const root = mkdtempSync(join(tmpdir(), 'carbon-298-')), at = (n) => join(root, n);
  for (const d of ['inject', 'data', 'outbox', 'buzz']) mkdirSync(at(d));
  writeFileSync(join(at('buzz'), 'lib.mjs'), LIB); writeFileSync(at('agent.mjs'), AGENT); writeFileSync(at('id.txt'), 'fixture');
  // The same shape of config as today: no room is named in it.
  writeFileSync(at('cfg.json'), JSON.stringify({ buzzDir: at('buzz'), identity: at('id.txt'), conversationId: 'conv-1', dataDir: at('data'), outbox: at('outbox'),
    agentExe: process.execPath, agentArgs: [at('agent.mjs')], name: 'Carbon', retryMs: 50, tickMs: 40, ...cfg }));
  const proc = spawn(process.execPath, [join(import.meta.dirname, 'bridge.mjs'), at('cfg.json')],
    { env: { ...process.env, INJECT: at('inject'), WOKE: at('woke'), PUB: at('pub'), ROOMS: JSON.stringify(rooms) }, stdio: 'ignore' });
  const lines = () => jsonl(join(at('data'), 'log.jsonl')); let k = 0;
  try {
    await waitFor(() => lines().some((l) => l.ev === 'listening'), 'listening');
    await fn({ lines, wakes: () => jsonl(at('woke')), posts: () => jsonl(at('pub')),
      say(id, h) { const f = at(`inject/${++k}`); writeFileSync(f + '.json', JSON.stringify({ id, kind: 9, pubkey: FROM, created_at: Math.floor(Date.now() / 1000), tags: [['h', h]], content: '@Carbon please check' })); },
      reply(name, o) { writeFileSync(at(`outbox/${name}.json`), JSON.stringify(o)); } });
  } finally {
    const gone = new Promise((r) => proc.once('exit', r)); if (proc.exitCode == null) { proc.kill(); await gone; }
    rmSync(root, { recursive: true, force: true });
  }
}
const form = (wake) => JSON.parse(wake.match(/\{"channel".*?"text":"your reply"\}/)[0]);
const ID_A = 'aa'.repeat(32), ID_B = 'bb'.repeat(32), ID_X = 'cc'.repeat(32);

test('a mention in either room wakes the agent, and each reply and finish message goes back to its own room and thread', () =>
  withBridge({ rooms: [A, B] }, async (b) => {
    assert.equal(b.lines().find((l) => l.ev === 'listening').rooms, 2);
    b.say(ID_A, A); await waitFor(() => b.wakes().length === 1, 'the first wake');
    b.say(ID_B, B); await waitFor(() => b.wakes().length === 2, 'the second wake');
    const [a, m] = b.wakes().map(form);
    assert.deepEqual([a.channel, m.channel], [A, B]);
    assert.match(b.wakes()[1], /Buzz room "mabel" \(room-mabel\)/, 'the wake names the room');
    // Answered out of order, and with the wrong room written in the file: the wake's own room wins.
    b.reply('m', { ...m, channel: A, text: 'mabel answer' }); await waitFor(() => b.posts().length === 1, 'the mabel reply');
    b.reply('a', { ...a, channel: B, text: 'staple answer' }); await waitFor(() => b.posts().length === 2, 'the staple reply');
    b.reply('m2', { token: m.token, text: 'mabel done', finish: true }); await waitFor(() => b.posts().length === 3, 'the finish message');
    assert.deepEqual(b.posts().map((p) => [p.content, room(p), thread(p)]),
      [['mabel answer', B, ID_B], ['staple answer', A, ID_A], ['mabel done', B, ID_B]]);
  }));

test('no answer: the notice goes to the room the mention came from', () =>
  withBridge({ rooms: [A, B], cfg: { unansweredMinutes: 0.002 } }, async (b) => {
    b.say(ID_B, B); await waitFor(() => b.posts().length === 1, 'the notice');
    assert.match(b.posts()[0].content, /^No answer from Carbon/);
    assert.deepEqual([room(b.posts()[0]), thread(b.posts()[0])], [B, ID_B]);
  }));

test('a room the agent is not in wakes nobody', () => withBridge({ rooms: [A, B] }, async (b) => {
  b.say(ID_X, NOT_MINE); b.say(ID_B, B);
  await waitFor(() => b.wakes().length === 1, 'the wake');
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(b.wakes().map((w) => form(w).channel), [B]);
}));
