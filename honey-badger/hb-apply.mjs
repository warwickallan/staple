// Honey Badger (FUS-76) step 3: fetch a finished job's patch + receipt from the runner and apply it to a NEW
// LOCAL branch hb/<job> in the real repo, via a temporary worktree (the owner's checkout is never touched). No push, no merge.
//   node hb-apply.mjs --job hb-FUS-77-a1b2 [--where <computer>]
// Refuses: unknown job, a runner receipt that isn't done, any changed file outside scope or inside out_of_scope, or a patch
// that doesn't apply cleanly to the base commit. Prints ONE JSON line (the receipt for the issue; no file contents).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { REPOS, HB, JOB_RE, computer, readKey } from './hb-common.mjs';

const arg = (k) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : undefined; };
const out = (o, code = 0) => { console.log(JSON.stringify(o)); process.exit(code); };
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', maxBuffer: 64e6, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
// glob → regex: ** any path, * any segment chars, {a,b} alternation
const globRe = (g) => new RegExp('^' + g.replace(/[.+^$()|[\]\\]/g, '\\$&').replace(/\{([^}]*)\}/g, (_, x) => `(${x.split(',').join('|')})`)
  .replace(/\*\*\/?/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*') + '$');

const job = arg('job');
if (!JOB_RE.test(job || '')) out({ ok: false, error: 'bad --job' }, 2);
const metaFile = path.join(HB, 'jobs', `${job}.json`);
if (!fs.existsSync(metaFile)) out({ ok: false, error: `no packed job ${job}` }, 2);
const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
const src = REPOS[meta.repo].path;
const at = computer(arg('where'));
if (!at) out({ ok: false, error: 'the computer this job ran on is not in settings.json' }, 2);
const key = readKey(at.keyFile);

const r = await fetch(`${at.url}/result/${job}`, { headers: { 'X-Runner-Key': key }, signal: AbortSignal.timeout(30000) });
if (!r.ok) out({ ok: false, error: `runner result http ${r.status}` }, 1);
const { receipt, patch } = await r.json();
// a failed job must never produce a blank receipt: carry the failing step, exit code, and (setup steps only) a short error.
// Errors from test/aider steps are not carried: test output can quote the repo's own text (same rule as accept_tail below).
if (!receipt || receipt.state !== 'done') {
  const SETUP = ['fetch', 'bundle', 'worktree', 'env', 'baseline_setup'];
  const setup = !receipt?.step || SETUP.includes(receipt.step) || receipt.duration_s === 0;
  // `reason` is the runner's own words and numbers (GH-366), so it may be posted; a runner from before it gives none.
  const why = receipt?.reason;
  out({ ok: false, ...(why ? { accept_gate: 'FAIL', changed: receipt.files } : {}),
    error: why ? `the job failed: ${why}${setup && receipt.error ? ` (${String(receipt.error).replace(/\s+/g, ' ').slice(0, 160)})` : ''}` : `job ${receipt?.state || 'missing'} at step ${receipt?.step || (receipt?.duration_s === 0 ? 'fetch/setup' : '?')}`
      + ` (exit ${receipt?.exit_code ?? '?'})${setup && receipt?.error ? `: ${String(receipt.error).replace(/\s+/g, ' ').slice(0, 160)}` : ''}`,
    failed_step: receipt?.step || null, exit_code: receipt?.exit_code ?? null, model: receipt?.model, tool: receipt?.tool, duration_s: receipt?.duration_s,
    tests_before: receipt?.tests_before, tests_after: receipt?.tests_after, files_changed: receipt?.diffstat?.files_changed,
    insertions: receipt?.diffstat?.insertions, deletions: receipt?.diffstat?.deletions,
    job, repo: meta.repo, base: meta.base, base_commit: meta.base_commit.slice(0, 10) }, 1);
}
const changed = (patch.match(/^diff --git a\/(\S+) b\//gm) || []).map((l) => l.replace(/^diff --git a\/(\S+) b\/.*$/, '$1'));
const inScope = (f) => meta.scope.some((g) => globRe(g).test(f)) && !meta.out_of_scope.some((g) => globRe(g).test(f));
const outside = changed.filter((f) => !inScope(f));
// accept_tail is deliberately NOT carried: test output can quote the repo's own text and this receipt is posted to
// a board others read. Numbers and paths only; the reviewer runs the accept command on the branch.
const pick = (o, ks) => Object.fromEntries(ks.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
const base = { ok: false, job, repo: meta.repo, base: meta.base, base_commit: meta.base_commit.slice(0, 10), changed,
  ...pick(receipt, ['accept_exit', 'tests_before', 'tests_after', 'files_changed', 'insertions', 'deletions', 'completed', 'refusals', 'boundary', 'model', 'tool', 'duration_s']) };
// ACCEPT GATE (FUS-77 false pass, 2026-10-03): an exit code alone never passes. cmd.exe kept the quotes on a glob, node ran 0
// tests and exited 0. PASS needs counts from the runner with tests run > 0 and fail == 0.
const ta = receipt.tests_after;
const accept_gate = !ta || typeof ta.pass !== 'number' ? 'NO TEST EVIDENCE (runner gave no counts; exit code alone is not a pass)'
  : ta.pass + (ta.fail || 0) === 0 ? 'FAIL (0 tests ran)' : ta.fail > 0 ? `FAIL (${ta.fail} failing)` : receipt.accept_exit !== 0 ? `FAIL (accept exit ${receipt.accept_exit})` : 'PASS';
base.accept_gate = accept_gate;
if (!changed.length) out(receipt.expect_change === false ? { ...base, ok: true, branch: null } : { ...base, error: 'nothing was changed' }, receipt.expect_change === false ? 0 : 1);
if (outside.length) out({ ...base, error: 'edits outside scope; not applied', outside }, 1);

const branch = `hb/${job.match(JOB_RE)[1]}`;   // hb-FUS-77-a1b2 → hb/FUS-77
try { git(src, 'rev-parse', '--verify', `refs/heads/${branch}`); out({ ...base, error: `branch ${branch} already exists; not overwritten` }, 1); } catch {}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-apply-'));
const wt = path.join(tmp, 'wt'), pf = path.join(tmp, 'job.patch');
fs.writeFileSync(pf, patch);
// result is decided inside, printed after cleanup (process.exit would skip a finally and leave the temp worktree behind)
let result, code = 0;
const tests = ta ? `tests ${ta.pass} pass / ${ta.fail} fail, gate ${accept_gate.split(' ')[0]}` : `gate ${accept_gate.split(' ')[0]}`;
try {
  git(src, 'worktree', 'add', '-q', '-b', branch, wt, meta.base_commit);
  git(wt, 'apply', '--check', pf);
  git(wt, 'apply', pf);
  git(wt, 'add', '-A');
  git(wt, '-c', 'user.name=Honey Badger', '-c', 'user.email=honey-badger@localhost', 'commit', '-q', '-m',
    `${job}: Honey Badger patch (${tests}); review before merge`);
  const stat = git(wt, 'diff', '--stat', `${meta.base_commit}..HEAD`);
  result = { ...base, ok: true, branch, commit: git(wt, 'rev-parse', '--short', 'HEAD'), diffstat: stat.split('\n').slice(-12).join('\n') };
} catch (e) {
  result = { ...base, error: `apply failed: ${String(e.message).slice(0, 200)}` }; code = 1;
}
try { git(src, 'worktree', 'remove', '--force', wt); } catch {}   // worktree first: a branch checked out in one can't be deleted
if (code) { try { git(src, 'branch', '-D', branch); } catch {} }
try { git(src, 'worktree', 'prune'); } catch {}
fs.rmSync(tmp, { recursive: true, force: true });
out(result, code);
