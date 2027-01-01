// Tests for scripts/staple-tests.mjs (GH-201). Run: node --test scripts/staple-tests.test.mjs
// The run command is tried end to end against a throwaway git repo with a stand-in vitest, so no app install is needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  exceptionFor, importersOf, leftOutVerdict, oursTests, oursVerdict, parseExceptions, parseList, runVerdict, selectFiles, summariseFile,
} from './staple-tests.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'staple-tests.mjs');
const REPO = join(dirname(SCRIPT), '..');

test('the list ignores blank lines and comments', () => {
  assert.deepEqual(parseList('# head\n\na.test.ts\r\n  b.test.ts  \n# c.test.ts\n'), ['a.test.ts', 'b.test.ts']);
});

test('every exception needs a reason; folders end in /', () => {
  const { entries, errors } = parseExceptions('# comment\npkg/runner/  # needs Rust\nx.test.ts # flaky upstream\nno-reason.test.ts\n  # only a reason\n');
  assert.deepEqual(entries, [{ path: 'pkg/runner/', reason: 'needs Rust' }, { path: 'x.test.ts', reason: 'flaky upstream' }]);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /line 4 .*no-reason\.test\.ts/);
  assert.equal(exceptionFor('pkg/runner/src/a.test.ts', entries).reason, 'needs Rust');
  assert.equal(exceptionFor('pkg/runner-two/a.test.ts', entries), undefined);
  assert.equal(exceptionFor('x.test.ts', entries).reason, 'flaky upstream');
  assert.equal(exceptionFor('y/x.test.ts', entries), undefined);
});

test('each file lands in exactly one job, and a job can have none', () => {
  const { files, mine } = selectFiles(['c.test.ts', 'a.test.ts'], ['a.test.ts', 'b.test.ts', ''], 1, 2);
  assert.deepEqual(files, ['a.test.ts', 'b.test.ts', 'c.test.ts']);
  assert.deepEqual(mine, ['a.test.ts', 'c.test.ts']);
  const all = [1, 2, 3, 4].flatMap(p => selectFiles(['x.test.ts'], [], p, 4).mine);
  assert.deepEqual(all, ['x.test.ts']);
  assert.deepEqual(selectFiles(['x.test.ts'], [], 4, 4).mine, []);
  assert.throws(() => selectFiles([], [], 5, 4), /bad part/);
});

test('a test is ours when it differs from the release or is new; only tests count', () => {
  const upstream = new Map([['a.test.ts', '1'], ['b.test.ts', '2'], ['lib.ts', '3']]);
  const head = new Map([['a.test.ts', '1'], ['b.test.ts', '9'], ['new.test.tsx', '4'], ['lib.ts', '8'], ['x.spec.ts', '5']]);
  assert.deepEqual(oursTests(head, upstream), ['b.test.ts', 'new.test.tsx']);
  const v = oursVerdict(['b.test.ts', 'new.test.tsx'], ['b.test.ts', 'a.test.ts']);
  assert.equal(v.ok, false);
  assert.deepEqual(v.missing, ['new.test.tsx']);
  assert.ok(v.lines.includes('NOT ON staple-tests.txt: new.test.tsx'));
  assert.equal(oursVerdict(['b.test.ts'], ['b.test.ts']).ok, true);
});

test('every test file is on the list, excused with a reason, or named', () => {
  const entries = [{ path: 'up/', reason: 'theirs' }];
  const v = leftOutVerdict(['a.test.ts', 'new/b.test.mjs', 'up/c.test.ts', 'up/edited.test.ts'], ['up/edited.test.ts'], ['a.test.ts'], entries);
  assert.equal(v.ok, false);
  assert.deepEqual(v.unexplained, ['new/b.test.mjs']);
  assert.equal(v.lines[0], "4 test files in app/: 1 run on every PR, 3 don't");
  // The one Staple edited is not counted as excused: oursVerdict fails it.
  assert.ok(v.lines.includes('  left out: 1 in up/ (theirs)'));
  assert.ok(v.lines.includes('LEFT OUT WITH NO REASON: new/b.test.mjs'));
  assert.equal(leftOutVerdict(['a.test.ts', 'up/c.test.ts'], [], ['a.test.ts'], entries).ok, true);
});

test('the left-out tests that import an edited file are found, whatever the import looks like', () => {
  const text = {
    's/t/a.test.ts': 'import { x } from "../svc.js";', 's/t/b.test.ts': "vi.mock('../svc.js', () => ({}))",
    's/t/c.test.ts': 'const m = await import("../routes/index.js");', 's/t/d.test.ts': 'import { y } from "../svc-two.js"; import z from "svc";',
    's/t/e.test.ts': "export * from '../routes'",
  };
  const found = edited => importersOf(edited, Object.keys(text), p => text[p]);
  assert.deepEqual(found(['s/svc.ts']), ['s/t/a.test.ts', 's/t/b.test.ts']);
  assert.deepEqual(found(['s/routes/index.ts']), ['s/t/c.test.ts', 's/t/e.test.ts']);
  assert.deepEqual(found(['s/t/a.test.ts', 'README.md']), []);
});

test('a file whose tests are all skipped is noticed, through nested suites', () => {
  const t = (mode, state) => ({ type: 'test', mode, result: state ? { state } : undefined });
  const file = (...tasks) => ({ filepath: join('/app', 'f.test.ts'), tasks });
  assert.deepEqual(summariseFile(file({ type: 'suite', tasks: [t('skip'), t('todo')] }, t('run', 'skip')), '/app'),
    { file: 'f.test.ts', tests: 3, allSkipped: true });
  assert.equal(summariseFile(file(t('skip'), { type: 'suite', tasks: [t('run', 'pass')] }), '/app').allSkipped, false);
  assert.equal(summariseFile(file(), '/app').allSkipped, false);
});

test('a given file that did not run fails and is named, unless excused', () => {
  const ran = [{ file: 'a.test.ts', tests: 2, allSkipped: false }, { file: 'b.test.ts', tests: 1, allSkipped: true }];
  const exceptions = [{ path: 'runner/', reason: 'needs Rust' }];
  const v = runVerdict({ part: 1, parts: 4, total: 9, given: ['a.test.ts', 'b.test.ts', 'out.test.ts', 'runner/r.test.ts'], ran, exceptions });
  assert.equal(v.ok, false);
  assert.deepEqual(v.missing, ['out.test.ts']);
  assert.equal(v.lines[0], 'Job 1 of 4: given 4 of 9 test files, ran 2, not run 2 (1 on staple-tests-not-run.txt, 1 not)');
  assert.ok(v.lines.includes('DID NOT RUN: out.test.ts'));
  assert.ok(v.lines.includes('not run, allowed: runner/r.test.ts (needs Rust)'));
  assert.ok(v.lines.includes('ran, but every test skipped: b.test.ts'));
  const ok = runVerdict({ part: 2, parts: 4, total: 9, given: ['a.test.ts', 'runner/r.test.ts'], ran, exceptions });
  assert.equal(ok.ok, true);
  assert.match(ok.lines[0], /given 2 of 9 test files, ran 1, not run 1 \(1 on .*, 0 not\); vitest also ran 1 other/);
  assert.equal(runVerdict({ part: 3, parts: 4, total: 1, given: [], ran: [] }).ok, true);
});

// A throwaway repo shaped like Staple: app/ came in as a squashed subtree, then Staple edited it on a branch.
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'staple-tests-'));
  const g = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' });
  const put = (p, s) => { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), s); };
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@example.invalid'); g('config', 'user.name', 't'); g('config', 'core.autocrlf', 'false');
  // The squash commit holds the release at its root, as git subtree --squash makes it.
  put('in/up.test.ts', 'upstream'); put('in/edited.test.ts', 'upstream');
  g('add', '.'); g('commit', '-qm', "Squashed 'app/' content\n\ngit-subtree-dir: app\ngit-subtree-split: " + '1'.repeat(40));
  const squash = g('rev-parse', 'HEAD').trim();
  g('rm', '-rq', 'in');
  put('app/in/up.test.ts', 'upstream'); put('app/in/edited.test.ts', 'upstream');
  g('add', '.'); g('commit', '-qm', `Merge commit '${squash}' as 'app'`);
  // A stand-in vitest: files under in/ belong to a project and run; anything else is ignored, like the real one.
  put('app/node_modules/vitest/package.json', JSON.stringify({ name: 'vitest', type: 'module', exports: { './node': { import: './node.mjs' } } }));
  put('app/node_modules/vitest/node.mjs', `import { resolve } from 'node:path';
export async function startVitest(mode, filters, options) {
  if (mode !== 'test' || options.run !== true || options.passWithNoTests !== true) throw new Error('unexpected options');
  const files = filters.filter(f => f.startsWith('in/')).map(f => ({ filepath: resolve(f),
    tasks: [{ type: 'test', mode: f.includes('skip') ? 'skip' : 'run', result: { state: f.includes('skip') ? 'skip' : 'pass' } }] }));
  console.log('vitest ran ' + files.length);
  return { state: { getFiles: () => files } };
}
`);
  put('app/.gitignore', 'node_modules/\n');
  put('app/staple-tests.txt', '# always\nin/listed.test.ts\n');
  put('app/in/listed.test.ts', 'ours');
  put('app/staple-tests-not-run.txt', 'runner/  # needs Rust\n');
  put('app/staple-tests-left-out.txt', 'in/  # upstream\n');
  g('add', '.'); g('commit', '-qm', 'staple');
  g('update-ref', 'refs/remotes/origin/main', 'HEAD');
  g('checkout', '-qb', 'feature');
  return { root, g, put, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

// GITHUB_BASE_REF names the real PR's base, which the throwaway repo doesn't have.
const cli = (root, ...a) => spawnSync(process.execPath, [SCRIPT, ...a, '--app', join(root, 'app')],
  { encoding: 'utf8', env: { ...process.env, GITHUB_BASE_REF: '' } });
const runAll = (root, parts = 1) => [...Array(parts)].map((_, i) => cli(root, 'run', '--base', 'main', '--part', String(i + 1), '--parts', String(parts)));

test('run: an ordinary change passes and prints given and ran', t => {
  const f = fixture(); t.after(f.cleanup);
  f.put('app/in/new.test.ts', 'x'); f.g('add', '.'); f.g('commit', '-qm', 'new test');
  const [r] = runAll(f.root);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Job 1 of 1: given 2 of 2 test files, ran 2, not run 0/);
  assert.match(r.stdout, /PASS/);
});

test('run: a changed test outside every project fails and names the file', t => {
  const f = fixture(); t.after(f.cleanup);
  f.put('app/elsewhere/lost.test.ts', 'x'); f.put('app/runner/r.test.ts', 'x'); f.put('app/in/skip.test.ts', 'x');
  f.g('add', '.'); f.g('commit', '-qm', 'lost test');
  const [r] = runAll(f.root);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /DID NOT RUN: elsewhere\/lost\.test\.ts/);
  assert.match(r.stdout, /not run, allowed: runner\/r\.test\.ts \(needs Rust\)/);
  assert.match(r.stdout, /ran, but every test skipped: in\/skip\.test\.ts/);
  assert.match(r.stdout, /FAIL/);
});

test('run: a listed file that does not exist fails and is named', t => {
  const f = fixture(); t.after(f.cleanup);
  f.put('app/staple-tests.txt', 'in/listed.test.ts\nin/gone.test.ts\nnowhere/gone.test.ts\n'); f.g('commit', '-qam', 'list');
  const [r] = runAll(f.root);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /DID NOT RUN: nowhere\/gone\.test\.ts/);
});

test('run: with fewer files than jobs, the empty jobs pass without starting vitest', t => {
  const f = fixture(); t.after(f.cleanup);
  const results = runAll(f.root, 4);
  for (const r of results) assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(results.filter(r => /vitest ran/.test(r.stdout)).length, 1);
  assert.match(results[3].stdout, /Job 4 of 4: 0 of 1 test files/);
});

test('run: only excused files in a job still passes', t => {
  const f = fixture(); t.after(f.cleanup);
  f.put('app/staple-tests.txt', 'runner/r.test.ts\n'); f.put('app/runner/r.test.ts', 'x'); f.g('add', '.'); f.g('commit', '-qm', 'runner');
  const [r] = runAll(f.root);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /not run, allowed: runner\/r\.test\.ts/);
});

test('run: an exception without a reason stops the job', t => {
  const f = fixture(); t.after(f.cleanup);
  f.put('app/staple-tests-not-run.txt', 'runner/\n'); f.g('commit', '-qam', 'no reason');
  const [r] = runAll(f.root);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /needs a path and a reason/);
});

test('ours: an edited or new test missing from the list fails, naming it; listing it passes', t => {
  const f = fixture(); t.after(f.cleanup);
  f.put('app/in/edited.test.ts', 'staple edit'); f.put('app/in/brand-new.test.tsx', 'x'); f.g('add', '.'); f.g('commit', '-qm', 'edit');
  const bad = cli(f.root, 'ours');
  assert.equal(bad.status, 1, bad.stdout + bad.stderr);
  assert.match(bad.stdout, /NOT ON staple-tests\.txt: in\/brand-new\.test\.tsx/);
  assert.match(bad.stdout, /NOT ON staple-tests\.txt: in\/edited\.test\.ts/);
  assert.doesNotMatch(bad.stdout, /in\/up\.test\.ts/);
  f.put('app/staple-tests.txt', 'in/listed.test.ts\nin/edited.test.ts\nin/brand-new.test.tsx\n'); f.g('commit', '-qam', 'list');
  const good = cli(f.root, 'ours');
  assert.equal(good.status, 0, good.stdout + good.stderr);
  assert.match(good.stdout, /3 tests Staple wrote or edited; 3 on staple-tests\.txt, 0 not/);
});

test('ours: a left-out test needs a reason, and the counts are printed', t => {
  const f = fixture(); t.after(f.cleanup);
  f.put('app/staple-tests-left-out.txt', 'in/up.test.ts  # upstream\n'); f.g('commit', '-qam', 'one reason');
  const bad = cli(f.root, 'ours', '--base', 'main');
  assert.equal(bad.status, 1, bad.stdout + bad.stderr);
  assert.match(bad.stdout, /LEFT OUT WITH NO REASON: in\/edited\.test\.ts/);
  f.put('app/staple-tests-left-out.txt', 'in/  # upstream\n'); f.g('commit', '-qam', 'reason');
  const good = cli(f.root, 'ours', '--base', 'main');
  assert.equal(good.status, 0, good.stdout + good.stderr);
  assert.match(good.stdout, /3 test files in app\/: 1 run on every PR, 2 don't/);
  assert.match(good.stdout, /0 left-out test files import a file this change edits/);
  f.put('app/staple-tests-left-out.txt', 'in/\n'); f.g('commit', '-qam', 'no reason');
  assert.match(cli(f.root, 'ours').stderr, /staple-tests-left-out\.txt line 1 needs a path and a reason/);
});

test('ours: this checkout lists every test Staple wrote or edited', () => {
  const r = spawnSync(process.execPath, [SCRIPT, 'ours'], { cwd: REPO, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('this checkout has a reason for every exception', () => {
  for (const [name, most] of [['staple-tests-not-run.txt', 10], ['staple-tests-left-out.txt', 11]]) { // 11 goes back to 10 with GH-636
    const { entries, errors } = parseExceptions(readFileSync(join(REPO, 'app', name), 'utf8'), name);
    assert.deepEqual(errors, []);
    assert.ok(entries.length <= most, `keep ${name} short`);
  }
});
