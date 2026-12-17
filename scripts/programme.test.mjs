// Tests for scripts/programme.mjs (GH-215): each rule refuses what it should and allows what it should.
// Run: node --test scripts/programme.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BLOCKERS, RULES, checkProblems, doneWhen, family, github, inApp, issueProblems, prProblems, readyProblems, releaseOf, releaseProblems, rulesText, wordsOnly, yesProblems } from './programme.mjs';

const SHA = 'a'.repeat(40), OLD = 'b'.repeat(40);
const ms = (o = {}) => ({ number: 1, state: 'open', title: 'Release 5: Name', description: `Purpose: why\nCommit: ${SHA}\nTested: Mack, 2026-12-30 10:00Z, for ${SHA}`, ...o });
const issue = (o = {}) => ({ number: 9, state: 'open', title: 'T', labels: ['type:tool', 'risk:normal', 'ready-to-build'], body: '## Done when\n1. a\n2. b', milestone: ms(), ...o });
const pr = (o = {}) => ({ number: 3, body: 'Built by: Keel / Claude Code / claude-opus-5-5', head: { sha: SHA }, ...o });
const job = (o = {}) => ({ pr: pr(), files: ['carbon-buzz/x.mjs'], issue: issue(), issuePrs: 1, siblings: [issue()], ...o });
const has = (list, re) => assert.ok(list.some(p => re.test(p)), `${re} not in ${JSON.stringify(list)}`);
const say = (body, login = 'carbon-wa[bot]') => ({ body, user: { login } });
const verdict = (v, rest = '', who = 'Carbon', sha = SHA.slice(0, 8)) => say(`Cross-family check (${who}, at \`${sha}\`): **${v}**\n${rest}`);

test('a PR that follows the rules passes; words-only needs nothing', () => {
  assert.deepEqual(prProblems(job()), []);
  assert.deepEqual(prProblems(job({ files: ['AGENTS.md', 'docs/x.md'], issue: null })), []);
  assert.equal(wordsOnly([]), false);
  assert.equal(wordsOnly(['a.md', 'b.mjs']), false);
});

test('a PR is refused for each rule it breaks', () => {
  const broken = [
    [{ issue: null }, /names no issue/],
    [{ issue: issue({ labels: ['risk:normal', 'ready-to-build'] }) }, /one type label/],
    [{ issue: issue({ labels: ['type:tool', 'risk:low', 'risk:normal', 'ready-to-build'] }) }, /one risk label/],
    [{ issue: issue({ labels: ['type:tool', 'risk:normal'] }) }, /not marked ready-to-build/],
    [{ issue: issue({ milestone: null }), siblings: null }, /not in a release/],
    [{ issue: issue({ state: 'closed' }) }, /is closed/],
    [{ issue: issue({ milestone: ms({ state: 'closed' }) }) }, /is closed/],
    [{ issue: issue({ body: 'no list' }) }, /no "Done when"/],
    [{ issue: issue({ body: `## Done when\n${'1. x\n'.repeat(RULES.maxDoneWhen + 1)}` }) }, /the most is 5/],
    [{ issuePrs: RULES.maxPrs + 1 }, /the most is 3/],
    [{ siblings: Array(RULES.maxItems + 1).fill(issue()) }, /6 items/],
    [{ pr: pr({ body: 'Built by:' }) }, /Built by/],
    [{ issue: issue({ labels: ['type:tool', 'risk:high', 'ready-to-build'] }) }, /Way back/],
    [{ issue: issue({ labels: ['type:hotfix', 'risk:normal', 'ready-to-build'] }) }, /sits in/],
  ];
  for (const [o, re] of broken) has(prProblems(job(o)), re);
});

test('risky files cannot be called low risk', () => {
  const low = issue({ labels: ['type:tool', 'risk:low', 'ready-to-build'] });
  for (const f of ['.github/workflows/a.yml', 'app/packages/db/src/x.sql', 'app/server/src/services/permissions.ts', 'scripts/staple-rollback.sh', 'scripts/programme.mjs']) has(prProblems(job({ issue: low, files: [f] })), /can't be low risk/);
  assert.deepEqual(prProblems(job({ issue: low, files: ['scripts/trace.mjs', 'scripts/staple-package.test.mjs'] })), []);
});

test('the checker must be another family, on this version, and known to us', () => {
  const c = comments => checkProblems({ ...job(), comments });
  assert.deepEqual(c([verdict('PASS')]), []);
  has(c([]), /no checker/);
  has(c([say(verdict('PASS').body, 'stranger')]), /no checker/);
  has(c([verdict('PASS', '', 'Carbon', OLD.slice(0, 8))]), /older version/);
  has(c([verdict('PASS', '', 'Mack')]), /both claude/);
  has(c([verdict('PASS', '', 'Gravity')]), /can't tell the model family/);
  assert.deepEqual(c([verdict('PASS', '', 'Gravity / Antigravity / Gemini 4')]), []);
  assert.deepEqual(checkProblems({ ...job({ issue: issue({ labels: ['type:tool', 'risk:low'] }) }), comments: [] }), []);
});

test('a FAIL must give an allowed reason, and after two checks only Marley can rule', () => {
  const c = comments => checkProblems({ ...job(), comments });
  has(c([verdict('FAIL', 'An odd edge case.')]), /none of the allowed reasons/);
  for (const b of BLOCKERS) has(c([verdict('FAIL', `Blocks: ${b}: how`)]), /checker failed it/);
  const twice = [verdict('FAIL', 'Blocks: leak'), verdict('FAIL', 'Blocks: leak')], ruling = `Ruling at \`${SHA.slice(0, 8)}\`: **MERGE** because`;
  has(c(twice), /failed twice/);
  has(c([...twice, say(ruling, 'keel-wa[bot]')]), /failed twice/);
  has(c([twice[0], say(ruling, 'marley-wa[bot]')]), /checker failed it/);
  assert.deepEqual(c([...twice, say(ruling, 'marley-wa[bot]')]), []);
});

const ready = (o = {}) => readyProblems({ milestone: ms(), issues: [issue({ state: 'closed' })], prs: [], merged: [], earlier: [{ hotfix: false, live: '2026-12-01' }], sha: SHA, today: '2026-12-30', ...o });
test('a release is ready only when finished, tested, on the list and not too soon', () => {
  assert.deepEqual(ready(), []);
  assert.deepEqual(ready({ issues: [issue({ labels: ['type:tool', 'risk:normal', 'proof-on-live'] })] }), []);
  has(ready({ issues: [issue()] }), /not finished/);
  has(ready({ prs: [{ number: 4, state: 'open' }] }), /still open/);
  has(ready({ prs: [{ number: 4, state: 'merged', problems: ['no checker'] }] }), /PR 4: no checker/);
  has(ready({ merged: [{ number: 5, files: ['app/server/src/x.ts'], issue: 77 }] }), /not on the list \(#77\)/);
  assert.deepEqual(ready({ merged: [{ number: 5, files: ['app/server/src/x.test.ts', 'app/staple-tests.txt', 'scripts/a.mjs'], issue: 77 }] }), []);
  has(ready({ today: '2026-12-10' }), /under 14 days/);
  has(ready({ milestone: ms({ description: `Purpose: p\nTested: Mack, 2026-12-30 10:00Z, for ${OLD}` }) }), /no pass on the test copy/);
  has(ready({ milestone: ms({ description: `${ms().description}\nOn hold: Warwick, 16 Dec` }) }), /on hold: Warwick/);
});

test('a hot fix is one issue and does not wait, but still needs testing and a yes', () => {
  const milestone = ms({ title: 'Hot fix 1: Name' }), hot = issue({ state: 'closed', milestone, labels: ['type:hotfix', 'risk:normal'] });
  assert.deepEqual(ready({ milestone, issues: [hot], today: '2026-12-02' }), []);
  has(ready({ milestone, issues: [hot, hot] }), /the most is 1/);
  has(ready({ milestone: { ...milestone, description: 'Purpose: p' }, issues: [hot] }), /test copy/);
});

test('only a yes from Warwick, GPT or Crumpet for this exact commit counts', () => {
  const y = yes => yesProblems(releaseOf(ms({ description: `Purpose: p\r\nCommit: ${SHA}\r\n${yes}` })), SHA);
  assert.deepEqual(y(`Yes: Warwick, Marley's chat, 2026-12-30 10:00Z, for ${SHA}`), []);
  has(y(''), /no go-live yes/);
  has(y(`Yes: Marley, chat, 2026-12-30 10:00Z, for ${SHA}`), /no go-live yes/);
  has(y(`Yes: GPT, chat, 2026-12-30 10:00Z, for ${OLD}`), /different commit/);
  has(yesProblems(releaseOf(ms({ description: `Commit: ${OLD}` })), SHA), /names commit/);
});

test('parsers', () => {
  assert.equal(doneWhen('**Done when**\n1. a\n   - sub\n2. b\n## Notes\n- c'), 2);
  assert.equal(doneWhen('## Acceptance / proof\nprose only'), 0);
  assert.equal(doneWhen('text'), null);
  assert.equal(releaseOf({ title: 'Sprint 5' }), null);
  has(releaseProblems(ms({ title: 'Sprint 5' }), []), /not named/);
  has(issueProblems(issue({ labels: ['type:tool', 'risk:low', 'parked'] })), /both parked/);
  assert.equal(family('Gravity / Antigravity / Claude Opus'), 'claude');
  assert.equal(family('Carbon / Antigravity'), 'gemini');
  assert.equal(inApp('app/server/src/__tests__/a.ts'), false);
  assert.equal(inApp('app/packages/plugins/x/src/worker.ts'), true);
});

test('it never writes as Warwick, and the printed rules use the live limits', () => {
  assert.throws(() => github({}, () => '').write(['pr', 'merge', '1']), /STAPLE_GH/);
  for (const n of [`at most ${RULES.maxItems}`, `1 to ${RULES.maxDoneWhen}`, `At most ${RULES.maxPrs} PRs`, `every ${RULES.daysBetweenReleases} days`, ...BLOCKERS]) assert.ok(rulesText().includes(n), n);
});
