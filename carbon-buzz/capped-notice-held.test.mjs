// GH-22 (PR 112 reconcile with PR 107). A capped mention that 107 HOLDS (st.held) gets no notice, because it will be
// delivered; only a mention 107 DROPS (an older held one replaced by a newer one) gets 112's notice, once per sender per window.
// Temp dirs and a pretend Buzz library, like cooldown-overlap.test.mjs. Run: node --test carbon-buzz/capped-notice-held.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const bridgePath = join(import.meta.dirname, 'bridge.mjs');
const A = '22'.repeat(32);
const B = '33'.repeat(32);
const ROOM = 'room-1';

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
    const ev = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    emit(sock, 'ch', ev);
    try { unlinkSync(join(dir, name)); } catch {}
  }
}
export function loadIdentity() { return { pk: '11'.repeat(32) }; }
export async function query() { return []; }
export async function publish(_ws, _id, ev) {
  appendFileSync(process.env.POSTS, JSON.stringify(ev) + '\\n');
  return { ok: true, id: ev.id || 'posted', msg: '' };
}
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

const AGENT = `import { appendFileSync, existsSync } from 'node:fs';
const hold = process.env.HOLD || '';
const started = process.env.STARTED || '';
const woke = process.env.WOKE;
if (started) appendFileSync(started, 'start\\n');
const wait = () => new Promise((r) => setTimeout(r, 20));
while (hold && existsSync(hold)) await wait();
appendFileSync(woke, process.argv.at(-1) + '\\n');
`;

function mention(text, from) {
  return { id: Buffer.from(text).toString('hex').padEnd(64, '0').slice(0, 64), kind: 9, pubkey: from, created_at: Math.floor(Date.now() / 1000), tags: [['h', ROOM]], content: '@Carbon ' + text };
}
let seq = 0;
const idOf = (text) => mention(text, A).id;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const replyTo = (n) => n.tags.find((t) => t[0] === 'e')?.[1];

// maxWakes 1 and a 4 s window: the first mention uses the only slot, everything after is capped until it frees.
async function capped(fn) {
  const b = start({ maxWakes: 1, wakeWindowMs: 4000 });
  try {
    await b.listening();
    b.say('fill', B); await waitFor(() => b.wakes().includes('fill'));
    await fn(b);
  } catch (error) { error.message += '\n' + b.stderr(); throw error; } finally { await b.stop(); }
}

function waitFor(fn, ms = 8000) {
  const end = Date.now() + ms;
  return new Promise((resolve, reject) => {
    const tick = () => {
      let value;
      try { value = fn(); } catch (error) { reject(error); return; }
      if (value) { resolve(value); return; }
      if (Date.now() > end) { reject(new Error('timed out')); return; }
      setTimeout(tick, 30);
    };
    tick();
  });
}

function start({ maxWakes, wakeWindowMs }) {
  const root = mkdtempSync(join(tmpdir(), 'carbon-cooldown-'));
  const inject = join(root, 'inject');
  const data = join(root, 'data');
  const outbox = join(root, 'outbox');
  const buzz = join(root, 'buzz');
  mkdirSync(inject, { recursive: true });
  mkdirSync(data, { recursive: true });
  mkdirSync(outbox, { recursive: true });
  mkdirSync(buzz, { recursive: true });
  writeFileSync(join(buzz, 'lib.mjs'), LIB);
  writeFileSync(join(root, 'agent.mjs'), AGENT);
  writeFileSync(join(root, 'id.txt'), 'fixture-identity');
  const woke = join(root, 'woke.txt');
  const started = join(root, 'started.txt');
  const holdFile = join(root, 'hold');
  const posts = join(root, 'posts.txt');
  writeFileSync(join(root, 'cfg.json'), JSON.stringify({
    buzzDir: buzz,
    identity: join(root, 'id.txt'),
    conversationId: 'conv-1',
    dataDir: data,
    outbox,
    agentExe: process.execPath,
    agentArgs: [join(root, 'agent.mjs')],
    name: 'Carbon',
    maxWakes,
    wakeWindowMs,
    maxPerDay: 30,
    retryMs: 50,
    maxRetryMs: 100,
    reconnectMs: 100,
    tickMs: 40,
  }));
  const proc = spawn(process.execPath, [bridgePath, join(root, 'cfg.json')], {
    env: { ...process.env, INJECT_DIR: inject, WOKE: woke, STARTED: started, HOLD: '', POSTS: join(root, 'posts.txt') },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = '';
  proc.stderr.on('data', (chunk) => { err += chunk; });
  const stop = async () => {
    if (proc.exitCode == null && !proc.killed) proc.kill();
    await new Promise((resolve) => proc.once('exit', resolve));
    rmSync(root, { recursive: true, force: true });
  };
  return {
    root, inject, woke, started, holdFile, stop,
    stderr: () => err,
    say(text, from = A) { const m = mention(text, from); writeFileSync(join(inject, String(++seq).padStart(4, '0') + '-' + text + '.json')  /* name order = arrival order */, JSON.stringify(m)); return m.id; },
    posts: () => existsSync(posts) ? readFileSync(posts, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [],
    notices() { return this.posts().filter((p) => /wake cap/i.test(p.content)); },
    wakes: () => existsSync(woke) ? readFileSync(woke, 'utf8') : '',
    starts: () => existsSync(started) ? readFileSync(started, 'utf8').trim().split('\n').filter(Boolean).length : 0,
    async listening() {
      await waitFor(() => {
        const log = join(data, 'log.jsonl');
        return existsSync(log) && readFileSync(log, 'utf8').includes('"listening"');
      });
    },
  };
}


test('a single capped mention is held: no notice, and it is delivered once a slot frees', () => capped(async (b) => {
  b.say('only-one', A);
  await pause(700);
  assert.equal(b.notices().length, 0, 'a held mention will be delivered, so it gets no notice');
  assert.equal(b.wakes().includes('only-one'), false);
  await waitFor(() => b.wakes().includes('only-one'), 7000);
  await pause(300);
  assert.equal(b.wakes().split('only-one').length - 1, 1);
  assert.equal(b.notices().length, 0);
}));

test('A1 then A2: A1 is dropped so A gets exactly one notice, A2 is held with none and delivered', () => capped(async (b) => {
  b.say('a-one', A); b.say('a-two', A);
  await waitFor(() => b.notices().length >= 1);
  await pause(500);
  assert.equal(b.notices().length, 1);
  assert.equal(replyTo(b.notices()[0]), idOf('a-one'), 'the notice goes in the dropped mention\'s thread');
  assert.ok(b.notices()[0].tags.some((t) => t[0] === 'h' && t[1] === ROOM));
  assert.equal(/@/.test(b.notices()[0].content), false);
  await waitFor(() => b.wakes().includes('a-two'), 7000);
  assert.equal(b.wakes().includes('a-one'), false, 'the dropped mention is never delivered');
  assert.equal(b.notices().length, 1);
}));

test('A1 then B1: A1 is dropped so A is told, B1 is held and B is not', () => capped(async (b) => {
  b.say('a-one', A); b.say('b-one', B);
  await waitFor(() => b.notices().length >= 1);
  await pause(500);
  assert.equal(b.notices().length, 1);
  assert.equal(replyTo(b.notices()[0]), idOf('a-one'));
  await waitFor(() => b.wakes().includes('b-one'), 7000);
  assert.equal(b.notices().length, 1);
}));

test('A, then B, then A3 in one window: A1 and B1 are each dropped and noticed once; A3 is held, no notice', () => capped(async (b) => {
  b.say('a-one', A); b.say('b-one', B); b.say('a-three', A);
  await waitFor(() => b.notices().length >= 2);
  await pause(500);
  assert.deepEqual(b.notices().map(replyTo).sort(), [idOf('a-one'), idOf('b-one')].sort());
  await waitFor(() => b.wakes().includes('a-three'), 7000);
  assert.equal(b.notices().length, 2);
}));

test('A1, A2, A3: A2 is dropped too but A was already told this window, so no second notice', () => capped(async (b) => {
  b.say('a-one', A); b.say('a-two', A); b.say('a-three', A);
  await waitFor(() => b.notices().length >= 1);
  await pause(700);
  assert.equal(b.notices().length, 1);
  assert.equal(replyTo(b.notices()[0]), idOf('a-one'));
  await waitFor(() => b.wakes().includes('a-three'), 7000);
  assert.equal(b.wakes().includes('a-two'), false);
  assert.equal(b.notices().length, 1);
}));

test('loop-breaker unchanged: only maxWakes wake inside the window, the newest is held and not woken', async () => {
  const b = start({ maxWakes: 2, wakeWindowMs: 600000 });
  try {
    await b.listening();
    for (let i = 0; i < 6; i++) { b.say('loop-' + i, A); await pause(60); }
    await waitFor(() => b.wakes().includes('loop-1'));
    await pause(900);
    const w = b.wakes().split('[BUZZ MESSAGE').length - 1;
    assert.equal(w, 2, 'wakes stop at the cap');
    assert.equal(b.wakes().includes('loop-5'), false, 'the held mention is not woken inside the window');
    assert.equal(b.notices().length, 1, 'one notice for the dropped ones, once per sender per window');
  } catch (error) { error.message += '\n' + b.stderr(); throw error; } finally { await b.stop(); }
});
