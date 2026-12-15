// GH-22 follow-up: the bridge may say "listening" only once the relay has confirmed the room subscription (EOSE).
// On 15 Dec the relay refused every subscription after an outage; the bridge had already logged "listening" and sat deaf.
// Portable node:test suite (temp dirs + pretend Buzz lib). Run: node --test listening.test.mjs (from carbon-buzz/).
// The last two cases use the real Buzz library (BUZZ_BELL_DIR, or the HP's copy) against a pretend relay, and are skipped without it.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// PLAN says what the relay does with the room subscription on each connection; the last entry repeats.
//   ok: confirm   mute: never answer   slow: an old message every 150 ms, then confirm
//   refuse: CLOSED, and the library drops the connection 200 ms later (as buzz-bell does for a temporary refusal)
//   forbid: CLOSED, and the library keeps the connection (as buzz-bell does for a permanent refusal)
//   lateRefuse: confirm, then CLOSED 200 ms later, and the library drops the connection
const LIB = `import { appendFileSync } from 'node:fs';
const plan = JSON.parse(process.env.PLAN); let n = 0;
export const loadIdentity = () => ({ pk: '11'.repeat(32) });
export const query = async () => [];
export const publish = async () => ({ ok: true, id: 'x', msg: '' });
export async function connect(_id, { onEvent, onNotice } = {}) {
  const step = plan[Math.min(n++, plan.length - 1)], on = {};
  appendFileSync(process.env.CONNECTS, JSON.stringify({ step, at: Date.now() }) + '\\n');
  const fire = (e, x) => { for (const f of on[e] || []) f(x); };
  const sock = { readyState: 1, on(e, f) { (on[e] ||= []).push(f); }, off(e, f) { on[e] = (on[e] || []).filter((x) => x !== f); },
    ping() { fire('pong'); }, terminate() { if (sock.readyState === 3) return; sock.readyState = 3; setTimeout(() => fire('close'), 0); },
    send(raw) { const m = JSON.parse(String(raw)); if (m[0] !== 'REQ') return;
      const later = (ms, f) => setTimeout(() => { if (sock.readyState === 1) f(); }, ms);
      if (m[2].kinds[0] === 39000) { later(0, () => { fire('message', Buffer.from(JSON.stringify(['EVENT', m[1], { tags: [['d', 'room-1']] }]))); fire('message', Buffer.from(JSON.stringify(['EOSE', m[1]]))); }); return; }
      const refuse = (why, drop) => { onNotice?.(['CLOSED', m[1], why]); if (drop) later(200, () => sock.terminate()); };
      if (step === 'ok' || step === 'lateRefuse') later(150, () => onEvent(m[1], null));
      if (step === 'lateRefuse') later(350, () => refuse('error: shutting down', true));
      if (step === 'refuse') later(20, () => refuse('rate-limited: shared admission unavailable', true));
      if (step === 'forbid') later(20, () => refuse('restricted: not a member', false));
      if (step === 'slow') { for (let i = 1; i <= 10; i++) later(i * 150, () => onEvent(m[1], { id: String(i).padStart(64, '0'), kind: 9, pubkey: '22'.repeat(32), created_at: 1000 + i, tags: [['h', 'room-1']], content: 'old message ' + i })); later(1650, () => onEvent(m[1], null)); }
    } };
  return sock;
}
`;

function harness(plan, { confirmMs = 600, refusedRetryMs = 60000 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gh22-eose-')), data = join(dir, 'data'), cfg = join(dir, 'cfg.json'), connects = join(dir, 'connects.jsonl');
  writeFileSync(join(dir, 'lib.mjs'), LIB);
  writeFileSync(join(dir, 'id.txt'), 'unused');
  writeFileSync(cfg, JSON.stringify({ buzzDir: dir, identity: join(dir, 'id.txt'), conversationId: 'conv-1', dataDir: data, outbox: join(dir, 'outbox'),
    agentExe: process.execPath, agentArgs: ['-e', '0'], tickMs: 50, reconnectMs: 100, confirmMs, refusedRetryMs }));
  const proc = spawn(process.execPath, [join(import.meta.dirname, 'bridge.mjs'), cfg], { env: { ...process.env, PLAN: JSON.stringify(plan), CONNECTS: connects }, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = ''; proc.stderr.on('data', (d) => { err += d; });
  const exited = new Promise((r) => proc.on('exit', r));
  const lines = (f) => (existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return {
    connects: () => lines(connects),
    // The connection story only: which of these the bridge logged, in order.
    logs: () => lines(join(data, 'log.jsonl')).filter((l) => ['listening', 'not-listening', 'disconnected'].includes(l.ev)),
    stop: async () => { proc.kill(); await exited; rmSync(dir, { recursive: true, force: true }); },
    err: () => err,
  };
}
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(h, what, fn, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return; await pause(25); }
  assert.fail(`timed out waiting for: ${what}; log: ${JSON.stringify(h.logs())} ${h.err()}`);
}
const evs = (h) => h.logs().map((l) => l.ev);

test('confirmed: "listening" is logged once, after the relay confirms, and the bridge stays connected', async () => {
  const h = harness(['ok']);
  try {
    await until(h, 'listening', () => evs(h).includes('listening'));
    assert.ok(Date.parse(h.logs()[0].at) - h.connects()[0].at >= 140, 'not before the confirmation, which came 150 ms after the request');
    assert.equal(h.logs()[0].rooms, 1);
    await pause(1500);   // well past confirmMs
    assert.deepEqual(evs(h), ['listening']); assert.equal(h.connects().length, 1);
  } finally { await h.stop(); }
});

test('refused: the refusal is logged with its reason, "listening" is not, and the bridge listens after the library reconnects it', async () => {
  const h = harness(['refuse', 'refuse', 'ok']);
  try {
    await until(h, 'listening', () => evs(h).includes('listening'));
    assert.deepEqual(evs(h), ['not-listening', 'disconnected', 'not-listening', 'disconnected', 'listening']);
    assert.match(h.logs()[0].why, /refused the room subscription: rate-limited: shared admission unavailable/);
    assert.equal(h.connects().length, 3, 'one connection per attempt: the bridge did not also reconnect by itself');
  } finally { await h.stop(); }
});

test('refused for good: the library keeps the connection, so the bridge retries slowly instead of sitting deaf or looping', async () => {
  const h = harness(['forbid', 'ok'], { confirmMs: 300, refusedRetryMs: 1500 });
  try {
    await until(h, 'the refusal', () => evs(h).includes('not-listening'));
    await pause(900);   // three times confirmMs: a refusal was an answer, so the short timer must not fire
    assert.deepEqual(evs(h), ['not-listening']); assert.equal(h.connects().length, 1);
    await until(h, 'listening', () => evs(h).includes('listening'));
    assert.deepEqual(evs(h), ['not-listening', 'disconnected', 'listening']);
  } finally { await h.stop(); }
});

test('never answered: the bridge says so, never claims to be listening, and reconnects', async () => {
  const h = harness(['mute', 'mute', 'ok']);
  try {
    await until(h, 'listening', () => evs(h).includes('listening'));
    assert.deepEqual(evs(h), ['disconnected', 'disconnected', 'listening']);
    assert.match(h.logs()[0].why, /^not listening: the relay did not confirm the room subscription within 0\.6 s$/);
    assert.equal(h.connects().length, 3);
  } finally { await h.stop(); }
});

test('a long catch-up is not cut off: every message restarts the clock', async () => {
  const h = harness(['slow']);   // 1.65 s of old messages, confirmMs 0.6 s
  try {
    await until(h, 'listening', () => evs(h).includes('listening'));
    assert.deepEqual(evs(h), ['listening']); assert.equal(h.connects().length, 1);
  } finally { await h.stop(); }
});

test('refused later: a subscription closed after it was confirmed is logged, and the bridge listens again', async () => {
  const h = harness(['lateRefuse', 'ok']);
  try {
    await until(h, 'listening twice', () => evs(h).filter((e) => e === 'listening').length === 2);
    assert.deepEqual(evs(h), ['listening', 'not-listening', 'disconnected', 'listening']);
  } finally { await h.stop(); }
});

// ---- the real Buzz library ------------------------------------------------------------------------------------------

const buzzDir = (process.env.BUZZ_BELL_DIR || 'C:/ClaudeStuff/ClaudeHP/buzz-bell').replace(/\\/g, '/');
const noLib = existsSync(join(buzzDir, 'lib.mjs')) ? false : `no Buzz library at ${buzzDir}; set BUZZ_BELL_DIR`;

// A pretend relay that treats the first room subscription as `first` says and confirms every later one. A mention is sent
// while the bridge is deaf; it must arrive once, after the bridge is really listening.
async function realLibrary(first) {
  const req = createRequire(buzzDir + '/lib.mjs'), { WebSocketServer } = req('ws'), nt = req('nostr-tools');
  const dir = mkdtempSync(join(tmpdir(), 'gh22-real-')), data = join(dir, 'data'), cfg = join(dir, 'cfg.json'), woke = join(dir, 'woke.jsonl');
  const key = nt.generateSecretKey(), other = nt.generateSecretKey(), history = [], subs = [];
  writeFileSync(join(dir, 'id.txt'), 'nsec: ' + nt.nip19.nsecEncode(key));
  writeFileSync(join(dir, 'agent.mjs'), "import { appendFileSync } from 'node:fs'; appendFileSync(process.env.WOKE, JSON.stringify(process.argv.at(-1)) + '\\n');");
  writeFileSync(cfg, JSON.stringify({ buzzDir, identity: join(dir, 'id.txt'), conversationId: 'conv-1', dataDir: data, outbox: join(dir, 'outbox'),
    agentExe: process.execPath, agentArgs: [join(dir, 'agent.mjs')], tickMs: 50, reconnectMs: 100, confirmMs: 1500, refusedRetryMs: 60000 }));
  const wss = new WebSocketServer({ port: 0 });
  wss.on('connection', (c) => {
    c.send(JSON.stringify(['AUTH', 'challenge']));
    c.on('message', (raw) => {
      const m = JSON.parse(raw), send = (...a) => c.send(JSON.stringify(a));
      if (m[0] === 'AUTH') send('OK', m[1].id, true, '');
      if (m[0] !== 'REQ') return;
      if (m[2].kinds[0] === 39000) send('EVENT', m[1], { id: 'x', kind: 39000, pubkey: 'r', tags: [['d', 'room-1']], content: '', created_at: 1 });
      if (m[2].kinds[0] === 9) {
        subs.push(Date.now());
        if (subs.length === 1) {
          history.push(nt.finalizeEvent({ kind: 9, created_at: Math.floor(Date.now() / 1000), tags: [['h', 'room-1']], content: '@Carbon sent while deaf' }, other));
          if (first === 'refuse') send('CLOSED', m[1], 'rate-limited: shared admission unavailable');
          return;
        }
        for (const e of history) if (e.created_at >= m[2].since) send('EVENT', m[1], e);
      }
      send('EOSE', m[1]);
    });
  });
  const proc = spawn(process.execPath, [join(import.meta.dirname, 'bridge.mjs'), cfg], { stdio: 'ignore',
    env: { ...process.env, WOKE: woke, BUZZ_RELAY: 'ws://127.0.0.1:' + wss.address().port, BUZZ_REFUSED_WAIT_MS: '800' } });
  const exited = new Promise((r) => proc.on('exit', r));
  const lines = (f) => (existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { subs, wakes: () => lines(woke), err: () => '',
    logs: () => lines(join(data, 'log.jsonl')).filter((l) => ['listening', 'not-listening', 'disconnected'].includes(l.ev)),
    stop: async () => { proc.kill(); await exited; for (const c of wss.clients) c.terminate(); wss.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('real library, refused: one reconnect, on the library\'s timing; the mention sent meanwhile arrives once', { skip: noLib }, async () => {
  const h = await realLibrary('refuse');
  try {
    await until(h, 'the wake', () => h.wakes().length === 1, 15000);
    assert.deepEqual(evs(h), ['not-listening', 'disconnected', 'listening']);
    assert.ok(h.subs[1] - h.subs[0] >= 800, `the library waits before it drops the connection (${h.subs[1] - h.subs[0]} ms)`);
    await pause(2500);   // past confirmMs and the library's wait: nothing reconnects again
    assert.equal(h.subs.length, 2); assert.equal(h.wakes().length, 1);
  } finally { await h.stop(); }
});

test('real library, never answered: the bridge reconnects itself; the mention sent meanwhile arrives once', { skip: noLib }, async () => {
  const h = await realLibrary('mute');
  try {
    await until(h, 'the wake', () => h.wakes().length === 1, 15000);
    assert.deepEqual(evs(h), ['disconnected', 'listening']);
    assert.match(h.logs()[0].why, /did not confirm the room subscription/);
    await pause(2500);
    assert.equal(h.subs.length, 2); assert.equal(h.wakes().length, 1);
  } finally { await h.stop(); }
});
