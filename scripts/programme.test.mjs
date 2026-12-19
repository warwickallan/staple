// Tests for scripts/programme.mjs (GH-215): each rule refuses what it should and allows what it should.
// Run: node --test scripts/programme.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DISK, diskCheck, diskProblems, readFree, removableItems, sizeInWsl, sizeOfPath } from './disk-room.mjs';
import { BLOCKERS, RULES, briefText, checkProblems, doneWhen, family, github, inApp, issueProblems, modelFamily, prProblems, liveAt, readyProblems, releaseBuilders, releaseOf, releaseProblems, riskOf, rulesText, sameChanges, wordsOnly, yesProblems } from './programme.mjs';
import { REPO as READ_REPO, get as ghGet, main as ghReadMain, readPath } from './gh-read.mjs';
import { REPO } from './programme.mjs';
import { REPOS, agentsNamed, ciProblems, issueOf, main, parseTarget, stackProblems } from './programme.mjs';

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

// ---- GH-262: the FusionOSv2 repos, under the same rules ----
const BRAIN = 'FusionOSv2/brain', APP = 'FusionOSv2/staple-app';

test('GH-262 Done when 1: brief, pr and merge take "<owner/name>#<n>" for the allow-listed repos; a plain number is still staple', () => {
  assert.deepEqual(parseTarget('12'), { repo: REPO, number: 12 });
  assert.deepEqual(parseTarget('FusionOSv2/brain#5'), { repo: BRAIN, number: 5 });
  assert.deepEqual(parseTarget('fusionosv2/Staple-App#3'), { repo: APP, number: 3 });
  assert.deepEqual(parseTarget('brain#7'), { repo: BRAIN, number: 7 });
  for (const bad of ['other/brain#5', 'FusionOSv2/other#1', 'brain#', '#5', 'brain#5x', '../x#1', '']) assert.equal(parseTarget(bad), null, bad);
  assert.deepEqual(Object.keys(REPOS).sort(), [APP, BRAIN, REPO].sort());
  // Their issues live in staple: GH-<n> or an explicit staple reference; a bare "#n" there is that repo's own issue.
  assert.equal(issueOf({ title: 'GH-259: rebuild', body: '' }, BRAIN), 259);
  assert.equal(issueOf({ title: 'x', head: { ref: 'gh-261-lens' }, body: '' }, BRAIN), 261);
  assert.equal(issueOf({ title: 'x', body: 'Requirement: https://github.com/warwickallan/staple/issues/260' }, BRAIN), 260);
  assert.equal(issueOf({ title: 'x', body: 'Part of #5' }, BRAIN), null);
  assert.equal(issueOf({ title: 'x', body: 'Part of #5' }), 5, 'in staple a bare #n is still its own issue');
});

test('GH-262 Done when 1: the same checks (verdict at the head SHA, checker allowed for the risk, Built by) apply there; risk starts at normal', () => {
  const low = issue({ labels: ['type:tool', 'risk:low', 'ready-to-build'] });
  assert.equal(riskOf({ files: ['src/core/x.mjs'], issue: low, repo: BRAIN }), 'normal', 'a risk:low label cannot take a governed repo below normal');
  assert.equal(riskOf({ files: ['migrations/005.sql'], issue: low, repo: BRAIN }), 'high');
  assert.equal(riskOf({ files: ['.github/workflows/build.yml'], issue: low, repo: APP }), 'high');
  assert.equal(riskOf({ files: ['app/src/main/x.kt'], issue: low, repo: APP }), 'normal');
  assert.equal(riskOf({ files: ['src/core/x.mjs'], issue: low, repo: BRAIN, comments: [say('Risk: low', 'warwickallan')] }), 'low', 'only Warwick lowers it');
  // App files there aren't released through staple milestones.
  assert.deepEqual(prProblems(job({ files: ['app/src/main/x.kt'], repo: APP })), []);
  has(prProblems(job({ files: ['app/src/main/x.kt'], repo: APP, pr: pr({ body: 'no line' }) })), /Built by/);
  const c = (comments, o = {}) => checkProblems({ ...job({ files: ['app/src/main/x.kt'], ...o }), comments, repo: APP });
  assert.deepEqual(c([verdict('PASS', '', 'Gravity')]), []);
  has(c([]), /no checker/);
  has(c([verdict('PASS', '', 'Gravity', OLD.slice(0, 8))]), /older version/);
  has(c([verdict('PASS', '', 'Veritas')]), /both claude/);
  assert.deepEqual(c([verdict('PASS', '', 'Gravity')], { issue: issue({ labels: ['type:tool', 'risk:low', 'ready-to-build'] }) }), [], 'still checked at normal');
  has(checkProblems({ ...job({ files: ['src/x.mjs'] }), comments: [], repo: BRAIN }), /no checker/, 'risk:normal there always needs a checker');
  assert.throws(() => riskOf({ files: [], repo: 'other/repo' }), /not a repo these rules govern/);
  assert.match(briefText({ ...job(), repo: BRAIN }), /^CHECK of FusionOSv2\/brain PR 3 /);
});

test('GH-262 Done when 2: a relayed verdict counts only if it starts "Cross-family check" and names the checker, not the relayer', () => {
  const c = comments => checkProblems({ ...job({ files: ['src/x.mjs'] }), comments, repo: APP });
  const relay = (body) => say(body, 'marley-wa[bot]');
  const at = `at \`${SHA.slice(0, 8)}\``;
  assert.deepEqual(c([relay(`Cross-family check (Gravity, ${at}): **PASS**\nRelayed by Marley; Gravity can't reach this repo.`)]), [], 'a relay naming the checker counts, as the checker');
  has(c([relay(`Relaying Gravity's verdict:\nCross-family check (Gravity, ${at}): **PASS**`)]), /no checker/, 'not first: it does not count');
  has(c([relay(`Gravity says: Cross-family check (Gravity, ${at}): **PASS**`)]), /no checker/);
  has(c([relay(`Cross-family check (Marley for Gravity, ${at}): **PASS**`)]), /names marley and gravity/);
  has(c([relay(`Cross-family check (Gravity via Marley, ${at}): **PASS**`)]), /names gravity and marley/);
  has(c([relay(`Cross-family check (Marley, ${at}): **PASS**`)]), /both claude/, 'naming the relayer makes it the relayer\'s own check');
  assert.deepEqual(agentsNamed('Gravity / Antigravity / Gemini 4'), ['gravity'], 'Antigravity is a product, not a second agent');
  assert.deepEqual(agentsNamed('Veritas, fresh'), ['veritas']);
});

test('GH-262 Done when 3: a stacked PR refuses to merge until its base PR has merged', () => {
  const stacked = { number: 5, base: { ref: 'gh-258-canonicaliser' } };
  assert.deepEqual(stackProblems({ pr: { base: { ref: 'main' } } }), []);
  has(stackProblems({ pr: stacked, basePrs: [{ number: 3, state: 'open', merged_at: null }] }), /stacked on PR 3 \(gh-258-canonicaliser\), which hasn't merged/);
  has(stackProblems({ pr: stacked, basePrs: [{ number: 3, state: 'closed', merged_at: '2026-12-20T00:00:00Z' }] }), /PR 3, has merged: retarget this PR to main/);
  has(stackProblems({ pr: stacked, basePrs: [] }), /not a PR to main/);
  assert.deepEqual(stackProblems({ pr: { base: { ref: 'trunk' } }, defaultBranch: 'trunk' }), []);
});

test('GH-262 Done when 4: a repo with no CI needs the checker\'s own test run on the PASS; the others need their CI', () => {
  const c = rest => checkProblems({ ...job({ files: ['src/x.mjs'] }), comments: [verdict('PASS', rest, 'Gravity')], repo: BRAIN });
  has(c('Looks good.'), /FusionOSv2\/brain has no CI, so the PASS must state the checker's own test run on a "Ran:" line/);
  has(c('Ran:'), /"Ran:" line/, 'an empty Ran: line is not a run');
  assert.deepEqual(c('Ran: npm test, 115/115 pass'), []);
  assert.deepEqual(checkProblems({ ...job({ files: ['app/x.kt'] }), comments: [verdict('PASS', 'Looks good.', 'Gravity')], repo: APP }), [], 'a repo with CI relies on its CI');
  assert.match(briefText({ ...job(), repo: BRAIN }), /has no CI: run its tests yourself/);
  assert.doesNotMatch(briefText({ ...job(), repo: APP }), /has no CI/);
  assert.deepEqual(ciProblems(BRAIN, { status: 'no CI', runs: [] }), []);
  has(ciProblems(APP, { status: 'no CI', runs: [] }), /CI is no CI/);
  assert.deepEqual(ciProblems(APP, { status: 'PASS', runs: [{}] }), []);
  has(ciProblems(REPO, { status: 'PASS', name: 'build', runs: [{}] }), /the gate is PASS/, 'staple still needs its gate job');
  assert.deepEqual(ciProblems(REPO, { status: 'PASS', name: 'staple-gate / gate', runs: [{}] }), []);
});

test('GH-262 Done when 5: writes go through the caller\'s own identity, told which repo, and never as Warwick', () => {
  const seen = [], run = (cmd, args) => { seen.push([cmd, ...args]); return '{}'; };
  const env = { STAPLE_GH: 'node C:/x/85-gh-as.mjs Marley gh', STAPLE_GH_READ: 'node scripts/gh-read.mjs' };
  const brain = github(env, run, BRAIN);
  brain.get('pulls/5'); brain.write(['pr', 'merge', '5', '-R', BRAIN]);
  assert.deepEqual(seen[0], ['node', 'C:/x/85-gh-as.mjs', 'Marley', '--repo', BRAIN, 'gh', 'api', `repos/${BRAIN}/pulls/5`], 'gh-read serves staple only, so reads use the agent too');
  assert.deepEqual(seen[1], ['node', 'C:/x/85-gh-as.mjs', 'Marley', '--repo', BRAIN, 'gh', 'pr', 'merge', '5', '-R', BRAIN]);
  github(env, run).write(['pr', 'merge', '1']);
  assert.deepEqual(seen[2], ['node', 'C:/x/85-gh-as.mjs', 'Marley', 'gh', 'pr', 'merge', '1'], 'staple is unchanged');
  assert.throws(() => github({}, run, BRAIN).write(['pr', 'merge', '5']), /STAPLE_GH/);
  assert.throws(() => github(env, run, 'evil/repo'), /not a repo these rules govern/);
});

test('GH-262: merge of a brain PR goes through every rule and merges with the agent identity at the head SHA', () => {
  const head = SHA, writes = [], logs = [], real = console.log;
  const staple = { repo: REPO, get: p => (p === 'issues/259' ? issue({ number: 259 }) : null), list: () => [], write: () => { throw new Error('staple write'); } };
  const brainPr = { number: 5, title: 'GH-259: rebuild', body: 'Built by: Keel / Claude Code / claude-opus-5-5', state: 'open', draft: false, changed_files: 1, created_at: '2026-12-19T18:00:00Z', head: { sha: head, ref: 'gh-259-rebuild' }, base: { ref: 'main', repo: { default_branch: 'main' } } };
  const brain = (comments, base = brainPr.base, basePrs = []) => ({
    repo: BRAIN,
    get: p => (p === 'pulls/5' ? { ...brainPr, base } : null),
    list: p => (p.startsWith('pulls/5/files') ? [{ filename: 'src/core/rebuild.mjs' }] : p.startsWith('issues/5/comments') ? comments : p.startsWith('commits/') ? [] : p.startsWith('pulls?state=all&head=') ? basePrs : p.startsWith('pulls?') ? [brainPr] : []),
    write: args => { writes.push(args); return ''; },
  });
  const pass = say(`Cross-family check (Carbon, at \`${head.slice(0, 8)}\`): **PASS**\nRan: npm test, 115/115 pass`, 'carbon-wa[bot]');
  console.log = m => logs.push(String(m));
  try {
    assert.equal(main(['merge', 'brain#5'], staple, () => brain([pass], { ref: 'gh-258-canonicaliser', repo: { default_branch: 'main' } }, [{ number: 3, state: 'open' }])), 1);
    assert.match(logs.at(-1), /stacked on PR 3/);
    assert.equal(main(['merge', 'brain#5'], staple, () => brain([say(pass.body.replace(/\nRan:.*/, ''), 'carbon-wa[bot]')])), 1);
    assert.match(logs.at(-1), /Ran:/);
    assert.equal(writes.length, 0, 'nothing merged while refused');
    assert.equal(main(['merge', 'brain#5'], staple, () => brain([pass])), 0);
    assert.deepEqual(writes, [['pr', 'merge', '5', '-R', BRAIN, '--merge', '--match-head-commit', head]]);
    assert.match(logs.at(-1), /^FusionOSv2\/brain PR 5 merged\./);
  } finally { console.log = real; }
});

// ---- GH-278: the HP's disk ------------------------------------------------------------------------------------------
const GB = 1e9;
const fakeStatfs = free => () => ({ bavail: free / 4096, bsize: 4096 });
const diskFiles = () => {
  const dir = mkdtempSync(join(tmpdir(), 'disk-room-'));
  const put = (rel, bytes) => { const p = join(dir, rel); mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, Buffer.alloc(bytes)); };
  put('backups/r4.tar', 3000); put('backups/r5/data.bin', 2000); put('installs/old/app.bin', 1000); put('kept/live.bin', 9000);
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
};
const tree = dir => readdirSync(dir, { recursive: true }).sort().map(f => `${f}:${statSync(join(dir, f)).size}`);

test('GH-278 1: below the floor the release is refused with free and needed space; at or above it passes', () => {
  assert.equal(DISK.floorGb, 10, 'the floor is set in one place');
  const config = { wslDisk: 'C:\\wsl\\ext4.vhdx', removable: [] };
  const low = diskCheck({}, { load: () => ({ config }), statfs: fakeStatfs(4.75 * GB) });
  has(low, /only 4\.8 GB free on C:\\: a release needs about 7 GB and the floor is 10 GB/);
  assert.deepEqual(diskCheck({}, { load: () => ({ config }), statfs: fakeStatfs(10 * GB) }), [], 'exactly the floor is enough');
  assert.deepEqual(diskCheck({}, { load: () => ({ config }), statfs: fakeStatfs(42 * GB) }), []);
  assert.equal(readFree(config, fakeStatfs(5 * GB)).drive, 'C:\\', 'the drive that holds the WSL disk is measured');
});

test('GH-278 2: the refusal lists the keep-list items biggest first, and removes nothing', () => {
  const f = diskFiles();
  try {
    const before = tree(f.dir);
    const config = { wslDisk: join(f.dir, 'ext4.vhdx'), removable: [
      { label: 'old installs', path: join(f.dir, 'installs') }, { label: 'old backups', path: join(f.dir, 'backups') },
      { label: 'gone', path: join(f.dir, 'nothing-here') }, { label: 'test leftovers in WSL', wsl: '/tmp/leftovers' }] };
    const wslSize = p => (p === '/tmp/leftovers' ? 500 : null);
    const [msg] = diskCheck({}, { load: () => ({ config }), statfs: fakeStatfs(3 * GB), wslSize });
    const order = ['old backups', 'old installs', 'test leftovers in WSL'].map(l => msg.indexOf(l));
    assert.ok(order.every((i, k) => i > 0 && (k === 0 || i > order[k - 1])), msg);
    assert.match(msg, /Nothing was deleted/);
    assert.doesNotMatch(msg, /gone|kept/, 'missing paths and paths not on the keep-list are left out');
    assert.deepEqual(removableItems(config, { wslSize }).map(i => i.bytes), [5000, 1000, 500]);
    assert.deepEqual(tree(f.dir), before, 'no file was removed or changed');
    assert.equal(sizeOfPath(join(f.dir, 'nothing-here')), null);
    // WSL is asked with du, which only reads, and a failure counts as no figure.
    const calls = [];
    assert.equal(sizeInWsl('/x', (cmd, args) => { calls.push([cmd, ...args]); return '1234\t/x\n'; }), 1234);
    assert.deepEqual(calls, [['wsl.exe', '-e', 'du', '-sb', '--', '/x']]);
    assert.equal(sizeInWsl('/x', () => { throw new Error('no wsl'); }), null);
    has(diskProblems({ reading: { drive: 'C:\\', free: GB }, items: [] }), /none of the keep-list paths were found; ask Mack/);
  } finally { f.done(); }
});

test('GH-278 3: without a reading it refuses and asks Mack, never a silent pass', () => {
  has(diskCheck({ STAPLE_DISK_LOCAL: join(tmpdir(), 'no-such-disk-local.json') }), /no disk settings at .*Ask Mack before releasing/);
  has(diskCheck({}, { load: () => ({ config: {} }) }), /no "wslDisk" path.*Ask Mack/);
  has(diskCheck({}, { load: () => ({ config: { wslDisk: 'Q:\\ext4.vhdx' } }), statfs: () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); } }), /ENOENT.*Ask Mack/);
  has(diskCheck({}, { load: () => ({ config: { wslDisk: 'C:\\ext4.vhdx' } }), statfs: () => ({ bavail: undefined, bsize: 4096 }) }), /no free-space figure.*Ask Mack/);
  has(diskProblems({ reading: null }), /Ask Mack/);
});

test('GH-278: release and may-release both carry the disk refusal (real git, this repo\'s own HEAD)', () => {
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const rel = ms({ number: 2, title: 'Release 6: Next', description: `Purpose: p\nCommit: ${head}\nTested: Mack, 2026-12-30 10:00Z, for ${head}\nReviewed: Gravity, 2026-12-30 11:00Z, for ${head}\nYes: Warwick, chat, 2026-12-30 12:00Z, for ${head}` });
  const old = ms({ number: 1, state: 'closed', title: 'Release 5: Old', description: `Purpose: p\nCommit: ${head}\nLive: 2026-12-18 10:00Z` });
  const gh = { repo: REPO, get: () => null, write: () => { throw new Error('no writes'); },
    list: p => (p.startsWith('milestones?state=open') ? [rel] : p.startsWith('milestones') ? [old, rel] : p.startsWith('commits/') ? [{ name: 'package', conclusion: 'success' }] : []) };
  const short = () => diskProblems({ reading: { drive: 'C:\\', free: 4 * GB }, items: [] });
  const run = (args, disk) => { const logs = [], real = console.log; console.log = m => logs.push(String(m)); try { return { code: main(args, gh, undefined, disk), text: logs.join('\n') }; } finally { console.log = real; } };
  for (const args of [['may-release', head], ['release', '6', head]]) {
    const refused = run(args, short);
    assert.equal(refused.code, 1, refused.text);
    assert.match(refused.text, /only 4\.0 GB free on C:/);
    assert.doesNotMatch(run(args, () => []).text, /GB free/, 'enough room: no disk line');
  }
  assert.match(rulesText(), /under 10 GB free/);
});
