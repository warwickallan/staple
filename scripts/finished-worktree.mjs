// GH-560: after a Staple PR merges, remove its finished work folder. Never force the remove.
// A folder stays unless every check in the issue is true. Links that stay inside the folder are fine.
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });

const slash = p => String(p ?? '').replace(/\\/g, '/');
const samePath = (a, b) => {
  const norm = p => {
    let out = resolve(p);
    try { out = realpathSync(out); } catch { /* missing: compare the resolved path */ }
    out = slash(out).replace(/\/+$/, '');
    return process.platform === 'win32' ? out.toLowerCase() : out;
  };
  return Boolean(a && b) && norm(a) === norm(b);
};
const isInside = (inner, outer) => {
  const rel = relative(resolve(outer), resolve(inner));
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
};

export function parseWorktrees(text) {
  const out = [];
  let cur = null;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      if (cur) out.push(cur);
      cur = { path: line.slice(9), head: null, branch: null, detached: false, bare: false };
    } else if (!cur) continue;
    else if (line.startsWith('HEAD ')) cur.head = line.slice(5);
    else if (line.startsWith('branch ')) cur.branch = line.slice(7).replace(/^refs\/heads\//, '');
    else if (line === 'detached') cur.detached = true;
    else if (line === 'bare') cur.bare = true;
  }
  if (cur) out.push(cur);
  return out;
}

export function listWorktrees(repoRoot, run = git) {
  return parseWorktrees(run(repoRoot, ['worktree', 'list', '--porcelain']));
}

const allowedIgnored = rel => slash(rel).replace(/\/+$/, '').split('/').includes('node_modules');

function porcelainPaths(text) {
  return String(text ?? '').split(/\r?\n/).filter(Boolean).map(line => {
    const kind = line.slice(0, 2), path = line.slice(3).replace(/^"+|"+$/g, '');
    return { kind, path };
  });
}

const fsRead = { readdirSync, lstatSync, readlinkSync, realpathSync };

function resolvedTarget(linkPath, read) {
  const raw = read.readlinkSync(linkPath);
  const abs = isAbsolute(raw) ? raw : resolve(dirname(linkPath), raw);
  return read.realpathSync(abs);
}

export function scanFolder(folder, read = fsRead) {
  let root;
  try { root = read.realpathSync(folder); } catch { return { unread: folder }; }
  const walk = dir => {
    let names;
    try { names = read.readdirSync(dir); } catch { return { unread: dir }; }
    for (const name of names) {
      const p = join(dir, name);
      let st;
      try { st = read.lstatSync(p); } catch { return { unread: p }; }
      if (st.isSymbolicLink()) {
        let target;
        try { target = resolvedTarget(p, read); } catch { return { unread: p }; }
        if (!isInside(target, root) && !samePath(target, root)) return { outside: p };
        continue;
      }
      if (st.isDirectory()) {
        const hit = walk(p);
        if (hit) return hit;
      }
    }
    return null;
  };
  try {
    const st = read.lstatSync(folder);
    if (st.isSymbolicLink()) {
      let target;
      try { target = resolvedTarget(folder, read); } catch { return { unread: folder }; }
      if (!samePath(target, folder) && !isInside(target, root)) return { outside: folder };
    }
  } catch { return { unread: folder }; }
  return walk(folder);
}

export function outsideLink(folder, read = fsRead) {
  return scanFolder(folder, read)?.outside ?? null;
}

export function leaveReason({ folder, headSha, cwd, mainPath, run = git, read = fsRead, walkLinks = true }) {
  if (!folder) return 'no worktree on that branch';
  if (mainPath && samePath(folder, mainPath)) return 'it is the main checkout';
  if (cwd && (samePath(cwd, folder) || isInside(cwd, folder))) return 'the command is running from it';
  let head;
  try { head = run(folder, ['rev-parse', 'HEAD']).trim(); } catch { return 'its commit could not be read'; }
  if (!headSha || head !== headSha) return 'its commit is not the merged PR head';
  let dirty, ignored;
  try {
    dirty = porcelainPaths(run(folder, ['status', '--porcelain']));
    ignored = String(run(folder, ['ls-files', '-o', '-i', '--exclude-standard'])).split(/\r?\n/).filter(Boolean);
  } catch { return 'its files could not be read'; }
  if (dirty.length) return 'something in it is changed or untracked';
  const extra = ignored.find(path => !allowedIgnored(path));
  if (extra) return `it has ignored files other than node_modules (${extra})`;
  if (!walkLinks) return null;
  const scan = scanFolder(folder, read);
  if (scan?.unread) return `part of it could not be read (${scan.unread})`;
  if (scan?.outside) return `a link or junction in it points outside the folder (${scan.outside})`;
  return null;
}

// Git on Windows can unregister a worktree and still leave junctions behind. Unlink those leftovers
// without following them, so a finished folder actually goes and nothing outside it is touched.
function wipeLeftover(folder) {
  if (!existsSync(folder)) return;
  const walk = dir => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) {
        try { unlinkSync(p); } catch { rmdirSync(p); }
        continue;
      }
      if (st.isDirectory()) {
        walk(p);
        rmdirSync(p);
        continue;
      }
      unlinkSync(p);
    }
  };
  walk(folder);
  rmdirSync(folder);
}

export function tidyMergedWorktree({ repoRoot, branch, headSha, cwd = process.cwd(), run = git, read = fsRead, log = console.log }) {
  const say = line => { log(line); return line; };
  try {
    const trees = listWorktrees(repoRoot, run);
    const mainPath = trees[0]?.path ?? repoRoot;
    const found = trees.filter(t => t.branch === branch);
    if (!found.length) return { removed: false, line: say(`No worktree on branch ${branch}.`) };
    const tree = found[0];
    const why = leaveReason({ folder: tree.path, headSha, cwd, mainPath, run, read });
    if (why) return { removed: false, line: say(`Left ${tree.path}: ${why}.`) };
    try {
      run(repoRoot, ['worktree', 'remove', tree.path]);
    } catch (e) {
      const detail = String(e.stderr || e.message || e).trim().split('\n')[0].slice(0, 160);
      return { removed: false, line: say(`Left ${tree.path}: git worktree remove failed (${detail}).`) };
    }
    let still;
    try { still = listWorktrees(repoRoot, run).some(t => samePath(t.path, tree.path)); } catch { still = false; }
    if (still) return { removed: false, line: say(`Left ${tree.path}: git worktree remove did not take it away.`) };
    try { wipeLeftover(tree.path); } catch (e) {
      return { removed: false, line: say(`Left ${tree.path}: the worktree was unregistered but the folder remained (${String(e.message || e).slice(0, 120)}).`) };
    }
    if (existsSync(tree.path)) return { removed: false, line: say(`Left ${tree.path}: the folder is still there after git worktree remove.`) };
    return { removed: true, line: say(`Removed worktree ${tree.path}.`) };
  } catch (e) {
    return { removed: false, line: say(`Left the work folder: ${String(e.stderr || e.message || e).trim().split('\n')[0].slice(0, 160)}.`) };
  }
}

export function leftoverMergedWorktrees({ repoRoot, mergedPrs = [], cwd = process.cwd(), run = git, read = fsRead }) {
  const trees = listWorktrees(repoRoot, run);
  const mainPath = trees[0]?.path ?? repoRoot;
  const byBranch = new Map();
  for (const p of mergedPrs) {
    const ref = p.head?.ref ?? p.headRef;
    if (!ref || !p.merged_at && !p.mergedAt) continue;
    const prev = byBranch.get(ref);
    const at = Date.parse(p.merged_at ?? p.mergedAt ?? 0);
    if (!prev || at >= Date.parse(prev.merged_at ?? prev.mergedAt ?? 0)) byBranch.set(ref, p);
  }
  const out = [];
  for (const tree of trees) {
    if (!tree.branch) continue;
    const pr = byBranch.get(tree.branch);
    if (!pr) continue;
    const headSha = pr.head?.sha ?? pr.headSha;
    const why = leaveReason({ folder: tree.path, headSha, cwd, mainPath, run, read, walkLinks: false });
    out.push({
      path: tree.path,
      branch: tree.branch,
      pr: pr.number,
      reason: why ?? 'finished and still here',
    });
  }
  return out;
}

export function formatLeftovers(rows) {
  if (!rows.length) return '';
  return ['Worktrees whose PRs have merged but are still there:', ...rows.map(r => `  ${r.path} (PR ${r.pr}, ${r.branch}): ${r.reason}`)].join('\n');
}
