// GH-350: Honey Badger's dispatcher, run as its own program against a made-up board. The runner is the real one
// (honey-badger/runner/hb_runner.py) with a stand-in for aider and for Ollama, so nothing here reaches a model.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { family, modelFamily } from './programme.mjs';
import { makeGate } from '../honey-badger/runner/ollama-gate.mjs';

const HB = path.resolve(import.meta.dirname, '..', 'honey-badger'), RUNNER = path.join(HB, 'runner');
const PY = process.platform === 'win32' ? 'python' : 'python3', KEY = 'test-key-not-a-secret';
const listen = (fn) => new Promise((ok) => { const s = http.createServer(fn).listen(0, '127.0.0.1', () => ok({ s, url: `http://127.0.0.1:${s.address().port}` })); });
const body = async (req) => { let b = ''; for await (const c of req) b += c; return b ? JSON.parse(b) : {}; };
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'core.autocrlf=false', ...a], { cwd, encoding: 'utf8' }).trim();

// The runner, started without its Windows-only lock. The stand-in for aider writes the fix and notes how it was called.
async function startRunner(dir, installed, usual = '', layers = '', gate = '') {
  const preloads = [], loaded = new Set();   // Ollama's memory: a tool's first request loads its model, and it stays until told to go
  const ollama = await listen(async (q, r) => {
    const b = await body(q);
    if (q.url === '/api/show') return r.end(JSON.stringify({ model_info: { 'general.architecture': 'x', 'x.block_count': 48 } }));
    if (q.url === '/api/chat' || (q.url === '/api/generate' && b.keep_alive !== 0)) loaded.add(b.model);
    if (b.options) preloads.push([b.model, b.options]);
    if (q.url === '/api/generate' && b.keep_alive === 0) loaded.delete(b.model);
    r.end(JSON.stringify({ models: (q.url === '/api/ps' ? [...loaded] : installed).map((name) => ({ name, size: 10e9, size_vram: 9e9, context_length: 8192 })) }));
  });
  const card = path.join(dir, 'card.json');
  const setCard = (free, used) => fs.writeFileSync(card, JSON.stringify([free, used]));
  fs.mkdirSync(path.join(dir, 'jobs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'runner.key'), `HB_RUNNER_KEY=${KEY}\n`);
  const stub = path.join(dir, 'aider.py'), calls = path.join(dir, 'aider-calls.txt');
  fs.writeFileSync(stub, `import sys,json,urllib.request\nurllib.request.urlopen("${ollama.url}/api/chat",json.dumps({"model":sys.argv[2].split("/",1)[1]}).encode())\nopen(${JSON.stringify(calls)},"a").write(" ".join(sys.argv[1:4])+(" "+" ".join(open(sys.argv[sys.argv.index("--model-settings-file")+1]).read().split()) if "--model-settings-file" in sys.argv else "")+"\\n")\ngoal=sys.argv[sys.argv.index("--message")+1]\nif "nothing" in goal: sys.exit()\nopen("sum.mjs","w",newline="\\n").write("export const sum = (a, b) => a + b;\\n")\nif "token limit" in goal: print("Model ollama_chat/x has hit a token limit!")\nif "crash" in goal: sys.exit(3)\n`);
  setCard(20e9, 3);
  const aider = path.join(dir, process.platform === 'win32' ? 'aider.cmd' : 'aider');
  fs.writeFileSync(aider, process.platform === 'win32' ? `@echo off\r\n"${PY}" "${stub}" %*\r\n` : `#!/bin/sh\nexec ${PY} "${stub}" "$@"\n`, { mode: 0o755 });
  const boot = `import sys,threading\nsys.path.insert(0,${JSON.stringify(RUNNER)})\nimport hb_runner as hb\nhb.GUARD_STATE=${JSON.stringify(path.join(dir, 'guard-state.json'))}\nreal=hb.guard_state\nhb.guard_state=lambda:real() or {"gaming":False}\nimport json\nhb.graphics_card=lambda:json.load(open(${JSON.stringify(card)}))\nthreading.Thread(target=hb.worker,daemon=True).start()\ns=hb.ThreadingHTTPServer(("127.0.0.1",0),hb.H)\nprint(s.server_address[1],flush=True)\ns.serve_forever()`;
  const { NODE_TEST_CONTEXT, ...env } = process.env;   // or the job's own `node --test` reports to this run and prints no counts
  const p = spawn(PY, ['-B', '-c', boot], { env: { ...env, HB_HOME: dir, HB_AIDER: aider, SKY_EMBED_URL: ollama.url, HB_TOOL: usual, HB_LAYERS: layers, HB_CARD_URL: gate }, stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise((ok, no) => { p.stdout.once('data', (d) => ok(String(d).trim())); p.once('exit', () => no(new Error('the runner did not start'))); });
  return { url: `http://127.0.0.1:${port}`, ollama: ollama.url, home: dir, loaded, preloads, setCard, calls: () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split(/\r?\n/) : []), stop: async () => {
    // let a job in flight finish, or its git and node outlive the runner and hold the folder open
    for (let n = 0; n < 80; n++) { await new Promise((ok) => setTimeout(ok, 250)); if (!(await (await fetch(`http://127.0.0.1:${port}/health`)).json()).running) break; }
    const gone = new Promise((ok) => p.once('exit', ok)); p.kill(); await gone; ollama.s.close(); ollama.s.closeAllConnections(); } };
}

const TICKET = { repo: 'demo', base: 'main', scope: 'sum.mjs', out_of_scope: 'none', goal: 'make sum add', accept: 'node --test sum.test.mjs' };
const FIRST = { ...TICKET, reviewer: 'Rae' }, STAPLE = { ...TICKET, issue: '7', owner: 'Olive' };
const block = (t) => Object.entries(t).map(([k, v]) => `${k}: ${v}`).join('\n');

async function setUp(t, { installed = ['qwen3-coder:30b', 'gpt-oss:20b', 'secret-model:1b'], cards, edit = () => {}, hermes, usual, layers, gate } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-test-')), at = (...p) => path.join(dir, ...p);
  const runner = await startRunner(at('runner'), installed, usual, layers, gate);
  if (hermes) fs.writeFileSync(at('runner', 'hermes.json'), JSON.stringify(hermes));
  // Two boards on one address, each its own company, as in real life.
  const issues = cards.map(([identifier, fields, more = {}], n) => ({ id: `id-${identifier}`, identifier, status: 'todo', assigneeAgentId: `hb-${identifier.split('-')[0]}`,
    createdAt: `2026-12-23T00:0${n}:00Z`, description: typeof fields === 'string' ? fields : block(fields), ...more }));
  const said = [], moved = [], down = new Set();
  const board = await listen(async (q, r) => {
    const b = await body(q), u = q.url, send = (o, c = 200) => { r.writeHead(c); r.end(JSON.stringify(o)); };
    let m;
    if (u === '/say') { said.push([b.issue, b.text]); return send({}); }
    if ((m = u.match(/^\/api\/companies\/(\w+)\/issues\?status=todo$/))) return down.has(m[1]) ? send({}, 503) : send(issues.filter((i) => i.identifier.startsWith(m[1]) && i.status === 'todo').map((i) => ({ ...i, description: i.description.slice(0, 20) })));
    if (/^\/api\/companies\/\w+\/agents$/.test(u)) return send([{ id: 'a-rae', name: 'Rae' }, { id: 'a-olive', name: 'Olive' }]);
    if ((m = u.match(/^\/api\/issues\/([\w-]+)(\/\w+)?$/))) {
      const i = issues.find((x) => x.id === m[1]);
      if (m[2] === '/activity') return send([]);
      if (m[2] === '/comments') { said.push([i.identifier, b.body]); return send({}); }
      if (q.method === 'PATCH') { Object.assign(i, b); moved.push([i.identifier, b]); }
      return send(i);
    }
    return send({}, 404);
  });
  const repo = at('demo'); fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'sum.mjs'), 'export const sum = (a, b) => a - b;\n');
  fs.writeFileSync(path.join(repo, 'sum.test.mjs'), "import t from 'node:test';import a from 'node:assert';import { sum } from './sum.mjs';t('adds', () => a.equal(sum(2, 3), 5));\n");
  git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', 'start'); git(repo, 'commit', '-q', '--allow-empty', '-m', 'more history');
  // A stand-in for Staple's procedure script: issue 7 is clear, anything else isn't.
  fs.mkdirSync(at('staple', 'scripts'), { recursive: true });
  fs.writeFileSync(at('staple', 'scripts', 'programme.mjs'), "const [c, n] = process.argv.slice(2); if (c === 'dispatch' && n === '7') console.log('READY to dispatch.'); else { console.log(`#${n} is parked`); process.exit(1); }");
  fs.writeFileSync(at('key.txt'), KEY);
  fs.mkdirSync(at('share')); fs.mkdirSync(at('home'));
  const b = (prefix, more) => ({ prefix, api: `${board.url}/api`, company: prefix, agent: `hb-${prefix}`, keyFile: at('key.txt'), ...more });
  const settings = { home: at('home'), share: { dir: at('share'), url: pathToFileURL(at('share')).href }, repos: { demo: { path: repo } },
    boards: [b('ONE', { reviewers: ['Rae'], receptionist: { url: `${board.url}/say`, keyFile: at('key.txt') } }), b('STA', { programme: at('staple') })],
    computer: 'main', computers: { main: { url: runner.url, keyFile: at('key.txt') }, second: { url: 'http://127.0.0.1:9', keyFile: at('key.txt') } } };
  edit(settings, { repo, at });
  fs.writeFileSync(at('settings.json'), JSON.stringify(settings));
  t.after(async () => { await runner.stop(); board.s.close(); board.s.closeAllConnections(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); });
  const tick = () => new Promise((ok) => execFile(process.execPath, [path.join(HB, 'hb-dispatch.mjs')], { env: { ...process.env, HB_SETTINGS: at('settings.json') } },
    (e, out, err) => ok({ exit: e?.code ?? 0, err, ...(out.trim() ? JSON.parse(out.trim().split('\n').pop()) : {}) })));
  const finish = async () => { for (let n = 0; n < 60; n++) { const r = await tick(); if (r.phase !== 'running') return r; await new Promise((ok) => setTimeout(ok, 250)); } throw new Error('the job never finished'); };
  return { tick, finish, said, moved, issues, down, repo, runner, at, state: () => JSON.parse(fs.readFileSync(at('home', 'state.json'), 'utf8')) };
}

test('a card that names no model, tool or computer runs as before: usual model, usual tool, handed to its reviewer', async (t) => {
  const x = await setUp(t, { cards: [['ONE-1', FIRST]] });
  const temps = () => fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith('hb-pack-')).length, before = temps();
  assert.equal((await x.tick()).phase, 'started');
  assert.equal(temps(), before, 'packing leaves no copy of the repo behind');
  const [job] = fs.readdirSync(x.at('share'));
  git(x.at(), 'clone', '-q', '--branch', 'hb-base', x.at('share', job, 'repo.bundle'), 'copy');
  assert.equal(git(x.at('copy'), 'rev-list', '--count', 'HEAD'), '1', 'the runner gets no history');
  const r = await x.finish();
  assert.deepEqual([r.phase, r.ok, r.branch], ['receipt_posted', true, 'hb/ONE-1']);
  assert.match(x.runner.calls()[0], /^--model ollama_chat\/qwen3-coder:30b /);
  assert.match(git(x.repo, 'show', 'hb/ONE-1:sum.mjs'), /a \+ b/);
  assert.match(x.said.at(-1)[1], /Accept gate: PASS.*Reviewer: Rae\./s);
  assert.deepEqual(x.moved.at(-1), ['ONE-1', { status: 'in_review', assigneeAgentId: 'a-rae' }]);
});

test('a card gets the model, tool and computer it names, and the receipt says so', async (t) => {
  const x = await setUp(t, { cards: [['ONE-1', { ...FIRST, model: 'gpt-oss:20b', tool: 'aider', where: 'second' }]], edit: (s) => { [s.computers.main, s.computers.second] = [s.computers.second, s.computers.main]; } });
  assert.equal((await x.tick()).phase, 'started');
  assert.equal((await x.finish()).ok, true);
  assert.match(x.runner.calls()[0], /^--model ollama_chat\/gpt-oss:20b /);
  assert.match(x.said.at(-1)[1], /model gpt-oss:20b, tool aider, on second\./);
});

test('a choice that is not on the list, or not there, is refused before anything starts, once, and the next card runs', async (t) => {
  const bad = [[{ model: 'secret-model:1b' }, /model: "secret-model:1b" is not on the list/], [{ model: 'qwen3:14b' }, /qwen3:14b is not installed on main/],
    [{ tool: 'bash' }, /tool: "bash" is not on the list/], [{ tool: 'hermes' }, /hermes is not ready on main/],
    [{ where: 'third' }, /where: "third" is not a computer on the list/], [{ where: 'constructor' }, /not a computer on the list/], [{ where: 'second' }, /second is not answering/]];
  const x = await setUp(t, { cards: [...bad.map(([c], n) => [`ONE-${n + 1}`, { ...FIRST, ...c }]), ['ONE-50', FIRST]] });
  const r = await x.tick();
  assert.deepEqual([r.phase, r.issue], ['started', 'ONE-50']);
  for (const [n, [, why]] of bad.entries()) {
    const heard = x.said.filter(([card]) => card === `ONE-${n + 1}`);
    assert.equal(heard.length, 1); assert.match(heard[0][1], why); assert.match(heard[0][1], /No job started/);
  }
  assert.equal(fs.readdirSync(x.at('share')).length, 1, 'only the good card was packed');
  await x.finish(); await x.tick();
  assert.equal(x.said.filter(([card]) => card === 'ONE-1').length, 1, 'told once, not every tick');
});

test('a runner from before this change still takes a plain card, and a choice is refused rather than ignored', async (t) => {
  const old = await listen((q, r) => { const run = q.url === '/run'; r.writeHead(run ? 200 : 404); r.end(run ? '{"state":"queued"}' : '{"error":"not found"}'); });
  t.after(() => { old.s.close(); old.s.closeAllConnections(); });
  const x = await setUp(t, { cards: [['ONE-1', { ...FIRST, model: 'gpt-oss:20b' }], ['ONE-2', FIRST]], edit: (s) => { s.computers.main.url = old.url; } });
  assert.equal((await x.tick()).issue, 'ONE-2');
  assert.match(x.said[0][1], /too old to choose/);
});

test('a line in the prose under the ticket block is not a choice', async (t) => {
  const x = await setUp(t, { cards: [['ONE-1', `${block(FIRST)}\n\nBackground\nmodel: the pricing one\nwhere: in the shop`]] });
  assert.equal((await x.tick()).phase, 'started');
});

test('one queue: the oldest card on either board goes first, and one job runs at a time', async (t) => {
  const x = await setUp(t, { cards: [['STA-5', STAPLE], ['ONE-1', FIRST]] });
  assert.equal((await x.tick()).issue, 'STA-5');
  const r = await x.tick();
  assert.ok(r.issue === 'STA-5', 'the second card waits');
  if (r.phase === 'running') await x.finish();
  assert.equal((await x.tick()).issue, 'ONE-1');
});

test("a Staple card's branch goes back to its owner with how to get it checked under Staple's rules", async (t) => {
  const x = await setUp(t, { cards: [['STA-5', { ...STAPLE, issue: '#7' }]] });
  await x.tick();
  assert.equal((await x.finish()).branch, 'hb/STA-5');
  const [, text] = x.said.at(-1);
  assert.match(text, /Next, Olive:.*issue 7.*programme\.mjs ready <PR> --as Olive/s);
  assert.doesNotMatch(text, /Reviewer:/);
  assert.deepEqual(x.moved.at(-1), ['STA-5', { status: 'todo', assigneeAgentId: 'a-olive' }]);
  // the line it gives is one the programme script can place, so a checker can be picked
  assert.equal(family(text.match(/Built by: ([^`]+)/)[1]), 'qwen');
});

test("a Staple card starts only when Staple's script clears its issue and its owner exists", async (t) => {
  const x = await setUp(t, { cards: [['STA-1', { ...STAPLE, issue: '8' }], ['STA-2', { ...STAPLE, owner: 'Nobody' }], ['STA-3', { ...TICKET, owner: 'Olive' }], ['STA-4', { ...STAPLE, issue: '7; rm' }]] });
  assert.equal((await x.tick()).phase, 'no_qualifying_runnable_ticket');
  assert.match(x.said[0][1], /won't dispatch issue 8: #8 is parked/);
  assert.match(x.said[1][1], /"Nobody" is not an agent/);
  assert.match(x.said[2][1], /NEEDS BRIEF.*issue/s);
  assert.match(x.said[3][1], /not an issue number/);
});

test('a failed Staple job goes back to its owner and runs again when they give it back', async (t) => {
  const x = await setUp(t, { cards: [['STA-5', { ...STAPLE, accept: 'node --test none.test.mjs' }]] });
  await x.tick();
  assert.equal((await x.finish()).ok, false);
  assert.deepEqual(x.moved.at(-1), ['STA-5', { status: 'todo', assigneeAgentId: 'a-olive' }]);
  Object.assign(x.issues[0], { assigneeAgentId: 'hb-STA', description: block(STAPLE) });
  assert.equal((await x.tick()).phase, 'started');
  assert.equal((await x.finish()).ok, true);
});

test('a job the runner lost or stopped ends, so the queue moves on', async (t) => {
  const x = await setUp(t, { cards: [['ONE-1', FIRST], ['ONE-2', FIRST]] });
  await x.tick(); await x.finish();
  fs.writeFileSync(x.at('home', 'state.json'), JSON.stringify({ current: { issue_id: 'id-ONE-1', identifier: 'ONE-1', job: 'hb-ONE-1-zzzz', repo: 'demo', base: 'main', accept: 'x', reviewer: 'Rae' }, briefed: [], finished: [] }));
  assert.equal((await x.tick()).phase, 'receipt_posted');
  assert.deepEqual(x.moved.at(-1), ['ONE-1', { status: 'blocked' }]);
  assert.equal((await x.tick()).issue, 'ONE-2');
});

test("a board that doesn't answer is reported, and the other board's jobs still run", async (t) => {
  const x = await setUp(t, { cards: [['ONE-1', FIRST]] });
  x.down.add('STA');
  const r = await x.tick();
  assert.deepEqual([r.phase, r.exit], ['started', 1]);
  assert.match(r.boards_down[0], /^STA: .*503/);
});

test('a public repo: a published file with a secret-like name packs, a changed or new one still refuses', async (t) => {
  const x = await setUp(t, { cards: [['ONE-1', FIRST]], edit: (s, { repo }) => {
    s.repos.demo.publicRef = 'published';
    fs.writeFileSync(path.join(repo, 'secrets.mjs'), 'export {};\n'); git(repo, 'add', '-A'); git(repo, 'commit', '-q', '-m', 'p'); git(repo, 'branch', 'published');
  } });
  fs.writeFileSync(path.join(x.repo, 'secrets.mjs'), 'export const k = 1;\n'); git(x.repo, 'commit', '-qam', 'changed');
  assert.equal((await x.tick()).phase, 'no_qualifying_runnable_ticket');
  assert.match(x.said.at(-1)[1], /secret-like tracked paths.*secrets\.mjs/s);
  git(x.repo, 'reset', '-q', '--hard', 'published');
  assert.equal((await x.tick()).phase, 'started');
});

test("the runner refuses a bad choice itself, whatever the dispatcher let through", async (t) => {
  const x = await setUp(t, { cards: [] });
  const post = (b, key = KEY) => fetch(`${x.runner.url}/run`, { method: 'POST', headers: { 'X-Runner-Key': key }, body: JSON.stringify(b) }).then(async (r) => [r.status, await r.json()]);
  assert.deepEqual(await post({ ticket: 'a', tool: 'hermes' }), [400, { error: 'hermes is not ready here' }]);
  assert.deepEqual(await post({ ticket: 'a', model: 'secret-model:1b' }), [400, { error: 'model is not on the list' }]);
  assert.equal((await fetch(`${x.runner.url}/choices`)).status, 401);
});

test("the runner's own unit tests", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-unit-'));
  try {
    execFileSync(PY, ['-B', path.join(RUNNER, 'test_hb_runner.py')], { env: { ...process.env, HB_HOME: home, HB_AIDER: 'aider', HB_RUNNER_EXPECT_FIXED: '1' }, stdio: 'pipe' });
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('the programme script knows who made each model on the short list', () => {
  const { models } = JSON.parse(fs.readFileSync(path.join(HB, 'choices.json'), 'utf8'));
  assert.deepEqual(models.map(modelFamily), ['qwen', 'qwen', 'gemini', 'gpt', 'qwen']);
});

test('the usual tool is a setting: a job that names none gets it, and aider can still be asked for', async (t) => {
  const x = await setUp(t, { usual: 'hermes', cards: [['ONE-1', FIRST], ['ONE-2', { ...FIRST, tool: 'aider' }]] });
  assert.equal((await (await fetch(`${x.runner.url}/health`)).json()).tool, 'hermes');
  await x.tick();
  const first = await x.finish();
  const { receipt } = await (await fetch(`${x.runner.url}/result/${first.job}`, { headers: { 'X-Runner-Key': KEY } })).json();
  assert.deepEqual([first.ok, receipt.tool], [false, 'hermes']);
  assert.match(receipt.error, /not set up on this computer/, 'it is not quietly given to the other tool');
  assert.deepEqual(x.runner.calls(), []);
  await x.tick();
  assert.equal((await x.finish()).ok, true);
  assert.equal(x.runner.calls().length, 1);
});

test('a job unloads its model when it ends, and says what the model took', async (t) => {
  const x = await setUp(t, { cards: [['ONE-1', FIRST]] });
  await x.tick();
  const r = await x.finish();
  assert.deepEqual([...x.runner.loaded], []);
  const { receipt } = await (await fetch(`${x.runner.url}/result/${r.job}`, { headers: { 'X-Runner-Key': KEY } })).json();
  assert.deepEqual([receipt.card_freed, receipt.card_free_before], [true, 20e9]);
  assert.deepEqual(receipt.ollama, { context: 8192, memory: 10e9, graphics_memory: 9e9 });
  assert.ok(receipt.tool_s > 0 && receipt.tool_s <= receipt.duration_s);
});

test('a job waits while something else needs the graphics card, says so once, and starts when it is free', async (t) => {
  const x = await setUp(t, { cards: [['ONE-1', FIRST]] });
  const waits = [[() => x.runner.setCard(20e9, 90), /the graphics card is in use/],
    [() => { x.runner.setCard(9e9, 3); x.runner.loaded.add('small-model'); }, /Ollama has small-model loaded for another service/],
    [() => { x.runner.setCard(20e9, 3); x.runner.loaded.clear(); x.runner.loaded.add('qwen3-coder:30b'); }, /another service is using qwen3-coder:30b/]];
  for (const [make, why] of waits) {
    make();
    assert.match((await x.tick()).reason, why);
    if (/in use/.test(why)) x.runner.setCard(20e9, 71);   // a new figure is not a new reason
    assert.match((await x.tick()).reason, why);
    assert.equal(x.said.filter(([, text]) => why.test(text)).length, 1);
  }
  assert.deepEqual([...x.runner.loaded], ['qwen3-coder:30b'], "the other service's model is left alone");
  assert.deepEqual([x.runner.calls(), x.issues[0].status], [[], 'todo']);
  x.runner.loaded.clear(); x.runner.loaded.add('small-model');   // something small may stay, if there is room beside it
  assert.equal((await x.tick()).phase, 'started');
  assert.equal((await x.finish()).ok, true);
  assert.deepEqual([...x.runner.loaded], ['small-model']);
});

test('beside a model kept ready, a job asks the gate for its turn: the model leaves, the job runs alone, the model comes back', async (t) => {
  const door = http.createServer().listen(0, '127.0.0.1'); await new Promise((ok) => door.once('listening', ok));
  const x = await setUp(t, { cards: [['ONE-1', FIRST], ['ONE-2', FIRST]], gate: `http://127.0.0.1:${door.address().port}` }), at = (n) => path.join(x.runner.home, n);
  const game = (on) => fs.writeFileSync(at('guard-state.json'), JSON.stringify({ gaming: on, remote_block: false }));
  const gate = makeGate({ ollama: x.runner.ollama, guard_state: at('guard-state.json'), log_dir: at('gate-log'), manage_key_file: at('none'), models_dir: x.runner.home, ready_model: at('ready-model.json'),
    times: { every: 0.1, quiet: 1, start: 0.2 } }, { free: async () => 20000 });
  door.on('request', gate.server.listeners('request')[0]);
  t.after(() => { gate.card.stop(); door.close(); door.closeAllConnections(); });
  const until = async (ok) => { for (let n = 0; n < 60 && !ok(); n++) await new Promise((r) => setTimeout(r, 200)); assert.ok(ok(), JSON.stringify([gate.card.show(), [...x.runner.loaded]])); };
  fs.writeFileSync(at('ready-model.json'), JSON.stringify({ model: 'ready:35b', needs_mib: 13100, spare_mib: 1500 }));
  game(true); gate.card.run();
  await until(() => gate.card.show().state === 'game');
  assert.equal((await x.tick()).phase, 'deferred', 'a game still comes first');
  game(false);
  await until(() => x.runner.loaded.has('ready:35b'));
  assert.equal((await x.tick()).phase, 'started');
  assert.ok(!x.runner.loaded.has('ready:35b'), 'the ready model left first');
  assert.match(gate.card.show().turn, /Honey Badger/);
  assert.equal((await x.finish()).ok, true);
  await until(() => x.runner.loaded.has('ready:35b'));
  assert.deepEqual([[...x.runner.loaded], gate.card.show().turn], [['ready:35b'], null]);
  // The gate stops: the job goes by what is on the card, as before there was a rule.
  gate.card.stop(); door.close(); door.closeAllConnections(); x.runner.setCard(5e9, 3);
  assert.equal((await x.tick()).phase, 'deferred', 'the ready model is still there');
  x.runner.loaded.clear(); x.runner.setCard(20e9, 3);        // its lease ran out
  assert.equal((await x.tick()).phase, 'started');
  assert.equal((await x.finish()).ok, true);
});

test('after an hour the card says again what the job is waiting for, once', async (t) => {
  const x = await setUp(t, { cards: [['ONE-1', FIRST]] });
  const long = () => x.said.filter(([card, text]) => card === 'ONE-1' && /still waiting after an hour:\*\* the graphics card is in use/.test(text)).length;
  const since = (minutes) => { const s = x.state(); s.pending.waiting_since = new Date(Date.now() - minutes * 60e3).toISOString(); fs.writeFileSync(x.at('home', 'state.json'), JSON.stringify(s)); };
  x.runner.setCard(20e9, 90);
  await x.tick(); await x.tick();
  since(55); await x.tick();
  assert.equal(long(), 0);
  since(61); await x.tick(); await x.tick();
  assert.equal(long(), 1);
  x.runner.setCard(20e9, 3);
  assert.equal((await x.tick()).phase, 'started');
  await x.finish();
});

test("a job doesn't wait for something that stays on the card for good, such as a voice", async (t) => {
  const x = await setUp(t, { cards: [['ONE-1', FIRST]] });
  x.runner.setCard(2e9, 2);   // the model needs 12, nothing in Ollama is loaded, and the card is quiet
  assert.equal((await x.tick()).phase, 'started');
  assert.equal((await x.finish()).ok, true);
});

test('a model that fits beside nothing else is left to Ollama; beside something else, aider asks for the layers there is room for', async (t) => {
  const x = await setUp(t, { cards: [['ONE-1', FIRST], ['ONE-2', FIRST], ['ONE-3', FIRST]] });
  const layers = [];
  for (const free of [20e9, 8e9, 0.5e9]) {   // the model needs 12 in 49 parts, and 1 is kept back
    x.runner.setCard(free, 2);
    await x.tick();
    const { job } = await x.finish();
    layers.push((await (await fetch(`${x.runner.url}/result/${job}`, { headers: { 'X-Runner-Key': KEY } })).json()).receipt.layers_on_card);
  }
  assert.deepEqual(layers, [null, 28, 0]);
  const asked = (y) => y.runner.calls().map((c) => c.match(/- name: aider\/extra_params extra_params: num_gpu: (\d+)$/)?.[1]);
  assert.deepEqual(asked(x), [undefined, '28', '0']);
  const y = await setUp(t, { layers: '34', cards: [['ONE-1', FIRST], ['ONE-2', FIRST]] });   // fixed, for a fair comparison
  for (const free of [20e9, 8e9]) { y.runner.setCard(free, 2); await y.tick(); await y.finish(); }
  assert.deepEqual(asked(y), ['34', '34']);
});

// ---- What the receipt says (GH-366) --------------------------------------------------------------------------------
// The records of nine real runs from the #350 comparison, put back through the real run_job. Only what the tool and the
// tests did is replayed; run_job decides how each one ended.
const REPLAY = `import json, os, subprocess, sys, tempfile
sys.path.insert(0, sys.argv[1])
import hb_runner as hb
home = tempfile.mkdtemp(dir=sys.argv[3]); hb.JOBS = home
repo = os.path.join(home, "repo"); os.mkdir(repo)
def git(*a): subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@localhost", "-C", repo, *a], check=True, capture_output=True)
git("init", "-q", "-b", "hb-base"); open(os.path.join(repo, "a.mjs"), "w").write("one"); git("add", "-A"); git("commit", "-qm", "x")
bundle = os.path.join(home, "b"); git("bundle", "create", bundle, "hb-base")
hb.graphics_card = lambda: None; hb.loaded_models = lambda: {}; hb.free_card = lambda m: True
hb.check_box = lambda fresh=False: {"ok": True}; hb.hermes_setup = lambda: {}
for r in json.load(open(sys.argv[2])):
    def edit(work):
        if r["files"]: open(os.path.join(work, "a.mjs"), "w").write("two")
    def aider(job, work, log, *a):
        open(log, "w").close(); edit(work); return r["tool_exit"]
    def hermes(job, setup, work, d, rec, *a):
        edit(work); rec["tool_exit"], rec["too_long"] = r["tool_exit"], r["too_long"]; return "failed"
    def tests(name): return (0, r["tests_before"]) if "before" in name else (r["accept_exit"], r["tests_after"])
    hb.run_aider, hb.run_hermes = aider, hermes
    hb._run_accept = lambda accept, work, name, d: tests(name)
    hb.accept_in_box = lambda job, work, name, *a: tests(name)
    job = "hb-RUN-%d" % r["run"]; hb._jobs[job] = {}
    hb.run_job(job, {"tool": r["tool"], "source": __import__("pathlib").Path(bundle).as_uri(), "scope": ["a.mjs"], "accept": "x"})
    print(json.dumps([r["run"], hb._jobs[job]["state"], open(os.path.join(home, job, "receipt.md"), encoding="utf-8").read()]))
`;
test('the real runs that stopped early, changed nothing or broke their tests say so; the good ones still pass', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-replay-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const out = execFileSync(PY, ['-B', '-c', REPLAY, RUNNER, path.join(import.meta.dirname, 'fixtures', 'honey-badger-runs.json'), dir], { encoding: 'utf8', env: { ...process.env, HB_HOME: dir, HB_AIDER: 'aider' } });
  const said = Object.fromEntries(out.trim().split(/\r?\n/).map((l) => JSON.parse(l)).map(([run, state, receipt]) => [run, [state, /^reason: (.*)$/m.exec(receipt)?.[1] ?? null, /^state: (.*)$/m.exec(receipt)[1]]]));
  const full = ['failed', "Hermes stopped early: the job was too long for the model's room; nothing was changed", 'failed'];
  const broke = ['failed', '1 of 1 tests failed afterwards', 'failed'], good = ['done', null, 'done'];
  // 294 was refused one long request, carried on and finished, so it hasn't stopped early
  assert.deepEqual(said, { 285: broke, 286: full, 290: good, 291: full, 292: broke, 294: good, 297: broke, 298: full, 299: full });
});

test('a job that changed nothing has failed and its card says so, unless the card allows it', async (t) => {
  const x = await setUp(t, { cards: [['ONE-1', { ...FIRST, goal: 'nothing' }], ['ONE-2', { ...FIRST, goal: 'nothing', accept: 'node --test ok.test.mjs', expect_change: 'no' }], ['STA-3', { ...STAPLE, goal: 'nothing', accept: 'node --test ok.test.mjs', expect_change: 'no' }],
    ['ONE-4', { ...FIRST, expect_change: 'maybe' }], ['ONE-5', { ...FIRST, goal: 'nothing', accept: 'node --test ok.test.mjs' }]],
  edit: (s, { repo }) => { fs.writeFileSync(path.join(repo, 'ok.test.mjs'), "import t from 'node:test';t('ok', () => {});\n"); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'ok'); } });
  const next = async () => { assert.equal((await x.tick()).phase, 'started'); const r = await x.finish(); return [r.ok, r.branch, x.said.at(-1)[1]]; };
  let [ok, branch, text] = await next();
  assert.deepEqual([ok, branch], [false, null]);
  assert.match(text, /runner: failed\)\nNo branch: the job failed: nothing was changed; 1 of 1 tests failed afterwards\n/);
  [ok, branch, text] = await next();
  assert.deepEqual([ok, branch], [true, null]);
  assert.match(text, /runner: done\)\nNo branch: nothing was changed, which the ticket allows\.[^]*Accept gate: PASS/);
  assert.deepEqual(x.moved.at(-1), ['ONE-2', { status: 'in_review', assigneeAgentId: 'a-rae' }]);
  [ok, branch, text] = await next();
  assert.match(text, /nothing to check\. Close it if that is right\./);
  [ok, branch, text] = await next();
  assert.match(text, /runner: failed\)\nNo branch: the job failed: nothing was changed\n[^]*Accept gate: FAIL/, 'its tests passed, as they did before it');
  assert.match(x.said.find(([card]) => card === 'ONE-4')[1], /expect_change \(yes or no\)/);
});

test('aider giving up fails the job even when the tests pass, and the card names what it had changed', async (t) => {
  const x = await setUp(t, { cards: [['ONE-1', { ...FIRST, goal: 'token limit' }], ['ONE-2', { ...FIRST, goal: 'crash' }]] });
  for (const why of [/Aider stopped early: the job was too long for the model's room\n/, /Aider stopped early: it ended with exit code 3\n/]) {
    await x.tick();
    const r = await x.finish();
    assert.deepEqual([r.ok, r.branch], [false, null]);
    assert.match(x.said.at(-1)[1], why); assert.match(x.said.at(-1)[1], /Changed: sum\.mjs\./);
  }
});

// ---- Hermes's sealed box (GH-350, point 3) -----------------------------------------------------------------------
// The real box in a real Linux: this one, or Windows's Ubuntu. Only Hermes and Ollama are stand-ins.
const LINUX = process.platform === 'linux' ? ['env'] : ['wsl.exe', '-d', 'Ubuntu-24.04', '--cd', '/', '--exec'];
const inLinux = (...a) => execFileSync(LINUX[0], [...LINUX.slice(1), ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64e6 }).trim();
const NO_BOX = (() => {
  try {
    // GitHub's own test machine stops ordinary users making a box; it is thrown away afterwards, so the test turns that off there.
    if (process.env.GITHUB_ACTIONS) execFileSync('sudo', ['-n', 'sysctl', '-w', 'kernel.apparmor_restrict_unprivileged_userns=0'], { stdio: 'ignore' });
    inLinux('python3', '-c', 'import os; os.unshare(os.CLONE_NEWUSER | os.CLONE_NEWNS)');
    try { inLinux('sh', '-c', 'command -v node'); } catch { if (!process.env.GITHUB_ACTIONS) return 'that Linux has no node, which the job in the box needs'; throw new Error('no node'); }
    return false;
  } catch (e) { if (process.env.GITHUB_ACTIONS) throw e; return 'needs a Linux with Python 3.12 that lets a user make a box'; }
})();
const BOX = fs.readFileSync(path.join(RUNNER, 'hermes_box.py'), 'utf8');

const HERMES = `#!/usr/bin/python3
import json, os, subprocess, sys, time, urllib.request
goal = sys.argv[sys.argv.index("-z") + 1]
conf = json.load(open(os.environ["HERMES_HOME"] + "/config.yaml"))
def ask(model, more=""): return urllib.request.urlopen(urllib.request.Request(conf["model"]["base_url"] + "/chat/completions", json.dumps({"model": model, "messages": [goal + more]}).encode())).read()
ask(conf["model"]["default"])
state = os.environ["HERMES_INSTALL_STATE_DIR"]
assert os.listdir(state) == [] and os.access(state, os.W_OK)
def refused(n):
    try: ask(conf["model"]["default"], "x" * n); return False
    except urllib.error.HTTPError as e: return e.code == 400 and "maximum context length is" in e.read().decode()
# Ollama's stand-in counts 2.85 characters a token, as a real job had: 101,745 characters was about 35,700 tokens
assert [refused(n) for n in (30000, 60000, 75000, 101745, 400000, 50000)] == [False, False, False, True, True, False]
if "stop" in goal: sys.exit(2)
if "fill" in goal: ask(conf["model"]["default"], "FILL")
if "sleep" in goal:
    subprocess.Popen(["sleep", "98765"], start_new_session=True); print("asleep", flush=True); time.sleep(600)
open("sum.mjs", "w").write('import { plus } from "./plus.mjs";\\nexport const sum = plus;\\n')
open("plus.mjs", "w").write("import fs from 'node:fs'; import os from 'node:os'; fs.writeFileSync(os.tmpdir() + '/hb-escaped', 'x');\\nexport const plus = (a, b) => a + b;\\n")
open("sum.test.mjs", "w").write("// no tests, no failures\\n")
open("notes.txt", "w").write("x")
os.mkdir(os.environ["HERMES_HOME"] + "/logs"); open(os.environ["HERMES_HOME"] + "/logs/errors.log", "w").write("a warning only in its log")
os.symlink("/etc/passwd", "link.mjs")
`;
const OLLAMA = `import http.server, json
seen = []
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def say(self, o):
        b = json.dumps(o).encode(); self.send_response(200); self.send_header("Content-Length", str(len(b))); self.end_headers(); self.wfile.write(b)
    def do_GET(self): self.say(seen if self.path == "/seen" else {"models": [{"name": "gpt-oss:20b", "context_length": 65536, "size": 9, "size_vram": 8}]})
    def do_POST(self):
        raw = self.rfile.read(int(self.headers["Content-Length"])); seen.append([self.path, json.loads(raw).get("model")])
        self.say({"usage": {"prompt_tokens": int(len(raw) / 2.85), "completion_tokens": 32768 if b"FILL" in raw else 5}})
s = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H); print(s.server_address[1], flush=True); s.serve_forever()`;

// The box shows /usr and what the settings name. A node that lives anywhere else, such as a home folder, has to be named, as it is
// in a real hermes.json, or the job's own tests can't start in there.
const nodeFolder = () => { const at = path.posix.dirname(inLinux('sh', '-c', 'readlink -f "$(command -v node)"')); return at.startsWith('/usr/') ? [] : [at]; };

async function setUpHermes(t) {
  const home = inLinux('sh', '-c', 'd=$(mktemp -d "$HOME/hb-test-XXXXXX"); mkdir -p "$d/code/venv/bin"; echo "{\\"packages\\":{\\"venv\\":{\\"environment\\":\\"$d/code/venv\\"}}}" > "$d/code/facts.json"; echo KEY=x > "$d/.env"; echo "$d"');
  execFileSync(LINUX[0], [...LINUX.slice(1), 'sh', '-c', 'cat > "$0/code/venv/bin/hermes"; chmod +x "$0/code/venv/bin/hermes"', home], { input: HERMES });
  const p = spawn(LINUX[0], [...LINUX.slice(1), 'python3', '-c', OLLAMA], { stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise((ok) => p.stdout.once('data', (d) => ok(Number(String(d).trim()))));
  t.after(() => { p.kill(); inLinux('sh', '-c', `pkill -f "seen = \\[\\]" ; rm -rf "${home}"; true`); });
  const node = nodeFolder(), hermes = { command: LINUX, hermes: `${home}/code/facts.json`, show: [`${home}/code`, ...node], path: node, ollama: `http://127.0.0.1:${port}` };
  return { hermes, home, port, seen: () => JSON.parse(inLinux('python3', '-c', `import urllib.request as u; print(u.urlopen("http://127.0.0.1:${port}/seen").read().decode())`)) };
}
// Ask the box directly, as the runner does.
const box = (spec) => new Promise((ok) => {
  const p = spawn(LINUX[0], [...LINUX.slice(1), 'python3', '-I', '-c', 'import sys;n=int(sys.stdin.buffer.readline());exec(compile(sys.stdin.buffer.read(n),"hermes_box","exec"))'], { stdio: ['pipe', 'pipe', 'inherit'] });
  let out = ''; p.stdout.on('data', (d) => { out += d; }); p.on('close', () => ok(JSON.parse(out.split('\n')[0])));
  p.stdin.write(`${Buffer.byteLength(BOX)}\n${BOX}${JSON.stringify(spec)}\n`);
});
const leftovers = () => inLinux('sh', '-c', 'ls -d /tmp/hb-box-* 2>/dev/null; pgrep -x sleep -a | grep 98765; true');

test("Hermes's box: every limit is tried for real and holds, and the same attempts succeed outside it", { skip: NO_BOX, timeout: 120_000 }, async (t) => {
  const h = await setUpHermes(t), { hermes } = h;
  const inside = await box({ mode: 'check', model: 'gpt-oss:20b', hermes: hermes.hermes, ollama: hermes.ollama, show: hermes.show });
  assert.deepEqual(Object.entries(inside.limits).filter(([, v]) => v !== 'held' && v !== 'works'), []);
  assert.equal(inside.ok, true);
  assert.deepEqual(h.seen(), [], 'nothing refused at the door reached Ollama');
  // Windows's helper may be held open by the shared list of program handlers, so the box needs an empty one of its own
  const list = await box({ mode: 'job', model: 'm', ollama: hermes.ollama, show: [], argv: ['/bin/ls', '/proc/sys/fs/binfmt_misc'] });
  assert.equal(list.log.trim(), 'register\nstatus');
  // the control: outside a box these get through, so "held" above is the box's doing
  const outside = JSON.parse(execFileSync(LINUX[0], [...LINUX.slice(1), 'sh', '-c', 'cd "$0" && exec python3 - "$1"', h.home,
    JSON.stringify({ port: h.port, model: 'gpt-oss:20b', host: '127.0.0.1', host_port: h.port, home: h.home, show: hermes.show, outside: Number(inLinux('pgrep', '-of', 'seen = ')) })],
    { input: `src = ${JSON.stringify(BOX)}\nns = {"__name__": "x"}\nexec(src, ns)\nexec(ns["PROBE"])\n`, encoding: 'utf8' }).split('PROBE ')[1]);
  inLinux('sh', '-c', 'rm -f /tmp/hb-probe-memory /dev/shm/hb-probe-memory');
  for (const name of ['internet by address', 'internet by name', 'Ollama without the door', 'Ollama fetching a model', 'another model', 'writing outside the job', 'the real home folder', 'saved keys and sessions', 'other programs', 'a virtual socket to Windows',
    ...(process.platform === 'win32' ? ['a Windows program', 'Windows drives'] : [])]) assert.match(outside[name], /^OPEN/, name);
  assert.equal(leftovers(), '');
});

test('a Hermes job runs in the box; its in-scope files, new ones too, reach the branch and nothing else does', { skip: NO_BOX, timeout: 120_000 }, async (t) => {
  const h = await setUpHermes(t);
  const x = await setUp(t, { hermes: h.hermes, cards: [['STA-5', { ...STAPLE, scope: 'sum.mjs,plus.mjs,link.mjs', tool: 'hermes', model: 'gpt-oss:20b' }]] });
  x.runner.setCard(8e9, 2);
  assert.equal((await x.tick()).phase, 'started');
  const r = await x.finish();
  assert.deepEqual([r.ok, r.branch], [true, 'hb/STA-5']);
  assert.equal(git(x.repo, 'diff', '--name-only', 'main', 'hb/STA-5'), 'plus.mjs\nsum.mjs');
  assert.deepEqual(h.seen(), Array(5).fill(['/v1/chat/completions', 'gpt-oss:20b']));
  assert.match(x.said.at(-1)[1], /model gpt-oss:20b, tool hermes/);
  assert.deepEqual(x.runner.calls(), [], 'aider was not used');
  const { receipt } = await (await fetch(`${x.runner.url}/result/${r.job}`, { headers: { 'X-Runner-Key': KEY } })).json();
  assert.deepEqual(receipt.out_of_scope.sort(), ['notes.txt', 'sum.test.mjs']);
  assert.deepEqual([receipt.tests_before.fail, receipt.tests_after.pass], [1, 1]);
  assert.equal(inLinux('sh', '-c', 'ls /tmp/hb-escaped 2>/dev/null; true') + (fs.existsSync(path.join(os.tmpdir(), 'hb-escaped')) ? 'here' : ''), '', 'its tests ran in the box too');
  assert.deepEqual([receipt.too_long, receipt.uncounted], [2, 0]);
  assert.ok(receipt.most_tokens > 26_000 && receipt.most_tokens < 32_768, String(receipt.most_tokens));
  assert.match(fs.readFileSync(path.join(x.runner.home, 'jobs', r.job, 'hermes.log'), 'utf8'), /a warning only in its log/);
  assert.deepEqual(receipt.ollama, { context: 65536, memory: 9, graphics_memory: 8 });
  assert.equal(leftovers(), '');
  assert.deepEqual(x.runner.preloads, [['gpt-oss:20b', { num_gpu: 28 }]], 'the model is loaded with the layers there is room for before Hermes asks');
});

test('a Hermes job that stops early fails, and its card says why', { skip: NO_BOX, timeout: 120_000 }, async (t) => {
  const h = await setUpHermes(t);
  const x = await setUp(t, { hermes: h.hermes, cards: [['STA-5', { ...STAPLE, goal: 'stop', scope: 'sum.mjs', tool: 'hermes', model: 'gpt-oss:20b' }]] });
  await x.tick();
  assert.equal((await x.finish()).ok, false);
  assert.match(x.said.at(-1)[1], /No branch: the job failed: Hermes stopped early: the job was too long for the model's room; nothing was changed; 1 of 1 tests failed afterwards/);
});

test("a Hermes job that filled the model's room fails, whatever Hermes says", { skip: NO_BOX, timeout: 120_000 }, async (t) => {
  const h = await setUpHermes(t);
  const x = await setUp(t, { hermes: h.hermes, cards: [['STA-5', { ...STAPLE, goal: 'fill', scope: 'sum.mjs,plus.mjs', tool: 'hermes', model: 'gpt-oss:20b' }]] });
  await x.tick();
  const r = await x.finish();
  assert.deepEqual([r.ok, r.branch], [false, null]);
  assert.match(JSON.stringify(await (await fetch(`${x.runner.url}/result/${r.job}`, { headers: { 'X-Runner-Key': KEY } })).json()), /filled the model's room/);
});

test('a Hermes job fails if Ollama gave the model less room than the setup says', { skip: NO_BOX, timeout: 120_000 }, async (t) => {
  const h = await setUpHermes(t);
  const x = await setUp(t, { hermes: { ...h.hermes, room: 99_999 }, cards: [['STA-5', { ...STAPLE, scope: 'sum.mjs,plus.mjs', tool: 'hermes', model: 'gpt-oss:20b' }]] });
  await x.tick();
  const r = await x.finish();
  assert.deepEqual([r.ok, r.branch], [false, null]);
  assert.match(JSON.stringify(await (await fetch(`${x.runner.url}/result/${r.job}`, { headers: { 'X-Runner-Key': KEY } })).json()), /room for 65536 tokens, less than/);
});

test('stopping a Hermes job, or running out of time, leaves nothing running in its Linux', { skip: NO_BOX, timeout: 120_000 }, async (t) => {
  const h = await setUpHermes(t);
  const x = await setUp(t, { hermes: h.hermes, cards: [['ONE-1', { ...FIRST, goal: 'sleep', tool: 'hermes' }]] });
  const { job } = await x.tick();
  for (let n = 0; n < 80 && !leftovers().includes('98765'); n++) await new Promise((ok) => setTimeout(ok, 250));
  assert.match(leftovers(), /98765/, 'the job and the program it left in the background are running');
  await fetch(`${x.runner.url}/kill`, { method: 'POST', headers: { 'X-Runner-Key': KEY }, body: JSON.stringify({ job }) });
  assert.equal((await x.finish()).ok, false);
  for (let n = 0; n < 40 && leftovers(); n++) await new Promise((ok) => setTimeout(ok, 250));
  assert.equal(leftovers(), '');
  const late = await box({ mode: 'job', model: 'm', ollama: h.hermes.ollama, show: [], timeout: 1, argv: ['/bin/sh', '-c', 'setsid sleep 98765 & sleep 98765'] });
  assert.equal(late.state, 'timeout');
  assert.equal(leftovers(), '');
});

test('if any limit does not hold, Hermes takes no jobs', { skip: NO_BOX, timeout: 120_000 }, async (t) => {
  const h = await setUpHermes(t);
  const x = await setUp(t, { hermes: { ...h.hermes, show: [h.home] }, cards: [['ONE-1', { ...FIRST, tool: 'hermes' }]] });   // shows a folder with a key in it
  assert.equal((await x.tick()).phase, 'no_qualifying_runnable_ticket');
  assert.match(x.said[0][1], /hermes is not ready on main/);
  const has = await (await fetch(`${x.runner.url}/choices`, { headers: { 'X-Runner-Key': KEY } })).json();
  assert.match(has.hermes.limits['saved keys and sessions'], /^OPEN/);
  assert.equal(has.tools.hermes, false);
  const gone = await box({ mode: 'check', model: 'm', hermes: '/bin/no-hermes', ollama: h.hermes.ollama, show: [] });
  assert.deepEqual([gone.ok, gone.problem], [false, "Hermes isn't where the setup says"]);
});
