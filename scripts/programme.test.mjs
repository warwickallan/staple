// Tests for scripts/programme.mjs (GH-215): each rule refuses what it should and allows what it should.
// Run: node --test scripts/programme.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BLOCKERS, RULES, briefText, checkProblems, doneWhen, family, github, inApp, issueProblems, modelFamily, prProblems, readyProblems, releaseOf, releaseProblems, riskOf, planProblems, rulesText, sameChanges, sameModel, wordsOnly, yesProblems } from './programme.mjs';

const SHA = 'a'.repeat(40), OLD = 'b'.repeat(40);
const ms = (o = {}) => ({ number: 1, state: 'open', title: 'Release 5: Name', description: `Purpose: why\nCommit: ${SHA}\nTested: Mack, 2026-12-30 10:00Z, for ${SHA}\nReviewed: Carbon, Gemini, 2026-12-30 11:00Z, for ${SHA}`, ...o });
const issue = (o = {}) => ({ number: 9, state: 'open', title: 'T', labels: ['type:tool', 'risk:normal', 'ready-to-build'], body: '## Done when\n1. a\n2. b', milestone: ms(), ...o });
const pr = (o = {}) => ({ number: 3, body: 'Built by: Keel / Claude Code / claude-opus-5-5', head: { sha: SHA }, ...o });
const job = (o = {}) => ({ pr: pr(), files: ['carbon-buzz/x.mjs'], issue: issue(), issuePrs: 1, siblings: [issue()], ...o });
const has = (list, re) => assert.ok(list.some(p => re.test(p)), `${re} not in ${JSON.stringify(list)}`);
const say = (body, login = 'carbon-wa[bot]') => ({ body, user: { login } });
const verdict = (v, rest = '', who = 'Carbon, Gemini 3 Pro', sha = SHA.slice(0, 8)) => say(`Cross-family check (${who}, at \`${sha}\`): **${v}**\n${rest}`);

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

test('the script sets the risk; a label raises it, only Warwick lowers it', () => {
  const low = issue({ labels: ['type:tool', 'risk:low', 'ready-to-build'] }), r = (files, i = low, comments) => riskOf({ files, issue: i, comments });
  for (const f of ['.github/workflows/a.yml', 'app/packages/db/src/x.sql', 'app/server/src/services/permissions.ts', 'scripts/staple-rollback.sh', 'scripts/programme.mjs']) assert.equal(r([f]), 'high', f);
  assert.equal(r(['scripts/trace.mjs', 'scripts/staple-package.test.mjs', 'app/server/src/x.test.ts']), 'low');
  assert.equal(r(['app/server/src/x.ts']), 'normal');
  assert.equal(r(['scripts/trace.mjs'], issue({ labels: ['type:upgrade', 'risk:low'] })), 'high');
  assert.equal(r(['scripts/trace.mjs'], issue()), 'normal', 'a risk:normal label raises it');
  assert.equal(r(['scripts/programme.mjs'], low, [say('Risk: low', 'warwickallan')]), 'low');
  assert.equal(r(['scripts/programme.mjs'], low, [say('Risk: low')]), 'high', 'only Warwick may lower it');
  has(prProblems(job({ issue: low, files: ['scripts/programme.mjs'] })), /Way back/);
  assert.deepEqual(prProblems(job({ issue: low, files: ['scripts/trace.mjs'] })), []);
});

test('the checker must be another family, on this version, and known to us', () => {
  const c = comments => checkProblems({ ...job(), comments });
  assert.deepEqual(c([verdict('PASS')]), []);
  has(c([]), /no checker/);
  has(c([say(verdict('PASS').body, 'stranger')]), /no checker/);
  has(c([verdict('PASS', '', 'Carbon, Gemini 3 Pro', OLD.slice(0, 8))]), /older version/);
  has(c([verdict('PASS', '', 'Claude Opus 5.5')]), /both claude/);
  has(c([verdict('PASS', '', 'Mack')]), /name the checker's model/);
  has(c([verdict('PASS', '', 'Elon')]), /name the checker's model/);
  has(c([verdict('PASS', '', 'Gravity')]), /name the checker's model/);
  has(checkProblems({ ...job({ pr: pr({ body: 'Built by: Someone' }) }), comments: [verdict('PASS')] }), /builder's provider/);
  assert.deepEqual(c([verdict('PASS', '', 'Gravity / Antigravity / Gemini 4')]), []);
  assert.deepEqual(checkProblems({ ...job({ issue: issue({ labels: ['type:tool', 'risk:low'] }) }), comments: [] }), []);
});

test('a FAIL must give an allowed reason, and after two checks only Marley can rule', () => {
  const c = comments => checkProblems({ ...job(), comments });
  has(c([verdict('FAIL', 'An odd edge case.')]), /none of the allowed reasons/);
  for (const b of BLOCKERS) has(c([verdict('FAIL', `Blocks: ${b}: how`)]), /checker failed it/);
  const twice = [verdict('FAIL', 'Blocks: leak'), verdict('FAIL', 'Blocks: leak', 'Carbon, Gemini 3 Pro, fresh re-check')], ruling = `Ruling at \`${SHA.slice(0, 8)}\`: **MERGE** because`;
  has(c(twice), /failed twice/);
  has(c([verdict('PASS', '', 'Carbon')]), /name the checker's model/);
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
  assert.deepEqual(ready({ today: '2026-12-02' }), [], 'no wait between releases');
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
  for (const n of [`at most ${RULES.maxItems}`, `1 to ${RULES.maxDoneWhen}`, `At most ${RULES.maxPrs} PRs`, `at most ${RULES.maxPlanned} release after`, 'new chat', ...BLOCKERS]) assert.ok(rulesText().includes(n), n);
});

test('normal risk: another provider, or a fresh session of the builder\'s exact model not posted by the builder', () => {
  const c = comments => checkProblems({ ...job(), comments }), ran = 'Ran: node --test scripts';
  const fresh = (who, rest = ran, login = 'marley-wa[bot]') => say(`Cross-family check (${who}, at \`${SHA.slice(0, 8)}\`): **PASS**\n${rest}`, login);
  assert.deepEqual(c([fresh('claude-opus-5-5, fresh')]), []);
  assert.deepEqual(c([fresh('Claude Opus 5.5, fresh')]), []);
  has(c([fresh('Claude Opus 5.5')]), /says "fresh"/);
  has(c([fresh('Claude Sonnet 5.5, fresh')]), /exact model \(claude-opus-5-5\)/);
  has(c([fresh('Claude Fable 5.2, fresh')]), /exact model/);
  has(c([fresh('Opus, fresh')]), /exact model/);
  has(c([fresh('claude-opus-5-5, fresh', 'All good.')]), /Ran:/);
  has(c([fresh('claude-opus-5-5, fresh', ran, 'keel-wa[bot]')]), /other than the builder/);
  has(checkProblems({ ...job({ pr: pr({ body: 'Built by: Keel / Claude Code' }) }), comments: [fresh('claude-opus-5-5, fresh')] }), /must name the exact model/);
  assert.deepEqual(checkProblems({ ...job({ pr: pr({ body: 'Built by: Carbon / Antigravity / Gemini 3 Pro' }) }), comments: [verdict('PASS', '', 'Gravity, Antigravity, Claude Opus 5.5')] }), [], 'the provider comes from the model, not the app');
  has(checkProblems({ ...job({ pr: pr({ body: 'Built by: Keel / claude-opus-5-5' }) }), comments: [verdict('PASS', '', 'Carbon, Antigravity, Claude Opus 5.5')] }), /both claude/);
  const high = job({ files: ['scripts/programme.mjs'], pr: pr({ body: 'Built by: Keel / claude-opus-5-5\nWay back: revert' }) });
  has(checkProblems({ ...high, comments: [fresh('claude-opus-5-5, fresh')] }), /high risk needs a checker from another provider/);
  assert.deepEqual(checkProblems({ ...high, comments: [verdict('PASS', '', 'Carbon, Gemini 3 Pro')] }), []);
  assert.equal(sameModel('Keel / Claude Code / claude-opus-5-5', 'Claude Opus 5.5 subagent, fresh'), true);
  assert.equal(sameModel('Keel / Claude Code / claude-opus-5', 'Claude Opus 5.5, fresh'), false);
  assert.equal(sameModel('Keel / Claude Code / claude-opus-5-5', 'claude-opus-5-5-mini, fresh'), false);
  assert.equal(sameModel('Keel / Claude Code / claude-opus-5-5', 'claude-opus-5-50, fresh'), false);
  assert.equal(sameModel('GPT / Codex / gpt-5', 'GPT-5-mini, fresh'), false);
  has(c([verdict('PASS', '', 'Carbon, Gemini')]), /exact model/);
  assert.equal(modelFamily('Carbon'), null, 'an agent name is not a model');
  assert.equal(modelFamily('Kimbal'), null);
});

test('a patch from the checker, applied unchanged, needs no re-check; anything else does, by a fresh session', () => {
  const patch = '```diff\n--- a/scripts/x.mjs\n+++ b/scripts/x.mjs\n@@ -1,2 +1,2 @@\n keep\n-old\n+new\n```';
  const failed = [verdict('FAIL', `Blocks: now broken: x\n${patch}`, 'Carbon, Gemini 3 Pro', OLD.slice(0, 8))];
  const applied = [{ filename: 'scripts/x.mjs', patch: '@@ -1,2 +1,2 @@\n keep\n-old\n+new' }];
  const c = (comments, files) => checkProblems({ ...job(), comments, compare: () => files });
  assert.deepEqual(c(failed, applied), []);
  has(c(failed, [{ ...applied[0], patch: applied[0].patch + '\n+more' }]), /older version/);
  has(c([verdict('FAIL', 'Blocks: now broken: x', 'Carbon, Gemini 3 Pro', OLD.slice(0, 8))], applied), /older version/);
  assert.equal(sameChanges('--- a/f\n+++ b/f\n--- gone sql comment\n+x', [{ filename: 'f', patch: '@@\n--- gone sql comment\n+x' }]), true);
  has(c([failed[0], verdict('PASS', '', 'Carbon, Gemini 3 Pro')]), /fresh session/);
  assert.deepEqual(c([failed[0], verdict('PASS', '', 'Carbon, Gemini 3 Pro, fresh re-check')]), []);
});

test('a feature release needs a whole-release review by a provider that built none of it', () => {
  has(ready({ milestone: ms({ description: `Purpose: p\nTested: Mack, 2026-12-30 10:00Z, for ${SHA}` }) }), /no whole-release review/);
  has(ready({ builders: ['gemini'] }), /built none of it, not gemini/);
  has(ready({ milestone: ms({ description: `Purpose: p\nTested: Mack, 2026-12-30 10:00Z, for ${SHA}\nReviewed: Elon, 2026-12-30 11:00Z, for ${SHA}` }) }), /name the reviewer's model/);
  assert.deepEqual(ready({ builders: ['claude'] }), []);
});

test('the brief comes from the issue, and after a FAIL it is the re-check brief', () => {
  const i = issue({ body: 'Why it matters.\n\n## Done when\n1. a\n2. b\n## Risks\n- the gate', title: 'Thing' });
  const b = briefText({ pr: pr({ html_url: 'u' }), files: ['app/server/src/x.ts'], issue: i });
  for (const t of ['Issue #9: Thing', 'Why it matters.', '1. a', '- the gate', 'Risk: normal', 'everyday model', 'Ran:', ...BLOCKERS]) assert.ok(b.includes(t), t);
  assert.ok(briefText({ pr: pr(), files: ['scripts/programme.mjs'], issue: i }).includes('top model'), 'high risk gets the top model');
  const r = briefText({ pr: pr(), files: [], issue: i, comments: [verdict('FAIL', 'Blocks: leak: y', 'Carbon', OLD.slice(0, 8))], fix: [{ filename: 'f', patch: '+z' }], ci: [{ name: 'gate', status: 'PASS' }] });
  for (const t of ['RE-CHECK', 'Blocks: leak: y', '+z', 'PASS  gate', 'fresh re-check', 'Raise nothing on unchanged code']) assert.ok(r.includes(t), t);
  assert.ok(!r.includes('1. a'), 'the re-check gets no more than the blocker, the fix and the tests');
});

test('only one release is planned beyond the one going live; hot fixes and live releases don\'t count', () => {
  const m = (n, d = 'Purpose: p', o = {}) => ({ number: n, state: 'open', title: `Release ${n}: N`, description: d, ...o });
  assert.deepEqual(planProblems([m(4), m(5)]), []);
  has(planProblems([m(4), m(5), m(6)]), /3 feature releases are open/);
  assert.deepEqual(planProblems([m(3, 'Purpose: p\nLive: 2026-12-15'), m(4), m(5), m(2, 'Purpose: p', { title: 'Hot fix 2: X' })]), []);
});

test('a new check after a PASS on older code is a first check, not a re-check (PR 204, 18 Dec)', () => {
  const c = comments => checkProblems({ ...job(), comments });
  assert.deepEqual(c([verdict('PASS', '', 'Carbon, Gemini 3 Pro', OLD.slice(0, 8)), verdict('PASS')]), []);
  has(c([verdict('PASS', '', 'Carbon, Gemini 3 Pro', OLD.slice(0, 8)), verdict('FAIL', 'Blocks: leak: x')]), /checker failed it/);
  has(c([verdict('FAIL', 'Blocks: leak: x', 'Carbon, Gemini 3 Pro', OLD.slice(0, 8)), verdict('PASS')]), /fresh session/);
});
