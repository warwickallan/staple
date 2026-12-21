// GH-205 (#205). An agent can say it's finished, and the bridge says when it's out of allowance or hasn't answered.
// Real bridge process, temp dirs, a pretend Buzz library that records what is posted, a pretend agent and a pretend
// `agy usage`. Nothing real is contacted.
// Run: node --test carbon-buzz/finish-allowance.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { NOTICE_TAG, allowanceState, allowanceText, isBridgeNotice, unansweredText } from './notices.mjs';

const bridgePath = join(import.meta.dirname, 'bridge.mjs');
const FROM = '22'.repeat(32);
const ROOM = 'room-1';

// Pretend Buzz: messages dropped as files in INJECT_DIR arrive as events; everything the bridge publishes is appended to PUB.
const LIB = `import { appendFileSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
const ROOM = ${JSON.stringify(ROOM)};
const dir = process.env.INJECT_DIR;
mkdirSync(dir, { recursive: true });
const seen = new Set();
let n = 0;
function emit(sock, sub, ev) {
  const raw = Buffer.from(JSON.stringify(ev ? ['EVENT', sub, ev] : ['EOSE', sub]));
  for (const fn of [...(sock.listeners.message || [])]) fn(raw);
}
function drain(sock) {
  if (!sock.chat) return;
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.json') || seen.has(name)) continue;
    seen.add(name);
    emit(sock, 'ch', JSON.parse(readFileSync(join(dir, name), 'utf8')));
    try { unlinkSync(join(dir, name)); } catch {}
  }
}
export function loadIdentity() { return { pk: '11'.repeat(32) }; }
export async function query() { return []; }
export async function publish(_ws, _id, ev) {
  const id = (++n).toString(16).padStart(64, 'e');
  appendFileSync(process.env.PUB, JSON.stringify({ ...ev, id }) + '\\n');
  return { ok: true, id, msg: '' };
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
// The pretend agent only records the wake. The tests write its reply files themselves.
const AGENT = `import { appendFileSync } from 'node:fs';
appendFileSync(process.env.WOKE, JSON.stringify(process.argv.at(-1)) + '\\n');
`;
// Pretend \`agy usage --json\`: prints whatever AGY_OUT holds, and counts its runs.
const AGY = `import { appendFileSync, readFileSync } from 'node:fs';
appendFileSync(process.env.AGY_RUNS, 'run\\n');
process.stdout.write(readFileSync(process.env.AGY_OUT, 'utf8'));
`;
const agyUsage = (remaining, resetTime) => ({ status: 'SUCCESS', num_turns: 0, usage: { total_tokens: 0 }, command: { data: { groups: [
  { name: 'Claude and GPT models', buckets: [
    { id: 'tp-weekly', window: 'weekly', remaining_fraction: remaining, ...(resetTime ? { reset_time: resetTime } : {}) },
    { id: 'tp-5h', window: '5h', remaining_fraction: 1, reset_time: '2026-12-18T20:00:00Z' }] },
  { name: 'Gemini Models', buckets: [{ id: 'g-weekly', window: 'weekly', remaining_fraction: 0.5, reset_time: '2026-12-20T00:00:00Z' }] }] } } });

const waitFor = (fn, ms = 8000) => new Promise((resolve, reject) => {
  const end = Date.now() + ms;
  const tick = () => { let v; try { v = fn(); } catch (e) { return reject(e); } if (v) return resolve(v); if (Date.now() > end) return reject(new Error('timed out')); setTimeout(tick, 30); };
  tick();
});
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const jsonl = (f) => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

async function withBridge(extraCfg, fn, { agy } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'carbon-205-'));
  const [inject, data, outbox, buzz] = ['inject', 'data', 'outbox', 'buzz'].map((d) => { const p = join(root, d); mkdirSync(p, { recursive: true }); return p; });
  writeFileSync(join(buzz, 'lib.mjs'), LIB);
  writeFileSync(join(root, 'agent.mjs'), AGENT);
  writeFileSync(join(root, 'agy.mjs'), AGY);
  writeFileSync(join(root, 'id.txt'), 'fixture-identity');
  const files = { woke: join(root, 'woke.txt'), pub: join(root, 'pub.jsonl'), agyOut: join(root, 'agy.json'), agyRuns: join(root, 'agy-runs.txt') };
  if (agy) writeFileSync(files.agyOut, JSON.stringify(agy));
  writeFileSync(join(root, 'cfg.json'), JSON.stringify({ buzzDir: buzz, identity: join(root, 'id.txt'), conversationId: 'conv-1', dataDir: data, outbox,
    agentExe: process.execPath, agentArgs: [join(root, 'agent.mjs')], name: 'Carbon', retryMs: 50, maxRetryMs: 100, reconnectMs: 100, tickMs: 40,
    ...(agy ? { allowance: { pool: 'google-thirdparty', agy: process.execPath, agyArgs: [join(root, 'agy.mjs')] } } : {}), ...extraCfg }));
  const proc = spawn(process.execPath, [bridgePath, join(root, 'cfg.json')], {
    env: { ...process.env, INJECT_DIR: inject, WOKE: files.woke, PUB: files.pub, AGY_OUT: files.agyOut, AGY_RUNS: files.agyRuns }, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = ''; proc.stderr.on('data', (c) => { err += c; });
  const logFile = join(data, 'log.jsonl');
  const lines = () => jsonl(logFile);
  const wokes = () => (existsSync(files.woke) ? readFileSync(files.woke, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  let k = 0;
  try {
    await waitFor(() => lines().some((l) => l.ev === 'listening'));
    await fn({ lines, wokes, outbox, inject,
      posts: () => jsonl(files.pub),
      setAgy(doc) { writeFileSync(files.agyOut, JSON.stringify(doc)); },
      agyRuns: () => (existsSync(files.agyRuns) ? readFileSync(files.agyRuns, 'utf8').split('\n').filter(Boolean).length : 0),
      say(id, { content = '@Carbon please do the job', from = FROM, tags = [] } = {}) {
        writeFileSync(join(inject, `${String(++k).padStart(4, '0')}.json`), JSON.stringify({ id, kind: 9, pubkey: from, created_at: Math.floor(Date.now() / 1000),
          tags: [['h', ROOM], ...tags], content }));
      },
      token(i = 0) { return JSON.parse(wokes()[i].match(/\{"channel".*?"text":"your reply"\}/)[0]).token; },
      reply(name, body) { writeFileSync(join(outbox, name + '.json'), JSON.stringify(body)); } });
  } catch (e) { e.message += '\n' + err; throw e; } finally {
    if (proc.exitCode == null) proc.kill();
    await new Promise((r) => (proc.exitCode != null ? r() : proc.once('exit', r)));
    rmSync(root, { recursive: true, force: true });
  }
}

const ID = 'ab'.repeat(32), ID2 = 'ac'.repeat(32), ROOT = 'cd'.repeat(32);
const threadOf = (ev) => (ev.tags.find((t) => t[0] === 'e') || [])[1];
const rejectedWhy = (b) => b.lines().filter((l) => l.ev === 'rejected').map((l) => l.why);

// ---- Done when 1: a reply, then one finish message, then nothing --------------------------------------------------------
test('after its reply, an agent can post one finish message in the same thread; a third is refused', () => withBridge({}, async (b) => {
  b.say(ID, { tags: [['e', ROOT, '', 'root']] });
  await waitFor(() => b.wokes().length === 1);
  assert.match(b.wokes()[0], /The token works twice.*"finish": true/s, 'the wake tells the agent about the finish message');
  const token = b.token();
  b.reply('on-it', { token, text: 'on it' });
  await waitFor(() => b.posts().length === 1);
  b.reply('done', { token, text: 'finished: PR 300 is up', finish: true });
  await waitFor(() => b.posts().length === 2);
  const [first, second] = b.posts();
  assert.equal(second.content, 'finished: PR 300 is up');
  assert.equal(threadOf(first), ROOT); assert.equal(threadOf(second), ROOT, 'the finish message goes to the same thread');
  assert.equal((second.tags.find((t) => t[0] === 'h') || [])[1], ROOM);
  assert.ok(b.lines().some((l) => l.ev === 'posted' && l.finish === true && l.replyTo === ID));
  b.reply('again', { token, text: 'one more thing', finish: true });
  await waitFor(() => rejectedWhy(b).length === 1);
  assert.deepEqual(rejectedWhy(b), ['token already used for a reply and a finish message']);
  await pause(300);
  assert.equal(b.posts().length, 2, 'the third message is never posted');
}));

test('the finish message takes its room and thread from the wake, never from the file', () => withBridge({}, async (b) => {
  b.say(ID);
  await waitFor(() => b.wokes().length === 1);
  const token = b.token();
  b.reply('a', { token, text: 'on it' });
  await waitFor(() => b.posts().length === 1);
  b.reply('b', { token, channel: 'another-room', replyTo: 'ef'.repeat(32), text: 'done', finish: true });
  await waitFor(() => b.posts().length === 2);
  assert.equal((b.posts()[1].tags.find((t) => t[0] === 'h') || [])[1], ROOM);
  assert.equal(threadOf(b.posts()[1]), ID);
}));

test('the finish message has its own time limit: after finishHours it is refused', () => withBridge({ finishHours: 0.0003 }, async (b) => {
  b.say(ID);
  await waitFor(() => b.wokes().length === 1);
  const token = b.token();
  b.reply('a', { token, text: 'on it' });
  await waitFor(() => b.posts().length === 1);
  await pause(1500);   // 0.0003 h is about 1.1 s
  b.reply('b', { token, text: 'done', finish: true });
  await waitFor(() => rejectedWhy(b).length === 1);
  assert.deepEqual(rejectedWhy(b), ['finish message too late']);
  assert.equal(b.posts().length, 1);
}));

test('a finish message still needs a token: one without, or with an unknown one, is refused', () => withBridge({}, async (b) => {
  b.say(ID);
  await waitFor(() => b.wokes().length === 1);
  b.reply('a', { token: b.token(), text: 'on it' });
  await waitFor(() => b.posts().length === 1);
  b.reply('b', { text: 'done', finish: true });
  b.reply('c', { token: 'f'.repeat(32), text: 'done', finish: true });
  await waitFor(() => rejectedWhy(b).length === 2);
  assert.deepEqual(rejectedWhy(b), ['no live wake token', 'no live wake token']);
  assert.equal(b.posts().length, 1);
}));

test('a second message with the token but without "finish": true is refused, as before #205', () => withBridge({}, async (b) => {
  b.say(ID);
  await waitFor(() => b.wokes().length === 1);
  const token = b.token();
  b.reply('a', { token, text: 'on it' });
  await waitFor(() => b.posts().length === 1);
  b.reply('b', { token, text: 'reused reply' });
  await waitFor(() => rejectedWhy(b).length === 1);
  assert.deepEqual(rejectedWhy(b), ['token already used: a finish message needs "finish": true']);
  b.reply('c', { token, text: 'done', finish: true });
  await waitFor(() => b.posts().length === 2);
  assert.equal(b.posts()[1].content, 'done', 'the refused one did not use up the finish message');
}));

test('"finish": true on a token that has not replied yet is just the reply; it does not use up the finish', () => withBridge({}, async (b) => {
  b.say(ID);
  await waitFor(() => b.wokes().length === 1);
  const token = b.token();
  b.reply('a', { token, text: 'on it', finish: true });
  await waitFor(() => b.posts().length === 1);
  b.reply('b', { token, text: 'done', finish: true });
  await waitFor(() => b.posts().length === 2);
  assert.ok(b.lines().some((l) => l.ev === 'posted' && l.finish === true));
}));

// ---- Done when 2 and 3: out of allowance, and no answer ----------------------------------------------------------------
test('out of allowance: said in the room once for the limit, with the reset time; each sender hears in their own thread', () =>
  withBridge({ unansweredMinutes: 0.005 }, async (b) => {
    b.say(ID); b.say(ID2, { tags: [['e', ROOT, '', 'root']] });
    await waitFor(() => b.lines().filter((l) => l.ev === 'notice' && l.why === 'unanswered').length === 2);
    await pause(600);
    const posts = b.posts();
    const room = posts.filter((p) => /out of allowance until/.test(p.content) && !threadOf(p));
    assert.equal(room.length, 1, 'once for the limit, not once for each mention');
    assert.equal(room[0].content, 'Carbon is out of allowance until 2026-12-20 09:30 UTC. Messages to Carbon wait until then.');
    const threads = posts.filter((p) => /^No answer from Carbon/.test(p.content));
    assert.deepEqual(threads.map(threadOf).sort(), [ID, ROOT].sort(), 'each sender is told in the thread they wrote in');
    assert.ok(threads.every((p) => p.content.includes('out of allowance until 2026-12-20 09:30 UTC')));
    assert.ok(posts.every(isBridgeNotice), 'everything the bridge says by itself carries the notice tag');
    assert.ok(posts.every((p) => !p.content.includes('@')), 'and never an @');
    assert.equal(b.lines().filter((l) => l.ev === 'out-of-allowance').length, 1);
  }, { agy: agyUsage(0, '2026-12-20T09:30:00Z') }));

test('out of allowance with no reset time: the room is told the time is not known', () =>
  withBridge({ unansweredMinutes: 0.005 }, async (b) => {
    b.say(ID);
    await waitFor(() => b.posts().length === 2);
    const room = b.posts().find((p) => !threadOf(p));
    assert.equal(room.content, "Carbon is out of allowance. The provider didn't say when it resets.");
    assert.match(b.posts().find(threadOf).content, /the reset time isn't known/);
  }, { agy: agyUsage(0, null) }));

test('a new limit is announced again once the old one has ended', () =>
  withBridge({ unansweredMinutes: 0.005 }, async (b) => {
    const out = (f) => (p) => !threadOf(p) && f(p.content);
    b.say(ID);
    await waitFor(() => b.posts().filter(out((c) => c.includes('2026-12-20 09:30'))).length === 1);
    // The same limit again: no second room message.
    b.say(ID2);
    await waitFor(() => b.posts().filter((p) => threadOf(p) === ID2).length === 1);
    assert.equal(b.posts().filter(out(() => true)).length, 1);
    // The limit ends (allowance seen again), then a new one starts: it is announced.
    const ID3 = 'ad'.repeat(32), ID4 = 'ae'.repeat(32);
    b.setAgy(agyUsage(0.5, '2026-12-27T09:30:00Z')); b.say(ID3);
    await waitFor(() => b.posts().filter((p) => threadOf(p) === ID3).length === 1);
    b.setAgy(agyUsage(0, '2026-12-27T09:30:00Z')); b.say(ID4);
    await waitFor(() => b.posts().filter((p) => threadOf(p) === ID4).length === 1);
    await pause(300);
    assert.deepEqual(b.posts().filter(out(() => true)).map((p) => p.content.match(/until (\S+)/)[1]), ['2026-12-20', '2026-12-27']);
  }, { agy: agyUsage(0, '2026-12-20T09:30:00Z') }));

test('no answer but allowance left: the sender is told once in their thread, and nothing is said in the room', () =>
  withBridge({ unansweredMinutes: 0.005 }, async (b) => {
    b.say(ID, { tags: [['e', ROOT, '', 'root']] });
    await waitFor(() => b.posts().length === 1);
    await pause(800);
    assert.equal(b.posts().length, 1, 'told once');
    assert.equal(threadOf(b.posts()[0]), ROOT);
    assert.equal(b.posts()[0].content, 'No answer from Carbon to this message yet. Carbon has it, and has been quiet for 0.005 minutes. That doesn\'t mean Carbon is down. Ask again only if you still need an answer.');
  }, { agy: agyUsage(0.4, '2026-12-20T09:30:00Z') }));

test('no allowance block: the sender is still told once, and agy is never run', () => withBridge({ unansweredMinutes: 0.005 }, async (b) => {
  b.say(ID);
  await waitFor(() => b.posts().length === 1);
  await pause(800);
  assert.equal(b.posts().length, 1);
  assert.equal(b.posts()[0].content, 'No answer from Carbon to this message yet. Carbon has it, and has been quiet for 0.005 minutes. That doesn\'t mean Carbon is down. Ask again only if you still need an answer.');
  assert.equal(b.agyRuns(), 0);
}));

test('an answered mention gets no notice and no allowance check', () => withBridge({ unansweredMinutes: 0.01 }, async (b) => {
  b.say(ID);
  await waitFor(() => b.wokes().length === 1);
  b.reply('a', { token: b.token(), text: 'on it' });
  await waitFor(() => b.posts().length === 1);
  await pause(1200);
  assert.equal(b.posts().length, 1);
  assert.equal(b.agyRuns(), 0);
}, { agy: agyUsage(0, '2026-12-20T09:30:00Z') }));

test('agy output that fails is treated as unknown, and the sender is still told', () => withBridge({ unansweredMinutes: 0.005 }, async (b) => {
  b.say(ID);
  await waitFor(() => b.posts().length === 1);
  assert.match(b.posts()[0].content, /Its allowance couldn't be checked/);
  assert.ok(b.lines().some((l) => l.ev === 'allowance-unknown'));
}, { agy: { status: 'ERROR' } }));

// ---- Done when 4: bridge messages never wake an agent ------------------------------------------------------------------
test("another bridge's notice never wakes this agent, even with its name in it; an ordinary mention still does", () => withBridge({}, async (b) => {
  const other = '33'.repeat(32);
  b.say(ID, { from: other, content: 'No answer from Gravity after 10 minutes. @Carbon Carbon', tags: [[...NOTICE_TAG]] });
  b.say(ID2, { from: other, content: '@Carbon a real question' });
  await waitFor(() => b.wokes().length === 1);
  await pause(400);
  assert.equal(b.wokes().length, 1);
  assert.match(b.wokes()[0], /a real question/);
}));

test('the queued notice carries the notice tag too', () => withBridge({ maxWakes: 1 }, async (b) => {
  b.say(ID); b.say(ID2);
  await waitFor(() => b.posts().some((p) => /^queued/.test(p.content)));
  assert.ok(b.posts().every(isBridgeNotice));
}));

// ---- the texts -------------------------------------------------------------------------------------------------------
test('allowanceState: the latest reset of the used-up windows; unknown pool is null', () => {
  const r = [{ pool: 'p', windows: [{ remainingPercent: 0, resetsAt: '2026-12-19T00:00:00.000Z' }, { remainingPercent: 0, resetsAt: '2026-12-21T00:00:00.000Z' }, { remainingPercent: 50, resetsAt: '2026-12-30T00:00:00.000Z' }] }];
  assert.deepEqual(allowanceState(r, 'p'), { out: true, resetsAt: '2026-12-21T00:00:00.000Z' });
  assert.deepEqual(allowanceState([{ pool: 'p', windows: [{ remainingPercent: 3 }] }], 'p'), { out: false });
  assert.equal(allowanceState(r, 'q'), null);
  assert.equal(allowanceState(null, 'p'), null);
});

test('notice texts never carry an @, even from an odd agent name', () => {
  assert.ok(!allowanceText('@Gr@vity', null).includes('@'));
  assert.ok(!unansweredText('@Gr@vity', 10, { out: true, resetsAt: null }, true).includes('@'));
});

test('bridge.mjs loads the notices module and tags its own messages', () => {
  const src = readFileSync(bridgePath, 'utf8');
  assert.match(src, /from '\.\/notices\.mjs'/);
  assert.equal(readdirSync(import.meta.dirname).includes('notices.mjs'), true);
});
