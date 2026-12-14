import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const tagPattern = /^v(\d{4})\.(\d{1,4})\.(\d+)$/;
const pathPattern = /^[A-Za-z0-9_./?@+ -]{1,240}$/;

export function compareTags(a, b) {
  const x = tagPattern.exec(a), y = tagPattern.exec(b);
  if (!x || !y) throw new Error('Invalid version tag');
  for (let i = 1; i <= 3; i++) {
    const difference = Number(x[i]) - Number(y[i]);
    if (difference) return Math.sign(difference);
  }
  return 0;
}

export function newestRelease(releases, current) {
  if (!tagPattern.test(current) || !Array.isArray(releases)) throw new Error('Invalid release list');
  const stable = releases.filter(r => r && r.draft === false && r.prerelease === false && tagPattern.test(r.tag_name));
  if (!stable.length) throw new Error('No usable stable Paperclip releases');
  stable.sort((a, b) => compareTags(b.tag_name, a.tag_name));
  return stable.length && compareTags(stable[0].tag_name, current) > 0 ? stable[0].tag_name : null;
}

export function decideResult({ merge, install, typecheck, tests }) {
  if (merge === 'conflicts') return 'needs-work';
  if (merge !== 'clean' || install !== 'pass') return 'error';
  if (typecheck === 'error' || tests === 'error') return 'error';
  if (typecheck === 'fail' || tests === 'fail') return 'breaks';
  return typecheck === 'pass' && tests === 'pass' ? 'safe' : 'error';
}

export function validateTrial(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      !['safe', 'needs-work', 'breaks', 'error'].includes(value.result)) throw new Error('Invalid result');
  for (const key of ['conflicts', 'failedTests']) {
    if (!Array.isArray(value[key]) || value[key].length > 100 ||
        value[key].some(p => typeof p !== 'string' || !pathPattern.test(p) || p.includes('..') || p.includes('@') || p.startsWith('/'))) {
      throw new Error(`Invalid ${key}`);
    }
  }
  if (JSON.stringify(value).length > 25000) throw new Error('Trial result too long');
  if (value.result === 'safe' && (value.conflicts.length || value.failedTests.length)) throw new Error('Inconsistent safe result');
  if (value.result === 'needs-work' && !value.conflicts.length) throw new Error('Missing conflicts');
  return { result: value.result, conflicts: value.conflicts, failedTests: value.failedTests };
}

export function makeComment({ release, stapleCommit, runUrl, trial, security = false }) {
  if (!tagPattern.test(release) || !/^[0-9a-f]{40}$/.test(stapleCommit) ||
      !/^https:\/\/github\.com\/warwickallan\/staple\/actions\/runs\/[0-9]+$/.test(runUrl)) throw new Error('Invalid trusted metadata');
  const data = validateTrial(trial);
  const line = { safe: 'Trial passed.', 'needs-work': 'Trial has merge conflicts.', breaks: 'Trial merged but checks failed.', error: 'Trial could not establish a result.' }[data.result];
  return `${security ? 'SECURITY - ' : ''}${line}\n\n\`\`\`json\n${JSON.stringify({ release, stapleCommit, ...data, runUrl }, null, 2)}\n\`\`\``;
}

function git(cwd, args, timeout = 120000) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout, maxBuffer: 10 * 1024 * 1024 });
  if (r.error) throw r.error;
  return r;
}

export function trialMerge({ cwd = process.cwd(), tag, upstream, output }) {
  if (!tagPattern.test(tag) || !upstream) throw new Error('Missing or invalid arguments');
  const result = { merge: 'error', conflicts: [] };
  try {
    const branch = `trial-${randomUUID()}`;
    const switched = git(cwd, ['switch', '-c', branch]);
    if (switched.status !== 0) throw new Error(switched.stderr);
    const fetched = git(cwd, ['fetch', '--no-tags', upstream, `refs/tags/${tag}:refs/tags/${tag}`]);
    if (fetched.status !== 0) throw new Error(fetched.stderr);
    const merged = git(cwd, ['-c', 'user.name=Release Trial', '-c', 'user.email=trial@localhost', 'subtree', 'pull', '--prefix=app', upstream, tag, '--squash'], 300000);
    if (merged.status === 0) result.merge = 'clean';
    else {
      const unmerged = git(cwd, ['ls-files', '-u', '-z']);
      if (unmerged.status !== 0) throw new Error(unmerged.stderr);
      result.conflicts = [...new Set(unmerged.stdout.split('\0').filter(Boolean).map(s => s.slice(s.indexOf('\t') + 1)))].sort();
      if (result.conflicts.length) result.merge = 'conflicts';
      else throw new Error(merged.stderr || merged.stdout || 'Subtree merge failed');
    }
  } catch (error) {
    if (output) writeFileSync(output, JSON.stringify(result));
    throw error;
  }
  if (output) writeFileSync(output, JSON.stringify(result));
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [tag, upstream, output] = process.argv.slice(2);
    if (!output) throw new Error('Missing output path');
    const result = trialMerge({ tag, upstream, output });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
