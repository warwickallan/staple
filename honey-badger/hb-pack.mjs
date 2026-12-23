// Honey Badger (FUS-76) step 1: package repo@base as a HISTORY-FREE snapshot bundle on the share for one job.
//   node hb-pack.mjs --job hb-FUS-77-a1b2 --repo my-repo --base main --scope "tests/x.test.mjs,lib/y.mjs" [--out-of-scope "fixtures/**"]
// Writes <share>/<job>/repo.bundle (git archive → one commit → bundle; no history, tracked files only) and
// jobs\<job>.json (repo, base commit, scope) for hb-apply. Refuses if any tracked path looks like a secret. Prints ONE JSON line.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

import { REPOS, HB, JOB_RE, settings } from './hb-common.mjs';
const { dir: SHARE, url: SHARE_URL } = settings.share;
const SECRETISH = /(^|\/)\.env($|\.)|\.env$|secret|credential|\.key$|\.pem$|\.pfx$|\.p12$|id_rsa|\.kdbx$/i;

const arg = (k) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : undefined; };
const out = (o, code = 0) => { console.log(JSON.stringify(o)); process.exit(code); };
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', maxBuffer: 64e6, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).trim();

const job = arg('job'), repo = arg('repo'), base = arg('base'), scope = arg('scope'), oos = arg('out-of-scope') || '';
if (!JOB_RE.test(job || '')) out({ ok: false, error: 'bad --job' }, 2);
if (!REPOS[repo]) out({ ok: false, error: `repo not allowed: ${repo}; allowed: ${Object.keys(REPOS).join(', ')}` }, 2);
if (!/^[\w.\/-]{1,100}$/.test(base || '')) out({ ok: false, error: 'bad --base' }, 2);
if (!scope) out({ ok: false, error: '--scope required' }, 2);
const src = REPOS[repo].path;
let commit;
try { commit = git(src, 'rev-parse', '--verify', `${base}^{commit}`); } catch { out({ ok: false, error: `base not found in ${repo}: ${base}` }, 2); }
const files = git(src, 'ls-tree', '-r', '--name-only', commit).split('\n').filter(Boolean);
// Name-based exemptions. SECRETISH matches FILE NAMES, so a source file can trip it by being named
// after the thing it abstracts. Each exemption is one reviewed path in the repo's `exempt` setting, never a pattern.
// Content-based detection instead of name-based is the real fix.
const exempt = (f) => /\.env\.example$/.test(f) || (REPOS[repo].exempt || []).includes(f);
const bad = files.filter((f) => SECRETISH.test(f) && !exempt(f));
if (bad.length) out({ ok: false, error: 'secret-like tracked paths; refusing', paths: bad.slice(0, 10) }, 2);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-pack-'));
try {
  const tar = path.join(tmp, 'src.tar');
  execFileSync('git', ['archive', '--format=tar', '-o', tar, commit], { cwd: src });
  const w = path.join(tmp, 'snap'); fs.mkdirSync(w);
  execFileSync('tar', ['-xf', '../src.tar'], { cwd: w });   // relative: Git-for-Windows tar reads "C:" as a remote host
  git(w, 'init', '-q', '-b', 'hb-base');
  git(w, 'add', '-A');
  git(w, '-c', 'user.name=Honey Badger', '-c', 'user.email=honey-badger@localhost', 'commit', '-q', '-m', `${repo} snapshot of ${commit.slice(0, 7)} (no history) for ${job}`);
  const snap = git(w, 'rev-parse', 'HEAD');
  const dir = path.join(SHARE, job); fs.mkdirSync(dir, { recursive: true });
  git(w, 'bundle', 'create', path.join(dir, 'repo.bundle'), 'hb-base');
  fs.mkdirSync(path.join(HB, 'jobs'), { recursive: true });
  const meta = { job, repo, base, base_commit: commit, snapshot_commit: snap, scope: scope.split(',').map((s) => s.trim()).filter(Boolean),
    out_of_scope: oos.split(',').map((s) => s.trim()).filter(Boolean), files: files.length, packed_at: new Date().toISOString(), bundle_url: `${SHARE_URL}/${job}/repo.bundle` };
  fs.writeFileSync(path.join(HB, 'jobs', `${job}.json`), JSON.stringify(meta, null, 1));
  out({ ok: true, ...meta });
} catch (e) { out({ ok: false, error: String(e.message).slice(0, 300) }, 1); }
finally { fs.rmSync(tmp, { recursive: true, force: true }); }
