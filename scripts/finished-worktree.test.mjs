// GH-560: finished work folders go only when every safety check holds. Throwaway repos only.
// Run: node --test scripts/finished-worktree.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatLeftovers, leaveReason, leftoverMergedWorktrees, listWorktrees, tidyMergedWorktree } from './finished-worktree.mjs';

const git = (cwd, args) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const linkDir = (target, path) => symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir');

function repo() {
  const root = mkdtempSync(join(tmpdir(), 'gh-560-'));
  git(root, ['init', '-b', 'main']);
  git(root, ['config', 'user.email', 'test@example.com']);
  git(root, ['config', 'user.name', 'Test']);
  writeFileSync(join(root, 'README.md'), 'main\n');
  writeFileSync(join(root, '.gitignore'), 'node_modules/\nignored.txt\n');
  git(root, ['add', 'README.md', '.gitignore']);
  git(root, ['commit', '-m', 'start']);
  return root;
}

function addWorktree(root, branch) {
  git(root, ['branch', branch]);
  const folder = join(root, 'wt-' + branch);
  git(root, ['worktree', 'add', folder, branch]);
  return folder;
}

function headOf(folder) {
  return git(folder, ['rev-parse', 'HEAD']).trim();
}

function tidy(root, folder, extra = {}) {
  const lines = [];
  const branch = git(folder, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  const result = tidyMergedWorktree({
    repoRoot: root,
    branch,
    headSha: extra.headSha ?? headOf(folder),
    cwd: extra.cwd ?? root,
    log: line => lines.push(line),
  });
  return { ...result, lines, branch };
}

test('GH-560: a finished worktree is removed with plain git worktree remove, and the branch stays', () => {
  const root = repo();
  try {
    const folder = addWorktree(root, 'gh-560-done');
    mkdirSync(join(folder, 'app', 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(folder, 'app', 'node_modules', 'pkg', 'index.js'), 'ok\n');
    linkDir(join(folder, 'app', 'node_modules', 'pkg'), join(folder, 'app', 'node_modules', 'alias'));
    const r = tidy(root, folder);
    assert.equal(r.removed, true, r.line);
    assert.equal(existsSync(folder), false);
    assert.equal(git(root, ['branch', '--list', 'gh-560-done']).trim(), 'gh-560-done');
    assert.doesNotMatch(readFileSync(new URL('./finished-worktree.mjs', import.meta.url), 'utf8'), /worktree',\s*'remove'[^]]*force/);
    assert.match(readFileSync(new URL('./finished-worktree.mjs', import.meta.url), 'utf8'), /\['worktree', 'remove', tree\.path\]/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('GH-560: each reason leaves the folder, including a junction that points outside', () => {
  const cases = [];

  {
    const root = repo();
    const folder = addWorktree(root, 'wrong-head');
    writeFileSync(join(folder, 'later.txt'), 'later\n');
    git(folder, ['add', 'later.txt']);
    git(folder, ['commit', '-m', 'later']);
    const mergedHead = git(root, ['rev-parse', 'main']).trim();
    cases.push({ name: 'commit is not the merged PR head', root, folder, headSha: mergedHead, re: /commit is not the merged PR head/ });
  }
  {
    const root = repo();
    const folder = addWorktree(root, 'dirty');
    writeFileSync(join(folder, 'README.md'), 'changed\n');
    cases.push({ name: 'changed', root, folder, re: /changed or untracked/ });
  }
  {
    const root = repo();
    const folder = addWorktree(root, 'untracked');
    writeFileSync(join(folder, 'scratch.txt'), 'scratch\n');
    cases.push({ name: 'untracked', root, folder, re: /changed or untracked/ });
  }
  {
    const root = repo();
    const folder = addWorktree(root, 'ignored');
    writeFileSync(join(folder, 'ignored.txt'), 'secret notes\n');
    cases.push({ name: 'ignored other than node_modules', root, folder, re: /ignored files other than node_modules/ });
  }
  {
    const root = repo();
    const folder = addWorktree(root, 'outside-link');
    const outside = mkdtempSync(join(tmpdir(), 'gh-560-out-'));
    writeFileSync(join(outside, 'treasure.txt'), 'do not delete\n');
    mkdirSync(join(folder, 'node_modules'));
    linkDir(outside, join(folder, 'node_modules', 'out-link'));
    cases.push({ name: 'junction pointing outside', root, folder, outside, re: /points outside/ });
  }
  {
    const root = repo();
    const folder = addWorktree(root, 'from-here');
    cases.push({ name: 'command runs from it', root, folder, cwd: folder, re: /running from it/ });
  }
  {
    const root = repo();
    cases.push({ name: 'main checkout', root, folder: root, branch: 'main', headSha: headOf(root), re: /main checkout/ });
  }

  try {
    for (const c of cases) {
      const before = existsSync(c.folder);
      const r = c.branch
        ? tidyMergedWorktree({ repoRoot: c.root, branch: c.branch, headSha: c.headSha, cwd: c.cwd ?? c.root, log: () => {} })
        : tidy(c.root, c.folder, { headSha: c.headSha, cwd: c.cwd });
      assert.equal(r.removed, false, c.name);
      assert.match(r.line, c.re, `${c.name}: ${r.line}`);
      assert.equal(existsSync(c.folder), before, `${c.name}: folder stayed`);
      if (c.outside) {
        assert.equal(readFileSync(join(c.outside, 'treasure.txt'), 'utf8'), 'do not delete\n');
        rmSync(c.outside, { recursive: true, force: true });
      }
    }
  } finally {
    for (const c of cases) rmSync(c.root, { recursive: true, force: true });
  }
});

test('GH-560: a failed remove never throws, and leftovers are listed with the reason', () => {
  const root = repo();
  try {
    const folder = addWorktree(root, 'left-behind');
    writeFileSync(join(folder, 'scratch.txt'), 'scratch\n');
    const boom = tidyMergedWorktree({
      repoRoot: root,
      branch: 'left-behind',
      headSha: headOf(folder),
      cwd: root,
      run: (cwd, args) => {
        if (args[0] === 'worktree' && args[1] === 'remove') throw Object.assign(new Error('should not run'), { stderr: 'should not run' });
        return git(cwd, args);
      },
      log: () => {},
    });
    assert.equal(boom.removed, false);
    assert.equal(existsSync(folder), true);

    const rows = leftoverMergedWorktrees({
      repoRoot: root,
      cwd: root,
      mergedPrs: [{ number: 12, merged_at: '2026-12-30T01:00:00Z', head: { ref: 'left-behind', sha: headOf(folder) } }],
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].pr, 12);
    assert.match(rows[0].reason, /changed or untracked/);
    assert.match(formatLeftovers(rows), /PR 12/);
    assert.equal(listWorktrees(root).some(t => t.branch === 'left-behind'), true);
    assert.equal(leaveReason({ folder, headSha: headOf(folder), cwd: root, mainPath: root }), 'something in it is changed or untracked');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('GH-560: what cannot be read leaves the folder', () => {
  const root = repo();
  try {
    const folder = addWorktree(root, 'unreadable');
    const read = {
      readdirSync: () => { throw new Error('cannot read'); },
      lstatSync,
      readlinkSync,
      realpathSync,
    };
    const why = leaveReason({ folder, headSha: headOf(folder), cwd: root, mainPath: root, read });
    assert.match(why, /part of it could not be read/);
    const r = tidyMergedWorktree({
      repoRoot: root,
      branch: 'unreadable',
      headSha: headOf(folder),
      cwd: root,
      read,
      log: () => {},
    });
    assert.equal(r.removed, false, r.line);
    assert.match(r.line, /part of it could not be read/);
    assert.equal(existsSync(folder), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('GH-560: status never walks a leftover folder for links', () => {
  const root = repo();
  try {
    const folder = addWorktree(root, 'status-skip');
    let walked = 0;
    const read = {
      readdirSync: () => { walked += 1; throw new Error('status must not walk'); },
      lstatSync,
      readlinkSync,
      realpathSync,
    };
    const rows = leftoverMergedWorktrees({
      repoRoot: root,
      cwd: root,
      read,
      mergedPrs: [{ number: 13, merged_at: '2026-12-30T02:00:00Z', head: { ref: 'status-skip', sha: headOf(folder) } }],
    });
    assert.equal(walked, 0);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].reason, 'finished and still here');
    assert.equal(existsSync(folder), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
