// GH-22 (Marley's rulings, 15 Dec): one bridge per data folder (pid lock), a startup line with the queue count, and a pin
// of the rollback boundary: the bridge before PR 161 does not read st.queued, so queued mentions must be drained first.
// Portable node:test suite (temp dirs + pretend Buzz lib). Run: node --test lock-rollback.test.mjs (from carbon-buzz/).
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import * as nodeFs from 'node:fs';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { acquireLock, releaseLock } from './lock.mjs';

const here = import.meta.dirname;
const PRE_161 = '300e21ce';   // main just before PR 161 (queue capped mentions instead of dropping them)

// A pretend Buzz library: connects, lists one room, never delivers a message. Enough for a bridge to start and pump.
const LIB = `export function loadIdentity() { return { pk: '11'.repeat(32) }; }
export async function query() { return []; }
export async function publish() { return { ok: true, id: 'x', msg: '' }; }
export async function connect(_id) {
  const sock = { readyState: 1, listeners: {}, on(e, f) { (this.listeners[e] ||= []).push(f); }, off() {},
    send(raw) { const m = JSON.parse(String(raw)); if (m[0] !== 'REQ') return;
      const emit = (ev) => { for (const f of this.listeners.message || []) f(Buffer.from(JSON.stringify(ev ? ['EVENT', m[1], ev] : ['EOSE', m[1]]))); };
      if (m[2].kinds[0] === 39000) emit({ id: 'room', kind: 39000, pubkey: 'r', tags: [['d', 'room-1']], content: '', created_at: 1 });
      emit(null); },
    ping() { for (const f of this.listeners.pong || []) f(); }, terminate() { this.readyState = 3; }, close() { this.readyState = 3; } };
  return sock;
}
`;
const AGENT = `import { appendFileSync } from 'node:fs'; appendFileSync(process.env.WAKES, JSON.stringify(process.argv.slice(2)) + '\\n');`;

function setup(state) {
  const dir = mkdtempSync(join(tmpdir(), 'gh22-lock-'));
  writeFileSync(join(dir, 'lib.mjs'), LIB);
  writeFileSync(join(dir, 'agent.mjs'), AGENT);
  writeFileSync(join(dir, 'id.txt'), 'unused');
  const dataDir = join(dir, 'data');
  const cfg = join(dir, 'cfg.json');
  writeFileSync(cfg, JSON.stringify({ buzzDir: dir, identity: join(dir, 'id.txt'), conversationId: 'conv-1', dataDir, outbox: join(dir, 'outbox'),
    agentExe: process.execPath, agentArgs: [join(dir, 'agent.mjs')], tickMs: 50, retryMs: 50, maxRetryMs: 100, reconnectMs: 200 }));
  if (state) { mkdirSync(dataDir, { recursive: true }); writeFileSync(join(dataDir, 'state.json'), JSON.stringify(state)); }
  const wakes = join(dir, 'wakes.jsonl');
  const procs = [];
  const start = (bridge = join(here, 'bridge.mjs')) => {
    const p = spawn(process.execPath, [bridge, cfg], { env: { ...process.env, WAKES: wakes }, stdio: ['ignore', 'pipe', 'pipe'] });
    p.out = ''; p.stdout.on('data', (d) => { p.out += d; }); p.stderr.on('data', (d) => { p.out += d; });
    p.exited = new Promise((r) => p.on('exit', (code) => r(code)));
    procs.push(p); return p;
  };
  const logLines = () => (existsSync(join(dataDir, 'log.jsonl')) ? readFileSync(join(dataDir, 'log.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const wakeLines = () => (existsSync(wakes) ? readFileSync(wakes, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const lockFile = join(dataDir, 'bridge.lock');
  const cleanup = async () => { for (const p of procs) if (p.exitCode === null) { p.kill(); await p.exited; } rmSync(dir, { recursive: true, force: true }); };
  return { dir, dataDir, lockFile, start, logLines, wakeLines, cleanup };
}

const waitFor = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 50)); } return false; };
const deadPid = () => { const p = spawn(process.execPath, ['-e', '0']); return new Promise((r) => p.on('exit', () => r(p.pid))); };
const queuedItem = (n) => ({ id: `q${n}`.padEnd(64, '0'), root: `q${n}`.padEnd(64, '0'), from: '22'.repeat(32), channel: 'room-1',
  text: `@Carbon queued ${n}`, tries: 0, token: `${n}`.padStart(32, 'a') });

// ---- the lock itself ------------------------------------------------------------------------------------------------

test('lock: a normal start takes the lock, and release removes only our own lock', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gh22-unit-')), file = join(dir, 'bridge.lock');
  try {
    assert.deepEqual(acquireLock(file, { pid: 101, alive: () => true }), { ok: true, tookOver: null });
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).pid, 101);
    releaseLock(file, 202); assert.ok(existsSync(file), 'another pid cannot release it');
    releaseLock(file, 101); assert.ok(!existsSync(file));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('lock: a live holder makes a second start refuse; a stale or unreadable lock is taken over', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gh22-unit-')), file = join(dir, 'bridge.lock');
  try {
    acquireLock(file, { pid: 101 });
    const refused = acquireLock(file, { pid: 202, alive: (p) => p === 101 });
    assert.equal(refused.ok, false); assert.equal(refused.holder.pid, 101);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).pid, 101, 'the live holder keeps the lock');
    const took = acquireLock(file, { pid: 303, alive: () => false });
    assert.equal(took.ok, true); assert.equal(took.tookOver.pid, 101);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).pid, 303);
    assert.ok(!existsSync(file + '.takeover'), 'the takeover sidecar is removed afterwards');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const age = (file, seconds) => { const t = new Date(Date.now() - seconds * 1000); utimesSync(file, t, t); };

test('race 1: an empty or unreadable lock that is still young is refused, never unlinked; only an old one is taken over', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gh22-unit-')), file = join(dir, 'bridge.lock');
  try {
    for (const content of ['', '{"pid":']) {   // a lock caught mid-write by an older bridge, or truncated
      writeFileSync(file, content);
      const young = acquireLock(file, { pid: 202 });
      assert.deepEqual([young.ok, young.reason], [false, 'starting']);
      assert.equal(readFileSync(file, 'utf8'), content, 'the young lock is left exactly as it was');
      age(file, 10);
      const old = acquireLock(file, { pid: 202 });
      assert.equal(old.ok, true); assert.equal(old.tookOver.unreadable, true);
      assert.equal(JSON.parse(readFileSync(file, 'utf8')).pid, 202);
      rmSync(file);
    }
    // And a fresh lock is never visible empty: it is linked into place already written.
    assert.equal(acquireLock(file, { pid: 303 }).ok, true);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).pid, 303);
    assert.deepEqual(readdirSync(dir).sort(), ['bridge.lock'], 'no temp files left behind');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('race 2: a stale takeover is serialised by the sidecar; a crashed sidecar is recovered; the lock is re-read under it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gh22-unit-')), file = join(dir, 'bridge.lock'), side = file + '.takeover';
  try {
    writeFileSync(file, JSON.stringify({ pid: 101 }));
    writeFileSync(side, JSON.stringify({ pid: 555 }));   // another bridge is taking over right now
    const busy = acquireLock(file, { pid: 202, alive: () => false });
    assert.deepEqual([busy.ok, busy.reason], [false, 'takeover-in-progress']);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).pid, 101, 'the lock is untouched');

    age(side, 10);   // that bridge crashed mid-takeover
    const recovered = acquireLock(file, { pid: 202, alive: () => false });
    assert.equal(recovered.ok, true); assert.equal(recovered.tookOver.pid, 101);
    assert.ok(!existsSync(side));

    // Another bridge finishes its takeover between our first look and our sidecar: the re-read sees it live.
    writeFileSync(file, JSON.stringify({ pid: 101 }));
    const fs = { ...nodeFs, linkSync: (from, to) => { nodeFs.linkSync(from, to); if (to === side) nodeFs.writeFileSync(file, JSON.stringify({ pid: 777 })); } };
    const lost = acquireLock(file, { pid: 202, alive: (p) => p === 777, fs });
    assert.deepEqual([lost.ok, lost.reason, lost.holder?.pid], [false, 'live', 777]);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).pid, 777, 'the winner keeps its lock');
    assert.ok(!existsSync(side), 'our sidecar is removed even when we lose');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Windows sharing errors: a brief EPERM/EBUSY is retried; one that persists refuses cleanly instead of crashing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gh22-unit-')), file = join(dir, 'bridge.lock');
  const failing = (n, code) => { let left = n; return (...a) => { if (left-- > 0) throw Object.assign(new Error(code), { code }); return nodeFs.readFileSync(...a); }; };
  try {
    writeFileSync(file, JSON.stringify({ pid: 101 }));
    const brief = acquireLock(file, { pid: 202, alive: () => true, fs: { ...nodeFs, readFileSync: failing(2, 'EBUSY') } });
    assert.deepEqual([brief.ok, brief.reason, brief.holder?.pid], [false, 'live', 101]);
    const stuck = acquireLock(file, { pid: 202, alive: () => true, fs: { ...nodeFs, readFileSync: failing(1e9, 'EPERM') } });
    assert.deepEqual([stuck.ok, stuck.reason], [false, 'busy']);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).pid, 101);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('real race: 8 processes taking over the same dead-pid lock at once, 5 rounds, exactly one wins each time', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gh22-race-')), file = join(dir, 'bridge.lock');
  const child = join(dir, 'child.mjs');
  writeFileSync(child, `import { existsSync, writeFileSync } from 'node:fs';
import { acquireLock } from ${JSON.stringify(pathToFileURL(join(here, 'lock.mjs')).href)};
const [go, out, done] = process.argv.slice(2);
while (!existsSync(go)) await new Promise((r) => setTimeout(r, 2));
writeFileSync(out, JSON.stringify(acquireLock(${JSON.stringify(file)})));
while (!existsSync(done)) await new Promise((r) => setTimeout(r, 10));   // stay alive so a winner's pid stays live
`);
  try {
    for (let round = 0; round < 5; round++) {
      writeFileSync(file, JSON.stringify({ pid: await deadPid(), startedAt: 'x' }));
      const go = join(dir, `go${round}`), done = join(dir, `done${round}`);
      const kids = Array.from({ length: 8 }, (_, i) => {
        const out = join(dir, `r${round}-${i}.json`);
        const p = spawn(process.execPath, [child, go, out, done], { stdio: 'ignore' });
        return { out, exited: new Promise((r) => p.on('exit', r)) };
      });
      let results;
      try {
        await new Promise((r) => setTimeout(r, 400));   // let all 8 reach the starting line
        writeFileSync(go, '');
        assert.ok(await waitFor(() => kids.every((k) => existsSync(k.out)), 15000), 'every process answered');
        results = kids.map((k) => JSON.parse(readFileSync(k.out, 'utf8')));
      } finally {
        writeFileSync(done, '');   // always release the children, even when an assertion above fails
        await Promise.all(kids.map((k) => k.exited));
      }
      assert.equal(results.filter((r) => r.ok).length, 1, `round ${round}: ${JSON.stringify(results.map((r) => r.ok ? 'ok' : r.reason))}`);
      rmSync(file, { force: true });
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- the real bridge ------------------------------------------------------------------------------------------------

test('bridge: a normal start holds the lock and prints the queue count; a second bridge on the same folder refuses to start', async () => {
  const h = setup({ queued: [queuedItem(1), queuedItem(2)], pending: [], wakes: Array(12).fill(Date.now()) });   // cap full: stays queued
  try {
    const first = h.start();
    assert.ok(await waitFor(() => /bridge started \(pid \d+\): queued 2, pending 0/.test(first.out)), first.out);
    assert.equal(JSON.parse(readFileSync(h.lockFile, 'utf8')).pid, first.pid);
    assert.ok(h.logLines().some((l) => l.ev === 'start' && l.queued === 2 && l.pending === 0 && l.pid === first.pid));

    const second = h.start();
    assert.equal(await second.exited, 1);
    assert.match(second.out, new RegExp(`not starting: another bridge \\(pid ${first.pid}\\) holds`));
    assert.equal(first.exitCode, null, 'the first bridge keeps running');
    assert.equal(JSON.parse(readFileSync(h.lockFile, 'utf8')).pid, first.pid);
    assert.equal(h.logLines().filter((l) => l.ev === 'start').length, 1, 'the refused bridge never started');
  } finally { await h.cleanup(); }
});

test('bridge: a stale lock left by a crashed bridge is taken over, and a clean stop removes the lock', async () => {
  const h = setup({ queued: [], pending: [] });
  try {
    const gone = await deadPid();
    writeFileSync(h.lockFile, JSON.stringify({ pid: gone, startedAt: '2026-12-15T00:00:00.000Z' }));
    const b = h.start();
    assert.ok(await waitFor(() => /took over a stale lock from pid \d+/.test(b.out)), b.out);
    assert.equal(JSON.parse(readFileSync(h.lockFile, 'utf8')).pid, b.pid);
    assert.ok(h.logLines().some((l) => l.ev === 'start' && l.tookOverLock === gone));
    b.kill('SIGTERM'); await b.exited;
    if (process.platform !== 'win32') assert.ok(!existsSync(h.lockFile), 'SIGTERM releases the lock');   // Windows kill is TerminateProcess: no handler runs, so the next start takes it over as stale
  } finally { await h.cleanup(); }
});

// ---- the rollback boundary ------------------------------------------------------------------------------------------

function preBridgeFiles(dir) {
  try {
    for (const f of ['bridge.mjs', 'unanswered.mjs']) writeFileSync(join(dir, f), execFileSync('git', ['show', `${PRE_161}:carbon-buzz/${f}`], { cwd: here, maxBuffer: 1 << 24, stdio: ['ignore', 'pipe', 'ignore'] }));
    return join(dir, 'bridge.mjs');
  } catch { return null; }
}

test('rollback boundary: the bridge before PR 161 ignores st.queued, so queued mentions are never delivered; this bridge delivers them', async (t) => {
  const old = setup({ queued: [queuedItem(1), queuedItem(2)], pending: [], wakes: [] });
  try {
    const oldBridge = preBridgeFiles(old.dir);
    if (!oldBridge) { t.skip(`git history for ${PRE_161} is not available (shallow clone)`); return; }
    const o = old.start(oldBridge);
    assert.ok(await waitFor(() => old.logLines().some((l) => l.ev === 'listening')), o.out);
    await new Promise((r) => setTimeout(r, 1500));   // many ticks with free wake slots
    assert.equal(old.wakeLines().length, 0, 'the pre-161 bridge delivered nothing from st.queued');
  } finally { await old.cleanup(); }

  const now = setup({ queued: [queuedItem(1), queuedItem(2)], pending: [], wakes: [] });
  try {
    const b = now.start();
    assert.ok(await waitFor(() => now.wakeLines().length === 2), b.out);
    assert.ok(now.wakeLines()[0].at(-1).includes('queued 1') && now.wakeLines()[1].at(-1).includes('queued 2'), 'oldest first');
  } finally { await now.cleanup(); }
});
