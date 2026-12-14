// GH-22. Portable checks for two bridge defects. Temp dirs only: a pretend Buzz
// library is written beside the bridge, so this does not need a machine path
// or a live relay. Run: node --test carbon-buzz/cooldown-overlap.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const bridgePath = join(import.meta.dirname, 'bridge.mjs');
const OTHER = '22'.repeat(32);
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

function mention(text) {
  return {
    id: text.replace(/[^a-z0-9]/gi, '').slice(0, 16).padEnd(64, 'a'),
    kind: 9,
    pubkey: OTHER,
    created_at: Math.floor(Date.now() / 1000),
    tags: [['h', ROOM]],
    content: '@Carbon ' + text,
  };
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

function start({ maxWakes, wakeWindowMs, hold }) {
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
  if (hold) writeFileSync(holdFile, '1');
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
    env: { ...process.env, INJECT_DIR: inject, WOKE: woke, STARTED: started, HOLD: hold ? holdFile : '', POSTS: join(root, 'posts.txt') },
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
    say(text) { writeFileSync(join(inject, Date.now() + '-' + text.replace(/[^a-z0-9]/gi, '') + '.json'), JSON.stringify(mention(text))); },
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

test('mentions arriving during the wake cooldown are queued and delivered oldest-first (FIFO)', async () => {
  const bridge = start({ maxWakes: 1, wakeWindowMs: 1200 });
  try {
    await bridge.listening();
    bridge.say('first-mention');
    await waitFor(() => bridge.wakes().includes('first-mention'));
    bridge.say('middle-mention');
    await new Promise((r) => setTimeout(r, 40));
    bridge.say('newest-mention');
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(bridge.wakes().includes('middle-mention'), false, 'a mention inside the cooldown must not wake immediately');
    assert.equal(bridge.wakes().includes('newest-mention'), false, 'a mention inside the cooldown must not wake immediately');
    await waitFor(() => bridge.wakes().includes('middle-mention'), 5000);
    assert.equal(bridge.wakes().includes('newest-mention'), false, 'older queued mention delivers before newer one');
    await waitFor(() => bridge.wakes().includes('newest-mention'), 5000);
    const after = bridge.wakes();
    assert.ok(after.indexOf('middle-mention') < after.indexOf('newest-mention'), 'FIFO order preserved');
    assert.equal(after.split('middle-mention').length - 1, 1, 'middle-mention delivered once');
    assert.equal(after.split('newest-mention').length - 1, 1, 'newest-mention delivered once');
  } catch (error) {
    error.message += '\n' + bridge.stderr();
    throw error;
  } finally {
    await bridge.stop();
  }
});

test('overlapping poll ticks do not repeat the same wake', async () => {
  const bridge = start({ maxWakes: 12, wakeWindowMs: 600000, hold: true });
  try {
    await bridge.listening();
    bridge.say('only-once');
    await waitFor(() => bridge.starts() >= 1);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(bridge.starts(), 1, 'ticks during an in-flight wake started another one');
    rmSync(bridge.holdFile);
    await waitFor(() => bridge.wakes().includes('only-once'));
    assert.equal(bridge.starts(), 1, 'the same wake ran again after the overlapping ticks');
    assert.equal(bridge.wakes().split('only-once').length - 1, 1);
  } catch (error) {
    error.message += '\n' + bridge.stderr();
    throw error;
  } finally {
    await bridge.stop();
  }
});
