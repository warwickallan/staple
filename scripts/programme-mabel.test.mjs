// GH-296: the programme runs MABEL (FusionOSv2/mabel) the way it runs brain: no CI, so verdicts carry a "Ran:" line.
// Run: node --test scripts/programme-mabel.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REPO, REPOS, briefText, checkProblems, ciProblems, github, main, parseTarget, riskOf, rulesText } from './programme.mjs';

const MABEL = 'FusionOSv2/mabel', BRAIN = 'FusionOSv2/brain';
const SHA = 'c'.repeat(40);
const say = (body, login = 'carbon-wa[bot]') => ({ body, user: { login } });
const issue = (o = {}) => ({ number: 9, state: 'open', title: 'T', labels: ['type:tool', 'risk:normal', 'ready-to-build'], body: '## Done when\n1. a\n2. b', milestone: null, ...o });
const quiet = fn => { const logs = [], real = console.log; console.log = m => logs.push(String(m)); try { return { code: fn(), logs }; } finally { console.log = real; } };

test('GH-296: mabel#n and FusionOSv2/mabel#n name the MABEL repo', () => {
  assert.deepEqual(parseTarget('mabel#7'), { repo: MABEL, number: 7 });
  assert.deepEqual(parseTarget('FusionOSv2/mabel#5'), { repo: MABEL, number: 5 });
  assert.deepEqual(parseTarget('fusionosv2/MABEL#3'), { repo: MABEL, number: 3 });
  for (const bad of ['other/mabel#5', 'mabel#', 'mabel#5x']) assert.equal(parseTarget(bad), null, bad);
});

test('GH-296: MABEL has no CI, is not released, and treats the same paths as high risk as brain', () => {
  const m = REPOS[MABEL];
  assert.ok(m, 'MABEL is in REPOS');
  assert.equal(m.ci, null);
  assert.equal(m.released, false);
  assert.deepEqual(m.high.map(String), REPOS[BRAIN].high.map(String));
  assert.ok(Object.isFrozen(m));
  assert.deepEqual(ciProblems(MABEL, { status: 'no CI', runs: [] }), [], 'no CI is fine for MABEL');
  assert.match(briefText({ pr: { number: 3, body: 'Built by: Percy / Claude Code / claude-opus-5-5', head: { sha: SHA } }, files: ['src/x.ts'], issue: issue(), issuePrs: 1, siblings: null, repo: MABEL }), /has no CI: run its tests yourself/);
  const job = { pr: { number: 3, body: 'Built by: Percy / Claude Code / claude-opus-5-5', head: { sha: SHA } }, files: ['src/x.ts'], issue: issue(), issuePrs: 1, siblings: null, repo: MABEL };
  const v = rest => checkProblems({ ...job, comments: [say(`Cross-family check (Carbon, at \`${SHA.slice(0, 8)}\`): **PASS**\n${rest}`)] });
  assert.ok(v('Looks good.').some(p => /FusionOSv2\/mabel has no CI, so the PASS must state the checker's own test run on a "Ran:" line/.test(p)), 'a MABEL verdict without Ran: is refused');
  assert.deepEqual(v('Ran: npm test, 12/12 pass'), []);
  assert.equal(riskOf({ files: ['.github/workflows/ci.yml'], repo: MABEL, issue: issue() }), 'high');
  assert.equal(riskOf({ files: ['src/app.ts'], repo: MABEL, issue: issue() }), 'normal');
});

test('GH-296: writes to MABEL go through the caller\'s own identity, told the repo', () => {
  const seen = [], run = (cmd, args) => { seen.push([cmd, ...args]); return '{}'; };
  const env = { STAPLE_GH: 'node C:/x/85-gh-as.mjs Percy gh' };
  github(env, run, MABEL).write(['pr', 'merge', '5', '-R', MABEL]);
  assert.deepEqual(seen[0], ['node', 'C:/x/85-gh-as.mjs', 'Percy', '--repo', MABEL, 'gh', 'pr', 'merge', '5', '-R', MABEL]);
});

test('GH-296: merge mabel#5 is refused without a "Ran:" line and merges at the head SHA with one', () => {
  const head = SHA, writes = [];
  const staple = { repo: REPO, get: p => (p === 'issues/296' ? issue({ number: 296 }) : null), list: () => [], write: () => { throw new Error('staple write'); } };
  const mabelPr = { number: 5, title: 'GH-296: first MABEL change', body: 'Built by: Percy / Claude Code / claude-opus-5-5', state: 'open', draft: false, changed_files: 1, created_at: '2026-12-20T18:00:00Z', head: { sha: head, ref: 'gh-296-first' }, base: { ref: 'main', repo: { default_branch: 'main' } } };
  const mabel = comments => ({
    repo: MABEL,
    get: p => (p === 'pulls/5' ? mabelPr : null),
    list: p => (p.startsWith('pulls/5/files') ? [{ filename: 'src/app.ts' }] : p.startsWith('issues/5/comments') ? comments : p.startsWith('commits/') ? [] : p.startsWith('pulls?state=all&head=') ? [] : p.startsWith('pulls?') ? [mabelPr] : []),
    write: args => { writes.push(args); return ''; },
  });
  const pass = say(`Cross-family check (Carbon, at \`${head.slice(0, 8)}\`): **PASS**\nRan: npm test, 12/12 pass`);
  const noRan = quiet(() => main(['merge', 'mabel#5'], staple, () => mabel([say(pass.body.replace(/\nRan:.*/, ''))])));
  assert.equal(noRan.code, 1);
  assert.match(noRan.logs.at(-1), /Ran:/);
  assert.equal(writes.length, 0, 'nothing merged while refused');
  const ok = quiet(() => main(['merge', 'mabel#5'], staple, () => mabel([pass])));
  assert.equal(ok.code, 0, ok.logs.join('\n'));
  assert.deepEqual(writes, [['pr', 'merge', '5', '-R', MABEL, '--merge', '--match-head-commit', head]]);
  assert.match(ok.logs.at(-1), /^FusionOSv2\/mabel PR 5 merged\./);
});

test('GH-296: dispatch mabel#n reads the MABEL issue and its PRs, not staple\'s', () => {
  const client = (repo, issues, prs) => ({
    repo,
    get: p => { const m = /^issues\/(\d+)$/.exec(p); return m ? issues[Number(m[1])] ?? null : null; },
    list: p => (p.startsWith('pulls?') ? prs : []),
    write: () => { throw new Error('dispatch must never write'); },
  });
  const staple = client(REPO, {}, [{ number: 10, title: 'Fix #4 in staple', body: 'Closes #4', merged_at: '2026-12-18T10:00:00Z' }]);
  const mabel = client(MABEL, { 4: issue({ number: 4, title: 'MABEL login', body: '## Done when\n1. sign in\n2. sign out' }) }, []);
  const fresh = quiet(() => main(['dispatch', 'mabel#4'], staple, r => (r === MABEL ? mabel : client(r, {}, []))));
  assert.equal(fresh.code, 0, fresh.logs.join('\n'));
  const text = fresh.logs.join('\n');
  assert.match(text, /DISPATCH FusionOSv2\/mabel #4: MABEL login/);
  assert.doesNotMatch(text, /PR #10/);
  const usage = quiet(() => main(['dispatch'], staple, () => mabel));
  assert.match(usage.logs.join('\n'), /mabel#n/);
});

test('GH-296: the rules name both builders, Keel for Staple and Percy for MABEL, once each', () => {
  const r = rulesText();
  assert.match(r, /Keel builds Staple/);
  assert.match(r, /Percy builds MABEL \(FusionOSv2\/mabel\)/);
  assert.equal((r.match(/Percy/g) ?? []).length, 1);
});
