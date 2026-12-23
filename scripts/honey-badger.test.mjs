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

const HB = path.resolve(import.meta.dirname, '..', 'honey-badger'), RUNNER = path.join(HB, 'runner');
const PY = process.platform === 'win32' ? 'python' : 'python3', KEY = 'test-key-not-a-secret';
const listen = (fn) => new Promise((ok) => { const s = http.createServer(fn).listen(0, '127.0.0.1', () => ok({ s, url: `http://127.0.0.1:${s.address().port}` })); });
const body = async (req) => { let b = ''; for await (const c of req) b += c; return b ? JSON.parse(b) : {}; };
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'core.autocrlf=false', ...a], { cwd, encoding: 'utf8' }).trim();

// The runner, started without its Windows-only lock. The stand-in for aider writes the fix and notes how it was called.
async function startRunner(dir, installed) {
  const ollama = await listen((q, r) => r.end(JSON.stringify({ models: installed.map((name) => ({ name })) })));
  fs.mkdirSync(path.join(dir, 'jobs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'runner.key'), `HB_RUNNER_KEY=${KEY}\n`);
  const stub = path.join(dir, 'aider.py'), calls = path.join(dir, 'aider-calls.txt');
  fs.writeFileSync(stub, `import sys\nopen(${JSON.stringify(calls)},"a").write(" ".join(sys.argv[1:4])+"\\n")\nopen("sum.mjs","w",newline="\\n").write("export const sum = (a, b) => a + b;\\n")\n`);
  const aider = path.join(dir, process.platform === 'win32' ? 'aider.cmd' : 'aider');
  fs.writeFileSync(aider, process.platform === 'win32' ? `@echo off\r\n"${PY}" "${stub}" %*\r\n` : `#!/bin/sh\nexec ${PY} "${stub}" "$@"\n`, { mode: 0o755 });
  const boot = `import sys,threading\nsys.path.insert(0,${JSON.stringify(RUNNER)})\nimport hb_runner as hb\nhb.guard_state=lambda:{"gaming":False}\nthreading.Thread(target=hb.worker,daemon=True).start()\ns=hb.ThreadingHTTPServer(("127.0.0.1",0),hb.H)\nprint(s.server_address[1],flush=True)\ns.serve_forever()`;
  const { NODE_TEST_CONTEXT, ...env } = process.env;   // or the job's own `node --test` reports to this run and prints no counts
  const p = spawn(PY, ['-B', '-c', boot], { env: { ...env, HB_HOME: dir, HB_AIDER: aider, SKY_EMBED_URL: ollama.url }, stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise((ok, no) => { p.stdout.once('data', (d) => ok(String(d).trim())); p.once('exit', () => no(new Error('the runner did not start'))); });
  return { url: `http://127.0.0.1:${port}`, calls: () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split(/\r?\n/) : []), stop: async () => {
    // let a job in flight finish, or its git and node outlive the runner and hold the folder open
    for (let n = 0; n < 80; n++) { await new Promise((ok) => setTimeout(ok, 250)); if (!(await (await fetch(`http://127.0.0.1:${port}/health`)).json()).running) break; }
    const gone = new Promise((ok) => p.once('exit', ok)); p.kill(); await gone; ollama.s.close(); ollama.s.closeAllConnections(); } };
}

const TICKET = { repo: 'demo', base: 'main', scope: 'sum.mjs', out_of_scope: 'none', goal: 'make sum add', accept: 'node --test sum.test.mjs' };
const FIRST = { ...TICKET, reviewer: 'Rae' }, STAPLE = { ...TICKET, issue: '7', owner: 'Olive' };
const block = (t) => Object.entries(t).map(([k, v]) => `${k}: ${v}`).join('\n');

async function setUp(t, { installed = ['qwen3-coder:30b', 'gpt-oss:20b', 'secret-model:1b'], cards, edit = () => {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-test-')), at = (...p) => path.join(dir, ...p);
  const runner = await startRunner(at('runner'), installed);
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
