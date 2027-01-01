// Says so when a test file CI was given doesn't run, and when a test Staple wrote or edited isn't on the
// always-run list (GH-201). Plain Node; vitest is loaded from app/node_modules only by `run`.
//
// Why: vitest only runs files that belong to a project in app/vitest.config.ts and silently ignores the rest.
// On PR 193, CI was given 545 test files and ran 510, and the job was green.
//
//   node scripts/staple-tests.mjs ours [--base <branch>]
//       Compares every test file in app/ with app/staple-tests.txt (GH-631). Fails, naming each file, when a test Staple
//       wrote or edited (any app test that differs from, or isn't in, the Paperclip release app/ was last brought in
//       from) is missing from it, or when another test is missing and app/staple-tests-left-out.txt gives no reason.
//       Prints how many run on every PR and how many don't. With a base (GitHub sets GITHUB_BASE_REF on a PR),
//       names the left-out tests that import a file this change edits: green here says nothing about those.
//   node scripts/staple-tests.mjs run --base <branch> --part <n> --parts <m>
//       Takes the changed and listed test files, keeps every m-th one for job n, runs them with vitest and prints how
//       many it was given and how many ran. Fails when one didn't run, unless app/staple-tests-not-run.txt excuses
//       it with a reason. A file whose tests were all skipped counts as run, but is named.
//
// Both take --app <dir> (default: app/ next to this script) so they can be tried against another checkout.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, posix as posixPath, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const TEST_FILE = /\.test\.[cm]?[jt]sx?$/;
export const LIST = 'staple-tests.txt';
export const NOT_RUN = 'staple-tests-not-run.txt';
export const LEFT_OUT = 'staple-tests-left-out.txt';

const posix = p => p.split(sep).join('/');

// staple-tests.txt: one path per line, relative to app/; blank lines and # comments ignored.
export function parseList(text) {
  return String(text).split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));
}

// staple-tests-not-run.txt: `<path or folder/>  # reason`. A folder entry ends in / and covers everything under it.
// Every entry must give its reason, so the list can't quietly grow.
export function parseExceptions(text, name = NOT_RUN) {
  const entries = [], errors = [];
  String(text).split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const at = line.indexOf('#');
    const path = (at < 0 ? line : line.slice(0, at)).trim();
    const reason = at < 0 ? '' : line.slice(at + 1).trim();
    if (!path || !reason) errors.push(`${name} line ${i + 1} needs a path and a reason after #: ${line}`);
    else entries.push({ path, reason });
  });
  return { entries, errors };
}

export const exceptionFor = (file, entries) =>
  entries.find(e => (e.path.endsWith('/') ? file.startsWith(e.path) : file === e.path));

// The same split the workflow always used: changed plus listed, de-duplicated and sorted, then every parts-th file
// starting at this job's number, so each file lands in exactly one job. Not vitest's --shard, which errors when there
// are fewer files than jobs.
export function selectFiles(changed, listed, part, parts) {
  if (!Number.isInteger(part) || !Number.isInteger(parts) || parts < 1 || part < 1 || part > parts) {
    throw new Error(`bad part ${part} of ${parts}`);
  }
  const files = [...new Set([...changed, ...listed].filter(Boolean))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { files, mine: files.filter((_, i) => i % parts + 1 === part) };
}

// head and upstream: Map of path (relative to app/) -> blob id. Ours = a test whose content isn't the release's.
export function oursTests(head, upstream) {
  return [...head].filter(([p, blob]) => TEST_FILE.test(p) && upstream.get(p) !== blob).map(([p]) => p).sort();
}

export function oursVerdict(ours, listed) {
  const on = new Set(listed);
  const missing = ours.filter(p => !on.has(p));
  const lines = [`${ours.length} tests Staple wrote or edited; ${ours.length - missing.length} on ${LIST}, ${missing.length} not`];
  for (const p of missing) lines.push(`NOT ON ${LIST}: ${p}`);
  if (missing.length) lines.push(`Add each to app/${LIST}, so CI always runs it.`);
  return { ok: missing.length === 0, missing, lines };
}

// tests: every test file. ours: those Staple wrote or edited, which no reason excuses (oursVerdict names them).
export function leftOutVerdict(tests, ours, listed, entries) {
  const on = new Set(listed), mine = new Set(ours);
  const left = tests.filter(p => !on.has(p));
  const unexplained = left.filter(p => !mine.has(p) && !exceptionFor(p, entries));
  const lines = [`${tests.length} test files in app/: ${tests.length - left.length} run on every PR, ${left.length} don't`];
  for (const e of entries) {
    const n = left.filter(p => !mine.has(p) && exceptionFor(p, entries) === e).length;
    lines.push(`  left out: ${n} in ${e.path} (${e.reason})`);
  }
  for (const p of unexplained) lines.push(`LEFT OUT WITH NO REASON: ${p}`);
  if (unexplained.length) lines.push(`Add each to app/${LIST}, or to app/${LEFT_OUT} with the reason.`);
  return { ok: unexplained.length === 0, left, unexplained, lines };
}

// The test files among `tests` that import one of the edited files by a relative path. read(path) gives a file's text.
// Direct imports only: a test that reaches the file through another one isn't named.
export function importersOf(edited, tests, read) {
  const stem = p => p.replace(/\.[cm]?[jt]sx?$/, '');
  const stems = new Set(edited.filter(p => !TEST_FILE.test(p) && stem(p) !== p).flatMap(p => [stem(p), stem(p).replace(/\/index$/, '')]));
  return stems.size ? tests.filter(t => [...read(t).matchAll(/(?:from|import|mock)\s*\(?\s*["'](\.[^"']*)["']/g)]
    .some(m => stems.has(stem(posixPath.join(posixPath.dirname(t), m[1]))))) : [];
}

// A vitest file task, reduced to what the check needs.
export function summariseFile(task, appDir) {
  const tests = [];
  const walk = t => { for (const c of t.tasks ?? []) (c.type === 'test' ? tests.push(c) : walk(c)); };
  walk(task);
  const skipped = t => ['skip', 'todo'].includes(t.mode) || ['skip', 'todo'].includes(t.result?.state);
  return { file: posix(relative(appDir, task.filepath)), tests: tests.length, allSkipped: tests.length > 0 && tests.every(skipped) };
}

// given: this job's files. ran: summariseFile results. Only a given file that didn't run fails, and only when no
// exception covers it. Files vitest ran beyond those given (its filters match by substring) are counted, not failed.
export function runVerdict({ part, parts, total, given, ran, exceptions = [] }) {
  const byFile = new Map(ran.map(r => [r.file, r]));
  const notRun = given.filter(f => !byFile.has(f));
  const excused = notRun.map(f => ({ file: f, exception: exceptionFor(f, exceptions) })).filter(x => x.exception);
  const missing = notRun.filter(f => !exceptionFor(f, exceptions));
  const ranGiven = given.length - notRun.length;
  const skipped = given.filter(f => byFile.get(f)?.allSkipped);
  const extra = ran.filter(r => !given.includes(r.file)).length;
  const lines = [`Job ${part} of ${parts}: given ${given.length} of ${total} test files, ran ${ranGiven}` +
    `, not run ${notRun.length} (${excused.length} on ${NOT_RUN}, ${missing.length} not)` +
    (extra ? `; vitest also ran ${extra} other file(s) its filters matched` : '')];
  for (const f of missing) lines.push(`DID NOT RUN: ${f}`);
  for (const { file, exception } of excused) lines.push(`not run, allowed: ${file} (${exception.reason})`);
  for (const f of skipped) lines.push(`ran, but every test skipped: ${f}`);
  if (missing.length) {
    lines.push(`A test file that isn't in a project in app/vitest.config.ts is ignored by vitest. Put it in one, or add it to app/${NOT_RUN} with the reason.`);
  }
  return { ok: missing.length === 0, missing, excused, skipped, lines };
}

const git = (args, cwd) => execFileSync('git', ['-c', 'core.quotePath=false', ...args], { cwd, encoding: 'utf8', maxBuffer: 256 << 20 });

// path -> blob for every file under tree-ish (optionally a prefix that is stripped).
export function treeBlobs(treeish, cwd, prefix = '') {
  const out = git(['ls-tree', '-r', '-z', treeish, ...(prefix ? ['--', prefix] : [])], cwd);
  const map = new Map();
  for (const entry of out.split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t');
    const [, type, blob] = entry.slice(0, tab).split(' ');
    const path = entry.slice(tab + 1);
    if (type === 'blob') map.set(prefix ? path.slice(prefix.length + 1) : path, blob);
  }
  return map;
}

// app/ is a squashed git subtree: the newest commit whose message says `git-subtree-dir: app` has the Paperclip
// release's tree as its own tree.
export function releaseCommit(cwd, rev = 'HEAD') {
  const sha = git(['log', '-1', '--format=%H', '-E', '--grep=^git-subtree-dir: app$', rev], cwd).trim();
  if (!sha) throw new Error('Cannot find the Paperclip release app/ was brought in from (no git-subtree-dir: app commit)');
  return sha;
}

function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) out[argv[i].slice(2)] = argv[++i];
    else out._.push(argv[i]);
  }
  return out;
}

const readIf = file => (existsSync(file) ? readFileSync(file, 'utf8') : '');

function ours(appDir, opts) {
  const { entries, errors } = parseExceptions(readIf(join(appDir, LEFT_OUT)), LEFT_OUT);
  if (errors.length) { console.error(errors.join('\n')); return 1; }
  const base = opts.base ?? process.env.GITHUB_BASE_REF;
  if (base && !/^[\w./-]+$/.test(base)) throw new Error('bad --base');
  const top = git(['rev-parse', '--show-toplevel'], appDir).trim();
  const prefix = posix(relative(top, appDir));
  const release = releaseCommit(top);
  const head = treeBlobs('HEAD', top, prefix), listed = parseList(readIf(join(appDir, LIST)));
  const mine = oursTests(head, treeBlobs(release, top));
  const v = oursVerdict(mine, listed);
  const all = leftOutVerdict([...head.keys()].filter(p => TEST_FILE.test(p)).sort(), mine, listed, entries);
  const near = [];
  if (base) {
    const edited = git(['diff', '--name-only', '-z', '--relative', `origin/${base}...HEAD`, '--', '.'], appDir).split('\0').filter(Boolean);
    const named = importersOf(edited, all.left, p => readFileSync(join(appDir, p), 'utf8'));
    near.push(`${named.length} left-out test files import a file this change edits, and don't run here`, ...named.map(p => `  not run here: ${p}`));
  }
  const ok = v.ok && all.ok;
  console.log([`Paperclip release tree: ${release}`, ...v.lines, ...all.lines, ...near, ok ? 'ours: PASS' : 'ours: FAIL'].join('\n'));
  return ok ? 0 : 1;
}

async function loadVitest(appDir) {
  // Found the way Node would from app/, without relying on vitest exporting its package.json.
  const dirs = createRequire(join(appDir, 'package.json')).resolve.paths('vitest') ?? [];
  const pkgPath = dirs.map(d => join(d, 'vitest', 'package.json')).find(existsSync);
  if (!pkgPath) throw new Error(`Cannot find vitest from ${appDir}; run pnpm install there first`);
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const entry = pkg.exports?.['./node']?.import ?? pkg.exports?.['./node']?.default ?? pkg.exports?.['./node'];
  const file = typeof entry === 'string' ? entry : entry?.default;
  if (!file) throw new Error('Cannot find vitest/node in app/node_modules');
  return import(pathToFileURL(join(dirname(pkgPath), file)).href);
}

async function run(appDir, opts) {
  const { entries, errors } = parseExceptions(readIf(join(appDir, NOT_RUN)));
  if (errors.length) { console.error(errors.join('\n')); return 1; }
  const base = opts.base;
  if (!/^[\w./-]+$/.test(base ?? '')) throw new Error('run needs --base <branch>');
  const changed = git(['diff', '--name-only', '-z', '--diff-filter=d', '--relative', `origin/${base}...HEAD`, '--', '*.test.ts', '*.test.tsx'], appDir)
    .split('\0').filter(Boolean);
  const listed = parseList(readIf(join(appDir, LIST)));
  const part = Number(opts.part), parts = Number(opts.parts);
  const { files, mine } = selectFiles(changed, listed, part, parts);
  // An empty list would make vitest run every test in the app; fail instead.
  if (!files.length) { console.error(`No tests to run: ${LIST} is empty`); return 1; }
  console.log(`Job ${part} of ${parts}: ${mine.length} of ${files.length} test files`);
  // A job can have nothing to do (fewer files than jobs); that passes. Vitest is not started, since with no
  // filters it would run everything.
  if (!mine.length) {
    console.log(runVerdict({ part, parts, total: files.length, given: [], ran: [], exceptions: entries }).lines.join('\n'));
    return 0;
  }
  console.log(mine.join('\n'));
  process.chdir(appDir);
  const { startVitest } = await loadVitest(appDir);
  // passWithNoTests: when vitest finds none of them, this check (not vitest) decides, so excused files can pass.
  const ctx = await startVitest('test', mine, { run: true, watch: false, passWithNoTests: true });
  const vitestCode = process.exitCode ?? 0;
  const ran = (ctx?.state?.getFiles() ?? []).map(t => summariseFile(t, appDir));
  const v = runVerdict({ part, parts, total: files.length, given: mine, ran, exceptions: entries });
  console.log(['', ...v.lines, v.ok ? 'every given test file ran: PASS' : 'some given test files did not run: FAIL'].join('\n'));
  return vitestCode || (v.ok ? 0 : 1);
}

async function main(argv) {
  const opts = args(argv);
  const appDir = resolve(opts.app ?? join(REPO, 'app'));
  if (opts._[0] === 'ours') return ours(appDir, opts);
  if (opts._[0] === 'run') return run(appDir, opts);
  console.error('usage: staple-tests.mjs ours [--base <branch>] | run --base <branch> --part <n> --parts <m>  [--app <dir>]');
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Exit explicitly: a test that leaves a handle open must not hold the job past its result.
  main(process.argv.slice(2)).then(code => process.exit(code), e => { console.error(e.message); process.exit(1); });
}
