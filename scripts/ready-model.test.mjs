// The ready-model rule (GH-457): the real rule and the real gate with a stand-in Ollama, graphics card and guard file, then the
// real gate and the real guard started from their own files. Waits are about 60 times shorter than in life.
//   node --test scripts/ready-model.test.mjs        PWSH=<path> if PowerShell isn't on the path; without it the guard's tests are skipped
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { once } from 'node:events';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { makeGate, logWriter, ageReader } from '../honey-badger/runner/ollama-gate.mjs';
import { norm } from '../honey-badger/runner/card.mjs';
import { gameTimer, daySummary, historyFrom, during } from '../honey-badger/runner/card-watch.mjs';

const RUNNER = path.resolve(import.meta.dirname, '..', 'honey-badger', 'runner');
const READY = 'ready:35b', CODER = 'coder:30b', SMALL = 'small:4b', TINY = 'search:300m', SIZE = { [READY]: 13000, [CODER]: 19000, [SMALL]: 4000, [TINY]: 900 };
const T = { every: 0.05, lease: 1.5, renew: 0.3, quiet: 0.6, silent: 0.8, start: 0.3, idle: 0.3, linger: 0.1, hold: 1.5, wait: 6, doubt: 0.3, unused: 1, overstay: 2.5, tight: 0.3 };
const sleep = (s) => new Promise((ok) => setTimeout(ok, s * 1000));
const secs = () => Date.now() / 1000;
// Everything a test must stop or delete afterwards. The newest goes first, so a program has gone before the folder it writes in, and one
// that fails doesn't stop the rest: Node's own t.after runs the oldest first and skips the others after a failure, which left programs running (GH-475).
const tidying = new WeakMap();
function after(t, job) {
  if (!tidying.has(t)) {
    const jobs = []; tidying.set(t, jobs);
    t.after(async () => {
      const failed = [];
      while (jobs.length) try { await jobs.pop()(); } catch (e) { failed.push(e); }
      if (failed.length) throw failed.length === 1 ? failed[0] : new AggregateError(failed, failed.map((e) => e.message).join('; '));
    });
  }
  tidying.get(t).push(job);
}
const send = (url, b, more = {}) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b), ...more });

// What the rule relies on in Ollama, each seen on the real one on 26 Dec 2026: a load takes time and is dropped if its caller
// hangs up; a lease runs out; a call without a lease keeps the old one, or gets 5 minutes if it loaded the model; a model told
// to go finishes its answer first and takes `unload_s` to leave. `clash` notes every moment when two models were loaded or loading together,
// not counting the tiny one.
async function fakeOllama(t) {
  const o = { load_s: 0.2, unload_s: 0, going: new Map(), loaded: new Map(), loading: [], answering: [], calls: [], clash: [], up: true, miss: 0, hang: false };
  const both = () => { const m = new Set([...o.loaded.keys(), ...o.loading].filter((n) => n !== TINY)); if (m.size > 1) o.clash.push([...m]); };
  const drop = (list, m) => list.splice(list.indexOf(m), 1);
  o.sweep = () => { for (const [m, v] of o.loaded) if (v.until < secs() && !o.answering.includes(m)) o.loaded.delete(m); };
  const began = []; o.loadsOf = (m) => began.filter((n) => n === m).length;
  o.has = (m) => { o.sweep(); return o.loaded.has(m); };
  const s = http.createServer(async (q, r) => {
    let text = ''; for await (const c of q) text += c;
    const say = (v, code = 200) => { r.writeHead(code, { 'Content-Type': 'application/json' }); r.end(JSON.stringify(v)); };
    if (!o.up) return say({}, 503);
    o.sweep();
    if (q.method === 'GET' && o.hang) return;
    if (q.method === 'GET' && o.miss > 0) { o.miss--; return say({}, 503); }
    if (q.method === 'GET') return say({ models: [...o.loaded.keys()].map((name) => ({ name, size_vram: (SIZE[name] ?? 1000) * 2 ** 20, expires_at: String(o.loaded.get(name).until) })) });
    const b = JSON.parse(text), m = norm(b.model); o.calls.push({ path: q.url, ...b });
    if (b.keep_alive === 0) { while (o.answering.includes(m)) await sleep(0.01); if (!o.going.has(m)) o.going.set(m, sleep(o.unload_s).then(() => { o.loaded.delete(m); o.going.delete(m); })); await o.going.get(m); return say({}); }
    await o.going.get(m);
    if (!o.loaded.has(m)) {
      o.loading.push(m); began.push(m); both();
      const end = secs() + o.load_s; while (secs() < end && o.up && !r.destroyed) await sleep(0.01);
      drop(o.loading, m);
      if (r.destroyed || !o.up) return r.destroy();
      o.loaded.set(m, { lease: 300 }); both();
    }
    const v = o.loaded.get(m);
    if (b.keep_alive !== undefined) v.lease = b.keep_alive < 0 ? 1e9 : parseFloat(b.keep_alive);
    if (b.answer_s) {
      o.answering.push(m); r.writeHead(200); r.write('a');
      const end = secs() + b.answer_s; while (secs() < end && !r.destroyed) await sleep(0.01);
      drop(o.answering, m); v.until = secs() + v.lease; return r.end('b');
    }
    v.until = secs() + v.lease; say({ ok: true });
  }).listen(0, '127.0.0.1');
  await new Promise((ok) => s.once('listening', ok));
  after(t, () => { s.close(); s.closeAllConnections(); });
  return Object.assign(o, { url: `http://127.0.0.1:${s.address().port}` });
}

async function setUp(t, { model = READY, times = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ready-')), at = (n) => path.join(dir, n);
  after(t, () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const o = await fakeOllama(t);
  const x = { dir, at, o, other: 700, blind: false, seen: [], dead: false };
  x.set = (m) => fs.writeFileSync(at('ready-model.json'), JSON.stringify({ model: m, needs_mib: 13100, spare_mib: 1500 }));
  x.game = (on) => fs.writeFileSync(at('guard-state.json'), JSON.stringify({ gaming: on, remote_block: false }));
  x.free = async () => (x.blind ? null : 24576 - x.other - [...o.loaded.keys()].reduce((n, m) => n + (SIZE[m] ?? 1000), 0));
  fs.writeFileSync(at('key'), 'k'.repeat(40)); x.set(model); x.game(false);
  x.config = { ollama: o.url, guard_state: at('guard-state.json'), log_dir: at('log'), manage_key_file: at('key'), models_dir: dir, ready_model: at('ready-model.json'), allow_local: true, times: { ...T, ...times } };
  x.start = async () => {
    const g = x.gate = makeGate(x.config, { free: x.free });
    const said = g.card.said; g.card.said = (w) => { x.seen.push(w.split(':')[0]); said(w); };
    await g.card.tick(); g.card.run();
    await new Promise((ok) => g.server.listen(0, '127.0.0.1', ok));
    x.url = `http://127.0.0.1:${g.server.address().port}`;
  };
  x.stop = () => { x.gate.card.stop(); x.gate.card.ollama.stopLoading(); x.gate.server.close(); x.gate.server.closeAllConnections(); };
  await x.start(); after(t, async () => { x.stop(); await x.gate.log.written(); });
  const state = () => JSON.stringify([x.gate.card.show(), [...o.loaded.keys()], o.loading]);
  x.until = async (what, s = 6) => { const end = secs() + s; while (secs() < end) { if (await what()) return; await sleep(0.01); } assert.fail(`didn't happen in ${s} s: ${state()}`); };
  x.never = async (what, s) => { const end = secs() + s; while (secs() < end) { assert.ok(!(await what()), state()); await sleep(0.01); } };
  x.ready = () => x.until(() => x.gate.card.show().state === 'ready');
  x.here = () => o.has(READY) || o.loading.includes(READY);
  x.turn = async (id, m = CODER, going = false) => (await send(`${x.url}/card/turn`, { id, who: id, model: m, going })).json();
  x.done = (id) => send(`${x.url}/card/done`, { id });
  x.call = (m, more = {}, p = '/api/generate') => send(x.url + p, { model: m, stream: false, ...more });
  return x;
}

// 1. A game, or JARVIS
test('a game takes the card from a ready model, and it returns after a quiet spell', async (t) => {
  const x = await setUp(t); await x.ready();
  x.game(true);
  await x.until(() => !x.o.has(READY), 1);
  await x.never(x.here, 1.2);
  assert.equal(x.gate.card.show().state, 'game');
  assert.ok(x.gate.card.show().left_s >= 0);
  const r = await x.call(CODER);
  assert.equal(r.status, 503); assert.match((await r.json()).error, /gaming/);
  const ended = secs(); x.game(false); await x.ready();
  assert.ok(secs() - ended >= T.quiet);
});

test('a game starting during the load breaks it off', async (t) => {
  const x = await setUp(t); x.o.load_s = 3;
  await x.until(() => x.o.loading.includes(READY));
  x.game(true);
  await x.until(() => !x.o.loading.length, 1);
  await x.never(x.here, 0.5);
});

test('a game cuts a long answer short, whichever model is giving it, and the caller is not left hanging', async (t) => {
  const x = await setUp(t);
  for (const m of [READY, CODER]) {
    await x.ready();
    const call = x.call(m, { answer_s: 20 }).then((r) => r.text()).then(() => 'whole', () => 'cut');
    await x.until(() => x.o.answering.includes(m));
    x.game(true);
    assert.equal(await Promise.race([call, sleep(1.5).then(() => 'hanging')]), 'cut');
    await x.until(() => !x.o.has(READY) && !x.o.answering.length, 1);
    x.game(false);
  }
});

test('JARVIS short of room sends the model away, and it stays away while there is none', async (t) => {
  const x = await setUp(t); await x.ready();
  x.other = 11000;                                           // the voice and more
  await x.until(() => !x.o.has(READY), 1);
  assert.ok(x.seen.includes('jarvis'));
  await x.never(x.here, 1.2);
  assert.equal(x.gate.card.show().state, 'no-room');
  x.other = 700; await x.ready();
});

// 2. Other jobs
test('two jobs take turns, never together, and the model comes back', async (t) => {
  const x = await setUp(t); x.o.unload_s = 0.3; await x.ready();
  await x.turn('A'); await sleep(0.02); await x.turn('B', SMALL);
  await x.until(async () => (await x.turn('A')).go);
  assert.ok(!x.here());
  await send(`${x.o.url}/api/generate`, { model: CODER });          // the job talks to Ollama itself
  await x.never(async () => { await x.turn('A'); return (await x.turn('B', SMALL)).go; }, 1);
  await x.done('A');
  await x.until(async () => (await x.turn('B', SMALL)).go);
  assert.ok(!x.o.has(CODER));
  await send(`${x.o.url}/api/generate`, { model: SMALL });
  await x.done('B'); await x.ready();
  assert.deepEqual(x.o.clash, []);
});

test('a ready model stays for as long as nothing wants the card', async (t) => {
  const x = await setUp(t); await x.ready();
  await x.never(() => !x.o.has(READY), T.lease * 2);
});

test('nobody new gets a turn just after a restart, until jobs under way have had time to say so', async (t) => {
  const x = await setUp(t, { times: { start: 1 } }), began = secs();
  await x.until(async () => (await x.turn('A')).go);
  assert.ok(secs() - began >= 0.8);
});

test('a job that dies holding the card loses its turn', async (t) => {
  const x = await setUp(t); await x.ready();
  await x.until(async () => (await x.turn('A')).go);
  await x.until(async () => (await x.turn('B')).go, 3);
  assert.equal((await x.turn('A')).go, false);
  await x.done('A'); await x.done('B'); await x.ready();
});

test('a job may ask for the ready model itself, and has it alone', async (t) => {
  const x = await setUp(t); x.o.unload_s = 0.2; await x.ready();
  await x.until(async () => (await x.turn('A', READY)).go, 3);
  await send(`${x.o.url}/api/generate`, { model: READY });                                               // the job's own load
  const beat = setInterval(() => x.turn('A', READY, true), 200); after(t, () => clearInterval(beat));
  const call = x.call(CODER); await x.never(() => !x.o.has(READY), T.hold); assert.ok(!x.o.has(CODER));
  clearInterval(beat); await x.done('A'); assert.equal((await call).status, 200);
  await x.ready(); assert.deepEqual(x.o.clash, []);
});

test('no turn is given while a game is on', async (t) => {
  const x = await setUp(t); x.game(true);
  await x.until(() => x.gate.card.show().state === 'game');
  await x.never(async () => (await x.turn('A')).go, 0.5);
  x.game(false);
  await x.until(async () => (await x.turn('A')).go);
});

test('a model loaded by somebody who never asked is left alone at first, and ours goes', async (t) => {
  const x = await setUp(t); await x.ready();
  await send(`${x.o.url}/api/generate`, { model: SMALL, keep_alive: '0.8s' });
  await x.until(() => !x.o.has(READY), 1);
  assert.ok(x.o.has(SMALL));
  await x.ready();
  assert.equal(x.o.calls.filter((c) => c.model === SMALL && c.keep_alive === 0).length, 0);
});

test('calls through the gate never have two models loaded, and all are answered', async (t) => {
  const x = await setUp(t, { times: { wait: 30 } }); x.o.unload_s = 0.3; await x.ready();
  const caller = async (m, n) => { for (let i = 0; i < n; i++) { const r = await x.call(m, { keep_alive: -1, answer_s: 0.03 }); assert.equal(r.status, 200); await r.text(); } };
  await Promise.all([caller(CODER, 5), caller(SMALL, 5), caller(READY, 5), caller(READY, 5), caller(CODER, 5)]);
  assert.deepEqual(x.o.clash, []);
  await x.ready();
});

test('one busy caller cannot keep the others waiting for good', async (t) => {
  const x = await setUp(t, { times: { wait: 20 } }); await x.ready();
  let on = true; const flood = async () => { while (on) await (await x.call(CODER, { answer_s: 0.05 })).text(); };
  const floods = [flood(), flood()];
  await x.until(() => x.o.has(CODER));
  const asked = secs(); assert.equal((await x.call(SMALL)).status, 200);
  assert.ok(secs() - asked < 5, 'it had its turn');
  on = false; await Promise.all(floods);
  assert.deepEqual(x.o.clash, []);
});

test("a call for the ready model waits behind a job without holding it up", async (t) => {
  const x = await setUp(t); await x.ready();
  await x.turn('A'); await x.until(() => x.gate.card.show().state === 'job');
  let got = false; const call = x.call(READY).then((r) => { got = r.status; });
  await x.until(async () => (await x.turn('A')).go, 2);
  assert.equal(got, false);
  await x.done('A'); await call; assert.equal(got, 200);
});

test("a caller can't pin the ready model or change how it is loaded, and other options go through", async (t) => {
  const x = await setUp(t); await x.ready();
  await x.call(READY, { keep_alive: -1, options: { num_ctx: 4096, num_gpu: 99, temperature: 0 }, prompt: 'hi' });
  const c = x.o.calls.find((c) => c.prompt === 'hi');
  assert.deepEqual([c.keep_alive, c.options], [`${T.lease}s`, { temperature: 0 }]);
});

test('a call that waits too long is told why, and one whose caller hangs up leaves the line', async (t) => {
  const x = await setUp(t, { times: { wait: 0.6, silent: 5 } }); await x.ready();
  await x.until(async () => (await x.turn('A')).go);
  const r = await x.call(SMALL); assert.equal(r.status, 503); assert.match((await r.json()).error, /A has the card/);
  await assert.rejects(send(`${x.url}/api/chat`, { model: 'other:1b' }, { signal: AbortSignal.timeout(150) }));
  await x.until(() => !x.gate.card.show().waiting.length, 2);
  assert.ok(!x.o.calls.some((c) => c.model === 'other:1b'));
});

test('a model left loaded from outside is unloaded when unused for a while, and then the line moves', async (t) => {
  const x = await setUp(t); await x.ready();
  await send(`${x.o.url}/api/generate`, { model: SMALL, keep_alive: -1 }); const left = secs();      // pinned, never asking the gate
  await x.until(() => !x.o.has(READY), 1);
  const r = await x.call(CODER); assert.equal(r.status, 200);
  assert.ok(secs() - left >= T.unused, 'it had its time'); assert.ok(!x.o.has(SMALL));
  await x.gate.log.written();
  assert.match(fs.readFileSync(x.at(`log/gate-${new Date().toISOString().slice(0, 10)}.log`), 'utf8'), /card left over: unloading small:4b/);
  await x.ready();
});

test('a model somebody keeps using past the gate goes too, after longer', async (t) => {
  const x = await setUp(t); await x.ready();
  const outside = () => send(`${x.o.url}/api/generate`, { model: SMALL, keep_alive: -1 });
  await outside(); const began = secs(), use = setInterval(() => { if (x.o.has(SMALL)) outside(); }, 200); after(t, () => clearInterval(use));
  await x.never(() => !x.o.has(SMALL), T.overstay - 0.4);
  await x.until(() => !x.o.has(SMALL), 1); assert.ok(secs() - began >= T.overstay - 0.1);
});

test('a gate that starts beside a pinned model gets past it', async (t) => {
  const x = await setUp(t, { model: '' });
  await x.call(CODER, { keep_alive: -1 }); x.stop(); x.set(READY); await x.start();
  assert.equal((await x.call(SMALL)).status, 200); assert.ok(!x.o.has(CODER));
});

test('a small model stays beside the ready one and beside a job, is never unloaded, and makes nobody wait', async (t) => {
  const x = await setUp(t); await x.ready();
  await send(`${x.o.url}/api/generate`, { model: TINY, keep_alive: -1 });
  await x.never(() => !x.o.has(READY) || !x.o.has(TINY), T.overstay + 0.5);
  await (await x.call(CODER)).text(); await x.until(() => x.gate.card.show().state === 'ready');       // seen once, so its size is known
  const asked = secs(); assert.equal((await x.call(CODER)).status, 200);
  assert.ok(secs() - asked < T.unused, 'it did not wait for the small one'); assert.ok(x.o.has(TINY));
  await x.ready(); assert.ok(x.o.has(TINY));
});

test('a small model with no room beside it is left over like any other', async (t) => {
  const x = await setUp(t); x.other = 24576 - 13100 - 1500 - 400;                                         // room for the ready one, not both
  await x.ready(); x.o.loaded.delete(READY);
  await send(`${x.o.url}/api/generate`, { model: TINY, keep_alive: -1 });
  await x.until(() => !x.o.has(TINY), T.unused + 1); await x.ready();
});

test('calls for a small model go in beside the ready one, which stays', async (t) => {
  const x = await setUp(t); await x.ready();
  await send(`${x.o.url}/api/generate`, { model: TINY, keep_alive: '0.1s' }); await x.until(() => x.gate.card.sizes.has(TINY)); await x.until(() => !x.o.has(TINY));
  await x.until(() => !x.gate.card.show().loaded.includes(TINY));
  for (let i = 0; i < 5; i++) { assert.equal((await x.call(TINY)).status, 200); assert.ok(x.o.has(READY)); await sleep(0.1); }
  assert.ok(!x.seen.includes('job'));
  x.game(true); await x.until(() => !x.o.has(READY), 1);
});

test('calls for a small model all day do not keep the ready one away', async (t) => {
  const x = await setUp(t); x.game(true); await x.until(() => x.gate.card.show().state === 'game');
  await send(`${x.o.url}/api/generate`, { model: TINY }); await x.until(() => x.gate.card.sizes.has(TINY)); x.game(false);
  let on = true; const calls = (async () => { while (on) { await (await x.call(TINY)).text(); await sleep(0.25); } })();
  await x.ready(); on = false; await calls; assert.equal(x.o.loadsOf(READY), 1, 'and no call calls a load off');
});

test("calls for the ready model join the line, so another model's calls cannot starve them", async (t) => {
  const x = await setUp(t, { times: { wait: 5 } }); x.o.unload_s = 0.1; await x.ready();
  let on = true; const flood = (async () => { while (on) await (await x.call(CODER, { answer_s: 0.05 })).text(); })();
  await x.until(() => x.o.has(CODER));
  for (let i = 0; i < 3; i++) {                              // and the other way about: both keep getting their turn
    const asked = secs(); assert.equal((await x.call(READY)).status, 200); assert.ok(secs() - asked < 4);
    const n = x.o.calls.filter((c) => c.model === CODER).length; await x.until(() => x.o.calls.filter((c) => c.model === CODER).length > n, 4);
  }
  on = false; await flood; assert.deepEqual(x.o.clash, []);
});

test('a call for the ready model does not wait for a quiet spell, and a run of them stays together', async (t) => {
  const x = await setUp(t, { times: { quiet: 30, linger: 0.4 } });
  assert.equal((await x.call(READY)).status, 200);
  await x.call(CODER); const loads = () => x.o.loadsOf(READY), one = loads(), asked = secs();
  const other = sleep(0.5).then(() => x.call(CODER));
  for (let i = 0; i < 5; i++) { assert.equal((await x.call(READY, { answer_s: 0.1 })).status, 200); }
  assert.ok(secs() - asked < 5); assert.equal(loads(), one + 1, 'loaded once for all five');
  assert.equal((await other).status, 200); assert.deepEqual(x.o.clash, []);
});

test('calls for the ready model do not hold up others while JARVIS leaves it no room', async (t) => {
  const x = await setUp(t, { times: { wait: 3 } }); await x.ready(); x.other = 11000;
  await x.until(() => x.gate.card.show().state === 'no-room');
  const call = x.call(READY); await sleep(0.1);
  const asked = secs(); assert.equal((await x.call(SMALL)).status, 200); assert.ok(secs() - asked < 2);
  x.other = 700; assert.equal((await call).status, 200);
});

// 3 and 4. Restarts, and not being able to tell
test('Ollama restarting brings the model back, but not during a game', async (t) => {
  const x = await setUp(t), restart = async () => { x.o.up = false; x.o.loaded.clear(); await sleep(0.3); x.o.up = true; };
  await x.ready(); await restart(); assert.ok(x.seen.includes('unknown')); await x.ready();
  x.game(true); await x.until(() => !x.o.has(READY), 1); await restart();
  await x.never(x.here, 1.2);
});

// These take the looks one at a time.
const byHand = async (x) => { x.gate.card.stop(); await sleep(0.15); return async (miss = 0) => { x.o.miss = miss; await x.gate.card.tick(); x.o.miss = 0; return x.gate.card.show().state; }; };

test('two looks that Ollama does not answer change nothing, and the third does', async (t) => {
  const x = await setUp(t, { times: { lease: 30 } }); await x.ready(); const look = await byHand(x);
  for (let i = 0; i < 3; i++) { assert.deepEqual([await look(1), await look(1), await look()], ['ready', 'ready', 'ready']); assert.ok(x.o.has(READY)); }
  assert.equal(x.o.loadsOf(READY), 1); assert.ok(!x.seen.includes('unknown'));
  await look(1); await look(1);
  assert.equal(await look(1), 'unknown'); assert.equal(x.gate.card.show().reason, "can't read Ollama");
  await x.until(() => !x.o.has(READY), 1);
});

test('the gate freezing for 4 seconds while it asks takes nothing off the card, and breaks off no load', async (t) => {
  const x = await setUp(t, { times: { lease: 30 } }); await x.ready(); const look = await byHand(x), { game } = x.gate.card;
  const frozen = async () => { x.gate.card.game = async () => { await null; const end = Date.now() + 4000; while (Date.now() < end); return game(); }; const s = await look(); x.gate.card.game = game; return s; };
  assert.equal(await frozen(), 'ready'); assert.equal(x.gate.card.missed, 1, 'the freeze did cost it the answer');
  assert.equal(await look(), 'ready'); assert.ok(x.o.has(READY)); assert.equal(x.o.loadsOf(READY), 1);
  const y = await setUp(t); y.o.load_s = 6; await y.until(() => y.o.loading.includes(READY)); const look2 = await byHand(y), g2 = y.gate.card.game;
  y.gate.card.game = async () => { await null; const end = Date.now() + 4000; while (Date.now() < end); return g2(); };
  assert.equal(await look2(), 'loading'); y.gate.card.game = g2; assert.equal(y.gate.card.missed, 1);
  await y.until(() => y.o.has(READY), 8); assert.equal(await look2(), 'ready'); assert.equal(y.o.loadsOf(READY), 1);
});

test('an Ollama that never answers a look loses the ready model within 20 seconds, at the real pace', async (t) => {
  const x = await setUp(t, { times: { every: 2, lease: 110 } }); await x.ready();
  x.o.hang = true; const from = secs();
  await x.until(() => x.gate.card.show().state === 'unknown', 20); const said = secs() - from;
  await x.until(() => !x.o.has(READY), 1); t.diagnostic(`said so after ${said.toFixed(1)} s, gone after ${(secs() - from).toFixed(1)} s`);
  assert.equal(x.gate.card.show().reason, "can't read Ollama"); await x.never(x.here, 1);
});

test('a look that Ollama does not answer does not break off a load, or take a job\'s turn', async (t) => {
  const x = await setUp(t); x.o.load_s = 1; await x.until(() => x.o.loading.includes(READY)); const look = await byHand(x);
  assert.equal(await look(1), 'loading'); assert.equal(await look(1), 'loading');
  await x.until(() => x.o.has(READY)); assert.equal(await look(), 'ready'); assert.equal(x.o.loadsOf(READY), 1);
  await x.turn('job'); await x.until(async () => { await look(); return (await x.turn('job')).go; });
  assert.equal(await look(1), 'job'); assert.equal((await x.turn('job')).go, true);
  x.blind = true; assert.equal(await look(1), 'unknown');     // but not when the card can't be read either
});

test('a game, a guard that cannot be read or JARVIS short of room is acted on at once, though Ollama does not answer', async (t) => {
  for (const [breaks, state] of [[(x) => x.game(true), 'game'], [(x) => fs.rmSync(x.at('guard-state.json')), 'unknown'], [(x) => { x.blind = true; }, 'unknown'], [(x) => { x.other = 11000; }, 'unknown']]) {
    const x = await setUp(t, { times: { lease: 30 } }); await x.ready(); const look = await byHand(x);
    breaks(x); assert.equal(await look(1), state); await x.until(() => !x.o.has(READY), 1);
  }
});

test("a card, guard or setting that can't be read unloads it, keeps it off, and says so in one place", async (t) => {
  const x = await setUp(t, { times: { stale: 1 } });
  const beat = setInterval(() => { if (!x.quietGuard) x.game(false); }, 100); after(t, () => clearInterval(beat));
  for (const [breaks, mends, words] of [
    [() => { x.blind = true; }, () => { x.blind = false; }, "can't read the graphics card"],
    [() => { x.quietGuard = true; }, () => { x.quietGuard = false; }, "can't read the game guard"],           // stopped: its last word gets old
    [() => { x.quietGuard = true; fs.rmSync(x.at('guard-state.json')); }, () => { x.quietGuard = false; }, "can't read the game guard"],
    [() => fs.writeFileSync(x.at('ready-model.json'), '{"model": "rea'), () => x.set(READY), "can't read the ready model's settings"],
  ]) {
    await x.ready(); breaks();
    await x.until(() => !x.here(), 3); await x.never(x.here, 1);
    const said = await (await fetch(`${x.url}/card`)).json();
    assert.deepEqual([said.state, said.reason], ['unknown', words]);
    const asked = secs(), r = await x.call(CODER); assert.equal(r.status, 503); assert.ok(secs() - asked < 1.5, 'refused soon'); if (!words.includes('guard')) assert.match((await r.json()).error, new RegExp(words));
    mends();
  }
});

test('one look that fails refuses nobody', async (t) => {
  const x = await setUp(t, { times: { doubt: 1 } }); await x.ready(); x.blind = true;
  await x.until(() => x.gate.card.show().state === 'unknown');
  const call = x.call(CODER); await sleep(0.2); x.blind = false; assert.equal((await call).status, 200);
});

test('a guard file dated in the future is stale', async (t) => {
  const x = await setUp(t); await x.ready();
  const ahead = new Date(Date.now() + 3600e3); fs.utimesSync(x.at('guard-state.json'), ahead, ahead);
  await x.until(() => !x.o.has(READY), 2); assert.equal(x.gate.card.show().reason, "can't read the game guard");
});

test("a guard's file missing for a moment takes nothing off the card, and a game in the file that replaces it counts at that same look", async (t) => {
  const x = await setUp(t, { times: { lease: 30 } }); await x.ready(); const look = await byHand(x), file = x.at('guard-state.json');
  const swap = (game) => { fs.rmSync(file); setTimeout(() => x.game(game), 300); };
  swap(false); assert.equal(await look(), 'ready'); assert.ok(x.o.has(READY)); assert.equal(x.o.loadsOf(READY), 1);
  swap(true); assert.equal(await look(), 'game'); await x.until(() => !x.o.has(READY), 1);
});

test("the log says once what is wrong with the guard's file, and again the next time", async (t) => {
  const x = await setUp(t, { times: { lease: 30 } }); await x.ready(); const look = await byHand(x), file = x.at('guard-state.json');
  const old = () => { const at = new Date(Date.now() - 45e3); fs.utimesSync(file, at, at); };
  fs.rmSync(file); assert.equal(await look(), 'unknown'); await look();
  x.game(false); await look();
  old(); const from = secs(); assert.equal(await look(), 'unknown'); assert.ok(secs() - from < 0.15, 'an old file is not tried again');
  await x.gate.log.written();
  const said = fs.readFileSync(x.at(`log/gate-${new Date().toISOString().slice(0, 10)}.log`), 'utf8').split('\n').filter((l) => l.includes('card guard')).map((l) => l.slice(25));
  assert.deepEqual(said, ["card guard can't be read: its file is missing", "card guard can't be read: its file was written 45 s ago"]);
});

test("the guard's file gets five tries before its age counts as unread, and only a missing file is called missing", async () => {
  for (const [code, says] of [['ENOENT', 'its file is missing'], ['EACCES', "its file's age can't be read (EACCES)"]]) {
    let n = 0, waits = 0; const read = (good) => { n = waits = 0; return ageReader({ staleMs: 30000, now: () => 1e6, wait: async () => { waits++; }, written: () => { if (++n < good) throw Object.assign(new Error('x'), { code }); return 1e6; } })(); };
    assert.equal(await read(5), null); assert.deepEqual([n, waits], [5, 4]);
    assert.equal(await read(6), says); assert.deepEqual([n, waits], [5, 4]);
  }
});

test('a blank settings file means off', async (t) => {
  const x = await setUp(t); await x.ready();
  for (const blank of ['', ' \r\n', '\uFEFF']) {
    fs.writeFileSync(x.at('ready-model.json'), blank);
    await x.until(() => !x.o.has(READY) && x.gate.card.show().state === 'off', 1); x.set(READY); await x.ready();
  }
});

test('when the gate dies the model leaves by itself, after a /v1 call too', async (t) => {
  const x = await setUp(t);
  for (const p of ['/api/chat', '/v1/chat/completions']) {
    await x.ready(); assert.equal((await x.call(READY, {}, p)).status, 200);
    const died = secs(); x.stop(); assert.ok(x.o.has(READY));
    await x.until(() => !x.o.has(READY), T.lease + 0.5);
    assert.ok(secs() - died <= T.lease + 0.2);
    await x.start();
  }
});

test('a gate that restarts gives a running job its card back, before anybody else', async (t) => {
  const x = await setUp(t, { times: { silent: 5 } }); await x.ready();
  await x.until(async () => (await x.turn('A')).go);
  await send(`${x.o.url}/api/generate`, { model: CODER });
  x.stop(); await x.start();
  await x.turn('B', SMALL); await sleep(0.1);
  await x.turn('A', CODER, true);
  await x.until(async () => (await x.turn('A', CODER, true)).go, 2);
  await x.never(async () => (await x.turn('B', SMALL)).go, 0.6);
  assert.ok(x.o.has(CODER));
});

test('a /v1 call that had to load the model itself does not leave it with a long lease', async (t) => {
  const x = await setUp(t, { times: { every: 0.4, renew: 60, lease: 100 } }); await x.ready(); x.o.load_s = 0.01;
  x.o.loaded.clear();                                        // gone behind the gate's back, and the call gets there first
  assert.equal((await x.call(READY, {}, '/v1/chat/completions')).status, 200);
  await x.until(() => x.o.loaded.get(READY)?.lease === 100, 2);
});

// The way back, and what the gate did before
test('an empty setting unloads it, and the gate is as it was', async (t) => {
  const x = await setUp(t); await x.ready(); x.set('');
  await x.until(() => !x.o.has(READY) && x.gate.card.show().state === 'off', 1);
  assert.deepEqual(await x.turn('A'), { on: false, go: true, why: 'no ready model is set' });
  await x.call(CODER, { keep_alive: -1, options: { num_ctx: 1 }, prompt: 'as it was' });
  const c = x.o.calls.find((c) => c.prompt === 'as it was');
  assert.deepEqual([c.keep_alive, c.options], [-1, { num_ctx: 1 }]);
  await x.never(() => x.here(), 1);
});

// A named pipe nobody reads: opening it to write waits for ever, as a file on a stalled disk can.
test('a disk that has stalled under the log does not hold up noticing a game, or an answer', { skip: process.platform === 'win32' }, async (t) => {
  const x = await setUp(t); await x.ready(); await x.gate.log.written();
  const file = x.at(`log/gate-${new Date().toISOString().slice(0, 10)}.log`);
  fs.renameSync(file, file + '.before'); execFileSync('mkfifo', [file]);
  let text = '', freed = null;
  const free = () => freed ??= new Promise((ok) => {       // the disk comes back: later lines go to the ordinary file again
    fs.renameSync(file, file + '.stuck'); fs.renameSync(file + '.before', file);
    fs.createReadStream(file + '.stuck', 'utf8').on('data', (d) => { text += d; }).on('close', ok);
  });
  after(t, free);
  x.gate.log('one that sticks'); await sleep(0.1);
  x.game(true); await x.until(() => x.gate.card.show().state === 'game', 1); await x.until(() => !x.o.has(READY), 1);
  assert.equal((await fetch(`${x.url}/card`)).status, 200);
  await free(); await x.gate.log.written();
  assert.match(text, /one that sticks/); assert.match(fs.readFileSync(file, 'utf8'), /card game: a game is on/);
});

test('the log keeps its lines in order, with the time each was said, and says how many it had to drop', async () => {
  const wrote = []; let let_go; const stuck = new Promise((ok) => { let_go = ok; });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'log-'));
  const log = logWriter(dir, { most: 3, append: async (file, text) => { if (!wrote.length) await stuck; wrote.push([path.basename(file), text]); } });
  log('1'); await sleep(0.05); const before = new Date().toISOString();
  for (const n of ['2', '3', '4', '5', '6']) log(n);
  const after5 = new Date().toISOString(); await sleep(0.1); let_go(); await log.written(); log('7'); await log.written();
  const lines = wrote.map(([, text]) => text).join('').trim().split('\n');
  assert.deepEqual(lines.map((l) => l.slice(25)), ['1', '2', '3', '4', 'log lines dropped, the disk was too slow: 2', '7']);
  assert.ok(lines[1].slice(0, 24) >= before && lines[3].slice(0, 24) <= after5); assert.ok(wrote.every(([f, text]) => f === `gate-${text.slice(0, 10)}.log`));
  fs.rmSync(dir, { recursive: true });
});

test('the log says what was loaded and when it worked, with the rule off too, and gives nobody away', async (t) => {
  const x = await setUp(t, { model: '' });
  await x.until(() => x.gate.card.show().loaded?.length === 0);
  await (await x.call(CODER, { answer_s: 0.3, prompt: 'a secret' })).text();
  await x.until(() => x.gate.card.show().loaded?.length === 1);
  await send(`${x.o.url}/api/generate`, { model: CODER, keep_alive: 0 });
  await x.until(() => x.gate.card.show().loaded?.length === 0);
  const day = new Date().toISOString().slice(0, 10), { lines } = await (await fetch(`${x.url}/card/log?day=${day}`)).json();
  assert.deepEqual(lines.map((l) => l.slice(25)).filter((l) => l.startsWith('card')), ['card loaded: nothing', `card loaded: ${CODER}`, 'card loaded: nothing']);
  const at = (w) => Date.parse(lines.find((l) => l.includes(w)).split(' ')[0]);
  assert.ok(at('work ended 1') - at('work began 1') >= 300, 'from the asking to the end of the answer');
  assert.ok(!/secret|127\.0/.test(lines.join()));
  assert.equal((await fetch(`${x.url}/card/log?day=../../x`)).status, 400);
});

test('another model in the settings swaps it', async (t) => {
  const x = await setUp(t); await x.ready(); x.set(SMALL);
  await x.until(() => x.o.has(SMALL) && !x.o.has(READY)); await x.ready();
  assert.deepEqual(x.o.clash, []);
});

test("the gate's doors: turns are for jobs here that send JSON, managing needs the key, delete is nobody's", async (t) => {
  const x = await setUp(t, { model: '' }), key = { Authorization: `Bearer ${'k'.repeat(40)}` };
  const code = async (p, o) => (await fetch(x.url + p, o)).status;
  assert.equal(await code('/card/turn', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{"id":"a","model":"b"}' }), 403);
  assert.equal(await code('/api/pull', { method: 'POST', body: '{"model":"a"}' }), 403);
  assert.equal(await code('/api/pull', { method: 'POST', headers: key, body: '{"model":"a"}' }), 200);
  assert.equal(await code('/api/delete', { method: 'DELETE', headers: key }), 403);
  x.config.allow_local = false; assert.equal((await x.call(CODER)).status, 403);
  const log = fs.readdirSync(x.at('log')).map((f) => fs.readFileSync(path.join(x.at('log'), f), 'utf8')).join('');
  assert.match(log, /POST \/api\/pull 200/);
});

// Measuring in real life
test('the game timer times the next real start, and says when it could not', () => {
  const c = (state, at, more = {}) => ({ state, at, since: at, ready_model: READY, loaded: [READY], game_started: null, ...more }), began = { game_started: new Date(1000e3).toISOString() };
  let f = gameTimer(); assert.equal(f(c('ready', 999)), null); assert.equal(f(c('game', 1006, began)), null);
  let r = f(c('game', 1008, { since: 1006, loaded: [], ...began }));
  assert.deepEqual([r.result, r.total_s, r.noticing_s, r.leaving_s], ['inside the limit', 8, 6, 2]);
  f = gameTimer(); f(c('ready', 999)); assert.equal(f(c('game', 1016, { loaded: [], ...began })).result, 'TOO SLOW');
  f = gameTimer(); f(c('resting', 999)); assert.equal(f(c('game', 1008, { loaded: [], ...began })), null, 'no model was there, so nothing to time');
  f = gameTimer(); f(c('ready', 999)); f(c('game', 1001, began)); assert.match(f(c('resting', 1003)).result, /ended before/);
});

const T0 = Date.parse('2026-12-27T00:00:00Z'), when = (m) => new Date(T0 + m * 60000).toISOString();
// A look every 20 seconds, all day. `but` changes what is seen from one minute to another.
const allDay = (from = 0, to = 0, but = {}) => Array.from({ length: 4320 }, (_, i) => ({ at: T0 + i * 20e3, card: 'ready', voice: true, ears: true, ...(i >= from * 3 && i < to * 3 ? but : {}) }));
test("a day's summary compares no model, idle and working, and passes only what it saw", () => {
  // Minutes from midnight. Loaded from 100; calls worked on at 200 to 230.
  const log = [`${when(-60)} gate starting`, `${when(-60)} card loaded: nothing`, `${when(100)} card loaded: ready:35b`, `${when(200)} work began 7 ready:35b`, `${when(230)} work ended 7 ready:35b`];
  const run = (from, n, first_s, result = 'ok') => Array.from({ length: n }, (_, i) => ({ at: when(from + i), first_s, total_s: 2, result }));
  const day = (lines, l = log) => daySummary({ samples: allDay(), lines, log: l, from: T0, to: T0 + 864e5 });
  const none = [...run(-30, 1, 13), ...run(-29, 6, 0.7)], idle = [...run(120, 1, 13), ...run(121, 6, 0.8)], working = [...run(201, 1, 13), ...run(202, 6, 0.9)];
  const good = day([...none, ...idle, ...working]);
  assert.equal(good.verdict, 'voice is inside 0.25 s and no line failed');
  assert.deepEqual([good.lines, good.first_lines_after_a_rest, good.voice_not_answering_looks, good.gaps], [14, 2, 0, 'not measured']);
  assert.deepEqual([good.first_sound.no_model.lines, good.first_sound.model_idle.later_s, good.first_sound.model_working.later_s], [6, 0.1, 0.2]);
  assert.match(day([...none, ...idle, ...run(201, 7, 1)]).verdict, /slower with model working$/);
  assert.match(day([...none, ...idle, ...working, ...run(130, 1, null, 'failed')]).verdict, /a line failed/);
  const stopped = day([...none, ...idle, ...working, ...run(130, 1, null, 'stopped')]);
  assert.deepEqual([stopped.verdict, stopped.stopped_lines, stopped.failed_lines], [good.verdict, 1, 0]);
  const hung = day([...none, ...idle, ...working, { ...run(130, 1, null, 'stopped')[0], total_s: 40 }]);
  assert.match(hung.verdict, /NOT SHOWN: 1 stopped after a long silence/); assert.deepEqual([hung.stopped_after_long_silence, stopped.stopped_after_long_silence], [1, 0]);
  assert.match(day([...none, ...idle]).verdict, /NOT SHOWN: too few lines with model working/);
  assert.match(day([...idle, ...working]).verdict, /NOT SHOWN: too few lines with no model/);
  assert.match(day([...none, ...idle, ...working], []).verdict, /NOT SHOWN/);
  assert.match(day([]).verdict, /NOT SHOWN: no spoken lines/);
  assert.equal(day([...none, ...run(300, 7, 0.8), ...working]).verdict, good.verdict, "lines after the log's last one count, as the gate still answers");
  // With an even number of lines, the middle is half way between the two middle ones.
  const half = day([...none, ...idle, ...run(201, 1, 13), ...run(202, 3, 0.7), ...run(205, 3, 1.3)]);
  assert.deepEqual([half.first_sound.model_working.middle_s, half.first_sound.model_working.later_s], [1, 0.3]); assert.match(half.verdict, /slower with model working$/);
  assert.deepEqual(half.first_sound.model_working.all_s, [0.7, 0.7, 0.7, 1.3, 1.3, 1.3]);
  // Voice, ears and gate have to be seen answering right through.
  const seen = (samples) => daySummary({ samples, lines: [...none, ...idle, ...working], log, from: T0, to: T0 + 864e5 }).verdict;
  for (const [but, who] of [[{ voice: false }, 'voice'], [{ ears: false }, 'ears'], [{ ears: null }, 'ears']]) {
    assert.equal(seen(allDay(600, 602, but)), `NOT SHOWN: not seen answering all day: ${who}`);
    assert.equal(seen(allDay(0, 1440, but)), `NOT SHOWN: not seen answering all day: ${who}`);
  }
  assert.equal(seen(allDay(600, 602, { card: null })), 'NOT SHOWN: not seen answering all day: gate');
  assert.equal(seen(allDay().filter((_, i) => i < 1800 || i > 1900)), 'NOT SHOWN: not seen answering all day: gate, voice, ears', 'the watcher itself was asleep');
  assert.equal(seen([]), 'NOT SHOWN: not seen answering all day: gate, voice, ears');
});

// The four edge cases Beauty found on PR 482.
const spoken = (from, times) => [13, ...times].map((first_s, i) => ({ at: when(from + i), first_s, total_s: 2, result: 'ok' }));     // the first is after a rest
const judged = (log, lines, samples = allDay(), to = T0 + 864e5) => daySummary({ samples, lines, log, from: T0, to });
const five = (n) => Array(5).fill(n), jobLog = (...work) => [`${when(-60)} gate starting`, `${when(-60)} card loaded: nothing`, `${when(100)} card loaded: ready:35b`, ...work];
const BEGAN = `${when(200)} work began 7 ready:35b`, ENDED = `${when(230)} work ended 7 ready:35b`;

test("a job whose end is missing or out of order in the log doesn't turn idle lines into working ones", () => {
  const lines = [...spoken(-30, five(0.7)), ...spoken(120, five(0.8)), ...spoken(300, five(0.8))];
  const working = (...work) => { const r = judged(jobLog(...work), lines); assert.match(r.verdict, /^NOT SHOWN: too few lines with .*model working/); return r.first_sound.model_working.lines; };
  assert.deepEqual([working(BEGAN, ENDED), working(BEGAN), working(ENDED, BEGAN)], [0, 0, 0]);
});

test('a clock set back a little leaves only that moment unknown', () => {
  const s = (n) => new Date(T0 + n * 1000).toISOString(), at = (h) => (n) => during(h, { at: s(n), first_s: 1 });
  const log = [`${s(0)} gate starting`, `${s(0)} card loaded: ready:35b`, `${s(100)} work began 1 ready:35b`, `${s(130)} work ended 1 ready:35b`];
  // Six thousandths of a second early, then nothing more to say for hours.
  const h = at(historyFrom([...log, `${s(200)} work began 2 ready:35b`, `${s(199.994)} work ended 2 ready:35b`], [], T0 + 864e5));
  assert.deepEqual([50, 110, 150, 199, 210, 3800, 80000].map(h), ['idle', 'working', 'idle', null, 'idle', 'idle', 'idle']);
  // Longer: everything from the early line's time to the latest already seen may have happened twice, however many lines it takes.
  const back = [...log, `${s(300)} work began 2 ready:35b`, `${s(240)} work ended 2 ready:35b`, `${s(250)} card loaded: nothing`];
  assert.deepEqual([235, 239, 245, 270, 299, 302, 3900].map(at(historyFrom(back, [], T0 + 864e5))), ['idle', null, null, null, null, 'none', 'none']);
  assert.deepEqual([150, 245, 310].map(at(historyFrom([...log, `${s(300)} card loaded: ready:35b`, `${s(240)} gate starting`], [], T0 + 864e5))), ['idle', null, null], 'started again');
  assert.deepEqual([5, 25, 35].map(at(historyFrom([`${s(60)} gate starting`], [`${s(0)} card loaded: nothing`, `${s(30)} card loaded: nothing`, `${s(20)} card loaded: nothing`, `${s(50)} card loaded: nothing`]))), ['none', null, 'none'], 'in an earlier log too');
  // A day with such a line keeps its answer, good or bad.
  const day = (working) => judged([...jobLog(BEGAN, ENDED), `${when(500)} work began 8 ready:35b`, `${when(499.9999)} work ended 8 ready:35b`], [...spoken(-30, five(0.7)), ...spoken(201, five(working)), ...spoken(560, five(0.8))]);
  assert.equal(day(0.9).verdict, 'voice is inside 0.25 s and no line failed'); assert.equal(day(0.9).first_sound.model_idle.lines, 5);
  assert.match(day(1).verdict, /slower with model working$/);
});

test("a clock set back with nothing in the log can't pass a day", () => {
  // `ran` keeps going while the clock (`at`) goes back `by` minutes at minute 240.
  const looks = (by, but = () => ({})) => Array.from({ length: 4320 + Math.ceil(by * 3) }, (_, i) => { const m = i / 3; return { at: T0 + (m > 240 ? m - by : m) * 60e3, ran: i * 20e3, card: 'ready', voice: true, ears: true, ...but(m) }; });
  const day = (samples) => judged(jobLog(BEGAN, ENDED), [...spoken(-30, five(0.7)), ...spoken(120, five(0.8)), ...spoken(201, five(0.8))], samples);
  assert.equal(day(looks(0)).verdict, 'voice is inside 0.25 s and no line failed');
  const r = day(looks(39.5)); assert.match(r.verdict, /too few lines with .*model working/); assert.equal(r.first_sound.model_working.lines, 0);
  // A minute without the voice, while the clock goes back most of a minute.
  const quiet = day(looks(0.9, (m) => ({ voice: m < 240 || m >= 241 }))); assert.match(quiet.verdict, /not seen answering all day: voice$/); assert.ok(quiet.longest_silence_s.voice >= 60);
});

test("a computer that slept for part of the day can't pass it", () => {
  // Asleep for two hours: the clock moved on, and on Linux the timer that can't be set stood still.
  const samples = Array.from({ length: 4320 }, (_, i) => ({ at: T0 + i * 20e3, ran: (i < 1000 ? i : i - 360) * 20e3, card: 'ready', voice: true, ears: true })).filter((_, i) => i < 1000 || i >= 1360);
  const r = judged(jobLog(BEGAN, ENDED), [...spoken(-30, five(0.7)), ...spoken(120, five(0.8)), ...spoken(201, five(0.8))], samples);
  assert.equal(r.verdict, 'NOT SHOWN: not seen answering all day: gate, voice, ears'); assert.ok(r.longest_silence_s.gate >= 7200);
});

test("Beauty's last two: a restart can't finish a job for the log, and a small setback can't hide a silence", () => {
  const restarted = judged([...jobLog(BEGAN), `${when(400)} card loaded: ready:35b`, `${when(410)} gate starting`, `${when(410)} card loaded: ready:35b`], [...spoken(-30, five(0.7)), ...spoken(120, five(0.8)), ...spoken(300, five(0.8))]);
  assert.match(restarted.verdict, /too few lines with .*model working/); assert.equal(restarted.first_sound.model_working.lines, 0);
  const looks = [[0, 0, true], [15, 15.3, false], [30, 30.6, true]].map(([at, ran, voice]) => ({ at: T0 + at * 1000, ran: ran * 1000, card: 'ready', voice, ears: true }));
  assert.equal(judged([], [], looks, T0 + 31e3).verdict, 'NOT SHOWN: not seen answering all day: voice');
});

test('the watcher itself notices the clock being set back', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'day-')); after(t, () => fs.rmSync(dir, { recursive: true, force: true }));
  // Four seconds back, between the first look and the second, five seconds later.
  const back = `const now = Date.now; let by = 0; Date.now = () => now() - by; setTimeout(() => { by = 4000; }, 2500);
    globalThis.fetch = async (url) => Response.json(url.includes('/card/log') ? { lines: [] } : { state: 'ready' });`;
  const w = run(t, process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(back)}`, path.join(RUNNER, 'card-watch.mjs'), 'day', 'http://gate', path.join(dir, 'day.jsonl'), '--voice', 'http://voice', '--ears', 'http://ears', '--hours', '0.0005']);
  await new Promise((ok) => w.once('close', ok)); const day = JSON.parse(fs.readFileSync(path.join(dir, 'day.jsonl'), 'utf8'));
  assert.equal(day.looks, 2, w.text); assert.ok(day.longest_silence_s.gate > 4.5, `${day.longest_silence_s.gate}`);
});

test('a silence just over the limit is not rounded away', () => {
  const quietFor = (s) => judged([], [], [0, s, s + 5].map((n) => ({ at: T0 + n * 1000, card: 'ready', voice: true, ears: true })), T0 + (s + 5) * 1000).verdict;
  assert.match(quietFor(30), /no spoken lines/); assert.equal(quietFor(30.1), 'NOT SHOWN: not seen answering all day: gate, voice, ears');
});

test('a slowdown just over the limit is not rounded away', () => {
  const slower = (none, working) => judged(jobLog(BEGAN, ENDED), [...spoken(-30, none), ...spoken(120, five(0.6)), ...spoken(201, working)]).verdict;
  assert.match(slower([0.501, 0.501, 0.501, 0.502, 0.502, 0.502], five(0.752)), /slower with model working$/);       // 0.2505
  assert.equal(slower(five(0.502), five(0.752)), 'voice is inside 0.25 s and no line failed');                        // 0.25
});

test('time spent reading the log after the day is over is not silence', async (t) => {
  // The day script itself, with everything answering, and a clock that jumps 40 seconds at each day's log it reads.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'day-')); after(t, () => fs.rmSync(dir, { recursive: true, force: true }));
  const slow = `const now = Date.now; let late = 0; Date.now = () => now() + late;
    globalThis.fetch = async (url) => { if (url.includes('/card/log')) late += 40e3; return Response.json(url.includes('/card/log') ? { lines: [] } : { state: 'ready' }); };`;
  const w = run(t, process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(slow)}`, path.join(RUNNER, 'card-watch.mjs'), 'day', 'http://gate', path.join(dir, 'day.jsonl'), '--voice', 'http://voice', '--ears', 'http://ears', '--hours', '0.0005']);
  await new Promise((ok) => w.once('close', ok)); const day = JSON.parse(fs.readFileSync(path.join(dir, 'day.jsonl'), 'utf8'));
  assert.equal(day.verdict, 'NOT SHOWN: no spoken lines recorded', w.text); assert.ok(day.longest_silence_s.gate < 30);
});

test('silence in a log counts only while whoever writes it is known to be running', () => {
  const s = (n) => new Date(T0 + n * 1000).toISOString(), at = (h) => (n) => during(h, { at: s(n), first_s: 1 });
  const nothing = [`${s(0)} card loaded: nothing`, `${s(20)} card loaded: nothing`];
  assert.deepEqual([5, 40].map(at(historyFrom(nothing))), ['none', null], 'nothing after the last line');
  assert.deepEqual([40, 95].map(at(historyFrom(nothing, [], T0 + 90e3))), ['none', null], 'up to when it last answered');
  assert.deepEqual([5, 40, 70].map(at(historyFrom([...nothing, `${s(60)} gate starting`, `${s(61)} card loaded: nothing`], [], T0 + 90e3))), ['none', null, 'none'], 'it may have died long before it was started again');
  assert.deepEqual([5, 40, 70].map(at(historyFrom([`${s(60)} card loaded: nothing`], nothing, T0 + 90e3))), ['none', null, 'none'], 'the join with an earlier log');
});

test('days before the gate had a log count for "no model" when another log says so, and for nothing else', () => {
  const s = (n) => new Date(T0 + n * 1000).toISOString(), line = (n) => ({ at: s(n), first_s: 1 });
  const earlier = [`${s(0)} card loaded: nothing`, `${s(20)} card loaded: a:1b + b:2b`, `${s(40)} card loaded: nothing`, `${s(90)} card loaded: can't tell`];
  const h = historyFrom([`${s(60)} gate starting`, `${s(61)} card loaded: a:1b`], earlier, T0 + 100e3);
  assert.deepEqual([-5, 5, 25, 45, 65, 95].map((n) => during(h, line(n))), [null, 'none', null, 'none', 'idle', 'idle'], "the gate's own log wins once it starts");
  const lines = Array.from({ length: 6 }, (_, i) => line(5 + i)), sum = (more) => daySummary({ samples: [], lines, log: [], from: T0 + 60e3, to: T0 + 90e3, ...more }).first_sound.no_model.lines;
  assert.deepEqual([sum({}), sum({ earlier })], [0, 5]);                  // the first of them is after a rest
});

test('a line is placed only when the log is sure', () => {
  const s = (n) => new Date(T0 + n * 1000).toISOString(), line = (n) => ({ at: s(n), first_s: 1 });
  const h = historyFrom([`${s(0)} card loaded: nothing`, `${s(10)} card loaded: a:1b`, `${s(20)} work began 1 a:1b`, `${s(28)} work began 2 a:1b`, `${s(30)} gate starting`, `${s(35)} card loaded: a:1b`, `${s(60)} card loaded: can't tell`]);
  assert.deepEqual([-5, 2, 9, 12, 19, 25, 31, 40, 65].map((n) => during(h, line(n))), [null, 'none', null, 'idle', null, null, null, 'idle', null]);
});

// The real files' own start-up
const run = (t, cmd, args, env = {}) => { const p = spawn(cmd, args, { env: { ...process.env, ...env } }); p.text = ''; for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { p.text += d; }); after(t, () => stopped(p)); return p; };
const stopped = async (p) => {
  if (!p.pid || p.exitCode !== null || p.signalCode !== null) return;
  try {
    await Promise.all([
      once(p, 'exit', { signal: AbortSignal.timeout(1000) }),
      Promise.resolve().then(() => {
        if (!p.kill('SIGKILL')) process.kill(p.pid, 'SIGKILL');
      }).catch((error) => { if (error.code !== 'ESRCH') throw error; }),
    ]);
  } catch (cause) {
    for (const stream of [p.stdin, p.stdout, p.stderr]) stream.destroy();
    p.unref();
    throw new Error(`Could not stop child process ${p.pid}`, { cause });
  }
};

test('a program still writing in the folder is stopped before the folder is deleted', async (t) => {
  let dir, p;
  await t.test('a test that starts one', async (t) => {
    const x = await setUp(t); dir = x.dir;
    after(t, () => sleep(0.3));                                                                          // time to write the folder back, if it was deleted first
    p = run(t, process.execPath, ['-e', `const fs = require('fs'), d = process.argv[1] + '/busy'; for (let n = 0; ; n++) try { fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(d + '/' + n % 500, ''); } catch {}`, dir]);
    await x.until(() => fs.existsSync(x.at('busy/9')));
  });
  assert.ok(p.exitCode !== null || p.signalCode !== null, 'it has exited'); assert.ok(!fs.existsSync(dir), 'the folder has gone');
});

test('a clean-up that fails is reported, and the others still run', async () => {
  const hooks = [], did = [], t = { after: (f) => hooks.push(f) };
  after(t, () => did.push('first')); after(t, async () => { throw new Error('could not tidy'); }); after(t, () => did.push('last'));
  assert.equal(hooks.length, 1); await assert.rejects(hooks[0](), /^Error: could not tidy$/); assert.deepEqual(did, ['last', 'first']);
});

const WIN = process.platform === 'win32' && 'the stand-in for nvidia-smi is a shell script';

async function realGate(t, x) {
  fs.mkdirSync(x.at('bin'), { recursive: true });
  fs.writeFileSync(x.at('bin/nvidia-smi'), '#!/bin/sh\necho 20000\n', { mode: 0o755 });
  fs.writeFileSync(x.at('gate.json'), JSON.stringify({ port: 0, listen: '127.0.0.1', ...x.config }));
  const p = run(t, process.execPath, [path.join(RUNNER, 'ollama-gate.mjs'), x.at('gate.json')], { PATH: `${x.at('bin')}:${process.env.PATH}` });
  await x.until(() => /^\d+/.test(p.text)); return { p, url: `http://127.0.0.1:${parseInt(p.text, 10)}` };
}

test('the gate starts from its own file, keeps the model, and the model leaves when it is killed', { skip: WIN }, async (t) => {
  const none = spawnSync(process.execPath, [path.join(RUNNER, 'ollama-gate.mjs'), path.join(RUNNER, 'nowhere.json')], { encoding: 'utf8' });
  assert.equal(none.status, 1); assert.match(none.stderr, /can't start/);
  const x = await setUp(t); x.stop();
  const g = await realGate(t, x), card = async () => (await fetch(`${g.url}/card`)).json();
  await x.until(async () => (await card()).state === 'ready');
  assert.equal((await send(`${g.url}/v1/chat/completions`, { model: READY })).status, 200);
  // The day script on its own, reading that gate's log and a record with one line in it, asked for a moment ago.
  await sleep(1.1); fs.writeFileSync(x.at('lines.jsonl'), JSON.stringify({ at: new Date().toISOString(), first_s: 0.5, total_s: 1, result: 'ok' }) + '\nhalf a li'); fs.writeFileSync(x.at('earlier.log'), `${new Date(0).toISOString()} card loaded: nothing\n`);
  const w = run(t, process.execPath, [path.join(RUNNER, 'card-watch.mjs'), 'day', g.url, x.at('day.jsonl'), '--lines', x.at('lines.jsonl'), '--log', x.at('earlier.log'), '--hours', '0.0005']);
  await new Promise((ok) => w.once('close', ok)); const day = JSON.parse(fs.readFileSync(x.at('day.jsonl'), 'utf8'));
  assert.deepEqual([day.looks, day.lines + day.first_lines_after_a_rest, day.gaps], [1, 0, 'not measured'], w.text);
  const h = historyFrom((await (await fetch(`${g.url}/card/log?day=${new Date().toISOString().slice(0, 10)}`)).json()).lines, [], Date.now());
  assert.equal(during(h, { at: new Date(Date.now() - 1200).toISOString(), first_s: 0 }), 'idle');
  g.p.kill('SIGKILL'); await x.until(() => !x.o.has(READY), T.lease + 0.5);
});

const PWSH = [process.env.PWSH, 'pwsh', process.platform === 'win32' && 'powershell'].filter(Boolean).find((p) => spawnSync(p, ['-NoProfile', '-Command', '1']).status === 0);
test('the guard starts from its own file, says a game is on before anything slow, and the real gate clears the card', { skip: WIN || (!PWSH && 'no PowerShell here'), timeout: 60_000 }, async (t) => {
  const x = await setUp(t); x.stop(); fs.rmSync(x.at('guard-state.json'));
  const q = (n) => `'${x.at(n)}'`;
  fs.writeFileSync(x.at('enabled'), ''); fs.writeFileSync(x.at('monitor.json'), '{"games":[]}');
  fs.writeFileSync(x.at('lib.ps1'), `function Select-LiveGames($p, $in, $ended) { $p }
function Get-OwnerIdleSeconds { param($Owner, $Dir, [switch]$PhysicalOnly) 0 }
function Get-GuardWant { param($Idle, $ActiveAt, $GpuHot, $FlagOn, $IdleSec, $AsleepSec, $AsleepFrom, $AsleepTo) [pscustomobject]@{ ActiveAt = $ActiveAt; QuietFor = 0; Want = '' } }`);
  // Stand-ins for what only Windows has. The firewall change notes what the guard had already said by then, and is slow.
  fs.writeFileSync(x.at('start.ps1'), `$began = [datetime]::Now
function Get-Process { [CmdletBinding()] param([Parameter(Position=0)]$Name, $Id, [switch]$IncludeUserName)
  if ($Name -contains 'ollama') { return [pscustomobject]@{ Id = 1; Name = 'ollama' } }
  if (($Id -or $Name -contains 'agame') -and (Test-Path ${q('game-on')})) { [pscustomobject]@{ Id = 7; Name = 'agame'; SessionId = 1; UserName = 'PC\\someone'; StartTime = $began } } }
function Get-NetFirewallRule { [CmdletBinding()] param($DisplayName) }
function Remove-NetFirewallRule { [CmdletBinding()] param([Parameter(ValueFromPipeline)]$x) process {} }
function New-NetFirewallRule { [CmdletBinding()] param($DisplayName, $Direction, $Protocol, $LocalPort, $Action, $Profile) [IO.File]::WriteAllText(${q('said-by-then')}, [IO.File]::ReadAllText(${q('guard-state.json')})); Microsoft.PowerShell.Utility\\Start-Sleep 3 }
function Get-NetTCPConnection { throw 'none' }
function Get-Counter { if (-not (Test-Path ${q('said-first')})) { [IO.File]::WriteAllText(${q('said-first')}, [IO.File]::ReadAllText(${q('guard-state.json')})) }; throw 'none' }
function Start-ScheduledTask { param($TaskName) }
function Get-CimInstance { }
function nvidia-smi { '350.00' }
function Start-Sleep { param($s) Microsoft.PowerShell.Utility\\Start-Sleep -Milliseconds 200 }
& '${path.join(RUNNER, 'game-guard.ps1')}' -Settings ${q('guard.json')}`);
  const guard = { games: ['agame'], enabled_flag: x.at('enabled'), log: x.at('guard.log'), state_dir: x.dir, library: x.at('lib.ps1'), monitor_config: x.at('monitor.json'), ollama: x.o.url, ollama_port: 11434, ollama_task: 'none', runner_port: 8128, idle_models: [SMALL], game_models: ['search:1b'] };
  const start = () => { fs.writeFileSync(x.at('guard.json'), JSON.stringify(guard)); return run(t, PWSH, ['-NoProfile', '-File', x.at('start.ps1')], { DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: '1', POWERSHELL_TELEMETRY_OPTOUT: '1' }); };
  const { ollama, ...lacks } = guard; fs.writeFileSync(x.at('guard.json'), JSON.stringify(lacks));
  const bad = spawnSync(PWSH, ['-NoProfile', '-File', path.join(RUNNER, 'game-guard.ps1'), '-Settings', x.at('guard.json')], { encoding: 'utf8', env: { ...process.env, DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: '1' } });
  assert.equal(bad.status, 1); assert.match(bad.stderr + bad.stdout, /has no ollama/);

  const p = start(), said = () => { try { return JSON.parse(fs.readFileSync(x.at('guard-state.json'), 'utf8')); } catch { return {}; } };
  await x.until(() => said().gaming === false, 20).catch((e) => assert.fail(`${e.message}\n${p.text}`));
  const g = await realGate(t, x), card = async () => (await fetch(`${g.url}/card`)).json();
  await x.until(async () => (await card()).state === 'ready');
  const at = secs(); fs.writeFileSync(x.at('game-on'), '');
  await x.until(() => !x.o.has(READY), 2).catch((e) => assert.fail(`${e.message}\n${JSON.stringify(said())}\n${p.text}`));           // well before the 3-second firewall change ends
  t.diagnostic(`left ${(secs() - at).toFixed(2)} s after the made-up game started`);
  await x.until(() => fs.existsSync(x.at('said-by-then')));
  for (const f of ['said-first', 'said-by-then']) assert.equal(JSON.parse(fs.readFileSync(x.at(f), 'utf8')).gaming, true, f);
  const c = await card(); assert.equal(c.state, 'game'); assert.ok(Date.parse(c.game_started) > 0);
  assert.equal((await send(`${g.url}/api/chat`, { model: READY })).status, 503);
  await x.never(x.here, 1);
  fs.rmSync(x.at('game-on'));
  await x.until(async () => (await card()).state === 'ready', 15);
});
