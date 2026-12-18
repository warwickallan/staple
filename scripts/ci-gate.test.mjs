// Tests for scripts/ci-gate.mjs (GH-6). Run: node --test scripts/ci-gate.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { neededChecks, changedFiles, gateVerdict } from './ci-gate.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'ci-gate.mjs');
const needs = (tests, pkg, testsResult, pkgResult, changes = 'success') => ({
  changes: { result: changes, outputs: { tests: String(tests), package: String(pkg) } },
  tests: { result: testsResult, outputs: {} },
  package: { result: pkgResult, outputs: {} },
});

test('docs-only changes need neither check', () => {
  assert.deepEqual(neededChecks(['README.md', 'docs/lessons.md', 'scripts/memory-check.mjs']), { tests: false, package: false });
});

test('an app change needs both checks', () => {
  assert.deepEqual(neededChecks(['docs/x.md', 'app/server/src/routes/issues.ts']), { tests: true, package: true });
});

test('a carbon-buzz change needs the tests, not the package (PR 161 skipped them and broke main)', () => {
  assert.deepEqual(neededChecks(['carbon-buzz/bridge.mjs', 'carbon-buzz/capped-queue.test.mjs']), { tests: true, package: false });
  assert.deepEqual(neededChecks(['carbon-buzz-notes/x.md', 'docs/carbon-buzz/x.md']), { tests: false, package: false });
});

test('buzz-thread-link.mjs needs the tests; its own test files and other scripts do not', () => {
  assert.deepEqual(neededChecks(['scripts/buzz-thread-link.mjs']), { tests: true, package: false });
  for (const f of ['scripts/buzz-thread-link.test.mjs', 'scripts/buzz-thread-link-hardening.test.mjs', 'scripts/trace.mjs', 'docs/scripts/buzz-thread-link.mjs']) {
    assert.deepEqual(neededChecks([f]), { tests: false, package: false }, f);
  }
});

test('each workflow file and the package scripts trigger only their own check', () => {
  assert.deepEqual(neededChecks(['.github/workflows/staple-tests.yml']), { tests: true, package: false });
  assert.deepEqual(neededChecks(['.github/workflows/staple-package.yml']), { tests: false, package: true });
  assert.deepEqual(neededChecks(['scripts/staple-package.test.mjs']), { tests: false, package: true });
  assert.deepEqual(neededChecks(['scripts/staple-packages/x.mjs']), { tests: false, package: false });
  // The tests job runs scripts/staple-tests.mjs and its own tests (GH-201).
  for (const f of ['scripts/staple-tests.mjs', 'scripts/staple-tests.test.mjs']) {
    assert.deepEqual(neededChecks([f]), { tests: true, package: false }, f);
  }
  assert.deepEqual(neededChecks(['scripts/staple-tests/x.mjs']), { tests: false, package: false });
});

test('a change to the gate itself runs both checks', () => {
  for (const f of ['.github/workflows/staple-gate.yml', 'scripts/ci-gate.mjs', 'scripts/ci-gate.test.mjs']) {
    assert.deepEqual(neededChecks([f]), { tests: true, package: true }, f);
  }
});

test('gate passes when nothing is needed and both checks were skipped (docs-only PR)', () => {
  assert.equal(gateVerdict(needs(false, false, 'skipped', 'skipped')).ok, true);
});

test('gate passes when both checks are needed and succeeded (app PR)', () => {
  assert.equal(gateVerdict(needs(true, true, 'success', 'success')).ok, true);
});

test('gate fails when a needed check fails, is cancelled or is skipped', () => {
  for (const r of ['failure', 'cancelled', 'skipped']) {
    assert.equal(gateVerdict(needs(true, true, 'success', r)).ok, false, `package ${r}`);
    assert.equal(gateVerdict(needs(true, false, r, 'skipped')).ok, false, `tests ${r}`);
  }
});

test('gate fails when an unneeded check ran and failed', () => {
  assert.equal(gateVerdict(needs(false, false, 'failure', 'skipped')).ok, false);
});

test('gate fails when changes failed, or when job results are missing', () => {
  assert.equal(gateVerdict(needs(false, false, 'skipped', 'skipped', 'failure')).ok, false);
  assert.equal(gateVerdict(null).ok, false);
  assert.equal(gateVerdict({ changes: { result: 'success', outputs: { tests: 'false', package: 'false' } } }).ok, false);
});

test('gate fails on a missing or malformed changes output, even with both checks skipped (Rook, PR 106)', () => {
  const bad = [undefined, null, '', 'TRUE', 'True', ' true', 'false\n', 'yes', '1', true, false, 0];
  for (const v of bad) {
    for (const name of ['tests', 'package']) {
      const n = needs(false, false, 'skipped', 'skipped');
      if (v === undefined) delete n.changes.outputs[name]; else n.changes.outputs[name] = v;
      const verdict = gateVerdict(n);
      assert.equal(verdict.ok, false, `${name}=${JSON.stringify(v)}`);
      assert.match(verdict.lines.join('\n'), new RegExp(`FAIL ${name}: changes output is`));
    }
  }
  const noOutputs = needs(false, false, 'skipped', 'skipped');
  delete noOutputs.changes.outputs;
  assert.equal(gateVerdict(noOutputs).ok, false, 'no outputs at all');
});

test('changes lists paths NUL-delimited with renames split, so the routing sees both sides', () => {
  let args;
  const files = changedFiles('main', (cmd, a) => { args = a; return 'app/old.ts\0docs/odd\nname.md\0'; });
  assert.ok(args.includes('--no-renames') && args.includes('-z'), args.join(' '));
  assert.deepEqual(files, ['app/old.ts', 'docs/odd\nname.md']);
});

test('changes refuses a base ref that is not a plain branch name', () => {
  assert.throws(() => changedFiles('main; rm -rf /', () => ''), /base branch/);
  assert.throws(() => changedFiles(undefined, () => ''), /base branch/);
});

// End to end: real git repos with a docs-only PR and an app PR, run through the CLI like the workflow does.
function repoWith(files, { base = [], moves = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ci-gate-'));
  const origin = join(dir, 'origin');
  const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...a], { cwd, encoding: 'utf8' });
  mkdirSync(origin);
  git(origin, 'init', '-q', '-b', 'main');
  writeFileSync(join(origin, 'README.md'), 'x\n');
  for (const f of base) {
    mkdirSync(dirname(join(origin, f)), { recursive: true });
    writeFileSync(join(origin, f), 'a file with enough lines\nthat git sees a move\nas a rename\nnot a rewrite\n');
  }
  git(origin, 'add', '.');
  git(origin, 'commit', '-q', '-m', 'base');
  const work = join(dir, 'work');
  git(dir, 'clone', '-q', origin, work);
  git(work, 'checkout', '-q', '-b', 'pr');
  for (const [from, to] of moves) {
    mkdirSync(dirname(join(work, to)), { recursive: true });
    git(work, 'mv', from, to);
  }
  for (const f of files) {
    mkdirSync(dirname(join(work, f)), { recursive: true });
    writeFileSync(join(work, f), 'changed\n');
  }
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'pr');
  return { dir, work };
}

function runChanges(files, opts) {
  const { dir, work } = repoWith(files, opts);
  const out = join(dir, 'github_output');
  writeFileSync(out, '');
  try {
    const r = spawnSync(process.execPath, [SCRIPT, 'changes', 'main'], { cwd: work, encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: out } });
    assert.equal(r.status, 0, r.stderr);
    return Object.fromEntries(readFileSync(out, 'utf8').trim().split('\n').map(l => l.split('=')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

function runGate(n) {
  return spawnSync(process.execPath, [SCRIPT, 'gate'], { encoding: 'utf8', env: { ...process.env, NEEDS: JSON.stringify(n) } });
}

test('end to end: a docs-only PR skips both checks and the gate passes', () => {
  const o = runChanges(['docs/new-page.md', 'README.md']);
  assert.deepEqual(o, { tests: 'false', package: 'false' });
  const r = runGate(needs(o.tests, o.package, 'skipped', 'skipped'));
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /gate: PASS/);
});

test('end to end: a bridge-only PR needs the tests; the gate fails if they were skipped or failed', () => {
  const o = runChanges(['carbon-buzz/bridge.mjs']);
  assert.deepEqual(o, { tests: 'true', package: 'false' });
  assert.equal(runGate(needs(o.tests, o.package, 'success', 'skipped')).status, 0);
  assert.equal(runGate(needs(o.tests, o.package, 'skipped', 'skipped')).status, 1);
  assert.equal(runGate(needs(o.tests, o.package, 'failure', 'skipped')).status, 1);
});

test('end to end: moving an app file out of app/ still runs both checks (rename, Rook, PR 106)', () => {
  const o = runChanges([], { base: ['app/server/src/moved.ts'], moves: [['app/server/src/moved.ts', 'docs/moved.ts']] });
  assert.deepEqual(o, { tests: 'true', package: 'true' });
  const r = runGate(needs(o.tests, o.package, 'skipped', 'skipped'));
  assert.equal(r.status, 1, r.stdout);
});

test('end to end: a docs file whose name contains a newline is not misread as an app path', {
  skip: process.platform === 'win32' ? 'Windows cannot create a file name containing a newline' : false,
}, () => {
  const o = runChanges(['docs/a\napp/x.ts']);
  assert.deepEqual(o, { tests: 'false', package: 'false' });
});

test('end to end: an app PR needs both checks; the gate passes only when both pass', () => {
  const o = runChanges(['app/server/src/index.ts']);
  assert.deepEqual(o, { tests: 'true', package: 'true' });
  assert.equal(runGate(needs(o.tests, o.package, 'success', 'success')).status, 0);
  const failed = runGate(needs(o.tests, o.package, 'failure', 'success'));
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /FAIL tests: needed, failure/);
  assert.equal(runGate(needs(o.tests, o.package, 'skipped', 'skipped')).status, 1);
});
