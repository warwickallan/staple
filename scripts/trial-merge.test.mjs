import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { trialMerge, newestRelease, decideResult, makeComment, validateTrial } from './trial-merge.mjs';
import { alreadyReported, currentVersion, prepare, post, prepareTrial, runTrialChecks } from './release-trial.mjs';

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}\n${r.stdout}`);
  return r.stdout;
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'trial-merge-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const upstream = join(root, 'upstream'), staple = join(root, 'staple');
  mkdirSync(upstream); mkdirSync(staple);
  for (const repo of [upstream, staple]) {
    git(repo, 'init', '-b', 'main');
    git(repo, 'config', 'user.name', 'Test');
    git(repo, 'config', 'user.email', 'test@localhost');
  }
  writeFileSync(join(upstream, 'file.txt'), 'base\n');
  git(upstream, 'add', '.'); git(upstream, 'commit', '-m', 'base');
  git(upstream, 'tag', 'v2026.1207.0');
  writeFileSync(join(staple, 'README.md'), 'staple\n');
  git(staple, 'add', '.'); git(staple, 'commit', '-m', 'base');
  git(staple, 'subtree', 'add', '--prefix=app', upstream, 'v2026.1207.0', '--squash');
  return { root, upstream, staple, output: join(root, 'result.json') };
}

test('clean subtree merge leaves the new tree on a throwaway branch', t => {
  const f = fixture(t);
  writeFileSync(join(f.upstream, 'file.txt'), 'new\n');
  git(f.upstream, 'add', '.'); git(f.upstream, 'commit', '-m', 'new'); git(f.upstream, 'tag', 'v2026.1208.0');
  assert.deepEqual(trialMerge({ cwd: f.staple, tag: 'v2026.1208.0', upstream: f.upstream, output: f.output }), { merge: 'clean', conflicts: [] });
  assert.equal(readFileSync(join(f.staple, 'app/file.txt'), 'utf8').replaceAll('\r\n', '\n'), 'new\n');
  assert.match(git(f.staple, 'branch', '--show-current'), /^trial-/);
  assert.equal(currentVersion(git(f.staple, 'log', '--format=%B%x00'), git(f.upstream, 'ls-remote', '--tags', f.upstream)), 'v2026.1208.0');
});

test('lists every conflicting path, including an add/add conflict', t => {
  const f = fixture(t);
  writeFileSync(join(f.staple, 'app/file.txt'), 'local\n');
  writeFileSync(join(f.staple, 'app/added.txt'), 'local\n');
  git(f.staple, 'add', '.'); git(f.staple, 'commit', '-m', 'local');
  writeFileSync(join(f.upstream, 'file.txt'), 'upstream\n');
  writeFileSync(join(f.upstream, 'added.txt'), 'upstream\n');
  git(f.upstream, 'add', '.'); git(f.upstream, 'commit', '-m', 'upstream'); git(f.upstream, 'tag', 'v2026.1208.0');
  const result = trialMerge({ cwd: f.staple, tag: 'v2026.1208.0', upstream: f.upstream, output: f.output });
  assert.equal(result.merge, 'conflicts');
  assert.deepEqual(result.conflicts, ['app/added.txt', 'app/file.txt']);
  assert.deepEqual(JSON.parse(readFileSync(f.output, 'utf8')), result);
});

test('lists modify/delete conflict', t => {
  const f = fixture(t);
  writeFileSync(join(f.staple, 'app/file.txt'), 'local\n');
  git(f.staple, 'add', '.'); git(f.staple, 'commit', '-m', 'local');
  unlinkSync(join(f.upstream, 'file.txt'));
  git(f.upstream, 'add', '-A'); git(f.upstream, 'commit', '-m', 'delete'); git(f.upstream, 'tag', 'v2026.1208.0');
  const result = trialMerge({ cwd: f.staple, tag: 'v2026.1208.0', upstream: f.upstream, output: f.output });
  assert.deepEqual(result, { merge: 'conflicts', conflicts: ['app/file.txt'] });
});

test('lists both sides of a rename/rename conflict', t => {
  const f = fixture(t);
  git(f.staple, 'mv', 'app/file.txt', 'app/local-name.txt');
  git(f.staple, 'commit', '-m', 'local rename');
  git(f.upstream, 'mv', 'file.txt', 'upstream-name.txt');
  git(f.upstream, 'commit', '-m', 'upstream rename');
  git(f.upstream, 'tag', 'v2026.1208.0');
  const result = trialMerge({ cwd: f.staple, tag: 'v2026.1208.0', upstream: f.upstream, output: f.output });
  assert.equal(result.merge, 'conflicts');
  assert.ok(result.conflicts.includes('app/local-name.txt'));
  assert.ok(result.conflicts.includes('app/upstream-name.txt'));
});

test('missing tag exits as error and cannot look safe', t => {
  const f = fixture(t);
  assert.throws(() => trialMerge({ cwd: f.staple, tag: 'v2026.1208.0', upstream: f.upstream, output: f.output }));
  assert.deepEqual(JSON.parse(readFileSync(f.output, 'utf8')), { merge: 'error', conflicts: [] });
  const cli = spawnSync(process.execPath, [fileURLToPath(new URL('./trial-merge.mjs', import.meta.url)), 'v2026.1208.0', f.upstream, f.output], { cwd: f.staple });
  assert.notEqual(cli.status, 0);
});

test('release selection, result rules, duplicate recognition and output abuse', () => {
  const releases = [{ tag_name: 'v2026.1209.0', draft: true, prerelease: false }, { tag_name: 'v2026.1208.0', draft: false, prerelease: false }, { tag_name: 'v2026.1210.0-rc1', draft: false, prerelease: true }];
  assert.equal(newestRelease(releases, 'v2026.1207.0'), 'v2026.1208.0');
  assert.equal(newestRelease(releases, 'v2026.1208.0'), null);
  assert.throws(() => newestRelease([], 'v2026.1207.0'));
  assert.equal(decideResult({ merge: 'clean', install: 'pass', typecheck: 'pass', tests: 'pass' }), 'safe');
  assert.equal(decideResult({ merge: 'clean', install: 'error', typecheck: 'unknown', tests: 'unknown' }), 'error');
  assert.equal(decideResult({ merge: 'clean', install: 'pass', typecheck: 'fail', tests: 'pass' }), 'breaks');
  assert.equal(decideResult({ merge: 'clean', install: 'pass', typecheck: 'fail', tests: 'error' }), 'error');
  const meta = { release: 'v2026.1208.0', stapleCommit: 'a'.repeat(40), runUrl: 'https://github.com/warwickallan/staple/actions/runs/123' };
  const body = makeComment({ ...meta, trial: { result: 'safe', conflicts: [], failedTests: [] } });
  assert.equal(alreadyReported([{ user: { login: 'github-actions[bot]' }, body }], meta.release, meta.stapleCommit), true);
  assert.equal(alreadyReported([{ user: { login: 'someone' }, body }], meta.release, meta.stapleCommit), false);
  for (const attack of ['a\n@owner', 'a`b', '../evil', 'a@owner', 'a'.repeat(241)]) {
    assert.throws(() => validateTrial({ result: 'breaks', conflicts: [], failedTests: [attack] }));
  }
  assert.throws(() => makeComment({ ...meta, trial: { result: 'safe', conflicts: ['app/file.txt'], failedTests: [] } }));
});

test('current version follows newest app subtree split and matching peeled tag', () => {
  const old = '1'.repeat(40), latest = '2'.repeat(40), tagObject = '3'.repeat(40);
  const history = `Update\ngit-subtree-dir: app\ngit-subtree-split: ${latest}\0Bring in Paperclip v2026.1207.0\0Older\ngit-subtree-dir: app\ngit-subtree-split: ${old}\0`;
  const refs = `${old}\trefs/tags/v2026.1207.0\n${tagObject}\trefs/tags/v2026.1208.0\n${latest}\trefs/tags/v2026.1208.0^{}\n`;
  assert.equal(currentVersion(history, refs), 'v2026.1208.0');
  assert.throws(() => currentVersion(history, `${old}\trefs/tags/v2026.1207.0\n`));
  assert.throws(() => currentVersion('Bring in Paperclip v2026.1207.0\0', refs));
});

test('prepare reads upstream releases and errors on empty or unusable lists', async () => {
  const split = '2'.repeat(40), commit = 'a'.repeat(40), calls = [];
  const runCommand = (_program, args) => ({ kind: 'pass', output: args[0] === 'log'
    ? `Merge\ngit-subtree-dir: app\ngit-subtree-split: ${split}\0`
    : `${split}\trefs/tags/v2026.1207.0\n` });
  const env = { GITHUB_SHA: commit };
  const getPages = async (path, base) => { calls.push([path, base]); return path === '/releases' ? [{ tag_name: 'v2026.1208.0', draft: false, prerelease: false }] : []; };
  const outputs = [];
  await prepare({ getPages, runCommand, env, writeOutput: s => outputs.push(s) });
  assert.deepEqual(calls, [['/releases', 'https://api.github.com/repos/paperclipai/paperclip'], ['/issues/32/comments', 'https://api.github.com/repos/warwickallan/staple']]);
  assert.deepEqual(outputs, ['tag=v2026.1208.0\nsecurity=false\n']);
  for (const releases of [[], [{ tag_name: 'bad' }], [{ tag_name: 'v2026.1208.0', draft: true, prerelease: false }], [{ tag_name: 'v2026.1208.0' }]]) {
    await assert.rejects(prepare({ getPages: async () => releases, runCommand, env, writeOutput: () => {} }));
  }
});

test('an earlier error is retried but a conclusive result is not posted twice', () => {
  const meta = { release: 'v2026.1208.0', stapleCommit: 'a'.repeat(40), runUrl: 'https://github.com/warwickallan/staple/actions/runs/123' };
  const error = makeComment({ ...meta, trial: { result: 'error', conflicts: [], failedTests: [] } });
  const safe = makeComment({ ...meta, trial: { result: 'safe', conflicts: [], failedTests: [] } });
  const comment = body => ({ user: { login: 'github-actions[bot]' }, body });
  assert.equal(alreadyReported([comment(error)], meta.release, meta.stapleCommit), false);
  assert.equal(alreadyReported([comment(error)], meta.release, meta.stapleCommit, 'post'), true);
  assert.equal(alreadyReported([comment(safe)], meta.release, meta.stapleCommit), true);
});

test('prepare flags only the selected release and emits a boolean for matching notes', async () => {
  const split = '2'.repeat(40);
  const runCommand = (_program, args) => ({ kind: 'pass', output: args[0] === 'log'
    ? `Merge\ngit-subtree-dir: app\ngit-subtree-split: ${split}\0`
    : `${split}\trefs/tags/v2026.1207.0\n` });
  const env = { GITHUB_SHA: 'a'.repeat(40) };
  const releases = [
    { tag_name: 'v2026.1208.0', draft: false, prerelease: false, body: 'CVE-2026-1234' },
    { tag_name: 'v2026.1209.0', draft: false, prerelease: false, body: null },
    { tag_name: 'v2026.1210.0', draft: true, prerelease: false, body: 'Security advisory' },
  ];
  const run = async (requested, listed = releases) => {
    const outputs = [];
    await prepare({
      getPages: async path => path === '/releases' ? listed : [],
      runCommand, env: { ...env, REQUESTED_TAG: requested }, writeOutput: output => outputs.push(output),
    });
    return outputs;
  };
  assert.deepEqual(await run(), ['tag=v2026.1209.0\nsecurity=false\n']);
  assert.deepEqual(await run('v2026.1208.0'), ['tag=v2026.1208.0\nsecurity=true\n']);
  for (const body of ['Security updates', 'an ADVISORY', 'CVE-2026-1234\nother=value', 'advisories']) {
    assert.deepEqual(await run(undefined, [{ ...releases[1], body }]), ['tag=v2026.1209.0\nsecurity=true\n']);
  }
  assert.deepEqual(await run(undefined, [{ ...releases[1], body: 'Insecurity and CVExample' }]), ['tag=v2026.1209.0\nsecurity=false\n']);
  assert.deepEqual(await run(undefined, [{ ...releases[1], tag_name: 'v2026.1207.0' }]), []);
});

const postEnv = {
  TRIAL_TAG: 'v2026.1208.0', GITHUB_SHA: 'a'.repeat(40), GITHUB_RUN_ID: '123', TRIAL_JOB_RESULT: 'success',
  TRIAL_MERGE_OUTCOME: 'success', TRIAL_CONFLICTS: '[]', TRIAL_INSTALL_OUTCOME: 'success',
  TRIAL_TYPECHECK_OUTCOME: 'success', TRIAL_TESTS_OUTCOME: 'success',
};
const testPath = 'server/src/__tests__/one.test.ts';

test('post writes the official result from step outcomes', async () => {
  const cases = [
    [{}, { result: 'safe', conflicts: [], failedTests: [] }],
    [{ TRIAL_CONFLICTS: '["app/clash.txt"]', TRIAL_INSTALL_OUTCOME: 'skipped' }, { result: 'needs-work', conflicts: ['app/clash.txt'], failedTests: [] }],
    [{ TRIAL_TYPECHECK_OUTCOME: 'failure' }, { result: 'breaks', conflicts: [], failedTests: ['server-typecheck'] }],
    [{ TRIAL_TESTS_OUTCOME: 'failure', TRIAL_FAILED_TESTS: JSON.stringify([testPath]) }, { result: 'breaks', conflicts: [], failedTests: [testPath] }],
    [{ TRIAL_INSTALL_OUTCOME: 'failure' }, { result: 'error', conflicts: [], failedTests: [] }],
    [{ TRIAL_TESTS_OUTCOME: 'failure', TRIAL_FAILED_TESTS: 'invalid' }, { result: 'breaks', conflicts: [], failedTests: [] }],
    [{ TRIAL_TESTS_OUTCOME: 'cancelled' }, { result: 'error', conflicts: [], failedTests: [] }],
    [{ TRIAL_TESTS_OUTCOME: '', TRIAL_RESULT: '{"result":"safe"}' }, { result: 'error', conflicts: [], failedTests: [] }],
    [{ TRIAL_CONFLICTS: 'invalid' }, { result: 'error', conflicts: [], failedTests: [] }],
    [{ TRIAL_JOB_RESULT: 'failure' }, { result: 'error', conflicts: [], failedTests: [] }],
  ];
  for (const [changes, expected] of cases) {
    const written = [], posted = [];
    await post({
      env: { ...postEnv, ...changes }, writeResult: data => written.push(JSON.parse(data)), getPages: async () => [],
      send: async (_path, options) => posted.push(JSON.parse(options.body).body),
    });
    assert.deepEqual(written, [expected], JSON.stringify(changes));
    assert.match(posted[0], new RegExp('"result": "' + expected.result + '"'));
  }
});

test('repeat errors are deduplicated and a later conclusive SECURITY result is posted once', async () => {
  const posted = [];
  const run = changes => post({
    env: { ...postEnv, TRIAL_SECURITY: 'true', ...changes }, writeResult: () => {},
    getPages: async () => [...posted],
    send: async (_path, options) => posted.push({ user: { login: 'github-actions[bot]' }, body: JSON.parse(options.body).body }),
  });
  await run({ TRIAL_MERGE_OUTCOME: '' });
  await run({ TRIAL_MERGE_OUTCOME: '' });
  assert.equal(posted.length, 1);
  assert.match(posted[0].body, /^SECURITY - Trial could not establish a result\./);
  await run({});
  await run({});
  assert.equal(posted.length, 2);
  assert.match(posted[1].body, /^SECURITY - Trial passed\./);
  assert.ok(alreadyReported(posted, postEnv.TRIAL_TAG, postEnv.GITHUB_SHA));
});

test('merge captures required tests first and bounds the conflict report', () => {
  const steps = [];
  const merged = { merge: 'conflicts', conflicts: ['app/logo@2x.png', 'app/../x`y', ...Array(200).fill('app/a.ts')] };
  const trial = prepareTrial('v2026.1208.0', 'upstream', {
    readTests: () => { steps.push('read'); return testPath + '\n'; },
    mergeTrial: () => { steps.push('merge'); return merged; },
  });
  assert.deepEqual(steps, ['read', 'merge']);
  assert.deepEqual(trial.tests, [testPath]);
  assert.equal(trial.conflicts.length, 100);
  assert.doesNotThrow(() => validateTrial({ result: 'needs-work', conflicts: trial.conflicts, failedTests: [] }));
  assert.throws(() => prepareTrial('v2026.1208.0', 'upstream', { readTests: () => '# none\n' }), /No Staple tests/);
});

test('Staple checks run every captured test until a command error', () => {
  const seen = [];
  const exec = (_program, args) => {
    seen.push(args);
    return { kind: seen.length === 1 ? 'fail' : 'error' };
  };
  const tests = [testPath, 'server/src/__tests__/two.test.ts', 'server/src/__tests__/three.test.ts'];
  assert.deepEqual(runTrialChecks(tests, exec), { kind: 'error', failedTests: [testPath] });
  assert.deepEqual(seen, tests.slice(0, 2).map(file => ['exec', 'vitest', 'run', file]));
});
