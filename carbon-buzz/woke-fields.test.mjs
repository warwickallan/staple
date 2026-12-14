// GH-21 (part of #21). The woke line carries who/where (agent, channel, root, from, wokeAt) and never the text, and the
// UNANSWERED line copies those fields from it, so stall-watch can say who has not answered what. Old woke lines
// without the fields still give UNANSWERED. Temp dirs and a pretend Buzz library; nothing real is contacted.
// Run: node --test carbon-buzz/woke-fields.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { recordUnanswered } from './unanswered.mjs';

const bridgePath = join(import.meta.dirname, 'bridge.mjs');
const FROM = '22'.repeat(32);
const ROOM = 'room-1';
const SECRET_TEXT = 'zebra-quartz-7731-unique';
const SYNTHETIC_TOKEN = 'canary-reply-token-9182-unique';

const LIB = `import { appendFileSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
const ROOM = ${JSON.stringify(ROOM)};
const dir = process.env.INJECT_DIR;
mkdirSync(dir, { recursive: true });
const seen = new Set();
function emit(sock, sub, ev) {
  const raw = Buffer.from(JSON.stringify(ev ? ['EVENT', sub, ev] : ['EOSE', sub]));
  for (const fn of [...(sock.listeners.message || [])]) fn(raw);
}
function drain(sock) {
  if (!sock.chat) return;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json') || seen.has(name)) continue;
    seen.add(name);
    emit(sock, 'ch', JSON.parse(readFileSync(join(dir, name), 'utf8')));
    try { unlinkSync(join(dir, name)); } catch {}
  }
}
export function loadIdentity() { return { pk: '11'.repeat(32) }; }
export async function query() { return []; }
export async function publish(_ws, _id, ev) { return { ok: true, id: ev.id || 'posted', msg: '' }; }
export async function connect(_id, { onEvent }) {
  const sock = { readyState: 1, chat: false, listeners: {},
    on(ev, fn) { (this.listeners[ev] ||= []).push(fn); },
    off(ev, fn) { const list = this.listeners[ev]; if (!list) return; const i = list.indexOf(fn); if (i >= 0) list.splice(i, 1); },
    send(raw) {
      const m = JSON.parse(String(raw));
      if (m[0] !== 'REQ') return;
      if (m[2].kinds[0] === 39000) {
        emit(this, m[1], { id: 'room', kind: 39000, pubkey: 'r', tags: [['d', ROOM]], content: '', created_at: 1 });
        emit(this, m[1], null);
      } else if (m[2].kinds[0] === 9) { this.chat = true; emit(this, m[1], null); }
    },
    ping() { for (const fn of this.listeners.pong || []) fn(); },
    terminate() { this.readyState = 3; } };
  sock.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m[1] !== 'ch') return;
    onEvent('ch', m[0] === 'EVENT' ? m[2] : null);
  });
  setInterval(() => drain(sock), 20);
  return sock;
}
`;
const AGENT = `import { appendFileSync } from 'node:fs';
appendFileSync(process.env.WOKE, JSON.stringify(process.argv.at(-1)) + '\\n');
`;

const waitFor = (fn, ms = 8000) => new Promise((resolve, reject) => {
  const end = Date.now() + ms;
  const tick = () => { let v; try { v = fn(); } catch (e) { return reject(e); } if (v) return resolve(v); if (Date.now() > end) return reject(new Error('timed out')); setTimeout(tick, 30); };
  tick();
});

async function withBridge(extraCfg, fn, { seedState } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'carbon-woke-'));
  const [inject, data, outbox, buzz] = ['inject', 'data', 'outbox', 'buzz'].map((d) => { const p = join(root, d); mkdirSync(p, { recursive: true }); return p; });
  writeFileSync(join(buzz, 'lib.mjs'), LIB);
  writeFileSync(join(root, 'agent.mjs'), AGENT);
  writeFileSync(join(root, 'id.txt'), 'fixture-identity');
  if (seedState) writeFileSync(join(data, 'state.json'), JSON.stringify(seedState));
  const wokeFile = join(root, 'woke.txt');
  writeFileSync(join(root, 'cfg.json'), JSON.stringify({ buzzDir: buzz, identity: join(root, 'id.txt'), conversationId: 'conv-1', dataDir: data, outbox,
    agentExe: process.execPath, agentArgs: [join(root, 'agent.mjs')], name: 'Carbon', retryMs: 50, maxRetryMs: 100, reconnectMs: 100, tickMs: 40, ...extraCfg }));
  const proc = spawn(process.execPath, [bridgePath, join(root, 'cfg.json')], {
    env: { ...process.env, INJECT_DIR: inject, WOKE: wokeFile }, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = ''; proc.stderr.on('data', (c) => { err += c; });
  const logFile = join(data, 'log.jsonl');
  const lines = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const wokes = () => (existsSync(wokeFile) ? readFileSync(wokeFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  try {
    await waitFor(() => lines().some((l) => l.ev === 'listening'));
    await fn({ lines, wokes, outbox, raw: () => readFileSync(logFile, 'utf8'), say(id, extraTags = []) {
      writeFileSync(join(inject, id + '.json'), JSON.stringify({ id, kind: 9, pubkey: FROM, created_at: Math.floor(Date.now() / 1000),
        tags: [['h', ROOM], ...extraTags], content: '@Carbon ' + SECRET_TEXT })); } });
  } catch (e) { e.message += '\n' + err; throw e; } finally {
    if (proc.exitCode == null) proc.kill();
    await new Promise((r) => (proc.exitCode != null ? r() : proc.once('exit', r)));
    rmSync(root, { recursive: true, force: true });
  }
}

const ID = 'ab'.repeat(32);
const ROOT = 'cd'.repeat(32);

test('the woke line has agent, channel, root, from and wokeAt, and never the message text', () => withBridge({}, async (b) => {
  b.say(ID);
  await waitFor(() => b.lines().some((l) => l.ev === 'woke'));
  const woke = b.lines().find((l) => l.ev === 'woke');
  assert.equal(woke.id, ID);
  assert.equal(woke.agent, 'Carbon');
  assert.equal(woke.channel, ROOM);
  assert.equal(woke.root, ID, 'a message that is not in a thread is its own root');
  assert.equal(woke.from, FROM);
  assert.ok(Number.isFinite(Date.parse(woke.wokeAt)), 'wokeAt is an ISO time');
  assert.equal(b.raw().includes(SECRET_TEXT), false, 'the log never holds the message text');
}));

test('a woke for a message inside a thread records the thread root', () => withBridge({}, async (b) => {
  b.say(ID, [['e', ROOT, '', 'root']]);
  await waitFor(() => b.lines().some((l) => l.ev === 'woke'));
  assert.equal(b.lines().find((l) => l.ev === 'woke').root, ROOT);
}));

test('the UNANSWERED line copies agent, channel, root, from and wokeAt from the woke line', () => withBridge({ unansweredMinutes: 0.001 }, async (b) => {
  b.say(ID);
  await waitFor(() => b.lines().some((l) => l.ev === 'UNANSWERED'));
  const woke = b.lines().find((l) => l.ev === 'woke');
  const un = b.lines().find((l) => l.ev === 'UNANSWERED');
  for (const k of ['agent', 'channel', 'root', 'from', 'wokeAt']) { assert.ok(woke[k], 'woke has ' + k); assert.equal(un[k], woke[k], k); }
  assert.equal(un.id, ID);
  assert.equal(b.raw().includes(SECRET_TEXT), false);
}));

test('an old woke line without the new fields still gives an UNANSWERED line, with no fields invented', () => {
  const text = JSON.stringify({ at: '2026-12-14T08:00:00.000Z', ev: 'woke', id: ID }) + '\n';
  const out = [];
  recordUnanswered({ text, nowMs: Date.parse('2026-12-14T09:00:00.000Z'), minutes: 10, append: (i) => out.push(i) });
  assert.deepEqual(out, [{ ev: 'UNANSWERED', id: ID, minutes: 10 }]);
});

test('new woke fields are copied, and nothing else (no text) is', () => {
  const text = JSON.stringify({ at: '2026-12-14T08:00:00.000Z', ev: 'woke', id: ID, agent: 'Carbon', channel: ROOM, root: ROOT, from: FROM,
    wokeAt: '2026-12-14T08:00:00.000Z', text: SECRET_TEXT }) + '\n';
  const out = [];
  recordUnanswered({ text, nowMs: Date.parse('2026-12-14T09:00:00.000Z'), minutes: 10, append: (i) => out.push(i) });
  assert.deepEqual(out, [{ ev: 'UNANSWERED', id: ID, minutes: 10, agent: 'Carbon', channel: ROOM, root: ROOT, from: FROM, wokeAt: '2026-12-14T08:00:00.000Z' }]);
});

test('a planted synthetic reply token never appears in log.jsonl across woke, UNANSWERED, posted, or rejected', () => {
  const seedState = {
    cursor: Math.floor(Date.now() / 1000),
    seen: [ID],
    pending: [{ id: ID, root: ID, from: FROM, channel: ROOM, text: '@Carbon ' + SECRET_TEXT, tries: 0, token: SYNTHETIC_TOKEN }],
    wakes: [],
    tokens: {},
    used: {},
    inflight: {},
    noticed: {},
  };
  return withBridge({ unansweredMinutes: 0.001 }, async (b) => {
    await waitFor(() => b.lines().some((l) => l.ev === 'UNANSWERED' && l.id === ID));
    assert.equal(b.wokes().some((w) => w.includes(SYNTHETIC_TOKEN)), true, 'the wake prompt received the synthetic reply token');

    writeFileSync(join(b.outbox, 'reply.json'), JSON.stringify({ channel: ROOM, replyTo: ID, token: SYNTHETIC_TOKEN, text: 'synthetic reply' }));
    await waitFor(() => b.lines().some((l) => l.ev === 'posted' && l.replyTo === ID));

    writeFileSync(join(b.outbox, 'reuse.json'), JSON.stringify({ channel: ROOM, replyTo: ID, token: SYNTHETIC_TOKEN, text: 'reused reply' }));
    await waitFor(() => b.lines().some((l) => l.ev === 'rejected'));

    b.say(ROOT);
    await waitFor(() => b.lines().some((l) => l.ev === 'woke' && l.id === ROOT));
    const liveToken = b.wokes().at(-1)?.match(/"token":"([^"]+)"/)?.[1];
    assert.ok(liveToken && liveToken.length > 0, 'the live wake prompt carried a reply token');

    const raw = b.raw();
    assert.equal(raw.includes(SYNTHETIC_TOKEN), false, 'the log never holds the synthetic reply token');
    assert.equal(raw.includes(liveToken), false, 'the log never holds the live reply token');
    assert.equal(raw.includes(SECRET_TEXT), false, 'the log never holds the message text');
  }, { seedState });
});

test('recordUnanswered never copies a reply token from a woke line', () => {
  const text = JSON.stringify({ at: '2026-12-14T08:00:00.000Z', ev: 'woke', id: ID, agent: 'Carbon', channel: ROOM, root: ROOT, from: FROM,
    wokeAt: '2026-12-14T08:00:00.000Z', token: SYNTHETIC_TOKEN, text: SECRET_TEXT }) + '\n';
  const out = [];
  recordUnanswered({ text, nowMs: Date.parse('2026-12-14T09:00:00.000Z'), minutes: 10, append: (i) => out.push(i) });
  assert.deepEqual(out, [{ ev: 'UNANSWERED', id: ID, minutes: 10, agent: 'Carbon', channel: ROOM, root: ROOT, from: FROM, wokeAt: '2026-12-14T08:00:00.000Z' }]);
  assert.equal(JSON.stringify(out).includes(SYNTHETIC_TOKEN), false);
});
