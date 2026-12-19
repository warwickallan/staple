// Tests for scripts/programme.mjs (GH-215): each rule refuses what it should and allows what it should.
// Run: node --test scripts/programme.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BLOCKERS, RULES, briefText, checkProblems, doneWhen, family, github, inApp, issueProblems, modelFamily, prProblems, liveAt, readyProblems, releaseBuilders, releaseOf, releaseProblems, riskOf, rulesText, sameChanges, wordsOnly, yesProblems } from './programme.mjs';
import { REPO as READ_REPO, get as ghGet, main as ghReadMain, readPath } from './gh-read.mjs';
import { REPO } from './programme.mjs';

const SHA = 'a'.repeat(40), OLD = 'b'.repeat(40);
const ms = (o = {}) => ({ number: 1, state: 'open', title: 'Release 5: Name', description: `Purpose: why\nCommit: ${SHA}\nTested: Mack, 2026-12-30 10:00Z, for ${SHA}\nReviewed: Carbon, Gemini, 2026-12-30 11:00Z, for ${SHA}`, ...o });
const issue = (o = {}) => ({ number: 9, state: 'open', title: 'T', labels: ['type:tool', 'risk:normal', 'ready-to-build'], body: '## Done when\n1. a\n2. b', milestone: null, ...o });
const pr = (o = {}) => ({ number: 3, body: 'Built by: Keel / Claude Code / claude-opus-5-5', head: { sha: SHA }, ...o });
const feature = (o = {}) => issue({ labels: ['type:feature', 'risk:normal', 'ready-to-build'], milestone: ms(), ...o });
const job = (o = {}) => ({ pr: pr(), files: ['carbon-buzz/x.mjs'], issue: issue(), issuePrs: 1, siblings: null, ...o });
const has = (list, re) => assert.ok(list.some(p => re.test(p)), `${re} not in ${JSON.stringify(list)}`);
const say = (body, login = 'carbon-wa[bot]') => ({ body, user: { login } });
const verdict = (v, rest = '', who = 'Carbon, Gemini 3 Pro', sha = SHA.slice(0, 8)) => say(`Cross-family check (${who}, at \`${sha}\`): **${v}**\n${rest}`);

test('a PR that follows the rules passes; words-only needs nothing', () => {
  assert.deepEqual(prProblems(job()), [], 'tool work needs no release');
  assert.deepEqual(prProblems(job({ files: ['app/server/src/x.ts'], issue: feature(), siblings: Array(9).fill(feature()) })), [], 'app work in an open release, with no item limit');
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
    [{ files: ['app/server/src/x.ts'] }, /changes the app, so #9 must be feature, upgrade or hotfix work in an open release/],
    [{ files: ['app/server/src/x.ts'], issue: feature({ milestone: ms({ state: 'closed' }) }) }, /open release/],
    [{ issue: issue({ milestone: ms() }) }, /tool work, which goes into use when it merges/],
    [{ issue: issue({ state: 'closed' }) }, /is closed/],
    [{ issue: issue({ body: 'no list' }) }, /no "Done when"/],
    [{ issue: issue({ body: `## Done when\n${'1. x\n'.repeat(RULES.maxDoneWhen + 1)}` }) }, /the most is 5/],
    [{ issuePrs: RULES.maxPrs + 1 }, /the most is 3/],
    [{ pr: pr({ body: 'Built by:' }) }, /Built by/],
    [{ issue: issue({ labels: ['type:tool', 'risk:high', 'ready-to-build'] }) }, /Way back/],
    [{ issue: issue({ labels: ['type:hotfix', 'risk:normal', 'ready-to-build'], milestone: ms() }) }, /sits in/],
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
  has(c([verdict('PASS', '', 'Mack')]), /both claude/);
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
  assert.deepEqual(c([verdict('PASS', '', 'Carbon')]), [], 'an agent name is enough');
  has(c([...twice, say(ruling, 'keel-wa[bot]')]), /failed twice/);
  has(c([twice[0], say(ruling, 'marley-wa[bot]')]), /checker failed it/);
  assert.deepEqual(c([...twice, say(ruling, 'marley-wa[bot]')]), []);
});

const ready = (o = {}) => readyProblems({ milestone: ms(), issues: [feature({ state: 'closed' })], prs: [], merged: [], earlier: [{ hotfix: false, live: '2026-12-01' }], sha: SHA, today: '2026-12-30', ...o });
test('a release is ready only when finished, tested, on the list and not too soon', () => {
  assert.deepEqual(ready(), []);
  assert.deepEqual(ready({ issues: [feature({ labels: ['type:feature', 'risk:normal', 'proof-on-live'] })] }), []);
  has(ready({ issues: [feature()] }), /not finished/);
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
  has(issueProblems(feature({ labels: ['type:feature', 'risk:low', 'parked'] })), /both parked/);
  assert.equal(family('Gravity / Antigravity / Claude Opus'), 'claude');
  assert.equal(family('Carbon / Antigravity'), 'gemini');
  assert.equal(inApp('app/server/src/__tests__/a.ts'), false);
  assert.equal(inApp('app/packages/plugins/x/src/worker.ts'), true);
});

test('it never writes as Warwick, and the printed rules use the live limits', () => {
  assert.throws(() => github({}, () => '').write(['pr', 'merge', '1']), /STAPLE_GH/);
  for (const n of ['no item limit', `1 to ${RULES.maxDoneWhen}`, `At most ${RULES.maxPrs} PRs`, 'goes into use when it merges', 'new chat', ...BLOCKERS]) assert.ok(rulesText().includes(n), n);
});

test('the checker is judged by agent and provider, never by model version (Warwick, 19 Dec)', () => {
  const c = comments => checkProblems({ ...job(), comments }), ran = 'Ran: node --test scripts';
  const as = (who, rest = ran, login = 'marley-wa[bot]') => say(`Cross-family check (${who}, at \`${SHA.slice(0, 8)}\`): **PASS**\n${rest}`, login);
  assert.deepEqual(c([verdict('PASS', '', 'Gravity')]), [], 'Gravity is Gemini; Keel built on Claude');
  assert.deepEqual(c([verdict('PASS', '', 'Gravity, Gemini Flash (Antigravity "flash" tier; exact version not exposed)', SHA.slice(0, 8))]), [], 'PR 224');
  assert.deepEqual(c([as('Veritas, fresh', ran, 'veritas-wa[bot]')]), [], 'a fresh chat of the same provider');
  has(c([as('Veritas', ran, 'veritas-wa[bot]')]), /says "fresh"/);
  has(c([as('Veritas, fresh', 'All good.', 'veritas-wa[bot]')]), /Ran:/);
  has(c([as('Keel, fresh', ran, 'keel-wa[bot]')]), /other than the builder/);
  has(c([as('Someone')]), /can't tell the checker's provider/);
  assert.deepEqual(checkProblems({ ...job({ pr: pr({ body: 'Built by: Carbon / Antigravity' }) }), comments: [as('Veritas', '', 'veritas-wa[bot]')] }), [], 'Veritas checks Carbon');
  assert.deepEqual(checkProblems({ ...job({ pr: pr({ body: 'Built by: Carbon / Antigravity / Gemini 3 Pro' }) }), comments: [verdict('PASS', '', 'Gravity, Antigravity, Claude Opus 5.5')] }), [], 'a model named in the verdict decides the provider');
  const high = job({ files: ['scripts/programme.mjs'], pr: pr({ body: 'Built by: Keel / claude-opus-5-5\nWay back: revert' }) });
  has(checkProblems({ ...high, comments: [as('Veritas, fresh', ran, 'veritas-wa[bot]')] }), /high risk needs a checker from another provider/);
  assert.deepEqual(checkProblems({ ...high, comments: [verdict('PASS', '', 'Gravity')] }), []);
  assert.equal(family('Veritas'), 'claude');
  assert.equal(family('Gravity'), 'gemini');
  assert.equal(modelFamily('Carbon'), null, 'an agent name is not a model');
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
  has(ready({ milestone: ms({ description: `Purpose: p\nTested: Mack, 2026-12-30 10:00Z, for ${SHA}\nReviewed: Someone, 2026-12-30 11:00Z, for ${SHA}` }) }), /name the reviewing agent/);
  assert.deepEqual(ready({ builders: ['claude'] }), []);
});

test('the brief comes from the issue, and after a FAIL it is the re-check brief', () => {
  const i = issue({ body: 'Why it matters.\n\n## Done when\n1. a\n2. b\n## Risks\n- the gate', title: 'Thing' });
  const b = briefText({ pr: pr({ html_url: 'u' }), files: ['app/server/src/x.ts'], issue: i });
  for (const t of ['Issue #9: Thing', 'Why it matters.', '1. a', '- the gate', 'Risk: normal', 'own instructions name for normal risk', 'Ran:', '@mention Marley', ...BLOCKERS]) assert.ok(b.includes(t), t);
  assert.ok(briefText({ pr: pr(), files: ['scripts/programme.mjs'], issue: i }).includes('for high risk'), 'the brief names the risk for the model choice');
  const r = briefText({ pr: pr(), files: [], issue: i, comments: [verdict('FAIL', 'Blocks: leak: y', 'Carbon', OLD.slice(0, 8))], fix: [{ filename: 'f', patch: '+z' }], ci: [{ name: 'gate', status: 'PASS' }] });
  for (const t of ['RE-CHECK', 'Blocks: leak: y', '+z', 'PASS  gate', 'fresh re-check', 'Raise nothing on unchanged code', '@mention Marley']) assert.ok(r.includes(t), t);
  assert.ok(!r.includes('1. a'), 'the re-check gets no more than the blocker, the fix and the tests');
});


test('a new check after a PASS on older code is a first check, not a re-check (PR 204, 18 Dec)', () => {
  const c = comments => checkProblems({ ...job(), comments });
  assert.deepEqual(c([verdict('PASS', '', 'Carbon, Gemini 3 Pro', OLD.slice(0, 8)), verdict('PASS')]), []);
  has(c([verdict('PASS', '', 'Carbon, Gemini 3 Pro', OLD.slice(0, 8)), verdict('FAIL', 'Blocks: leak: x')]), /checker failed it/);
  has(c([verdict('FAIL', 'Blocks: leak: x', 'Carbon, Gemini 3 Pro', OLD.slice(0, 8)), verdict('PASS')]), /fresh session/);
});

test('#245: only app changes count as the release\'s builders', () => {
  const pr = (files, built) => ({ full: { files, pr: { body: `Built by: ${built}` } } });
  const merged = [pr(['app/server/src/x.ts'], 'Keel / Claude Code / claude-opus-5-5'), pr(['scripts/staple-plugin-package.mjs'], 'Carbon / Antigravity / Gemini Neon')];
  assert.deepEqual(releaseBuilders(merged), ['claude']);
  assert.deepEqual(releaseBuilders([merged[1]]), []);
});

// ---- GH-249: live reads GitHub through scripts/gh-read.mjs: GET only, this repo only, token never shown ----------
const TOKEN = 'ghs_' + 'x'.repeat(36);   // synthetic, never a real token
const fakeFetch = (status, body, headers = {}) => {
  const calls = [];
  const impl = async (url, init) => { calls.push({ url, init }); return { ok: status < 300, status, text: async () => body, headers: { get: h => headers[h.toLowerCase()] ?? null } }; };
  return { calls, impl };
};

test('gh-read allows only "api <path>" under this repo, and no flags (GH-249)', () => {
  assert.equal(READ_REPO, REPO);
  for (const ok of ['repos/warwickallan/staple/milestones?state=open&per_page=100&page=1', 'repos/warwickallan/staple/compare/abc...def', 'repos/warwickallan/staple/commits/abc/check-runs?per_page=100'])
    assert.equal(readPath(['api', ok]), ok);
  for (const bad of [['pr', 'merge', '1'], ['api', '-X', 'POST', 'repos/warwickallan/staple/labels'], ['api', '--method', 'PATCH'], ['api', 'repos/warwickallan/staple/labels', '-f', 'name=x'],
    ['api', 'repos/other/repo/issues'], ['api', 'user'], ['api', 'https://evil.example/repos/warwickallan/staple/x'], ['api', 'repos/warwickallan/staple/../../other/repo'],
    ['api', 'repos/warwickallan/staple/%2e%2e/%2e%2e/other/repo'], ['api', 'repos/warwickallan/staple/x y'], ['api'], []])
    assert.throws(() => readPath(bad), Error, JSON.stringify(bad));
});

test('gh-read only ever GETs, refuses redirects, and sends the token only as a header (GH-249)', async () => {
  const f = fakeFetch(200, '{"a":1}');
  assert.equal(await ghGet('repos/warwickallan/staple/pulls/1', { token: TOKEN, fetchImpl: f.impl }), '{"a":1}');
  assert.equal(f.calls[0].url, 'https://api.github.com/repos/warwickallan/staple/pulls/1');
  assert.equal(f.calls[0].init.method, 'GET');
  assert.equal(f.calls[0].init.redirect, 'error');
  assert.equal(f.calls[0].init.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(f.calls[0].init.body, undefined);
  // GitHub App tokens can be long and dotted (390 characters seen on 19 Dec): sent exactly as given.
  const LONG = 'ghs_' + 'a'.repeat(200) + '.' + 'b'.repeat(100) + '-' + 'c'.repeat(40) + '.' + 'd'.repeat(43);
  assert.equal(LONG.length, 390);
  const long = fakeFetch(200, '{}');
  await ghGet('repos/warwickallan/staple/pulls/1', { token: LONG, fetchImpl: long.impl });
  assert.equal(long.calls[0].init.headers.Authorization, `Bearer ${LONG}`);
  const anon = fakeFetch(200, '[]');
  await ghGet('repos/warwickallan/staple/issues', { fetchImpl: anon.impl });
  assert.equal(anon.calls[0].init.headers.Authorization, undefined, 'no token, no header');
});

test('gh-read errors say what GitHub said and never show the token (GH-249)', async () => {
  const denied = fakeFetch(401, '{"message":"Bad credentials"}');
  await assert.rejects(ghGet('repos/warwickallan/staple/pulls/1', { token: TOKEN, fetchImpl: denied.impl }), e => e.message === 'GitHub answered 401: Bad credentials' && !e.message.includes(TOKEN));
  const limited = fakeFetch(403, '{"message":"API rate limit exceeded"}', { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1797685000' });
  await assert.rejects(ghGet('repos/warwickallan/staple/pulls/1', { fetchImpl: limited.impl }), /read limit ran out \(no token: 60 reads an hour\); try again after 1797685000/);
  let written = '';
  await assert.rejects(ghReadMain(['api', 'repos/warwickallan/staple/x', '-X'], { STAPLE_GH_TOKEN: TOKEN }, { write: t => { written += t; } }), e => !e.message.includes(TOKEN));
  assert.equal(written, '');
});

test('programme reads through STAPLE_GH_READ, and that never lets it write (GH-249)', () => {
  const seen = [];
  const gh = github({ STAPLE_GH_READ: 'node scripts/gh-read.mjs' }, (cmd, args) => { seen.push([cmd, ...args]); return '{"ok":true}'; });
  assert.deepEqual(gh.get('pulls/1'), { ok: true });
  assert.deepEqual(seen[0], ['node', 'scripts/gh-read.mjs', 'api', `repos/${REPO}/pulls/1`]);
  assert.throws(() => gh.write(['pr', 'merge', '1']), /STAPLE_GH/, 'a read-only route is never a write route');
  const both = [];
  const g2 = github({ STAPLE_GH_READ: 'node r.mjs', STAPLE_GH: 'node gh-as.mjs Marley gh' }, (cmd, args) => { both.push([cmd, ...args]); return '{}'; });
  g2.get('issues/1'); g2.write(['pr', 'comment', '1']);
  assert.deepEqual(both.map(c => c.slice(0, 2)), [['node', 'r.mjs'], ['node', 'gh-as.mjs']], 'reads via the reader, writes via the agent identity');
});

test('one release a day: a second release the same UTC day is refused, the next day is not', () => {
  const today = '2026-12-19T16:30:00Z';
  const same = ready({ today, earlier: [{ number: 5, hotfix: false, live: 'Mack, 2026-12-19 15:00Z, for abc' }] });
  assert.ok(same.some(p => p.startsWith('one release a day: Release 5')));
  const next = ready({ today: '2026-12-20T09:00:00Z', earlier: [{ number: 5, hotfix: false, live: '2026-12-19 15:00Z' }] });
  assert.ok(!next.some(p => p.startsWith('one release a day')));
  const hotfixToday = ready({ today, earlier: [{ number: 1, hotfix: true, live: '2026-12-19 10:00Z' }] });
  assert.ok(!hotfixToday.some(p => p.startsWith('one release a day')));
  assert.equal(liveAt('Mack, 2026-12-19 15:00Z, for abc'), '2026-12-19T15:00Z');
});
