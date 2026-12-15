// GH-22: capped mentions are kept in a persisted, deduped, bounded FIFO queue instead of dropped,
// delivered oldest-first as cap slots free, with one short "queued, N ahead" notice per sender.
// Portable node:test suite (temp dirs + pretend Buzz lib). Run: node --test carbon-buzz/capped-queue.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const bridgePath = join(import.meta.dirname, 'bridge.mjs');
const A = '22'.repeat(32);
const B = '33'.repeat(32);
const C = '44'.repeat(32);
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
  for (const name of readdirSync(dir).sort()) {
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
const fail = process.env.FAIL_FILE || '';
if (fail && existsSync(fail)) { console.error('busy'); process.exit(1); }
const woke = process.env.WOKE;
appendFileSync(woke, JSON.stringify(process.argv.at(-1)) + '\\n');
// Flake repro (GH-84 / STA-96): AGENT_LINGER_MS keeps send-message running after the wake is recorded, as a loaded PC does.
// A test that kills the bridge in that gap sees the wake replayed after the restart (by design: never lost, not exactly once).
if (+process.env.AGENT_LINGER_MS > 0) await new Promise((r) => setTimeout(r, +process.env.AGENT_LINGER_MS));
`;

let seq = 0;
function makeMention(text, from = A, idOverride = null) {
  const id = idOverride || Buffer.from(text).toString('hex').padEnd(64, '0').slice(0, 64);
  return { id, kind: 9, pubkey: from, created_at: Math.floor(Date.now() / 1000), tags: [['h', ROOM]], content: '@Carbon ' + text };
}
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const replyTo = (n) => n.tags.find((t) => t[0] === 'e')?.[1];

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

function createHarness({ maxWakes = 1, wakeWindowMs = 600000, maxPerDay = 30, maxQueue = 50, tickMs = 40 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'carbon-queue-'));
  const inject = join(root, 'inject');
  const data = join(root, 'data');
  const outbox = join(root, 'outbox');
  const buzz = join(root, 'buzz');
  const woke = join(root, 'woke.jsonl');
  const posts = join(root, 'posts.jsonl');
  const failFile = join(root, 'fail');
  mkdirSync(inject, { recursive: true });
  mkdirSync(data, { recursive: true });
  mkdirSync(outbox, { recursive: true });
  mkdirSync(buzz, { recursive: true });
  writeFileSync(join(buzz, 'lib.mjs'), LIB);
  writeFileSync(join(root, 'agent.mjs'), AGENT);
  writeFileSync(join(root, 'id.txt'), 'fixture-identity');
  const cfgPath = join(root, 'cfg.json');
  writeFileSync(cfgPath, JSON.stringify({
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
    maxPerDay,
    maxQueue,
    retryMs: 60,
    maxRetryMs: 120,
    reconnectMs: 100,
    tickMs,
  }));

  let proc = null;
  let err = '';
  let listenCount = 0;

  const h = {
    root, data, failFile,
    stderr: () => err,
    state: () => JSON.parse(readFileSync(join(data, 'state.json'), 'utf8')),
    // Before a restart: wait until the bridge has SAVED the last delivered wake as done. Seeing it in woke.jsonl is not
    // enough: send-message is still running then, and a stop in that gap replays the wake after the restart (by design).
    // This was the flake under load (GH-84 / STA-96); AGENT_LINGER_MS=500 reproduces it every time.
    delivered: () => waitFor(() => h.state().pending.length === 0),
    writeState: (st) => writeFileSync(join(data, 'state.json'), JSON.stringify(st)),
    logs: () => existsSync(join(data, 'log.jsonl'))
      ? readFileSync(join(data, 'log.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
      : [],
    posts: () => existsSync(posts)
      ? readFileSync(posts, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
      : [],
    notices() { return this.posts().filter((p) => /queued,\s*\d+\s*ahead/i.test(p.content)); },
    wakes: () => existsSync(woke)
      ? readFileSync(woke, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
      : [],
    say(text, from = A, idOverride = null) {
      const m = makeMention(text, from, idOverride);
      writeFileSync(join(inject, String(++seq).padStart(5, '0') + '.json'), JSON.stringify(m));
      return m;
    },
    start() {
      proc = spawn(process.execPath, [bridgePath, cfgPath], {
        env: { ...process.env, INJECT_DIR: inject, WOKE: woke, POSTS: posts, FAIL_FILE: failFile },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      proc.stderr.on('data', (chunk) => { err += chunk; });
    },
    async listening() {
      listenCount += 1;
      const target = listenCount;
      await waitFor(() => h.logs().filter((l) => l.ev === 'listening').length >= target);
    },
    async stop() {
      if (proc && proc.exitCode == null && !proc.killed) {
        proc.kill();
        await new Promise((resolve) => proc.once('exit', resolve));
      }
      proc = null;
    },
    async cleanup() {
      await h.stop();
      rmSync(root, { recursive: true, force: true });
    },
  };
  return h;
}

test('burst cap hit queues mentions to disk (not dropped) and logs ev:capped', async () => {
  const h = createHarness({ maxWakes: 1, wakeWindowMs: 600000 });
  try {
    h.start(); await h.listening();
    h.say('fill-burst', B);
    await waitFor(() => h.wakes().length === 1);

    const q1 = h.say('capped-one', A);
    await waitFor(() => h.logs().some((l) => l.ev === 'capped' && l.id === q1.id));
    await pause(200);

    assert.equal(h.wakes().length, 1, 'burst cap must not be bypassed');
    const st = h.state();
    assert.equal(st.queued.length, 1);
    assert.equal(st.queued[0].id, q1.id);
    const entry = h.logs().find((l) => l.ev === 'capped' && l.id === q1.id);
    assert.equal(entry.queued, true);
    assert.equal(entry.ahead, 0);
    assert.equal(entry.notice, true);
  } catch (e) { e.message += '\n' + h.stderr(); throw e; } finally { await h.cleanup(); }
});

test('daily cap hit queues mentions and delivers once a daily slot frees', async () => {
  const h = createHarness({ maxWakes: 10, wakeWindowMs: 600000, maxPerDay: 2 });
  try {
    h.start(); await h.listening();
    h.say('day-1', B);
    h.say('day-2', B);
    await waitFor(() => h.wakes().length === 2);

    const q = h.say('day-3-queued', A);
    await waitFor(() => h.logs().some((l) => l.ev === 'capped' && l.id === q.id));
    await h.delivered();
    await pause(200);
    assert.equal(h.wakes().length, 2, 'daily cap must be respected');
    assert.equal(h.state().queued.map((x) => x.id).includes(q.id), true);

    // Age one daily wake past 24h and restart so a daily slot frees.
    await h.stop();
    const st = h.state();
    st.wakes[0] = Date.now() - 86400000 - 5000;
    h.writeState(st);
    h.start(); await h.listening();

    await waitFor(() => h.wakes().length === 3);
    assert.ok(h.wakes()[2].includes('day-3-queued'));
    assert.equal(h.state().queued.length, 0);
  } catch (e) { e.message += '\n' + h.stderr(); throw e; } finally { await h.cleanup(); }
});

test('deduped by event id: duplicate queued or seen event is not duplicated and sends no second notice', async () => {
  const h = createHarness({ maxWakes: 1, wakeWindowMs: 600000 });
  try {
    h.start(); await h.listening();
    const first = h.say('already-seen', B);
    await waitFor(() => h.wakes().length === 1);

    const dupId = 'aa'.repeat(32);
    h.say('queued-dup', A, dupId);
    await waitFor(() => h.state().queued.length === 1);
    await waitFor(() => h.notices().length === 1);

    // Re-inject same queued event id and same already-seen event id.
    h.say('queued-dup', A, dupId);
    h.say('already-seen', B, first.id);
    await pause(300);

    assert.equal(h.state().queued.length, 1, 'duplicate event id must not enter queue twice');
    assert.equal(h.notices().length, 1, 'duplicate event id must not trigger a second notice');
    assert.equal(h.logs().filter((l) => l.ev === 'capped' && l.id === dupId).length, 1);
  } catch (e) { e.message += '\n' + h.stderr(); throw e; } finally { await h.cleanup(); }
});

test('bounded queue: maxQueue is enforced and excess logs queue_full cleanly', async () => {
  const h = createHarness({ maxWakes: 1, wakeWindowMs: 600000, maxQueue: 2 });
  try {
    h.start(); await h.listening();
    h.say('fill-cap', C);
    await waitFor(() => h.wakes().length === 1);

    const m1 = h.say('q-item-1', A);
    const m2 = h.say('q-item-2', B);
    const m3 = h.say('q-item-3-overflow', C);
    await waitFor(() => h.logs().some((l) => l.ev === 'queue_full' && l.id === m3.id));
    await pause(200);

    const st = h.state();
    assert.deepEqual(st.queued.map((x) => x.id), [m1.id, m2.id]);
    assert.equal(h.notices().length, 2, 'overflow item must not post a queued notice');
    const fullLog = h.logs().find((l) => l.ev === 'queue_full' && l.id === m3.id);
    assert.equal(fullLog.maxQueue, 2);
    assert.equal(fullLog.queueLength, 2);
  } catch (e) { e.message += '\n' + h.stderr(); throw e; } finally { await h.cleanup(); }
});

test('persisted across restart and delivered oldest-first (FIFO) without new mentions jumping ahead', async () => {
  const h = createHarness({ maxWakes: 1, wakeWindowMs: 2500 });
  try {
    h.start(); await h.listening();
    h.say('initial-wake', C);
    await waitFor(() => h.wakes().length === 1);

    h.say('fifo-1', A);
    h.say('fifo-2', B);
    await waitFor(() => h.state().queued.length === 2);
    await h.delivered();

    // Restart bridge while both are queued.
    await h.stop();
    const persisted = h.state();
    assert.equal(persisted.queued.length, 2);

    // Shift wake back so 1 slot is free on restart, then immediately send fifo-3.
    persisted.wakes = persisted.wakes.map((t) => t - 3000);
    h.writeState(persisted);

    h.start(); await h.listening();
    await waitFor(() => h.wakes().length === 2);
    assert.ok(h.wakes()[1].includes('fifo-1'), 'oldest queued mention must deliver first after restart');

    // Send a new mention while fifo-2 is still queued: it must wait behind fifo-2.
    h.say('fifo-3-late', C);
    await waitFor(() => h.state().queued.length === 2);
    assert.ok(h.state().queued[0].text.includes('fifo-2'));
    assert.ok(h.state().queued[1].text.includes('fifo-3-late'));

    await waitFor(() => h.wakes().length === 3, 6000);
    assert.ok(h.wakes()[2].includes('fifo-2'), 'fifo-2 must deliver before fifo-3-late');

    await waitFor(() => h.wakes().length === 4, 6000);
    assert.ok(h.wakes()[3].includes('fifo-3-late'), 'fifo-3-late delivers last');
  } catch (e) { e.message += '\n' + h.stderr(); throw e; } finally { await h.cleanup(); }
});

test('one short "queued, N ahead" notice per sender, no @, and resets after delivery', async () => {
  const h = createHarness({ maxWakes: 1, wakeWindowMs: 2000 });
  try {
    h.start(); await h.listening();
    h.say('fill-slot', C);
    await waitFor(() => h.wakes().length === 1);

    const a1 = h.say('a-first', A);
    await waitFor(() => h.notices().length === 1);
    const a2 = h.say('a-second', A);
    await waitFor(() => h.state().queued.length === 2);
    const b1 = h.say('b-first', B);
    await waitFor(() => h.notices().length === 2);
    await pause(200);

    const notices = h.notices();
    assert.equal(notices.length, 2, 'A gets 1 notice for two queued mentions; B gets 1 notice');
    assert.ok(/queued,\s*0 ahead/i.test(notices[0].content), `expected 0 ahead, got: ${notices[0].content}`);
    assert.equal(replyTo(notices[0]), a1.id);
    assert.ok(/queued,\s*2 ahead/i.test(notices[1].content), `expected 2 ahead, got: ${notices[1].content}`);
    assert.equal(replyTo(notices[1]), b1.id);
    for (const n of notices) {
      assert.equal(/@/.test(n.content), false, 'notice must never contain @');
      assert.ok(n.tags.some((t) => t[0] === 'h' && t[1] === ROOM));
    }

    // Wait until a1 and a2 are both delivered (A no longer has anything queued).
    await waitFor(() => h.wakes().some((w) => w.includes('a-second')), 8000);
    // Right after a2 wakes, the 1-slot burst cap is full again (and b1 is still queued or next).
    const a3 = h.say('a-later-capped', A);
    await waitFor(() => h.notices().length === 3, 4000);
    assert.equal(replyTo(h.notices()[2]), a3.id, 'A can be notified once again after its queued items delivered');
    assert.equal(/@/.test(h.notices()[2].content), false);
    assert.ok(a2.id !== a3.id);
  } catch (e) { e.message += '\n' + h.stderr(); throw e; } finally { await h.cleanup(); }
});

test('cap remains strictly enforced during draining: 5 queued with 2 free slots delivers only 2', async () => {
  const h = createHarness({ maxWakes: 2, wakeWindowMs: 600000 });
  try {
    h.start(); await h.listening();
    h.say('init-1', C);
    h.say('init-2', C);
    await waitFor(() => h.wakes().length === 2);

    for (let i = 1; i <= 5; i++) h.say('batch-' + i, A);
    await waitFor(() => h.state().queued.length === 5);
    await h.delivered();

    // Expire the initial 2 wakes so exactly 2 slots free on restart.
    await h.stop();
    const st = h.state();
    st.wakes = st.wakes.map((t) => t - 605000);
    h.writeState(st);

    h.start(); await h.listening();
    await waitFor(() => h.wakes().length === 4);
    await pause(500);

    assert.equal(h.wakes().length, 4, 'only 2 of the 5 queued mentions may deliver when cap allows 2');
    assert.ok(h.wakes()[2].includes('batch-1'));
    assert.ok(h.wakes()[3].includes('batch-2'));
    assert.deepEqual(
      h.state().queued.map((q) => q.text),
      ['@Carbon batch-3', '@Carbon batch-4', '@Carbon batch-5'],
      'remaining 3 must stay queued in FIFO order',
    );
  } catch (e) { e.message += '\n' + h.stderr(); throw e; } finally { await h.cleanup(); }
});

test('transient wake failure while draining does not lose queued item or spin', async () => {
  const h = createHarness({ maxWakes: 1, wakeWindowMs: 1200 });
  try {
    h.start(); await h.listening();
    h.say('first-ok', B);
    await waitFor(() => h.wakes().length === 1);

    h.say('retry-me', A);
    await waitFor(() => h.state().queued.length === 1);

    // Make agentapi fail transiently when the slot frees.
    writeFileSync(h.failFile, '1');
    await waitFor(() => h.logs().some((l) => l.ev === 'wake-failed'), 5000);
    rmSync(h.failFile);

    await waitFor(() => h.wakes().length === 2, 5000);
    assert.ok(h.wakes()[1].includes('retry-me'));
    assert.equal(h.state().queued.length, 0);
  } catch (e) { e.message += '\n' + h.stderr(); throw e; } finally { await h.cleanup(); }
});

test('unreachable agent across multiple wake windows does not burst past maxWakes on recovery, and delivers all FIFO', async () => {
  const wakeWindowMs = 1200;
  const maxWakes = 2;
  const h = createHarness({ maxWakes, wakeWindowMs, maxQueue: 10, maxPerDay: 30 });
  try {
    h.start(); await h.listening();
    writeFileSync(h.failFile, '1');
    for (let i = 1; i <= 6; i++) h.say('outage-' + i, i % 2 ? A : B);
    await waitFor(() => h.logs().some((l) => l.ev === 'wake-failed'), 5000);

    // Stay unreachable across > 3 wakeWindowMs windows so old code would drain everything into st.pending.
    await pause(wakeWindowMs * 3 + 300);
    assert.equal(h.wakes().length, 0, 'no wake delivered while agent is unreachable');

    rmSync(h.failFile);
    await waitFor(() => h.wakes().length === 6 && h.logs().filter((l) => l.ev === 'woke').length === 6 && h.state().pending.length === 0, 12000);
    assert.deepEqual(
      h.wakes().map((w) => w.match(/@Carbon (outage-\d+)/)[1]),
      ['outage-1', 'outage-2', 'outage-3', 'outage-4', 'outage-5', 'outage-6'],
      'all mentions delivered once each in FIFO order',
    );
    assert.equal(h.state().pending.length, 0);
    assert.equal(h.state().queued.length, 0);

    const wokeTimes = h.logs().filter((l) => l.ev === 'woke').map((l) => Date.parse(l.wokeAt));
    assert.equal(wokeTimes.length, 6);
    for (let i = 0; i + maxWakes < wokeTimes.length; i++) {
      const span = wokeTimes[i + maxWakes] - wokeTimes[i];
      assert.ok(span >= wakeWindowMs - 100, `burst cap violated: wakes ${i}..${i + maxWakes} delivered within ${span} ms (< ${wakeWindowMs - 100} ms)`);
    }
  } catch (e) { e.message += '\n' + h.stderr(); throw e; } finally { await h.cleanup(); }
});

test('pre-existing oversized st.pending with legacy wakes from an older state.json cannot burst past maxWakes or maxPerDay', async () => {
  const wakeWindowMs = 1200;
  const maxWakes = 2;
  const h = createHarness({ maxWakes, wakeWindowMs, maxQueue: 10, maxPerDay: 5 });
  try {
    const nowMs = Date.now();
    const legacyWakes = [nowMs - wakeWindowMs - 600, nowMs - wakeWindowMs - 500];
    const pending = [1, 2, 3, 4].map((i) => ({
      id: `p${i}`.padEnd(64, '0'),
      root: `p${i}`.padEnd(64, '0'),
      from: A,
      channel: ROOM,
      text: `@Carbon seeded-${i}`,
      tries: 0,
      token: String(i).repeat(32),
    }));
    h.writeState({ cursor: Math.floor(nowMs / 1000) - 5, seen: [], pending, queued: [], wakes: legacyWakes, tokens: {}, used: {}, inflight: {}, queuedNoticed: {} });
    h.start(); await h.listening();

    await waitFor(() => h.wakes().length === 3, 8000);
    await pause(wakeWindowMs + 400);
    assert.equal(h.wakes().length, 3, 'daily cap maxPerDay=5 with 2 legacy wakes stops the 4th pre-existing pending item');
    assert.equal(h.state().pending.length, 1);
    assert.deepEqual(
      h.wakes().map((w) => w.match(/@Carbon (seeded-\d+)/)[1]),
      ['seeded-1', 'seeded-2', 'seeded-3'],
      'pre-existing pending items deliver in FIFO order',
    );
    assert.equal(h.state().pending[0].text, '@Carbon seeded-4');

    const wokeTimes = h.logs().filter((l) => l.ev === 'woke').map((l) => Date.parse(l.wokeAt));
    assert.equal(wokeTimes.length, 3);
    assert.ok(wokeTimes[2] - wokeTimes[0] >= wakeWindowMs - 100, `3rd pending item must wait for next window, got ${wokeTimes[2] - wokeTimes[0]} ms`);
  } catch (e) { e.message += '\n' + h.stderr(); throw e; } finally { await h.cleanup(); }
});
