import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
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

const writeOutput = data => appendFileSync(process.env.GITHUB_OUTPUT, data);

export function alreadyReported(comments, release, commit, purpose = 'prepare') {
  return comments.some(c => c.user?.login === 'github-actions[bot]' &&
    typeof c.body === 'string' && c.body.length < 30000 && (() => {
      const match = c.body.match(/^.{1,100}\n\n```json\n([\s\S]+)\n```$/);
      if (!match) return false;
      try {
        const data = JSON.parse(match[1]);
        return data.release === release && data.stapleCommit === commit &&
          (purpose === 'post' || data.result !== 'error') &&
          makeComment({ release, stapleCommit: commit, runUrl: data.runUrl, trial: data, security: c.body.startsWith('SECURITY - ') }) === c.body;
      } catch { return false; }
    })());
}

export async function prepare({ getPages = pages, runCommand = command, env = process.env, writeOutput: emit = writeOutput } = {}) {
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
  const notes = releases.find(r => r?.tag_name === tag && r.draft === false && r.prerelease === false)?.body;
  const security = typeof notes === 'string' && /\b(?:security|advisor(?:y|ies)|CVE)\b/i.test(notes);
  emit(`tag=${tag}\nsecurity=${security}\n`);
}

function command(program, args, cwd, timeout) {
  const r = spawnSync(program, args, { cwd, encoding: 'utf8', timeout, maxBuffer: 2 * 1024 * 1024 });
  const output = `${r.stdout || ''}\n${r.stderr || ''}`;
  if (r.error || r.signal) return { kind: 'error', output };
  return { kind: r.status === 0 ? 'pass' : 'fail', output };
}

export function prepareTrial(tag, upstream, { readTests = () => readFileSync('app/staple-tests.txt', 'utf8'), mergeTrial = trialMerge } = {}) {
  // Capture the required tests before merging upstream into app/.
  const tests = readTests().split(/\r?\n/).map(path => path.trim()).filter(path => path && !path.startsWith('#'));
  if (!tests.length) throw new Error('No Staple tests listed');
  const { conflicts } = mergeTrial({ tag, upstream });
  return {
    tests,
    conflicts: conflicts.slice(0, 100).map(path => path.replace(/[^A-Za-z0-9_./+ -]|\.\./g, '?').slice(0, 240)),
  };
}

function install() {
  const steps = [
    ['pnpm', ['install', '--frozen-lockfile'], 600000],
    ['node', ['scripts/ensure-workspace-package-links.mjs'], 120000],
    ['node', ['scripts/ensure-plugin-build-deps.mjs'], 120000],
  ];
  for (const [program, args, timeout] of steps) {
    if (command(program, args, 'app', timeout).kind !== 'pass') throw new Error(`${args.join(' ')} did not complete successfully`);
  }
}

export function runTrialChecks(tests, runCommand = command) {
  if (!Array.isArray(tests) || !tests.length) throw new Error('No Staple tests listed');
  validateTrial({ result: 'error', conflicts: [], failedTests: tests });
  if (tests.some(path => path.startsWith('-'))) throw new Error('Invalid Staple test path');
  const failedTests = [];
  for (const file of tests) {
    const check = runCommand('pnpm', ['exec', 'vitest', 'run', file], 'app', 180000);
    if (check.kind === 'error') return { kind: 'error', failedTests };
    if (check.kind === 'fail') failedTests.push(file);
  }
  return { kind: failedTests.length ? 'fail' : 'pass', failedTests };
}

function checkStatus(outcome) {
  if (outcome === 'success') return 'pass';
  return outcome === 'failure' ? 'fail' : 'error';
}

function trialFromOutcomes(env) {
  const error = { result: 'error', conflicts: [], failedTests: [] };
  if (env.TRIAL_MERGE_OUTCOME !== 'success' || env.TRIAL_JOB_RESULT !== 'success') return error;
  try {
    const conflicts = JSON.parse(env.TRIAL_CONFLICTS);
    validateTrial({ ...error, conflicts });
    const typecheck = checkStatus(env.TRIAL_TYPECHECK_OUTCOME);
    const tests = checkStatus(env.TRIAL_TESTS_OUTCOME);
    const result = decideResult({
      merge: conflicts.length ? 'conflicts' : 'clean',
      install: env.TRIAL_INSTALL_OUTCOME === 'success' ? 'pass' : 'error',
      typecheck, tests,
    });
    const failedTests = typecheck === 'fail' ? ['server-typecheck'] : [];
    if (tests === 'fail') {
      // Diagnostic detail cannot change the outcome of a check.
      try {
        const detail = validateTrial({ ...error, failedTests: JSON.parse(env.TRIAL_FAILED_TESTS) });
        failedTests.push(...detail.failedTests);
      } catch {
        // Keep the verdict even if diagnostic detail is unavailable.
      }
    }
    return validateTrial({ result, conflicts, failedTests: failedTests.slice(0, 100) });
  } catch {
    return error;
  }
}

export async function post({
  env = process.env, writeResult = data => writeFileSync('trial-result.json', data), getPages = pages, send = request,
} = {}) {
  const release = env.TRIAL_TAG;
  if (!release) return;
  const stapleCommit = env.GITHUB_SHA;
  const runUrl = `https://github.com/warwickallan/staple/actions/runs/${env.GITHUB_RUN_ID}`;
  const trial = trialFromOutcomes(env);
  writeResult(JSON.stringify(trial));
  const comments = await getPages('/issues/32/comments', stapleApi);
  if (alreadyReported(comments, release, stapleCommit)) return;
  if (trial.result === 'error' && alreadyReported(comments, release, stapleCommit, 'post')) return;
  const body = makeComment({ release, stapleCommit, runUrl, trial, security: env.TRIAL_SECURITY === 'true' });
  await send('/issues/32/comments', { method: 'POST', body: JSON.stringify({ body }), headers: { 'Content-Type': 'application/json' } });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [stage, ...args] = process.argv.slice(2);
    switch (stage) {
      case 'prepare':
        await prepare();
        break;
      case 'merge': {
        const { conflicts, tests } = prepareTrial(...args);
        writeOutput(`conflicts=${JSON.stringify(conflicts)}\ntests=${JSON.stringify(tests)}\n`);
        break;
      }
      case 'install':
        install();
        break;
      case 'typecheck': {
        const { kind } = command('pnpm', ['--filter', '@paperclipai/server', 'typecheck'], 'app', 600000);
        if (kind !== 'pass') throw new Error('Server typecheck did not pass');
        break;
      }
      case 'tests': {
        const { kind, failedTests } = runTrialChecks(JSON.parse(process.env.TRIAL_TEST_FILES));
        writeOutput(`failed_tests=${JSON.stringify(failedTests)}\n`);
        if (kind !== 'pass') throw new Error('Staple tests did not pass');
        break;
      }
      case 'post':
        await post();
        break;
      default:
        throw new Error('Unknown command');
    }
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
