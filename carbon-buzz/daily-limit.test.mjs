// GH-312. What people are told when an agent is near or at its daily limit: a held message says when it will be picked up,
// and Mack and Marley hear about it once. Pretend Buzz library and temp folders. Run: node --test carbon-buzz/daily-limit.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { NOTICE_TAG, dailyHeldText, dailyHolds, dueAt, isBridgeNotice, limitWarningConfig, limitWarningDue, limitWarningText } from './notices.mjs';

const HOUR = 3600000, DAY = 24 * HOUR, MIN = 60000;
const T = Date.parse('2026-12-21T05:07:00Z');
const base = { now: T, ahead: 0, maxWakes: 12, windowMs: 10 * MIN, maxPerDay: 4 };

// ---- the time ----
test('daily limit: each message takes the slot of the next wake to turn 24 hours old, in queue order', () => {
  const wakes = [T - 20 * HOUR, T - 23 * HOUR, T - 2 * HOUR, T - HOUR];   // not in order on purpose
  assert.equal(dueAt({ ...base, wakes }), T + HOUR);
  assert.equal(dueAt({ ...base, wakes, ahead: 1 }), T + 4 * HOUR);
  assert.equal(dueAt({ ...base, wakes, ahead: 2 }), T + 22 * HOUR);
  assert.equal(dueAt({ ...base, wakes, ahead: 4 }), T + HOUR + DAY, 'the fifth waits for the first held message to turn 24 hours old');
});
test('short limit: the slot of the wake that turns 10 minutes old, and both limits count together', () => {
  const wakes = [T - 9 * MIN, T - 8 * MIN];
  assert.equal(dueAt({ ...base, wakes, maxWakes: 2, maxPerDay: 100 }), T + MIN);
  assert.equal(dueAt({ ...base, wakes, maxWakes: 2, maxPerDay: 100, ahead: 2 }), T + 11 * MIN);
  // The daily limit frees two slots at once, but only one may go in each 10 minutes.
  assert.equal(dueAt({ ...base, wakes: [T - 23 * HOUR, T - 23 * HOUR], maxPerDay: 2, maxWakes: 1, ahead: 1 }), T + HOUR + 10 * MIN);
});
test('a free slot is due now, and a limit of 0 has no time', () => {
  assert.equal(dueAt({ ...base, wakes: [] }), T);
  assert.equal(dueAt({ ...base, wakes: [], maxPerDay: 0 }), null);
});
test('which limit holds it: a short wait is not the daily limit, unless the messages ahead use up the day', () => {
  const wakes = [T - 9 * MIN, T - 8 * MIN];
  assert.equal(dailyHolds({ ...base, wakes, maxWakes: 2, maxPerDay: 4 }, 2), false);
  assert.equal(dailyHolds({ ...base, wakes, maxWakes: 2, maxPerDay: 4, ahead: 1 }, 2), false);
  assert.equal(dailyHolds({ ...base, wakes, maxWakes: 2, maxPerDay: 4, ahead: 2 }, 2), true);
  assert.equal(dailyHolds({ ...base, wakes, maxWakes: 2, maxPerDay: 2 }, 2), true);
});
test('the words: the limit, used of how many, the time in UTC rounded up, and no @', () => {
  const t = dailyHeldText('@Gravity', { queueAhead: 3, used: 100, maxPerDay: 100, due: Date.parse('2026-12-21T08:41:01Z') });
  assert.equal(t, 'queued, 3 ahead. Gravity has reached its daily limit (100 of 100 wakes used in 24 hours). This message is due to be picked up at 2026-12-21 08:42 UTC. It is kept, so there is no need to send it again.');
  assert.match(dailyHeldText('Gravity', { queueAhead: 3, used: 98, maxPerDay: 100, due: T }), /will reach its daily limit before this one \(98 of 100/);
});

// ---- the warnings ----
test('warnings: near from 80%, full at the limit, each once in 24 hours, and no near after a full', () => {
  const due = (used, told, now = T) => limitWarningDue({ used, maxPerDay: 150, told, now });
  assert.equal(due(119, {}), null);
  assert.equal(due(120, {}), 'near');
  assert.equal(due(149, { near: T - DAY + 1 }), null);
  assert.equal(due(149, { near: T - DAY }), 'near');
  assert.equal(due(150, { near: T }), 'full');
  assert.equal(due(150, { near: T, full: T - DAY + 1 }), null);
  assert.equal(due(149, { full: T - HOUR }), null, 'a slot freeing after a full is not news');
  assert.equal(due(150, { full: T - DAY }), 'full');
  assert.equal(limitWarningDue({ used: 5, maxPerDay: 0, told: {}, now: T }), null);
});
test('a warning names only the people it is for, whatever the agent is called', () => {
  const t = limitWarningText('full', ['Mack', 'Marley'], 'Gra@vity', { used: 150, maxPerDay: 150, waiting: 2, frees: T });
  assert.deepEqual(t.match(/@\w+/g), ['@Mack', '@Marley']);
  assert.match(t, /150 of 150 wakes used in 24 hours\. 2 waiting\. The next wake frees up at 2026-12-21 05:07 UTC/);
});
test('warning settings: defaults, own names, and nonsense refused', () => {
  assert.deepEqual(limitWarningConfig({}), { names: ['Mack', 'Marley'], room: 'staple' });
  assert.deepEqual(limitWarningConfig({ limitWarning: { room: 'ops' } }), { names: ['Mack', 'Marley'], room: 'ops' });
  for (const w of [{ names: [] }, { names: ['a b'] }, { names: 'Mack' }, { room: '' }]) assert.throws(() => limitWarningConfig({ limitWarning: w }), /limitWarning/);
});

// ---- the real bridge ----
const A = '22'.repeat(32), B = '33'.repeat(32);
const ROOM = 'room-1', OPS = 'room-ops';
const LIB = `import { appendFileSync, existsSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
const dir = process.env.INJECT_DIR, ROOMS = JSON.parse(process.env.ROOMS);
const emit = (sock, sub, ev) => { const raw = Buffer.from(JSON.stringify(ev ? ['EVENT', sub, ev] : ['EOSE', sub])); for (const fn of [...(sock.listeners.message || [])]) fn(raw); };
export function loadIdentity() { return { pk: '11'.repeat(32) }; }
export async function query() { return []; }
export async function publish(_ws, _id, ev) {
  const id = createHash('sha256').update(JSON.stringify([ev.created_at, ev.tags, ev.content])).digest('hex');
  const refused = existsSync(process.env.REFUSE_FILE);
  appendFileSync(process.env.POSTS, JSON.stringify({ ...ev, id, refused }) + '\\n');
  return refused ? { ok: false, id, msg: 'timeout' } : { ok: true, id, msg: '' };
}
export async function connect(_id, { onEvent }) {
  const sock = { readyState: 1, chat: false, listeners: {},
    on(ev, fn) { (this.listeners[ev] ||= []).push(fn); },
    off(ev, fn) { const l = this.listeners[ev] || [], i = l.indexOf(fn); if (i >= 0) l.splice(i, 1); },
    send(raw) { const m = JSON.parse(String(raw)); if (m[0] !== 'REQ') return;
      if (m[2].kinds[0] === 39000) { for (const [d, name] of Object.entries(ROOMS)) emit(this, m[1], { kind: 39000, tags: [['d', d], ['name', name]] }); emit(this, m[1], null); }
      else if (m[2].kinds[0] === 9) { this.chat = true; emit(this, m[1], null); } },
    ping() { for (const fn of this.listeners.pong || []) fn(); },
    terminate() { this.readyState = 3; } };
  sock.on('message', (raw) => { const m = JSON.parse(raw.toString()); if (m[1] === 'ch') onEvent('ch', m[0] === 'EVENT' ? m[2] : null); });
  setInterval(() => { if (sock.chat) for (const f of readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) {
    const ev = JSON.parse(readFileSync(join(dir, f), 'utf8')); unlinkSync(join(dir, f)); emit(sock, 'ch', ev); } }, 20);
  return sock;
}
`;
const AGENT = `import { appendFileSync } from 'node:fs'; appendFileSync(process.env.WOKE, JSON.stringify(process.argv.at(-1)) + '\\n');`;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 8000) { for (const end = Date.now() + ms; Date.now() < end; await pause(30)) if (fn()) return; throw new Error('timed out: ' + what); }
const lines = (f) => existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
let seq = 0;

// wakesAgo: how long ago each earlier wake was, as if the bridge had been running for a day.
async function withBridge({ wakesAgo = [], cfg = {}, rooms = { [ROOM]: 'mabel', [OPS]: 'staple' }, state = {} }, fn) {
  const root = mkdtempSync(join(tmpdir(), 'daily-limit-')), at = (n) => join(root, n);
  for (const d of ['inject', 'data', 'outbox', 'buzz']) mkdirSync(at(d));
  writeFileSync(at('buzz/lib.mjs'), LIB); writeFileSync(at('agent.mjs'), AGENT); writeFileSync(at('id.txt'), 'fixture');
  writeFileSync(at('data/state.json'), JSON.stringify({ cursor: Math.floor(Date.now() / 1000), wakes: wakesAgo.map((ms) => Date.now() - ms), ...state }));
  writeFileSync(at('cfg.json'), JSON.stringify({ buzzDir: at('buzz'), identity: at('id.txt'), conversationId: 'conv-1', dataDir: at('data'), outbox: at('outbox'),
    agentExe: process.execPath, agentArgs: [at('agent.mjs')], name: 'Carbon', maxWakes: 12, wakeWindowMs: 10 * MIN, maxPerDay: 3, retryMs: 50, maxRetryMs: 100, reconnectMs: 100, tickMs: 40, ...cfg }));
  let proc, err = '', starts = 0;
  const b = {
    posts: () => lines(at('posts.jsonl')), taken: () => b.posts().filter((p) => !p.refused),
    held: () => b.taken().filter((p) => /daily limit/.test(p.content) && !/@/.test(p.content)), warnings: () => b.taken().filter((p) => /@Mack/.test(p.content)),
    wakes: () => lines(at('woke.jsonl')), logs: () => lines(at('data/log.jsonl')),
    state: () => JSON.parse(readFileSync(at('data/state.json'), 'utf8')), writeState: (s) => writeFileSync(at('data/state.json'), JSON.stringify(s)),
    refuse: (on) => on ? writeFileSync(at('refuse'), '1') : rmSync(at('refuse'), { force: true }),
    emit(ev) { writeFileSync(join(at('inject'), String(++seq).padStart(5, '0') + '.json'), JSON.stringify(ev)); return ev; },
    say: (text, from = A, tags = []) => b.emit({ id: Buffer.from(text).toString('hex').padEnd(64, '0').slice(0, 64), kind: 9, pubkey: from, created_at: Math.floor(Date.now() / 1000), tags: [['h', ROOM], ...tags], content: '@Carbon ' + text }),
    async start() {
      proc = spawn(process.execPath, [join(import.meta.dirname, 'bridge.mjs'), at('cfg.json')], { stdio: ['ignore', 'ignore', 'pipe'],
        env: { ...process.env, INJECT_DIR: at('inject'), WOKE: at('woke.jsonl'), POSTS: at('posts.jsonl'), REFUSE_FILE: at('refuse'), ROOMS: JSON.stringify(rooms) } });
      proc.stderr.on('data', (c) => { err += c; });
      const n = ++starts; await until(() => b.logs().filter((l) => l.ev === 'listening').length >= n, 'listening');
    },
    async stop() { if (!proc || proc.exitCode != null) return; const gone = new Promise((r) => proc.once('exit', r)); proc.kill(); await gone; },
  };
  try { await b.start(); await fn(b); } catch (e) { e.message += '\n' + err; throw e; } finally { await b.stop(); rmSync(root, { recursive: true, force: true }); }
}
const replyTo = (p) => p.tags.find((t) => t[0] === 'e')?.[1];
const room = (p) => p.tags.find((t) => t[0] === 'h')[1];
const timeIn = (p) => Date.parse(p.content.match(/picked up at (\S+ \S+) UTC/)[1].replace(' ', 'T') + ':00Z');
const near = (got, want) => assert.ok(got >= want - 5000 && got <= want + MIN + 5000, `${new Date(got).toISOString()} is not just after ${new Date(want).toISOString()}`);

test('held by the daily limit: every message is answered in its own thread with its own time, the second from one sender too', () =>
  withBridge({ wakesAgo: [23 * HOUR, 20 * HOUR, 2 * HOUR] }, async (b) => {
    const t0 = Date.now(), a1 = b.say('a-one'), a2 = b.say('a-two'), b1 = b.say('b-one', B);
    await until(() => b.held().length === 3, 'three answers'); await pause(300);
    assert.equal(b.held().length, 3);
    for (const [i, [m, due]] of [[a1, HOUR], [a2, 4 * HOUR], [b1, 22 * HOUR]].entries()) {
      const p = b.held().find((x) => replyTo(x) === m.id);
      assert.ok(p, 'no answer for message ' + i);
      assert.match(p.content, new RegExp(`^queued, ${i} ahead\\. Carbon has reached its daily limit \\(3 of 3 wakes used in 24 hours\\)`));
      near(timeIn(p), t0 + due); assert.equal(room(p), ROOM); assert.ok(isBridgeNotice(p));
    }
    assert.deepEqual(b.state().queued.map((q) => q.id), [a1.id, a2.id, b1.id]);
    assert.equal(b.wakes().length, 0);
  }));

test('a short wait still reads as it did, once for each sender', () =>
  withBridge({ wakesAgo: [5 * MIN], cfg: { maxWakes: 1, maxPerDay: 100 } }, async (b) => {
    b.say('a-one'); b.say('a-two');
    await until(() => b.logs().filter((l) => l.ev === 'capped').length === 2, 'both held'); await pause(300);
    assert.deepEqual(b.posts().map((p) => p.content), ['queued, 0 ahead — will pick up when a slot frees.']);
  }));

test('nothing is lost over a restart at the limit: same order, no second answer, delivered when wakes turn 24 hours old', () =>
  withBridge({ wakesAgo: [23 * HOUR, 20 * HOUR, 2 * HOUR] }, async (b) => {
    b.say('first'); b.say('second');
    await until(() => b.held().length === 2 && b.warnings().length === 1, 'answers and the warning');
    await b.stop(); await b.start(); await pause(400);
    assert.equal(b.held().length, 2); assert.equal(b.warnings().length, 1); assert.equal(b.wakes().length, 0);
    await b.stop(); const s = b.state(); s.wakes[0] -= HOUR + 5000; s.wakes[1] -= 4 * HOUR + 5000; b.writeState(s); await b.start();
    await until(() => b.wakes().length === 2, 'both delivered');
    assert.match(b.wakes()[0], /@Carbon first/); assert.match(b.wakes()[1], /@Carbon second/);
  }));

test('an answer the relay did not take is tried again as the same event, over a restart too', () =>
  withBridge({ wakesAgo: [HOUR, HOUR, HOUR] }, async (b) => {
    b.refuse(true); const m = b.say('held');
    await until(() => b.posts().filter((p) => replyTo(p) === m.id).length >= 2, 'tries');
    await b.stop(); b.refuse(false); await b.start();
    await until(() => b.held().length === 1 && b.warnings().length === 1, 'posted at last'); await pause(300);
    assert.equal(new Set(b.posts().filter((p) => replyTo(p) === m.id).map((p) => p.id)).size, 1);
    assert.equal(new Set(b.posts().filter((p) => /@Mack/.test(p.content)).map((p) => p.id)).size, 1);
    assert.equal(b.held().length, 1); assert.equal(b.state().notes.length, 0);
  }));

test('80% then the limit: Mack and Marley are told once each, in their room, and not again after a restart', () =>
  withBridge({ wakesAgo: [HOUR, HOUR, HOUR], cfg: { maxPerDay: 5 } }, async (b) => {
    await pause(200); assert.equal(b.warnings().length, 0, '3 of 5 is not near');
    b.say('four'); await until(() => b.warnings().length === 1, 'the 80% warning');
    assert.match(b.warnings()[0].content, /^@Mack @Marley Carbon has used 4 of its 5 wakes/);
    b.say('five'); await until(() => b.warnings().length === 2, 'the limit warning');
    assert.match(b.warnings()[1].content, /^@Mack @Marley Carbon has reached its daily limit: 5 of 5/);
    for (const w of b.warnings()) { assert.equal(room(w), OPS); assert.equal(replyTo(w), undefined); assert.ok(isBridgeNotice(w)); }
    b.say('six'); b.say('seven'); await until(() => b.held().length === 2, 'held');
    await until(() => b.state().pending.length === 0, 'saved'); await b.stop(); await b.start(); await pause(400);
    assert.equal(b.warnings().length, 2);
  }));

test('no room of that name: the warning goes to the room the last message came from', () =>
  withBridge({ wakesAgo: [HOUR, HOUR], cfg: { maxPerDay: 3 }, rooms: { other: 'other', [ROOM]: 'mabel' }, state: { limitTold: { near: Date.now() } } }, async (b) => {
    b.say('third'); await until(() => b.warnings().length === 1, 'the warning'); assert.equal(room(b.warnings()[0]), ROOM);
  }));

test('no loop: a bridge wakes for no notice, even one that names its agent, but still wakes for a person', () =>
  withBridge({ cfg: { maxPerDay: 100 } }, async (b) => {
    const texts = [limitWarningText('near', ['Carbon'], 'Gravity', { used: 4, maxPerDay: 5 }), limitWarningText('full', ['Carbon'], 'Gravity', { used: 5, maxPerDay: 5, waiting: 0, frees: T }), '@Carbon ' + dailyHeldText('Gravity', { queueAhead: 0, used: 5, maxPerDay: 5, due: T })];
    for (const [i, content] of texts.entries()) b.emit({ id: String(i).repeat(64), kind: 9, pubkey: B, created_at: Math.floor(Date.now() / 1000), tags: [['h', ROOM], ['p', '11'.repeat(32)], [...NOTICE_TAG]], content });
    b.say('real one'); await until(() => b.wakes().length === 1, 'the real mention'); await pause(300);
    assert.equal(b.wakes().length, 1); assert.match(b.wakes()[0], /real one/); assert.equal(b.posts().length, 0);
  }));
