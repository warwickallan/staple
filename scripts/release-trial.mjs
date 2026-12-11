import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { compareTags, decideResult, makeComment, newestRelease, tagPattern, trialMerge, validateTrial } from './trial-merge.mjs';

const stapleApi = 'https://api.github.com/repos/warwickallan/staple';
const paperclipApi = 'https://api.github.com/repos/paperclipai/paperclip';
const headers = () => ({ Authorization: `Bearer ${process.env.GH_TOKEN}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' });

async function request(path, options = {}, base = stapleApi) {
  const response = await fetch(`${base}${path}`, { ...options, headers: { ...headers(), ...options.headers }, signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(`GitHub API ${response.status}: ${path}`);
  return response.json();
}

async function pages(path, base = stapleApi) {
  const all = [];
  for (let page = 1; page <= 20; page++) {
    const batch = await request(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`, {}, base);
    if (!Array.isArray(batch)) throw new Error('Invalid GitHub response');
    all.push(...batch);
    if (batch.length < 100) return all;
  }
  throw new Error('Too many GitHub pages');
}

export function currentVersion(log, refs) {
  const commit = log.split('\0').map(message => {
    const dir = message.match(/^git-subtree-dir: (.+)$/m);
    const split = message.match(/^git-subtree-split: ([0-9a-f]{40})$/m);
    return dir?.[1] === 'app' ? split?.[1] : null;
  }).find(Boolean);
  if (!commit) throw new Error('Cannot establish current Paperclip subtree commit');
  const tags = new Map();
  for (const line of refs.split(/\r?\n/)) {
    const match = /^([0-9a-f]{40})\trefs\/tags\/(v\d{4}\.\d{1,4}\.\d+)(\^\{\})?$/.exec(line);
    if (!match || !tagPattern.test(match[2])) continue;
    const prior = tags.get(match[2]);
    if (match[3] || !prior) tags.set(match[2], { commit: match[1], peeled: Boolean(match[3]) });
  }
  const matching = [...tags].filter(([, ref]) => ref.commit === commit).map(([tag]) => tag);
  if (!matching.length) throw new Error('No upstream tag matches current Paperclip subtree commit');
  return matching.sort((a, b) => compareTags(b, a))[0];
}

export function alreadyReported(comments, release, commit, purpose = 'prepare') {
  return comments.some(c => c.user?.login === 'github-actions[bot]' &&
    typeof c.body === 'string' && c.body.length < 30000 && (() => {
      const match = c.body.match(/^.{1,100}\n\n```json\n([\s\S]+)\n```$/);
      if (!match) return false;
      try {
        const data = JSON.parse(match[1]);
        return data.release === release && data.stapleCommit === commit &&
          (purpose === 'post' || data.result !== 'error') &&
          makeComment({ release, stapleCommit: commit, runUrl: data.runUrl, trial: data }) === c.body;
      } catch { return false; }
    })());
}

export async function prepare({ getPages = pages, runCommand = command, env = process.env, writeOutput = s => appendFileSync(process.env.GITHUB_OUTPUT, s) } = {}) {
  const log = runCommand('git', ['log', '--format=%B%x00'], '.', 20000);
  if (log.kind !== 'pass') throw new Error('Cannot read version history');
  const refs = runCommand('git', ['ls-remote', '--tags', 'https://github.com/paperclipai/paperclip.git'], '.', 20000);
  if (refs.kind !== 'pass') throw new Error('Cannot read upstream tags');
  const current = currentVersion(log.output, refs.output);
  const releases = await getPages('/releases', paperclipApi);
  const requested = env.REQUESTED_TAG;
  if (requested && !tagPattern.test(requested)) throw new Error('Invalid requested tag');
  const tag = requested
    ? newestRelease(releases.filter(r => r.tag_name === requested), current)
    : newestRelease(releases, current);
  if (requested && !tag) throw new Error('Requested tag is not a newer stable release');
  if (!tag) return;
  const commit = env.GITHUB_SHA;
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('Invalid commit');
  const comments = await getPages('/issues/32/comments', stapleApi);
  if (alreadyReported(comments, tag, commit)) return;
  writeOutput(`tag=${tag}\n`);
}

function command(program, args, cwd, timeout) {
  const r = spawnSync(program, args, { cwd, encoding: 'utf8', timeout, maxBuffer: 2 * 1024 * 1024 });
  const output = `${r.stdout || ''}\n${r.stderr || ''}`;
  if (r.error || r.signal) return { kind: 'error', output };
  return { kind: r.status === 0 ? 'pass' : 'fail', output };
}

export function runTrial(tag, upstream, outputPath, { readTests = () => readFileSync('app/staple-tests.txt', 'utf8'), mergeTrial = trialMerge, runCommand = command, writeResult = writeFileSync } = {}) {
  let merge = 'error', install = 'unknown', typecheck = 'unknown', tests = 'unknown';
  let unexpectedError;
  const conflicts = [], failedTests = [];
  try {
    // Capture Staple's required tests before untrusted upstream code reaches app/.
    const listed = readTests().split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith('#'));
    if (!listed.length) throw new Error('No Staple tests listed');
    const merged = mergeTrial({ tag, upstream, output: 'merge-result.json' });
    merge = merged.merge;
    // Odd characters become '?' and the list is capped, so a real clash still posts.
    conflicts.push(...merged.conflicts.slice(0, 100).map(p => p.replace(/[^A-Za-z0-9_./+ -]|\.\./g, '?').slice(0, 240)));
    if (merge === 'clean') {
      install = runCommand('pnpm', ['install', '--frozen-lockfile'], 'app', 600000).kind;
      if (install === 'pass') {
        const preflight = runCommand('node', ['scripts/ensure-workspace-package-links.mjs'], 'app', 120000);
        const deps = preflight.kind === 'pass' ? runCommand('node', ['scripts/ensure-plugin-build-deps.mjs'], 'app', 120000) : preflight;
        if (deps.kind !== 'pass') install = 'error';
        else {
          typecheck = runCommand('pnpm', ['--filter', '@paperclipai/server', 'typecheck'], 'app', 600000).kind;
          if (typecheck === 'fail') failedTests.push('server-typecheck');
          if (typecheck !== 'error') {
            tests = 'pass';
            for (const file of listed) {
              const check = runCommand('pnpm', ['exec', 'vitest', 'run', file], 'app', 180000);
              if (check.kind === 'error') { tests = 'error'; break; }
              if (check.kind === 'fail') { tests = 'fail'; failedTests.push(file); }
            }
          }
        }
      }
    }
  } catch (error) { merge = 'error'; unexpectedError = error; }
  const trial = { result: decideResult({ merge, install, typecheck, tests }), conflicts, failedTests };
  writeResult(outputPath, JSON.stringify(trial));
  if (unexpectedError) throw unexpectedError;
  return trial;
}

export async function post({ env = process.env, trialPath = 'trial-artifact/trial-result.json', getPages = pages, send = request } = {}) {
  const release = env.TRIAL_TAG;
  if (!release) return;
  const stapleCommit = env.GITHUB_SHA;
  const runUrl = `https://github.com/warwickallan/staple/actions/runs/${env.GITHUB_RUN_ID}`;
  const comments = await getPages('/issues/32/comments', stapleApi);
  if (alreadyReported(comments, release, stapleCommit)) return;
  let trial = { result: 'error', conflicts: [], failedTests: [] };
  if (env.TRIAL_JOB_RESULT === 'success' && existsSync(trialPath)) {
    try { trial = JSON.parse(readFileSync(trialPath, 'utf8')); }
    catch { /* Missing or malformed evidence is error. */ }
  }
  // Anything invalid becomes an error; a repeat error is not posted twice, but a real result after one is.
  try { trial = validateTrial(trial); }
  catch { trial = { result: 'error', conflicts: [], failedTests: [] }; }
  if (trial.result === 'error' && alreadyReported(comments, release, stapleCommit, 'post')) return;
  const body = makeComment({ release, stapleCommit, runUrl, trial });
  await send('/issues/32/comments', { method: 'POST', body: JSON.stringify({ body }), headers: { 'Content-Type': 'application/json' } });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv[2] === 'prepare') await prepare();
    else if (process.argv[2] === 'run') runTrial(process.argv[3], process.argv[4], 'trial-result.json');
    else if (process.argv[2] === 'post') await post();
    else throw new Error('Unknown command');
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
