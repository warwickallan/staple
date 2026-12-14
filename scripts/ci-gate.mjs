#!/usr/bin/env node
// CI gate for pull requests to main (GH-6, before branch protection; map #6). Plain Node, no dependencies.
// `.github/workflows/staple-gate.yml` runs on every PR. Its `changes` job decides which checks the PR needs, the
// Staple tests and package workflows run only when needed, and its `gate` job is the one required check:
// it passes when every needed check passed and the rest were skipped, and fails otherwise.
//
//   node scripts/ci-gate.mjs changes <base ref>   prints tests=true|false and package=true|false (for GITHUB_OUTPUT)
//   NEEDS='<toJSON(needs)>' node scripts/ci-gate.mjs gate
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// The same paths the two workflows used to filter on, plus the gate itself, so a change to the gate runs both.
const GATE = ['.github/workflows/staple-gate.yml', 'scripts/ci-gate.mjs', 'scripts/ci-gate.test.mjs'];
export const CHECKS = Object.freeze({
  tests: [/^app\//, '.github/workflows/staple-tests.yml', ...GATE],
  package: [/^app\//, '.github/workflows/staple-package.yml', /^scripts\/staple-package[^/]*\.mjs$/, ...GATE],
});

const matches = (file, rule) => (typeof rule === 'string' ? file === rule : rule.test(file));

export function neededChecks(files) {
  const list = files.map(f => f.trim()).filter(Boolean);
  return Object.fromEntries(Object.entries(CHECKS).map(([name, rules]) => [name, list.some(f => rules.some(r => matches(f, r)))]));
}

export function changedFiles(baseRef, run = execFileSync) {
  if (!/^[\w./-]+$/.test(baseRef ?? '')) throw new Error('changes needs the base branch name');
  const out = run('git', ['-c', 'core.quotePath=false', 'diff', '--name-only', `origin/${baseRef}...HEAD`], { encoding: 'utf8' });
  return String(out).split('\n').filter(Boolean);
}

// needs: GitHub's toJSON(needs) for the gate job. A needed check must succeed; a check that isn't needed must be
// skipped (or succeed). Anything else (failure, cancelled, a needed check skipped) fails the gate.
export function gateVerdict(needs) {
  if (!needs || typeof needs !== 'object') return { ok: false, lines: ['no job results given'] };
  const lines = [];
  let ok = true;
  const changes = needs.changes;
  if (changes?.result !== 'success') {
    return { ok: false, lines: [`changes: ${changes?.result ?? 'missing'} (cannot tell which checks this PR needs)`] };
  }
  for (const name of Object.keys(CHECKS)) {
    const needed = changes.outputs?.[name] === 'true';
    const result = needs[name]?.result ?? 'missing';
    const pass = needed ? result === 'success' : result === 'skipped' || result === 'success';
    if (!pass) ok = false;
    lines.push(`${pass ? 'ok  ' : 'FAIL'} ${name}: ${needed ? 'needed' : 'not needed'}, ${result}`);
  }
  return { ok, lines };
}

function main([command, arg]) {
  if (command === 'changes') {
    const files = changedFiles(arg);
    const needed = neededChecks(files);
    const text = Object.entries(needed).map(([k, v]) => `${k}=${v}`).join('\n');
    console.log(`${files.length} changed files\n${text}`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${text}\n`);
    return 0;
  }
  if (command === 'gate') {
    let needs;
    try { needs = JSON.parse(process.env.NEEDS ?? ''); } catch { needs = null; }
    const v = gateVerdict(needs);
    console.log([...v.lines, v.ok ? 'gate: PASS' : 'gate: FAIL'].join('\n'));
    return v.ok ? 0 : 1;
  }
  console.error('usage: ci-gate.mjs changes <base ref> | gate (with NEEDS set)');
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exitCode = 1; }
}
