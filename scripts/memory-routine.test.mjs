import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { EXIT_FINDINGS, run } from './memory-routine.mjs';
import { checkMemory } from './memory-check.mjs';

// Made-up memory folders written at runtime, temp dirs only, a mocked fetch. No real memory, no board.
const NOW = Date.parse('2026-12-14T09:00:00Z');
const KEY = 'test-board-key-1234567890';
const fact = (name, description, type = 'user', body = 'Plain text.') => `---\nname: ${name}\ndescription: ${description}\ntype: ${type}\n---\n${body}\n`;

function rig(agents) {
  const root = mkdtempSync(join(tmpdir(), 'memory-routine-'));
  const cfg = {};
  for (const [name, spec] of Object.entries(agents)) {
    const dir = join(root, 'mem-' + name);
    mkdirSync(dir, { recursive: true });
    for (const [f, t] of Object.entries(spec.files ?? {})) writeFileSync(join(dir, f), t);
    const bankPath = join(root, `bank-${name}.md`);
    if (spec.bankContent !== undefined) writeFileSync(bankPath, spec.bankContent);
    cfg[name] = { ...(spec.noBank ? {} : { bank: bankPath }), ...(spec.noMemory ? {} : { memory: spec.asFile ? join(dir, 'MEMORY.md') : dir }), ...(spec.card ? { card: spec.card } : {}) };
  }
  const local = join(root, 'agents-local.json');
  writeFileSync(local, JSON.stringify(cfg));
  return { root, local, dir: (n) => join(root, 'mem-' + n), env: { STAPLE_AGENTS_LOCAL: local, STAPLE_BOARD_KEY: KEY, STAPLE_URL: 'http://board.test' } };
}
const CLEAN = { 'MEMORY.md': '- [A](a.md): a note\n', 'a.md': fact('A', 'A note') };
const FAULTY = { 'MEMORY.md': '- [A](a.md): a note\n- [gone](gone.md): missing\n', 'a.md': fact('A', 'A note', 'gossip'), 'b.md': fact('B', 'Something else entirely') };

// status: map card -> board status; posts and gets are recorded.
function board(statuses = {}) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url); const method = init.method || 'GET';
    calls.push({ method, path: u.pathname, body: init.body ? JSON.parse(init.body) : null, auth: init.headers?.authorization });
    const get = /^\/api\/issues\/(STA-\d+)$/.exec(u.pathname);
    const post = /^\/api\/issues\/([^/]+)\/comments$/.exec(u.pathname);
    const reply = (code, obj) => ({ status: code, ok: code < 300, headers: new Headers(), text: async () => JSON.stringify(obj) });
    if (method === 'GET' && get) return statuses[get[1]] === undefined && !(get[1] in statuses) ? reply(404, { error: 'nf' }) : reply(200, { id: 'id-' + get[1], identifier: get[1], status: statuses[get[1]] ?? 'in_progress' });
    if (method === 'POST' && post) return reply(201, { id: 'c1' });
    return reply(500, {});
  };
  return { fetch, calls, posts: () => calls.filter((c) => c.method === 'POST') };
}
const go = (r, argv, b, extra = {}) => run(argv, { env: r.env, fetch: b.fetch, now: NOW, ...extra });
const cleanup = (r) => rmSync(r.root, { recursive: true, force: true });

test('M1: a clean and a faulty agent give PASS and FAIL lines with per-rule counts, exit 3 (EXIT_FINDINGS)', async () => {
  const r = rig({ Ann: { files: CLEAN, card: 'STA-1' }, Bob: { files: FAULTY, card: 'STA-2' } });
  try {
    const b = board({ 'STA-1': 'in_progress', 'STA-2': 'in_progress' });
    const out = await go(r, ['--live'], b);
    const pm = Object.fromEntries(b.posts().map((p) => [p.path, p.body.body]));
    assert.equal(pm['/api/issues/id-STA-1/comments'], 'memory-check PASS: 0 errors, 0 warnings — 2026-12-14');
    const faulty = pm['/api/issues/id-STA-2/comments'];
    const real = checkMemory(r.dir('Bob'), { today: '2026-12-14' });
    assert.match(faulty, /^memory-check FAIL: 1 errors, 2 warnings \(/);
    assert.match(faulty, /index 1/); assert.match(faulty, /link 1/); assert.match(faulty, /type 1/);
    assert.match(faulty, / — 2026-12-14$/);
    assert.equal(real.errors, 1);
    assert.equal(out.code, EXIT_FINDINGS);
    assert.equal(EXIT_FINDINGS, 3);
    const ok = rig({ Ann: { files: CLEAN, card: 'STA-1' } });
    try { assert.equal((await go(ok, [], board({ 'STA-1': 'todo' }))).code, 0); } finally { cleanup(ok); }
  } finally { cleanup(r); }
});

test('M1b: warnings only exit 0; --agents limits the run; memory may be a MEMORY.md file', async () => {
  const warn = { 'MEMORY.md': '- [A](a.md): a note\n', 'a.md': fact('A', 'A note', 'gossip') };
  const r = rig({ Ann: { files: warn, card: 'STA-1', asFile: true }, Bob: { files: FAULTY, card: 'STA-2' } });
  try {
    const b = board({ 'STA-1': 'todo', 'STA-2': 'todo' });
    const out = await go(r, ['--live', '--agents', 'Ann'], b);
    assert.equal(out.code, 0);
    assert.equal(b.posts().length, 1);
    assert.match(b.posts()[0].body.body, /^memory-check WARN: 0 errors, 1 warnings \(type 1\)/);
  } finally { cleanup(r); }
});

test('M2: privacy: file names, link targets and fact text stay out of the card and stdout, in the local report only', async () => {
  const files = {
    'MEMORY.md': '- [S](zzqsecretname.md): s\n- [x](zzqlinktarget.md): broken\n',
    'zzqsecretname.md': fact('S', 'S fact', 'gossip', 'zzqfacttext'),
  };
  const r = rig({ Ann: { files, card: 'STA-1' } });
  try {
    const b = board({ 'STA-1': 'todo' });
    const out = await go(r, ['--live'], b);
    const body = b.posts()[0].body.body;
    for (const s of ['zzqsecretname', 'zzqlinktarget', 'zzqfacttext', 'gossip', r.root]) {
      assert.ok(!body.includes(s), `card body leaks ${s}`);
      assert.ok(!out.stdout.includes(s) && !out.stderr.includes(s), `output leaks ${s}`);
    }
    const dir = join(r.root, 'memory-reports');
    const files2 = readdirSync(dir);
    assert.deepEqual(files2, ['Ann-2026-12-14.txt']);
    const rep = readFileSync(join(dir, files2[0]), 'utf8');
    assert.ok(rep.includes('zzqsecretname') && rep.includes('zzqlinktarget'));
    if (process.platform !== 'win32') {
      assert.equal(statSync(join(dir, files2[0])).mode & 0o777, 0o600);
      assert.equal(statSync(dir).mode & 0o777, 0o700);
    }
  } finally { cleanup(r); }
});

test('M3: an unchanged folder is skipped next run; a touched file runs again; --force always runs', async () => {
  const r = rig({ Ann: { files: CLEAN, card: 'STA-1' } });
  try {
    const b = board({ 'STA-1': 'todo' });
    const first = await go(r, ['--live'], b);
    assert.ok(!/unchanged/.test(first.stdout));
    assert.ok(existsSync(join(r.root, 'memory-routine-state.json')));
    const second = await go(r, ['--live'], b);
    assert.match(second.stdout, /Ann: unchanged/);
    const f = join(r.dir('Ann'), 'a.md');
    writeFileSync(f, fact('A', 'A note', 'user', 'More text so the size changes.'));
    utimesSync(f, new Date(NOW + 5000), new Date(NOW + 5000));
    const third = await go(r, ['--live'], b);
    assert.ok(!/Ann: unchanged/.test(third.stdout));
    const forced = await go(r, ['--live', '--force'], b);
    assert.ok(!/Ann: unchanged/.test(forced.stdout));
  } finally { cleanup(r); }
});

test('M4: same counts as the last post means no new POST; changed counts post exactly once', async () => {
  const r = rig({ Ann: { files: FAULTY, card: 'STA-1' } });
  try {
    const b = board({ 'STA-1': 'todo' });
    await go(r, ['--live'], b);
    assert.equal(b.posts().length, 1);
    await go(r, ['--live', '--force'], b);
    assert.equal(b.posts().length, 1, 'same line, no new post');
    writeFileSync(join(r.dir('Ann'), 'c.md'), fact('C', 'Third thing', 'gossip'));
    writeFileSync(join(r.dir('Ann'), 'MEMORY.md'), FAULTY['MEMORY.md'] + '- [C](c.md): c\n');
    await go(r, ['--live'], b);
    assert.equal(b.posts().length, 2);
    assert.match(b.posts()[1].body.body, /type 2/);
  } finally { cleanup(r); }
});

test('M4b: a failed post is not recorded, so the next run retries it', async () => {
  const r = rig({ Ann: { files: CLEAN, card: 'STA-1' } });
  try {
    const bad = board({ 'STA-1': 'todo' });
    const failing = async (url, init) => (init?.method === 'POST' ? { status: 500, ok: false, headers: new Headers(), text: async () => '{}' } : bad.fetch(url, init));
    const a = await run(['--live'], { env: r.env, fetch: failing, now: NOW });
    assert.notEqual(a.code, 0);
    const good = board({ 'STA-1': 'todo' });
    const b2 = await go(r, ['--live'], good);
    assert.equal(good.posts().length, 1);
    assert.equal(b2.code, 0);
  } finally { cleanup(r); }
});

test('M5: dry-run is the default and posts nothing; --live posts once per changed agent to the right card id', async () => {
  const r = rig({ Ann: { files: CLEAN, card: 'STA-11' }, Bob: { files: FAULTY, card: 'STA-22' } });
  try {
    const b = board({ 'STA-11': 'todo', 'STA-22': 'todo' });
    const dry = await go(r, [], b);
    assert.equal(b.posts().length, 0);
    assert.match(dry.stdout, /would post to STA-11/);
    assert.match(dry.stdout, /would post to STA-22/);
    assert.ok(!existsSync(join(r.root, 'memory-routine-state.json')), 'dry-run records nothing, so a later --live still posts');
    await go(r, ['--live'], b);
    assert.deepEqual(b.posts().map((p) => p.path).sort(), ['/api/issues/id-STA-11/comments', '/api/issues/id-STA-22/comments']);
    assert.ok(b.calls.every((c) => c.auth === `Bearer ${KEY}`));
  } finally { cleanup(r); }
});

test('M6: no card still checks and reports counts (only posting needs card + --live); no memory checks bank only; missing both skips', async () => {
  const r = rig({
    NoMem: { noMemory: true, bankContent: '# Bank\nCurrent status.\n', card: 'STA-1' },
    NoCard: { files: CLEAN },
    NoPaths: { noMemory: true, noBank: true, card: 'STA-2' },
    Gone: { files: CLEAN, card: 'STA-3' },
    Fine: { files: CLEAN, card: 'STA-4' },
  });
  try {
    rmSync(r.dir('Gone'), { recursive: true, force: true });
    const b = board({ 'STA-1': 'todo', 'STA-2': 'todo', 'STA-3': 'todo', 'STA-4': 'todo' });
    const out = await go(r, ['--live'], b);
    assert.match(out.stdout, /NoMem: memory-check PASS: 0 errors, 0 warnings — 2026-12-14 \(bank only\) \| posted to STA-1/);
    assert.match(out.stdout, /NoCard: memory-check PASS: 0 errors, 0 warnings — 2026-12-14 \| no post: no card/);
    assert.match(out.stdout, /NoPaths: skipped: no memory or bank path/);
    assert.match(out.stdout, /Gone: memory-check FAIL/);
    assert.equal(out.code, EXIT_FINDINGS);
    const targets = b.posts().map((p) => p.path).sort();
    assert.deepEqual(targets, ['/api/issues/id-STA-1/comments', '/api/issues/id-STA-3/comments', '/api/issues/id-STA-4/comments']);
    assert.match(b.posts().find((p) => p.path.includes('STA-1')).body.body, /PASS.*\(bank only\)/);
    assert.match(b.posts().find((p) => p.path.includes('STA-4')).body.body, /PASS/);
    assert.ok(existsSync(join(r.root, 'memory-reports', 'NoCard-2026-12-14.txt')), 'local report still written without a card');
  } finally { cleanup(r); }
});

test('M6c: dry-run without card still checks faulty memory and exits 3 (EXIT_FINDINGS); bank-only detects empty, unreadable, and broken links', async () => {
  const r = rig({
    FaultyNoCard: { files: FAULTY },
    CleanBank: { noMemory: true, bankContent: '# Bank\nWorking on next step: fine in a bank.\n' },
    EmptyBank: { noMemory: true, bankContent: '   \n' },
    BrokenBank: { noMemory: true, bankContent: '# Bank\nSee [missing](missing-doc.md).\n' },
    MissingBank: { noMemory: true },
  });
  try {
    const b = board({});
    const dry = await go(r, [], b);
    assert.equal(b.calls.length, 0, 'dry-run never touches the board');
    assert.equal(dry.code, EXIT_FINDINGS);
    assert.match(dry.stdout, /FaultyNoCard: memory-check FAIL: 1 errors, 2 warnings.*\| no post: no card/);
    assert.match(dry.stdout, /CleanBank: memory-check PASS: 0 errors, 0 warnings — 2026-12-14 \(bank only\) \| no post: no card/);
    assert.match(dry.stdout, /EmptyBank: memory-check FAIL: 1 errors, 0 warnings \(empty 1\) — 2026-12-14 \(bank only\) \| no post: no card/);
    assert.match(dry.stdout, /BrokenBank: memory-check FAIL: 1 errors, 0 warnings \(link 1\) — 2026-12-14 \(bank only\) \| no post: no card/);
    assert.match(dry.stdout, /MissingBank: memory-check FAIL: 1 errors, 0 warnings \(unreadable 1\) — 2026-12-14 \(bank only\) \| no post: no card/);
    assert.ok(!dry.stdout.includes('missing-doc.md'), 'privacy: bank link target stays out of stdout');
  } finally { cleanup(r); }
});

test('M6b: a card the board does not know is skipped for that agent only', async () => {
  const r = rig({ Ann: { files: CLEAN, card: 'STA-9' }, Bob: { files: CLEAN, card: 'STA-2' } });
  try {
    const b = board({ 'STA-2': 'todo' });
    const out = await go(r, ['--live'], b);
    assert.match(out.stdout, /Ann: .*skipped: card STA-9 not found/);
    assert.equal(b.posts().length, 1);
  } finally { cleanup(r); }
});

test('M7: --live with no key exits 2 and never prints the key; bad config exits 2', async () => {
  const r = rig({ Ann: { files: CLEAN, card: 'STA-1' } });
  try {
    const b = board({ 'STA-1': 'todo' });
    const out = await run(['--live'], { env: { ...r.env, STAPLE_BOARD_KEY: '' }, fetch: b.fetch, now: NOW });
    assert.equal(out.code, 2);
    assert.equal(b.calls.length, 0);
    const out2 = await run(['--live'], { env: { ...r.env, STAPLE_BOARD_KEY: KEY, STAPLE_AGENTS_LOCAL: join(r.root, 'nope.json') }, fetch: b.fetch, now: NOW });
    assert.equal(out2.code, 2);
    assert.ok(!(out.stdout + out.stderr + out2.stdout + out2.stderr).includes(KEY));
  } finally { cleanup(r); }
});

test('a done or cancelled home card gets no POST: "skipped: home card <status>"; other agents still post', async () => {
  const r = rig({ A: { files: CLEAN, card: 'STA-1' }, B: { files: CLEAN, card: 'STA-2' }, C: { files: CLEAN, card: 'STA-3' } });
  try {
    const b = board({ 'STA-1': 'done', 'STA-2': 'cancelled', 'STA-3': 'in_review' });
    const out = await go(r, ['--live'], b);
    assert.match(out.stdout, /skipped: home card done/);
    assert.match(out.stdout, /skipped: home card cancelled/);
    assert.deepEqual(b.posts().map((p) => p.path), ['/api/issues/id-STA-3/comments']);
    assert.equal(out.code, 0);
  } finally { cleanup(r); }
});

test('a failure left overnight is posted again and named for its agent, once a day, until it is fixed', async () => {
  const r = rig({ Ann: { files: FAULTY, card: 'STA-1' }, Bob: { files: CLEAN, card: 'STA-2' } });
  try {
    const b = board({ 'STA-1': 'todo', 'STA-2': 'todo' });
    const DAY = 86_400_000;
    const first = await go(r, ['--live'], b);
    assert.ok(!/STILL-FAILING/.test(first.stdout));
    const again = await go(r, ['--live'], b);
    assert.ok(!/STILL-FAILING/.test(again.stdout), 'same day: not yet');
    const next = await go(r, ['--live'], b, { now: NOW + DAY });
    assert.match(next.stdout, /^STILL-FAILING Ann since 2026-12-14$/m);
    assert.match(next.stdout, /Bob: unchanged/);
    assert.equal(next.code, EXIT_FINDINGS);
    const ann = () => b.posts().filter((p) => p.path.includes('STA-1'));
    assert.equal(ann().length, 2);
    assert.match(ann()[1].body.body, /FAIL.*\| Ann: still failing since 2026-12-14$/);
    assert.ok(!ann()[1].body.body.includes('@'), 'no mention: a mention can wake a seat');
    await go(r, ['--live', '--force'], b, { now: NOW + DAY });
    assert.equal(ann().length, 2, 'once a day');
    writeFileSync(join(r.dir('Ann'), 'MEMORY.md'), '- [A](a.md) [B](b.md)\n');
    const fixed = await go(r, ['--live'], b, { now: NOW + 2 * DAY });
    assert.ok(!/STILL-FAILING/.test(fixed.stdout));
    assert.equal(ann().length, 3);
    const after = await go(r, ['--live'], b, { now: NOW + 3 * DAY });
    assert.match(after.stdout, /Ann: unchanged/);
  } finally { cleanup(r); }
});

test('state written before this change still counts its posted FAIL as the start', async () => {
  const r = rig({ Ann: { files: FAULTY, card: 'STA-1' } });
  try {
    const b = board({ 'STA-1': 'todo' });
    await go(r, ['--live'], b);
    const file = join(r.root, 'memory-routine-state.json');
    const state = JSON.parse(readFileSync(file, 'utf8'));
    delete state.agents.Ann.failSince;
    writeFileSync(file, JSON.stringify(state));
    const next = await go(r, ['--live'], b, { now: NOW + 86_400_000 });
    assert.match(next.stdout, /STILL-FAILING Ann since 2026-12-14/);
  } finally { cleanup(r); }
});

test('a memory path with no MEMORY.md says so, not "unreadable"', async () => {
  const r = rig({ Ann: { asFile: true, card: 'STA-1' } });
  try {
    rmSync(r.dir('Ann'), { recursive: true, force: true });
    const out = await go(r, [], board({}));
    assert.match(out.stdout, /Ann: memory-check FAIL: 1 errors, 0 warnings \(no MEMORY.md here 1\)/);
  } finally { cleanup(r); }
});
