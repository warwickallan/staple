// Tests for scripts/programme.mjs (GH-215): each rule refuses what it should and allows what it should.
// Run: node --test scripts/programme.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DISK, WSL_SCRIPT, diskCheck, diskProblems, parseLxss, parseWslReport, plan, toMnt } from './disk-room.mjs';
import { BLOCKERS, RULES, briefText, builderOf, checkProblems, doneWhen, family, github, heldBack, inApp, issueProblems, modelFamily, liveProblems, prProblems, routeOf, riskOf, rulesText, sameChanges, shipsWords, wordsOnly } from './programme.mjs';
import { REPO as READ_REPO, get as ghGet, main as ghReadMain, readPath } from './gh-read.mjs';
import { answeredYes } from './go-live-approval.mjs';
import { REPO } from './programme.mjs';
import { meansToClose, closingProblems, commitClosingProblems, mergeSubject, ciOn, clock, REPOS, ISSUE_REPOS, NO_ISSUE_LABELS, cardHasNoIssueMark, findMismatches, formatMismatches, readBoard, compareTo, withoutBase, isTestFile, testsBeside, agentsNamed, buzz, callerEnv, ciProblems, dispatchProblems, dispatchText, issueOf, issueRef, main, mergedForIssue, parseTarget, prNamesIssue, readyPlan, switchOnProblems, stackProblems, whoMayCheck, RULES as PROGRAMME, nextFull, lastBoardPass, standingFail } from './programme.mjs';
import { listCards, parseBoardUrl, readToken } from './board-read.mjs';
import { OVERNIGHT_MAX_AGE_HOURS, OVERNIGHT_TASKS, checkOvernight, evaluateOvernightTasks, formatOvernight, formatOvernightAlerts, latestMemoryFindingsCount, parseCsvLine, parseSchtasksCsv, parseSchtasksDate } from './programme.mjs';

clock.now = () => Date.parse('2027-01-10T12:00:00Z');   // past every dated exception; a test that needs another day sets it
const SHA = 'a'.repeat(40), OLD = 'b'.repeat(40);
const issue = (o = {}) => ({ number: 9, state: 'open', title: 'T', labels: ['type:tool', 'risk:normal', 'ready-to-build'], body: '## Done when\n1. a\n2. b', ...o });
const pr = (o = {}) => ({ number: 3, body: 'Built by: Keel / Claude Code / claude-opus-5-5', head: { sha: SHA }, ...o });
const feature = (o = {}) => issue({ labels: ['type:feature', 'risk:normal', 'ready-to-build'], ...o });
const job = (o = {}) => ({ pr: pr(), files: ['carbon-buzz/x.mjs'], issue: issue(), ...o });
const has = (list, re) => assert.ok(list.some(p => re.test(p)), `${re} not in ${JSON.stringify(list)}`);
const say = (body, login = 'carbon-wa[bot]') => ({ body, user: { login } });
const verdict = (v, rest = '', who = 'Carbon, Gemini 3 Pro', sha = SHA.slice(0, 8)) => say(`Cross-family check (${who}, at \`${sha}\`): **${v}**\n${rest}`);

test('a PR that follows the rules passes; words-only needs nothing', () => {
  assert.deepEqual(prProblems(job()), []);
  assert.deepEqual(prProblems(job({ files: ['app/server/src/x.ts'], issue: feature() })), [], 'app work needs no milestone');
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
    [{ files: ['app/server/src/x.ts'] }, /changes the app, so #9 can't be tool work/],
    [{ files: ['app/pnpm-lock.yaml'] }, /changes the app, so #9 can't be tool work/],
    [{ issue: issue({ state: 'closed' }) }, /is closed/],
    [{ issue: issue({ body: 'no list' }) }, /no "Done when"/],
    [{ issue: issue({ body: `## Done when\n${'1. x\n'.repeat(RULES.maxDoneWhen + 1)}` }) }, /the most is 5/],
    [{ pr: pr({ body: 'Built by:' }) }, /Built by/],
    [{ issue: issue({ labels: ['type:tool', 'risk:high', 'ready-to-build'] }) }, /Way back/],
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

// GH-604: skills and agents' instructions are copied into the build as they are, so changing one changes the app.
test('words that ship in the build are an app change, and an ordinary page is not', () => {
  const ships = ['app/skills/agentmail/SKILL.md', 'app/server/src/onboarding-assets/ceo/AGENTS.md', 'app/server/src/services/scripts/v9/instructions.md', 'app/server/src/built-ins/agents/summarizer/routines/a.md', 'app/packages/skills-catalog/catalog/bundled/a/SKILL.md', 'app/packages/adapters/hermes/skills/a/SKILL.md', 'app/ui/public/fonts/LICENSE.md', 'app/packages/shared/src/cliplab/PROVENANCE.md'];
  const pages = ['app/doc/x.md', 'app/README.md', 'app/skills-releases/paperclip/v0/SKILL.md', 'app/packages/db/README.md', 'app/packages/teams-catalog/catalog/a/TEAM.md', 'app/server/src/modules/README.md', 'app/.agents/skills/a/SKILL.md', 'docs/skills/x.md', 'skills/bank/SKILL.md'];
  for (const f of ships) {
    assert.deepEqual([shipsWords(f), inApp(f), wordsOnly([f])], [true, true, false], f);
    const r = routeOf({ files: [f], issue: feature() });
    assert.deepEqual([r.route, r.needsYes], ['careful', []]);
    has(r.why, /^changes a skill or instructions that ship in the build/);
    has(prProblems({ pr: { title: 't', body: 'b' }, files: [f], issue: null }), /names no issue/);
  }
  for (const f of pages) assert.deepEqual([shipsWords(f), inApp(f), wordsOnly([f])], [false, false, true], f);
  assert.equal(wordsOnly([...pages, ships[0]]), false, 'one that ships is enough');
  assert.equal(routeOf({ files: ['app/server/src/services/a.ts', ships[0]], issue: feature() }).route, 'careful', 'a server file beside it changes nothing');
});

// GH-639: every change goes live by itself; the script says which are ordinary, which are careful, and which need a yes.
const SCREEN = ['app/ui/src/components/IssueRow.tsx', 'app/server/src/services/issue-display-status.ts'];
const plain = feature;
test('the script says which route a change takes', () => {
  const at = (files, o = {}) => routeOf({ files, issue: plain(), ...o });
  assert.deepEqual(at(SCREEN), { route: 'quick', why: [], needsYes: [] });
  assert.deepEqual(at([...SCREEN, 'app/doc/agent-permission-defaults.md', 'app/server/src/__tests__/issues.test.ts', 'scripts/board-sync.mjs', 'jarvis/gui/package.json']), { route: 'quick', why: [], needsYes: [] }, 'pages, tests and tools are not in the app');
  for (const f of [['scripts/a.mjs'], ['app/doc/x.md'], ['app/server/src/x.test.ts'], []]) assert.equal(at(f).route, 'merge');
  assert.equal(at(SCREEN, { repo: 'FusionOSv2/staple-app' }).route, 'merge', 'the other apps ship on their own');
  const careful = (x, why, needsYes = []) => { assert.equal(x.route, 'careful'); has(x.why, why); assert.deepEqual(x.needsYes, needsYes); };
  for (const f of ['app/packages/db/src/schema/issues.ts', 'app/packages/plugins/x/migrations/001.ts', 'app/server/src/seed.sql']) careful(at([...SCREEN, f]), /^changes the database: /, ['the database']);
  for (const f of ['app/server/src/services/permissions.ts', 'app/server/src/routes/auth.ts', 'app/server/src/secrets/provider.ts', 'app/ui/src/pages/login.tsx', 'app/server/src/boardSession.ts']) careful(at([...SCREEN, f]), /^changes a guarded file: /, ['who can do what']);
  for (const f of ['app/package.json', 'app/server/package.json', 'app/pnpm-lock.yaml', 'app/pnpm-workspace.yaml', 'app/.npmrc', 'app/.nvmrc', 'app/patches/x.patch']) careful(at([...SCREEN, f]), /^changes a package or lock file: /, ['packages']);
  for (const labels of [['type:feature', 'risk:high'], ['type:hotfix', 'risk:normal']]) careful(at(SCREEN, { issue: plain({ labels }) }), /^high risk$/);
  careful(at(SCREEN, { issue: plain({ labels: ['type:upgrade', 'risk:normal'] }) }), /update of Paperclip's own/, ["Paperclip's own version"]);
  careful(at([...SCREEN, '.github/workflows/a.yml']), /^high risk$/);
  careful(at(SCREEN, { issue: null }), /names no issue/);
  careful(at([...SCREEN, 'app/package.json'], { comments: [say('Risk: low', 'warwickallan')] }), /package or lock file/, ['packages']);
  careful(at(['app/scripts/build.sh']), /can't put in by itself/);
});
test('GH-639: a permission change no file shows is said on a "Permissions:" line, and then needs a yes', () => {
  const at = (body, comments = []) => routeOf({ pr: pr({ body }), files: SCREEN, issue: plain(), comments });
  for (const none of ['', 'Permissions: none', '**Permissions:** No change', 'Permissions: unchanged']) assert.equal(at(none).route, 'quick', none);
  for (const change of ['no longer needs a signed-in person', 'None of the old limits apply', 'No: agents may approve']) assert.deepEqual(at(`Permissions: ${change}`).needsYes, ['who can do what'], change);
  const said = at('Permissions: only a person can answer');
  assert.deepEqual([said.route, said.needsYes, said.why], ['careful', ['who can do what'], ['changes who can do what: only a person can answer']]);
  assert.deepEqual(at('Permissions: none', [verdict('PASS', 'Permissions: agents can now close cards')]).needsYes, ['who can do what'], "the builder's none never undoes the checker's");
  assert.equal(at('', [verdict('FAIL', 'Permissions: agents can now close cards'), verdict('PASS', 'Permissions: none')]).route, 'quick', 'once put right, the checker says so');
  assert.equal(at('', [say('Permissions: everything', 'stranger')]).route, 'quick', 'a stranger counts for nothing');
  const asks = files => /does it loosen who can do what\?/.test(briefText({ pr: pr(), files, issue: plain() }));
  assert.equal(asks(SCREEN), true); assert.equal(asks(['scripts/a.mjs']), false);
});
test('GH-639: on the careful route a PASS says what changes about who can do what, and silence is not "none"', () => {
  const at = (comments, labels = ['type:feature', 'risk:high']) => checkProblems({ ...job({ files: SCREEN, issue: plain({ labels }) }), comments });
  has(at([verdict('PASS')]), /no "Permissions:" line/);
  has(at([say('Permissions: none', 'keel-wa[bot]'), verdict('PASS')]), /no "Permissions:" line/, 'the builder cannot say it for the checker');
  has(at([verdict('PASS'), say('Permissions: none', 'keel-wa[bot]')]), /no "Permissions:" line/);
  assert.deepEqual(at([verdict('PASS', 'Permissions: none')]), []);
  assert.deepEqual(at([verdict('PASS'), say('Permissions: none')]), [], 'the same checker may add it after');
  assert.deepEqual(at([verdict('PASS')], ['type:feature', 'risk:normal']), [], 'a quick change stays as it was');
});
test('GH-639: the brief shows what Warwick said yes to, and asks whether it still describes the change', () => {
  const x = { pr: pr({ body: 'Permissions: only a person can answer' }), files: SCREEN, issue: plain() }, asked = ['May only a signed-in person answer?'];
  const brief = briefText({ ...x, asked });
  for (const t of ['Already answered yes:\nMay only a signed-in person answer?', `Does that still describe this change at \`${SHA.slice(0, 8)}\``, 'FAIL it on "done-when"', 'exactly "Permissions: none"']) assert.ok(brief.includes(t), t);
  const again = briefText({ ...x, asked, comments: [verdict('FAIL', 'Blocks: leak: y', 'Carbon', OLD.slice(0, 8))], fix: [], ci: [] });
  assert.match(again, /^RE-CHECK[\s\S]*Already answered yes:/, 'after a fix too');
  assert.match(briefText(x), /no answer was found here/);
  assert.doesNotMatch(briefText({ pr: pr(), files: SCREEN, issue: plain() }), /answered yes|no answer was found/);
});
test('GH-639: the brief command looks up the answer for this very PR, and says so when it cannot look', async () => {
  const gh = { repo: REPO, write: () => { throw new Error('no writes'); },
    get: p => ({ 'pulls/5': { ...pr({ body: 'Built by: Keel\nPart of #9\nPermissions: only a person can answer' }), number: 5, title: 'GH-9: Who answers', changed_files: 1 }, 'issues/9': plain() })[p] ?? null,
    list: p => (p.endsWith('/files') ? [{ filename: 'app/ui/src/a.tsx' }] : []) };
  const brief = async answered => {
    const logs = [], real = console.log; console.log = m => logs.push(String(m));
    try { assert.equal(await main(['brief', '5'], gh, undefined, undefined, undefined, undefined, null, undefined, undefined, undefined, answered), 0); return logs.join('\n'); } finally { console.log = real; }
  };
  const note = { state: 'for that one time', answer: 'yes', question: 'May the change to who answers go live?', covers: 'PR 5 going live by itself' };
  assert.match(await brief(async number => answeredYes(number, [note])), /Already answered yes:\nMay the change to who answers go live\?/);
  assert.match(await brief(async () => []), /no answer was found here/);
  const shut = await brief(async () => { throw new Error('no list'); });
  assert.match(shut, /the list of answers couldn't be read here/); assert.doesNotMatch(shut, /no answer was found/);
});
test('GH-639: ready finds a checker for a careful change, whoever built it, and after a FAIL too', () => {
  const careful = { risk: 'high', files: ['app/server/src/services/recovery/service.ts'], issueOver: { labels: ['type:feature', 'risk:high', 'ready-to-build'] } };
  for (const built of ['Carbon (Gemini)', 'Keel (Opus)']) for (const comments of [[], [verdict('FAIL', 'Blocks: leak: y', 'Carbon', OLD.slice(0, 8))]]) {
    const x = readyCase({ ...careful, built, comments }), r = x.go('--as', 'Keel');
    assert.equal(r.code, 0, `${built}: ${r.text}`); assert.match(x.room.at(-1) ?? '', /^@\w+ ready to check:.*Risk HIGH/, built);
  }
  const named = readyCase({ ...careful, built: 'Carbon (Gemini)' }), r = named.go('--as', 'Carbon', '--to', 'Veritas');
  assert.equal(r.code, 0, r.text); assert.match(named.room.at(-1), /^@Veritas ready to check:/);
});
test('GH-639: an older PASS with no "Permissions:" line still answers its FAILs; only the line is missing', () => {
  const fail = sha => verdict('FAIL', 'Blocks: leak: y', 'Gravity', sha), pass = verdict('PASS', 'Ran: the tests', 'Gravity');
  const comments = [fail(OLD.slice(0, 8)), fail(OLD.slice(0, 8)), pass];
  const x = { ...job({ files: SCREEN, issue: plain({ labels: ['type:feature', 'risk:high'] }) }), comments };
  assert.equal(standingFail(x), null); assert.match(briefText(x), /^CHECK/, 'not a re-check of what was answered');
  assert.ok(standingFail({ ...x, comments: comments.slice(0, 2) }), 'an unanswered FAIL still stands');
  const c = readyCase({ risk: 'high', files: SCREEN, comments, issueOver: { labels: ['type:feature', 'risk:high', 'ready-to-build'] } }), r = c.go('--as', 'Keel');
  assert.equal(r.code, 1); assert.match(r.text, /no "Permissions:" line: the checker adds/); assert.doesNotMatch(r.text, /failed 2 times/); assert.equal(c.room.length, 0);
  assert.deepEqual(checkProblems({ ...x, comments: [...comments, say('Permissions: none')] }), [], 'the line alone settles it');
});
test('GH-639: a careful change always has a checker from another provider', () => {
  for (const f of ['app/package.json', 'app/scripts/build.sh', 'app/skills/a/SKILL.md', 'app/server/src/services/permissions.ts']) {
    assert.equal(riskOf({ files: [f], issue: plain() }), 'high', f);
    has(checkProblems({ ...job({ files: [f], issue: plain() }), comments: [verdict('PASS', 'Ran: unit', 'Veritas, fresh')] }), /another provider/);
  }
  assert.equal(riskOf({ files: SCREEN, issue: plain() }), 'normal');
});
test('GH-639: a change that needs a yes prints the one question to ask, and no other change does', () => {
  const x = routeOf({ files: ['app/pnpm-lock.yaml'], issue: plain() }), warned = heldBack(x, pr());
  assert.match(warned, /^WARNING: this needs Warwick's yes, because it changes packages\. Ask once, and hold the merge until there is a yes/);
  assert.match(warned, /\nMay PR 3 go live\?\nPR 3 goes on the live Staple board\. It changes packages\.\n/);
  for (const files of [SCREEN, ['scripts/a.mjs'], ['app/skills/a/SKILL.md']]) assert.equal(heldBack(routeOf({ files, issue: plain() }), pr()), null);
});

const tested = (o = {}) => say(`Tested: Mack, 2027-01-02 10:00Z, for ${o.sha ?? SHA}`, o.by ?? 'mack-wa[bot]');
const quick = (o = {}) => ({ number: 5, files: SCREEN, route: 'quick', why: [], needsYes: [], issue: 50, pr: pr(), comments: [], ...o });
const risky = (o = {}) => quick({ number: 6, route: 'careful', why: ['high risk'], issue: 60, comments: [tested()], ...o });
const going = (merged, o = {}) => liveProblems({ files: SCREEN, sha: SHA, merged, ...o });
test('GH-639: a checked change goes live by itself, ordinary or careful, with no release', () => {
  assert.deepEqual(going([quick()]), []);
  assert.deepEqual(going([quick(), quick({ number: 7, issue: 70 })]), [], 'ordinary ones merged close together');
  assert.deepEqual(going([risky()]), []);
  assert.deepEqual(going([quick(), risky()]), [], 'what was merged before it is under it');
  has(going([quick({ problems: ['no checker'] })]), /^PR 5: no checker$/);
  has(going([quick()], { loose: ['commit "x" came from no PR'] }), /came from no PR/);
  has(going([quick({ files: ['scripts/a.mjs'], route: 'merge' })]), /nothing in the app has changed/);
});
test('GH-639: a careful change needs a pass on the test copy, at the exact commit, by someone who did not build it', () => {
  for (const comments of [[], [tested({ sha: OLD })], [tested({ by: 'keel-wa[bot]' })], [tested({ by: 'stranger' })], [say('Tested: Mack, for ' + SHA, 'mack-wa[bot]')]]) {
    has(going([risky({ comments })]), /no pass on the test copy.*comment on PR 6/);
    assert.deepEqual(going([risky({ comments })], { testCopy: true }), [], 'the test copy is where it is tried');
  }
});
test('GH-639: nothing overtakes a careful change that is merged and not live, except a fix for it', () => {
  for (const next of [quick({ number: 7, issue: 70 }), risky({ number: 7, issue: 70 }), quick({ number: 7, issue: null })]) has(going([risky(), next]), /^PR 6 takes the careful route \(high risk\), so it goes first, by itself$/);
  has(going([risky(), quick({ number: 7, issue: 70 })], { testCopy: true }), /goes first/, 'on the test copy too, so what is tried is what goes live');
  assert.deepEqual(going([risky(), quick({ number: 7, issue: 60 })]), [], 'its own fix goes with it');
  assert.deepEqual(going([risky(), quick({ number: 7, issue: 70 }), quick({ number: 8, issue: 60 })]), [], 'so a faulty one never blocks live for good');
  has(going([risky(), quick({ number: 8, issue: 60 }), quick({ number: 9, issue: 90 })]), /^PR 6 .* goes first/);
});
test('GH-639: what really changed counts, not only what the PRs say', () => {
  has(going([quick()], { files: [...SCREEN, 'app/package.json'] }), /^changes a package or lock file/);
  has(going([risky()], { files: [...SCREEN, 'app/package.json'] }), /^this changes a package or lock file.*no PR in it says so/);
  has(going([risky({ needsYes: ['the database'] })], { files: [...SCREEN, 'app/package.json'] }), /^this changes a package or lock file/, 'a yes for the database is not one for packages');
  assert.deepEqual(going([risky({ needsYes: ['packages'] })], { files: [...SCREEN, 'app/package.json'] }), []);
});
test('GH-639: the rules name no release, milestone, or one a day', () => {
  const rules = rulesText();
  assert.match(rules, /There are no releases \(Warwick, 1 Jan 2027: "I do not want any more releases/);
  assert.doesNotMatch(rules.replace(/There are no releases \(.*/, ''), /\breleases?\b|milestone|a day/i);
  for (const kept of ['another provider', 'tried on the test copy', 'back up the data first', 'looks at it there', 'Nothing overtakes', 'A yes is still needed for the database, permissions, packages', 'older version back needs Warwick']) assert.ok(rules.includes(kept), kept);
});

test('parsers', () => {
  assert.equal(doneWhen('**Done when**\n1. a\n   - sub\n2. b\n## Notes\n- c'), 2);
  assert.equal(doneWhen('## Acceptance / proof\nprose only'), 0);
  assert.equal(doneWhen('## Finished when\n1. a\n2. b\n3. c\n4. d'), 4);
  assert.equal(doneWhen('**Done means**\n1. a\n2. b'), 2);
  assert.equal(doneWhen('## Finish line\n1. a'), 1);
  assert.equal(doneWhen('text'), null);
  assert.equal(family('Gravity / Antigravity / Claude Opus'), 'claude');
  assert.equal(family('Carbon / Antigravity'), 'gemini');
  assert.equal(inApp('app/server/src/__tests__/a.ts'), false);
  assert.equal(inApp('app/packages/plugins/x/src/worker.ts'), true);
});

test('it never writes as Warwick, and the printed rules use the live limits', () => {
  assert.throws(() => github({}, () => '').write(['pr', 'merge', '1']), /STAPLE_GH/);
  for (const n of [`1 to ${RULES.maxDoneWhen}`, 'as many PRs as it needs', 'goes into use when it merges', 'new chat', ...BLOCKERS]) assert.ok(rulesText().includes(n), n);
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
  assert.deepEqual(c([failed[0], verdict('PASS', '', 'Carbon, Gemini 3 Pro')]), [], 'a re-check at this commit counts without the word (Warwick, 27 Dec)');
  has(c([failed[0], verdict('PASS', '', 'Carbon, Gemini 3 Pro', OLD.slice(0, 8))]), /older version/, 'but never one for an older commit');
  has(checkProblems({ ...job(), comments: [failed[0], verdict('PASS', '', 'Carbon, Gemini 3 Pro')], repo: 'FusionOSv2/cap' }), /fresh session/, 'CAP keeps its rule');
  assert.deepEqual(c([failed[0], verdict('PASS', '', 'Carbon, Gemini 3 Pro, fresh re-check')]), []);
});

test('the checker who wrote the patch may confirm it, unchanged, without a fresh session (staple-app PR 4, 19 Dec)', () => {
  const patch = '```diff\n--- a/scripts/x.mjs\n+++ b/scripts/x.mjs\n@@ -1,2 +1,2 @@\n keep\n-old\n+new\n```';
  const failed = verdict('FAIL', `Blocks: now broken: x\n${patch}`, 'Carbon, Gemini 3 Pro', OLD.slice(0, 8));
  const applied = [{ filename: 'scripts/x.mjs', patch: '@@ -1,2 +1,2 @@\n keep\n-old\n+new' }];
  const on = repo => (comments, files = applied, compare = () => files) => checkProblems({ ...job(), comments, compare, repo }), c = on(REPO), cap = on('FusionOSv2/cap');
  const passed = (who = 'Carbon') => verdict('PASS', 'Ran: unit', who);
  for (const go of [c, cap]) assert.deepEqual(go([failed, passed()]), [], 'same checker, only its patch since the FAIL');
  // On CAP these still need a fresh session. Everywhere else the verdict names this commit, and that is what matters.
  for (const [why, ...x] of [['more than the patch', [failed, passed()], [{ ...applied[0], patch: applied[0].patch + '\n+more' }]],
    ['another checker is not the patch\'s author', [failed, passed('Gravity')]],
    ['posted by someone else', [failed, { ...passed(), user: { login: 'gravity-wa[bot]' } }]],
    ['no patch, no shortcut', [verdict('FAIL', 'Blocks: now broken: x', 'Carbon, Gemini 3 Pro', OLD.slice(0, 8)), passed()]],
    ['no compare, no shortcut', [failed, passed()], undefined, null]]) { has(cap(...x), /fresh session/, why); assert.deepEqual(c(...x), [], why); }
  has(c([failed, verdict('PASS', '', 'Carbon', OLD.slice(0, 8))]), /older version/, 'the confirming PASS must be at the head');
  has(c([failed, verdict('FAIL', 'Blocks: now broken: y', 'Carbon')]), /failed twice|checker failed it/, 'a confirming FAIL still fails');
  // A same-provider checker keeps its FAIL's standing: a fresh one may confirm; one that never was fresh may not.
  const vet = (who, rest = '') => say(`Cross-family check (${who}, at \`${OLD.slice(0, 8)}\`): **FAIL**\nBlocks: now broken: x\nRan: unit\n${patch}${rest}`, 'veritas-wa[bot]');
  const vetPass = say(`Cross-family check (Veritas, at \`${SHA.slice(0, 8)}\`): **PASS**`, 'veritas-wa[bot]');
  assert.deepEqual(c([vet('Veritas, fresh'), vetPass]), [], 'Veritas (claude) on Keel (claude): fresh FAIL, confirmed');
  has(c([vet('Veritas'), vetPass]), /fresh checker whose verdict says "fresh"/);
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
  has(checkProblems({ ...job(), comments: [verdict('FAIL', 'Blocks: leak: x', 'Carbon, Gemini 3 Pro', OLD.slice(0, 8)), verdict('PASS')], repo: 'FusionOSv2/cap' }), /fresh session/);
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

// ---- GH-262: the FusionOSv2 repos, under the same rules ----
const BRAIN = 'FusionOSv2/brain', APP = 'FusionOSv2/staple-app', MABEL = 'FusionOSv2/mabel';

test('GH-262 Done when 1: brief, pr and merge take "<owner/name>#<n>" for the allow-listed repos; a plain number is still staple', () => {
  assert.deepEqual(parseTarget('12'), { repo: REPO, number: 12 });
  assert.deepEqual(parseTarget('FusionOSv2/brain#5'), { repo: BRAIN, number: 5 });
  assert.deepEqual(parseTarget('fusionosv2/Staple-App#3'), { repo: APP, number: 3 });
  assert.deepEqual(parseTarget('brain#7'), { repo: BRAIN, number: 7 });
  for (const bad of ['other/brain#5', 'FusionOSv2/other#1', 'brain#', '#5', 'brain#5x', '../x#1', '']) assert.equal(parseTarget(bad), null, bad);
  assert.deepEqual(Object.keys(REPOS).sort(), [APP, BRAIN, MABEL, 'FusionOSv2/cap', 'FusionOSv2/cockpit', 'FusionOSv2/commercial', 'FusionOSv2/vault', REPO].sort(), 'GH-296 adds MABEL, GH-343 CAP, GH-449 the cockpit, GH-24 commercial and the vault; the list is still exact');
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
  // Their apps ship on their own.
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
// Fakes for every reading: the registry or the user's disk-local.json, the drive, the vhdx and the `du` report.
const GB = 1e9;
const GUID = '{11111111-2222-3333-4444-555555555555}';
const VHDX = `D:\\Users\\someone\\AppData\\Local\\wsl\\${GUID}\\ext4.vhdx`;
const REG = (distro = 'Ubuntu-24.04') => [
  'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss',
  'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss\\{99999999-0000-0000-0000-000000000000}',
  '    DistributionName    REG_SZ    docker-desktop', '    BasePath    REG_SZ    \\\\?\\D:\\elsewhere\\main', '    VhdFileName    REG_SZ    ext4.vhdx',
  `HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss\\${GUID}`,
  `    DistributionName    REG_SZ    ${distro}`, `    BasePath    REG_SZ    \\\\?\\${VHDX.replace(/\\ext4\.vhdx$/, '')}`, '    VhdFileName    REG_SZ    ext4.vhdx', ''].join('\r\n');
const I = '/home/paperclip/installs/', T = '/home/staple-test/', B = '/home/paperclip/backups/';
const ROWS = [['live-install', 2.9, 1, `${I}r4`], ['live-install', 2.9, 3, `${I}r5`], ['live-install', 2.9, 2, `${I}r6`], ['live-install', 2.9, 4, `${I}r7-trial`],
  ['live-backup', 0.04, 1, `${B}staple-full-1.tgz`], ['live-backup', 0.04, 3, `${B}staple-full-3.tgz`], ['live-backup', 0.05, 2, `${B}staple-full-2.tgz`],
  ['live-pre-backup', 0.04, 2, `${B}staple-pre-old.tgz`], ['live-pre-backup', 0.04, 8, `${B}staple-pre-new.tgz`],
  ['live-default', 2.3, 1, '/home/paperclip/.paperclip/instances/default'],
  ['live-instance-copy', 2.2, 1, '/home/paperclip/.paperclip/instances/default.old'], ['live-instance-copy', 2.1, 5, '/home/paperclip/.paperclip/instances/default.new'],
  ['test-install', 2.7, 1, `${T}installs/t4`], ['test-install', 2.7, 2, `${T}installs/t5`], ['test-install', 2.7, 3, `${T}installs/t6`],
  ['test-instance-copy', 0.2, 1, `${T}.paperclip/instances/default.rolledback`],
  ['test-artifact', 0.08, 1, `${T}artifact-in/aaa`], ['test-artifact', 0.08, 9, `${T}artifact-in/bbb`],
  ['test-checkout', 0.3, 1, `${T}staple-main`], ['test-leftover', 0.04, 1, '/r4b']];
const REPORT = ({ used = 42 * GB, pc = `${I}r6`, rows = ROWS, head = [] } = {}) => [
  `used\t${used}`, `pc\t${pc ?? ''}`, `testpc\t${T}installs/t6`, ...head,
  ...rows.map(([k, g, m, p]) => `${k}\t${g === null ? 'unknown' : Math.round(g * GB)}\t${m}\t${p}`), ''].join('\n');
const machine = ({ platform = 'win32', free = 4.7 * GB, vhdx = 47.5 * GB, reg = REG(), report = REPORT(), docker = 13.7 * GB, config = { wslDisk: VHDX }, fail = {} } = {}) => {
  const calls = [];
  const boom = code => { throw Object.assign(new Error('x'), { code }); };
  return { calls, deps: {
    platform, user: 'staple-test', home: '/home/staple-test',
    read: f => { calls.push({ read: f }); return config === null ? boom('ENOENT') : typeof config === 'string' ? config : JSON.stringify(config); },
    exec: (cmd, args, input) => { calls.push({ cmd, args, input }); if (fail[cmd]) boom(fail[cmd]); return cmd === 'reg.exe' ? reg : report; },
    statfs: d => { calls.push({ statfs: d }); if (fail.statfs) boom(fail.statfs); return { bavail: free, bsize: 1 }; },
    stat: p => { calls.push({ stat: p }); if (/docker_data/.test(p)) return docker === null ? boom('ENOENT') : { size: docker }; if (fail.stat) boom(fail.stat); return { size: vhdx }; },
  } };
};
const NEED = Math.round(2.9 * GB) + Math.round(2.3 * GB) + Math.round(0.04 * GB);   // pc install + live default + newest full backup

test('GH-278 1: only real free space counts; refused below need + margin with the figures; WSL slack shown, never counted', () => {
  assert.deepEqual([DISK.installGb, DISK.marginGb], [5.5, 3], 'set in one place');
  const today = machine();
  const [msg] = diskCheck({}, today.deps);
  assert.match(msg, /^only 4\.7 GB free on D:; a full install needs 5\.2 GB \(install 2\.9 \+ live instance copy 2\.3 \+ backup 0\.04\) plus a 3 GB margin\. Nothing was deleted/);
  assert.match(msg, /5\.5 GB {2}reusable inside WSL \(not counted\)/);
  assert.doesNotMatch(msg, /someone|1111/, 'no account name or distro id in the output');
  assert.deepEqual(today.calls.find(c => c.statfs), { statfs: 'D:\\' }, 'the drive comes from the registry, not a fixed C:');
  assert.deepEqual(diskCheck({}, machine({ free: NEED + 3 * GB }).deps), [], 'exactly need + margin passes');
  assert.equal(diskCheck({}, machine({ free: NEED + 3 * GB - 1 }).deps).length, 1, 'a byte less is refused');
  // Lots of reusable room inside WSL doesn't help: 7 GB free is short of 8.2, whatever the vhdx holds.
  has(diskCheck({}, machine({ free: 7 * GB, vhdx: 200 * GB, report: REPORT({ used: 10 * GB }) }).deps), /only 7\.0 GB free.*\n[\s\S]*190\.0 GB {2}reusable inside WSL \(not counted\)/);
  assert.equal(parseLxss(REG()), VHDX);
});

test('GH-278 2: Mack\'s keep-list, biggest first, unknown sizes never counted as 0, and it only reads', () => {
  const { removable } = plan(parseWslReport(REPORT()));
  const where = removable.map(i => i.where);
  for (const kept of [`${I}r6`, `${I}r7-trial`, `${B}staple-full-3.tgz`, `${B}staple-full-2.tgz`, `${B}staple-pre-new.tgz`,
    '/home/paperclip/.paperclip/instances/default.new', '/home/paperclip/.paperclip/instances/default', `${T}installs/t6`, `${T}installs/t5`, `${T}artifact-in/bbb`]) {
    assert.ok(!where.includes(kept), `${kept} is kept`);
  }
  for (const gone of [`${B}staple-full-1.tgz`, `${B}staple-pre-old.tgz`, '/home/paperclip/.paperclip/instances/default.old',
    `${T}.paperclip/instances/default.rolledback`, `${T}artifact-in/aaa`, `${T}staple-main`, '/r4b']) assert.ok(where.includes(gone), `${gone} is removable`);
  assert.deepEqual(where.slice(0, 3), [`${I}r5`, `${I}r4`, `${T}installs/t4`], 'biggest first (equal sizes newest first)');
  assert.ok(!plan(parseWslReport(REPORT({ rows: [...ROWS, ['test-leftover', 1, 1, '/home/paperclip/.paperclip/instances/default']] }))).removable.some(i => /instances\/default$/.test(i.where)), '`default` is never listed');
  // A size that couldn't be read is unknown: listed last with "?", never as 0, and never dropped.
  const odd = plan(parseWslReport(REPORT({ rows: [...ROWS, ['test-leftover', null, 1, `${T}r4-in`]] })));
  assert.deepEqual(odd.removable.at(-1), { label: 'test leftover', where: `${T}r4-in`, bytes: null });
  const m = machine({ free: 1 * GB, report: REPORT({ rows: [...ROWS, ['test-leftover', null, 1, `${T}r4-in`]] }) });
  const [msg] = diskCheck({}, m.deps);
  assert.match(msg, /\?\s+test leftover: \/home\/staple-test\/r4-in \(size unknown: no permission\)/);
  assert.match(msg, /13\.7 GB {2}Docker's disk on the same drive \(for information; not removable\)/);
  assert.doesNotMatch(diskCheck({}, machine({ free: 1 * GB, docker: null }).deps)[0], /Docker/);
  // Only reads: from Windows, the registry is queried and WSL runs the read-only script as root.
  assert.deepEqual(m.calls.filter(c => c.cmd).map(c => [c.cmd, ...c.args]), [['reg.exe', 'query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss', '/s'], ['wsl.exe', '-d', 'Ubuntu-24.04', '-u', 'root', '-e', 'bash', '-s']]);
  assert.equal(m.calls.find(c => c.cmd === 'wsl.exe').input, WSL_SCRIPT);
  assert.doesNotMatch(WSL_SCRIPT.replaceAll('2>/dev/null', '').replace(/live-install|test-install/g, ''), /\b(rm|rmdir|unlink|mv|cp|dd|truncate|tee|chmod|chown|ln|mkdir|touch|sed|find|xargs|eval|exec|sudo|apt|install|curl|wget)\b|>|\bsh\b|bash\s/, 'no command or redirect that could change a file');
});

test('GH-278 3: inside WSL as staple-test: no registry, no wsl.exe, no root; reads its own disk-local.json and /mnt/<drive>', () => {
  const locked = REPORT({ head: ['unreadable\t/home/paperclip'], rows: ROWS.filter(r => r[0].startsWith('test-')) });
  const m = machine({ platform: 'linux', report: locked });
  const [msg] = diskCheck({}, m.deps);
  assert.deepEqual(m.calls.find(c => c.read), { read: '/home/staple-test/.staple/disk-local.json' });
  assert.deepEqual(m.calls.find(c => c.statfs), { statfs: '/mnt/d' });
  assert.equal(m.calls.find(c => c.stat).stat, `/mnt/d/Users/someone/AppData/Local/wsl/${GUID}/ext4.vhdx`);
  assert.deepEqual(m.calls.filter(c => c.cmd).map(c => [c.cmd, ...c.args]), [['bash', '-s']], 'no reg.exe, no wsl.exe, no root');
  assert.match(msg, /^only 4\.7 GB free on D: \(\/mnt\/d\); a full install needs 5\.5 GB \(the default: the live install or instance couldn't be read as staple-test\) plus a 3 GB margin/);
  assert.match(msg, /not readable as staple-test, so not measured: \/home\/paperclip/);
  assert.match(msg, /old test install: \/home\/staple-test\/installs\/t4/, 'its own home is still listed');
  assert.deepEqual(diskCheck({}, machine({ platform: 'linux', report: locked, free: 8.5 * GB }).deps), [], 'default need + margin = 8.5 GB');
  assert.deepEqual(m.calls.find(c => c.read && c.read !== '/home/staple-test/.staple/disk-local.json'), undefined);
  diskCheck({ STAPLE_DISK_LOCAL: '/etc/x.json' }, m.deps);
  assert.ok(m.calls.some(c => c.read === '/etc/x.json'), 'STAPLE_DISK_LOCAL overrides');
  assert.equal(toMnt('C:\\a\\b.vhdx'), '/mnt/c/a/b.vhdx');
  assert.equal(toMnt('/mnt/e/x'), '/mnt/e/x');
  assert.equal(toMnt('/home/x'), null);
});

test('GH-278 4: a missing free-space reading, or not knowing where the disk is, refuses and asks Mack; never a silent pass', () => {
  const refused = (opts) => has(diskCheck({}, machine(opts).deps), /Ask Mack before installing/);
  refused({ fail: { 'reg.exe': 'ENOENT' } });
  refused({ reg: REG('Debian') });
  refused({ fail: { statfs: 'ENOENT' } });
  refused({ free: NaN });
  refused({ fail: { stat: 'ENOENT' } });                      // the disk moved
  refused({ platform: 'linux', config: null });               // no disk-local.json
  refused({ platform: 'linux', config: {} });                 // no wslDisk
  refused({ platform: 'linux', config: 'not json' });
  refused({ platform: 'linux', config: { wslDisk: '/home/x/ext4.vhdx' } });
  // WSL can't be measured: the need falls back to the default, still judged on the real free space.
  has(diskCheck({}, machine({ fail: { 'wsl.exe': 'ETIMEDOUT' } }).deps), /needs 5\.5 GB \(the default[\s\S]*not readable, so not measured: WSL \(could not be measured\)/);
  assert.deepEqual(diskCheck({}, machine({ fail: { 'wsl.exe': 'ETIMEDOUT' }, free: 9 * GB }).deps), []);
  has(diskProblems({ error: 'x' }), /x\)\. Ask Mack/);
});

test('GH-278 5: the real script in bash: an unreadable folder and a failed du count as unknown, never 0', { skip: process.platform === 'win32' && 'bash on Windows may be WSL itself; CI runs this on Linux' }, () => {
  const R = mkdtempSync(join(tmpdir(), 'disk-room-'));
  const put = (rel, bytes) => { const p = join(R, rel); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, Buffer.alloc(bytes)); };
  try {
    put('home/paperclip/installs/a/app.bin', 3000); put('home/paperclip/installs/b/app.bin', 1000);
    symlinkSync(join(R, 'home/paperclip/installs/a'), join(R, 'home/paperclip/pc'));
    put('home/paperclip/.paperclip/instances/default/db.bin', 2000); put('home/paperclip/backups/staple-full-1.tgz', 50);
    put('home/staple-test/installs/locked/secret.bin', 500); put('home/staple-test/artifact-in/x/a.bin', 10);
    const before = execFileSync('ls', ['-lAR', R], { encoding: 'utf8' });
    chmodSync(join(R, 'home/staple-test/installs/locked'), 0o000); chmodSync(join(R, 'home/staple-test/artifact-in'), 0o000);
    const r = parseWslReport(execFileSync('bash', ['-s'], { input: WSL_SCRIPT, encoding: 'utf8', env: { ...process.env, R } }));
    chmodSync(join(R, 'home/staple-test/installs/locked'), 0o755); chmodSync(join(R, 'home/staple-test/artifact-in'), 0o755);
    assert.ok(r.used > 0, 'df gave a used figure');
    assert.equal(r.pc, join(R, 'home/paperclip/installs/a'));
    const at = p => r.items.find(i => i.path === join(R, p));
    assert.ok(at('home/paperclip/installs/a').bytes >= 3000);
    assert.ok(at('home/paperclip/.paperclip/instances/default').bytes >= 2000);
    if (process.getuid?.() !== 0) {
      assert.equal(at('home/staple-test/installs/locked').bytes, null, 'a du that fails is unknown, not 0');
      assert.ok(r.unreadable.includes(join(R, 'home/staple-test/artifact-in')), 'an unreadable folder is reported');
    }
    assert.equal(execFileSync('ls', ['-lAR', R], { encoding: 'utf8' }), before, 'the script changed nothing');
  } finally { rmSync(R, { recursive: true, force: true }); }
});

test('GH-639: a full install checks the disk; a change that needs a yes goes nowhere without its own (a real, throwaway git repo)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'go-live-yes-')), was = process.cwd();
  const git = (...a) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t.local', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' }).trim();
  const commit = (s, f) => { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), s); git('add', '-A'); git('commit', '-qm', s); return git('rev-parse', 'HEAD'); };
  try {
    git('init', '-q');
    const live = commit('start', 'README.md'), now = commit('A lock (#5)', 'app/pnpm-lock.yaml'), asked = [];
    const comments = [verdict('PASS', 'Ran: unit\nPermissions: none'), tested({ sha: now }), say('Yes: GPT, a chat, 2027-01-02 10:00Z, for PR 5: packages', 'marley-wa[bot]'), say('Yes: GPT, made up', 'keel-wa[bot]')];
    const gh = { repo: REPO, write: () => { throw new Error('no writes'); },
      get: p => ({ 'pulls/5': { number: 5, title: 'GH-9: A lock', body: 'Built by: Keel', changed_files: 1, head: { sha: SHA }, merge_commit_sha: now, created_at: '2026-12-30T00:00:00Z' }, 'issues/9': plain() })[p] ?? null,
      list: p => (p.endsWith('/files') ? [{ filename: 'app/pnpm-lock.yaml' }] : p.endsWith('/comments') ? comments : p.startsWith('commits/') ? ['package', 'gate'].map(name => ({ name, status: 'completed', conclusion: 'success' })) : []) };
    const run = async (extra, disk, approval = async () => ({ reason: 'there is no go-live yes' })) => {
      const logs = [], real = console.log; console.log = m => logs.push(String(m)); process.chdir(dir);
      try { const code = await main(['may-go-live', now, '--live', live, ...extra], gh, undefined, disk, undefined, undefined, null, undefined, undefined, change => { asked.push(change); return approval(); }); return { code, text: logs.join('\n') }; }
      finally { console.log = real; process.chdir(was); }
    };
    const short = () => diskCheck({}, machine().deps), room = () => [], yes = async () => ({ source: 'Staple App approval q1 from Warwick', warnings: ['The matching App question is still open.'] });
    const full = await run(['--full-install'], short);
    assert.equal(full.code, 1); assert.match(full.text, /only 4\.7 GB free on D:/); assert.equal(asked.length, 0, full.text);
    const refused = await run(['--full-install'], room);
    assert.equal(refused.code, 1); assert.match(refused.text, /PR 5 changes packages, which needs a yes of its own: there is no go-live yes/);
    assert.deepEqual(asked, [{ number: 5, needs: ['packages'], yes: 'GPT, a chat, 2027-01-02 10:00Z, for PR 5: packages' }], "the builder's own line is never the yes");
    const allowed = await run([], short, yes);
    assert.equal(allowed.code, 0, allowed.text); assert.match(allowed.text, /question is still open[\s\S]*PR 5: go-live yes from Staple App approval q1 from Warwick\.[\s\S]*May go live\./, 'the small install needs no such room');
    const copy = await run(['--test-copy'], short);
    assert.equal(copy.code, 0, copy.text); assert.match(copy.text, /no leave to go live/); assert.equal(asked.length, 2, 'the test copy asks nobody');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('GH-604: may-go-live reads the commits between live and the new one (a real, throwaway git repo)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'go-live-')), was = process.cwd(), file = 'app/ui/src/a.tsx';
  const git = (...a) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t.local', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' }).trim();
  const commit = (s, f) => { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), s); git('add', '-A'); git('commit', '-qm', s); return git('rev-parse', 'HEAD'); };
  try {
    git('init', '-q');
    const live = commit('start', 'README.md'), tool = commit('A tool (#4)', 'scripts/a.mjs'), now = commit('A card (#5)', file);
    const pr = (n, at) => ({ number: n, title: `GH-9: Card ${n}`, body: 'Built by: Keel', changed_files: 1, head: { sha: SHA }, merge_commit_sha: at, created_at: '2026-12-30T00:00:00Z' });
    const fake = (five = now) => ({ repo: REPO, write: () => { throw new Error('no writes'); },
      get: p => ({ 'pulls/4': pr(4, tool), 'pulls/5': pr(5, five), 'issues/9': plain() })[p] ?? null,
      list: p => (p.endsWith('/files') ? [{ filename: p.includes('/5/') ? file : 'scripts/a.mjs' }] : p.startsWith('commits/') ? [{ name: 'package', conclusion: 'success' }] : []) });
    const run = (args, gh = fake()) => { const logs = [], real = console.log; console.log = m => logs.push(String(m)); process.chdir(dir); try { return { code: main(args, gh), text: logs.join('\n') }; } finally { console.log = real; process.chdir(was); } };
    const x = run(['may-go-live', now, '--live', live]);
    assert.equal(x.code, 1);
    assert.match(x.text, /GH-9: Card 5 \(PR 5, quick\)/);
    assert.match(x.text, /^ {2}- PR 5: /m, 'nobody has checked it');
    assert.match(x.text, /^ {2}- PR 5: the gate is /m, 'nor is its gate green');
    assert.doesNotMatch(x.text, /PR 4|not the one GitHub merged|no package/, 'tool work in between is no part of it');
    assert.match(run(['may-go-live', now, '--live', live], fake(OLD)).text, /PR 5: this commit is not the one GitHub merged/);
    for (const args of [['may-go-live', live, '--live', now], ['may-go-live', now, '--live', OLD]]) assert.match(run(args).text, /isn't known here as an earlier one than this/);
    const copy = run(['may-go-live', now, '--live', live.slice(0, 12), '--test-copy']);
    assert.equal(copy.code, 1); assert.match(copy.text, /PR 5: the gate is /, 'on a test copy everything else still holds');
    assert.match(run(['may-go-live', now, '--live', live.slice(0, 12)]).text, /PR 5: the gate is /, 'the short commit is the same question');
    assert.match(run(['may-go-live', now, '--live', 'unknown', '--full-install']).text, /can't tell which commit live is running/);
    const hidden = commit('Another tool (#4)', 'app/package.json');
    assert.match(run(['may-go-live', hidden, '--live', live]).text, /changes a package or lock file: app\/package\.json/, 'what really changed counts, not only what the PRs list');
    for (const bad of [['may-go-live', now], ['may-go-live', now, '--live', live, '--testcopy'], ['may-go-live', now, '--live', live, '--test-copy', 'x'], ['may-go-live', now.slice(0, 8), '--live', live], ['may-go-live', now, '--live', 'abc']]) assert.match(run(bad).text, /usage: may-go-live/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- GH-282: dispatch shows merged PRs and Done-when before handing out work ---------------------------------
test('GH-282: dispatch allows fresh issues, refuses closed/parked/already-merged without --gap, allows with --gap, and handles brain#N', () => {
  const mkClient = (repo, issues, prs) => ({
    repo,
    get: p => { const m = /^issues\/(\d+)$/.exec(p); return m ? issues[Number(m[1])] ?? null : null; },
    list: p => (p.startsWith('pulls?') ? prs : []),
    write: () => { throw new Error('dispatch must never write'); },
  });
  const run = (args, staple, others = {}) => {
    const logs = [], real = console.log;
    console.log = m => logs.push(String(m));
    try { return { code: main(args, staple, r => others[r] ?? mkClient(r, {}, [])), text: logs.join('\n') }; }
    finally { console.log = real; }
  };

  const stapleIssues = {
    205: issue({ number: 205, title: 'Buzz bridge allowance', body: 'Intro\n\n## Done when\n1. finish msg\n2. out of allowance\n5. live proof' }),
    282: issue({ number: 282, title: 'Fresh issue', body: '## Done when\n1. build dispatch\n2. add tests' }),
    290: issue({ number: 290, state: 'closed', title: 'Already closed' }),
    291: issue({ number: 291, title: 'On ice', labels: ['type:tool', 'risk:normal', 'parked'] }),
  };
  const staplePrs = [
    { number: 224, title: 'GH-205: finish and allowance', body: 'Part of #205', merged_at: '2026-12-19T06:00:00Z' },
    { number: 225, title: 'GH-282: abandoned attempt', body: 'Part of #282', merged_at: null },
    { number: 10, title: 'Fix #5 in staple', body: 'Closes #5', merged_at: '2026-12-18T10:00:00Z' },
  ];
  const brainIssues = {
    5: issue({ number: 5, title: 'Brain lock fix', body: '## Done when\n1. atomic lock\n2. interleaving test' }),
  };
  const brainPrs = [
    { number: 24, title: 'Fix #5 lock race', body: 'Part of #5', merged_at: '2026-12-19T18:00:00Z' },
    { number: 25, title: 'GH-205: bridge helper in brain', body: '', merged_at: '2026-12-19T20:00:00Z' },
  ];
  const appPrs = [
    { number: 4, title: 'App note', body: 'See warwickallan/staple#205', merged_at: '2026-12-20T01:00:00Z' },
  ];
  const staple = mkClient(REPO, stapleIssues, staplePrs);
  const others = { [BRAIN]: mkClient(BRAIN, brainIssues, brainPrs), [APP]: mkClient(APP, {}, appPrs) };

  // 1. No merged PRs (unmerged closed PR 225 is ignored): allowed.
  const fresh = run(['dispatch', '282'], staple, others);
  assert.equal(fresh.code, 0, fresh.text);
  assert.match(fresh.text, /Merged PRs: none\./);
  assert.match(fresh.text, /1\. build dispatch/);
  assert.match(fresh.text, /READY to dispatch\./);

  // 2. Merged PRs across staple, brain, and staple-app, with no --gap: refused, listing all three with dates and Done-when.
  const noGap = run(['dispatch', '205'], staple, others);
  assert.equal(noGap.code, 1, noGap.text);
  assert.match(noGap.text, /PR #224 \(merged 2026-12-19\): GH-205: finish and allowance/);
  assert.match(noGap.text, /FusionOSv2\/brain PR #25 \(merged 2026-12-19\): GH-205: bridge helper in brain/);
  assert.match(noGap.text, /FusionOSv2\/staple-app PR #4 \(merged 2026-12-20\): App note/);
  assert.match(noGap.text, /5\. live proof/);
  assert.match(noGap.text, /REFUSED[\s\S]*3 merged PRs[\s\S]*--gap/);

  // 3. Merged PRs with --gap: allowed, gap printed back (both "--gap ..." and "--gap=...").
  const withGap = run(['dispatch', '205', '--gap', 'Done-when 5: live proof on Carbon'], staple, others);
  assert.equal(withGap.code, 0, withGap.text);
  assert.match(withGap.text, /Gap: Done-when 5: live proof on Carbon/);
  assert.match(withGap.text, /READY to dispatch\./);
  const withEqGap = run(['dispatch', '205', '--gap=item 5 only'], staple, others);
  assert.equal(withEqGap.code, 0, withEqGap.text);
  assert.match(withEqGap.text, /Gap: item 5 only/);

  // 4. Closed issue: refused (even with --gap).
  const closed = run(['dispatch', '290', '--gap', 'still closed'], staple, others);
  assert.equal(closed.code, 1, closed.text);
  assert.match(closed.text, /#290 is closed/);

  // 5. Parked issue: refused (even with --gap).
  const parked = run(['dispatch', '291', '--gap', 'still parked'], staple, others);
  assert.equal(parked.code, 1, parked.text);
  assert.match(parked.text, /#291 is parked/);

  // 6. A brain#N issue: fetches from FusionOSv2/brain, matches brain PR #24, does NOT falsely match staple PR #10 ("Fix #5").
  const brainNoGap = run(['dispatch', 'brain#5'], staple, others);
  assert.equal(brainNoGap.code, 1, brainNoGap.text);
  assert.match(brainNoGap.text, /DISPATCH FusionOSv2\/brain #5: Brain lock fix/);
  assert.match(brainNoGap.text, /FusionOSv2\/brain PR #24 \(merged 2026-12-19\): Fix #5 lock race/);
  assert.doesNotMatch(brainNoGap.text, /PR #10/);
  assert.match(brainNoGap.text, /2\. interleaving test/);
  const brainWithGap = run(['dispatch', 'brain#5', '--gap', 'Done-when 2: interleaving test'], staple, others);
  assert.equal(brainWithGap.code, 0, brainWithGap.text);
  assert.match(brainWithGap.text, /Gap: Done-when 2: interleaving test/);

  // 7. Rules mention dispatch and the gap line in the builder's brief; helper sanity checks.
  assert.match(rulesText(), /Dispatch work only through[\s\S]*programme\.mjs dispatch[\s\S]*builder's brief carries the gap line/);
  assert.equal(prNamesIssue({ title: 'GH-2050', body: '' }, REPO, REPO, 205), false);
  assert.equal(prNamesIssue({ title: 'Fix #5', body: 'Part of warwickallan/staple#5' }, BRAIN, BRAIN, 5), true);
  assert.equal(prNamesIssue({ title: 'Cross ref', body: 'Part of warwickallan/staple#5' }, BRAIN, BRAIN, 5), false);
  assert.deepEqual(dispatchProblems({ issue: issue({ number: 1 }), merged: [], gap: null }), []);
  assert.match(dispatchText({ issue: issue({ number: 1 }), merged: mergedForIssue({ repo: REPO, number: 1, prsByRepo: [] }), gap: 'x' }), /Gap: x/);
});

// ---- GH-222: overnight scheduled tasks on the HP ------------------------------------------------------------
const SCH_HEADER = '"HostName","TaskName","Next Run Time","Status","Logon Mode","Last Run Time","Last Result","Author","Task To Run","Start In","Comment","Scheduled Task State"';
const schRow = (name, { next = '21/12/2026 03:10:00', status = 'Ready', lastRun = '20/12/2026 03:10:01', lastResult = '0', cmd = 'wscript.exe //B //Nologo "C:\\tools\\run.vbs" "C:\\Program Files\\nodejs\\node.exe" script.mjs', comment = 'Note with "unescaped, quotes" inside' } = {}) =>
  `"HOST","\\${name}","${next}","${status}","Interactive only","${lastRun}","${lastResult}","N/A","${cmd}","C:\\repo","${comment}","Enabled"`;

test('GH-222: CSV quoting (including Windows unescaped internal quotes and repeated headers) and locale date parsing', () => {
  assert.deepEqual(parseCsvLine('"a","b,c","d ""e"" f","g"'), ['a', 'b,c', 'd "e" f', 'g']);
  const tricky = schRow('HP-Staple-Continuity', { lastRun: '20/12/2026 08:36:42', lastResult: '0' });
  const parsed = parseCsvLine(tricky);
  assert.equal(parsed[1], '\\HP-Staple-Continuity');
  assert.equal(parsed[5], '20/12/2026 08:36:42');
  assert.equal(parsed[6], '0');

  // Locale date formats + sentinels
  const dmy = parseSchtasksDate('20/12/2026 08:32:58');
  assert.equal(dmy.getFullYear(), 2026);
  assert.equal(dmy.getMonth(), 11);
  assert.equal(dmy.getDate(), 20);
  assert.equal(dmy.getHours(), 8);

  const mdy = parseSchtasksDate('12/20/2026 8:32:58 PM');
  assert.equal(mdy.getFullYear(), 2026);
  assert.equal(mdy.getMonth(), 11);
  assert.equal(mdy.getDate(), 20);
  assert.equal(mdy.getHours(), 20);

  const iso = parseSchtasksDate('2026-12-20 03:10:01');
  assert.equal(iso.getFullYear(), 2026);
  assert.equal(iso.getMonth(), 11);
  assert.equal(iso.getDate(), 20);

  const ambigDmy = parseSchtasksDate('05/06/2026 03:00:00');
  assert.equal(ambigDmy.getMonth(), 5, 'defaults to DMY (5 June)');
  assert.equal(ambigDmy.getDate(), 5);
  const ambigMdy = parseSchtasksDate('05/06/2026 03:00:00', { dateOrder: 'MDY' });
  assert.equal(ambigMdy.getMonth(), 4, 'MDY option parses 6 May');
  assert.equal(ambigMdy.getDate(), 6);

  for (const never of ['N/A', 'Never', '', '30/11/1999 00:00:00', '11/30/1999 12:00:00 AM', '1900-01-01 00:00:00']) {
    assert.equal(parseSchtasksDate(never), null, `sentinel ${never} -> null`);
  }

  // Repeated header rows and multi-trigger duplicate tasks keep the newest run
  const csv = [
    SCH_HEADER,
    schRow('HP-Staple-Stall-Watch', { lastRun: '19/12/2026 08:00:00', lastResult: '0' }),
    SCH_HEADER,
    schRow('HP-Staple-Stall-Watch', { lastRun: '20/12/2026 08:32:58', lastResult: '0' }),
  ].join('\r\n');
  const rows = parseSchtasksCsv(csv);
  assert.equal(rows.get('hp-staple-stall-watch').lastRunText, '20/12/2026 08:32:58');
});

test('GH-222: overnight check classifies OK, MISSED (>26h and never-run), FAILED, MISSING, and running tasks', () => {
  assert.deepEqual(OVERNIGHT_TASKS, ['HP-Staple-Stall-Watch', 'HP-Staple-Continuity', 'HP-Staple-Memory-Routine']);
  assert.equal(OVERNIGHT_MAX_AGE_HOURS, 26);

  const now = new Date(2026, 11, 20, 9, 0, 0);
  const allOkCsv = [
    SCH_HEADER,
    schRow('HP-Staple-Stall-Watch', { lastRun: '20/12/2026 08:55:00', lastResult: '0' }),
    schRow('HP-Staple-Continuity', { lastRun: '20/12/2026 03:10:01', lastResult: '0' }),
    schRow('HP-Staple-Memory-Routine', { lastRun: '20/12/2026 03:20:01', lastResult: '0' }),
  ].join('\r\n');
  const ok = checkOvernight({ now, platform: 'win32', run: () => allOkCsv });
  assert.equal(ok.available, true);
  assert.deepEqual(ok.problems, []);
  assert.deepEqual(ok.checks.map(c => c.state), ['OK', 'OK', 'OK']);
  assert.equal(formatOvernightAlerts(ok), '');
  assert.match(formatOvernight(ok), /OK\s+HP-Staple-Stall-Watch\s+last run 20\/12\/2026 08:55:00\s+result 0/);

  // Mixed: OK (currently running with 267009), MISSED (>26h), FAILED (exit 1), MISSED (never run 1999 + 267011), MISSING
  const mixedCsv = [
    SCH_HEADER,
    schRow('Task-Running', { status: 'Running', lastRun: '20/12/2026 08:59:00', lastResult: '267009' }),
    schRow('Task-Stale', { lastRun: '19/12/2026 06:00:00', lastResult: '0' }),
    schRow('Task-Failed', { lastRun: '20/12/2026 03:10:00', lastResult: '1' }),
    schRow('Task-Never', { lastRun: '30/11/1999 00:00:00', lastResult: '267011' }),
  ].join('\r\n');
  const tasks = ['Task-Running', 'Task-Stale', 'Task-Failed', 'Task-Never', 'Task-Missing'];
  const mixed = checkOvernight({ tasks, now, platform: 'win32', run: () => mixedCsv });
  assert.deepEqual(mixed.checks.map(c => [c.name, c.state]), [
    ['Task-Running', 'OK'],
    ['Task-Stale', 'MISSED'],
    ['Task-Failed', 'FAILED'],
    ['Task-Never', 'MISSED'],
    ['Task-Missing', 'MISSING'],
  ]);
  assert.equal(mixed.problems.length, 4);
  assert.match(mixed.checks[1].detail, /27h ago \(>26h\)/);
  assert.match(mixed.checks[2].detail, /last result 1/);
  assert.match(mixed.checks[3].detail, /never run/);
  assert.match(mixed.checks[4].detail, /not scheduled/);

  // Non-Windows and schtasks failure handled cleanly
  const linux = checkOvernight({ platform: 'linux', run: () => { throw new Error('should not run'); } });
  assert.equal(linux.available, false);
  assert.deepEqual(linux.problems, []);
  assert.equal(formatOvernightAlerts(linux), '');

  const broken = checkOvernight({ platform: 'win32', run: () => { throw new Error('access denied'); } });
  assert.equal(broken.available, false);
  assert.equal(broken.problems.length, 1);
  assert.match(formatOvernightAlerts(broken), /OVERNIGHT ALERT.*access denied/);
  assert.equal(evaluateOvernightTasks(new Map(), { tasks: ['Only-One'], now })[0].state, 'MISSING');
});

test('GH-222: `overnight` command and `status` surfacing MISSED/FAILED/MISSING at the top (quiet when all OK)', () => {
  const gh = {
    repo: REPO,
    get: () => null,
    list: p => (p.startsWith('issues?state=open') ? [issue({ number: 6, title: 'Next', labels: ['type:feature', 'risk:normal', 'ready-to-build'] })] : []),
    write: () => { throw new Error('status/overnight must never write'); },
  };
  const runCli = (args, overnightFn) => {
    const logs = [], real = console.log;
    console.log = m => logs.push(String(m));
    try { return { code: main(args, gh, undefined, undefined, overnightFn), text: logs.join('\n') }; }
    finally { console.log = real; }
  };

  const now = new Date(2026, 11, 20, 9, 0, 0);
  const okReport = () => checkOvernight({
    now,
    platform: 'win32',
    run: () => [
      SCH_HEADER,
      schRow('HP-Staple-Stall-Watch', { lastRun: '20/12/2026 08:55:00', lastResult: '0' }),
      schRow('HP-Staple-Continuity', { lastRun: '20/12/2026 03:10:01', lastResult: '0' }),
      schRow('HP-Staple-Memory-Routine', { lastRun: '20/12/2026 03:20:01', lastResult: '0' }),
    ].join('\r\n'),
  });
  const badReport = () => checkOvernight({
    now,
    platform: 'win32',
    run: () => [
      SCH_HEADER,
      schRow('HP-Staple-Stall-Watch', { lastRun: '18/12/2026 01:00:00', lastResult: '0' }),
      schRow('HP-Staple-Continuity', { lastRun: '20/12/2026 03:10:01', lastResult: '2' }),
    ].join('\r\n'),
  });

  // `overnight` when all OK -> exit 0
  const oOk = runCli(['overnight'], okReport);
  assert.equal(oOk.code, 0, oOk.text);
  assert.match(oOk.text, /All overnight checks ran and passed\./);

  // `overnight` when MISSED/FAILED/MISSING -> exit 1
  const oBad = runCli(['overnight'], badReport);
  assert.equal(oBad.code, 1, oBad.text);
  assert.match(oBad.text, /MISSED\s+HP-Staple-Stall-Watch/);
  assert.match(oBad.text, /FAILED\s+HP-Staple-Continuity/);
  assert.match(oBad.text, /MISSING\s+HP-Staple-Memory-Routine/);
  assert.match(oBad.text, /REFUSED/);

  // `overnight` on non-Windows -> exit 2
  const oLinux = runCli(['overnight'], () => checkOvernight({ platform: 'linux' }));
  assert.equal(oLinux.code, 2, oLinux.text);
  assert.match(oLinux.text, /unavailable/);

  // `status` when all OK -> quiet/clean (no OVERNIGHT ALERTS, exit 0)
  const sOk = runCli(['status'], okReport);
  assert.equal(sOk.code, 0, sOk.text);
  assert.doesNotMatch(sOk.text, /OVERNIGHT ALERTS/);
  assert.match(sOk.text, /^ready #6 Next \[type:feature, risk:normal\]/);
  assert.match(sOk.text, /Everything is in place\./);

  // `status` when MISSED/FAILED/MISSING -> OVERNIGHT ALERTS at the very TOP (before the work) and exit 1
  const sBad = runCli(['status'], badReport);
  assert.equal(sBad.code, 1, sBad.text);
  assert.match(sBad.text, /^OVERNIGHT ALERTS:/);
  assert.ok(sBad.text.indexOf('OVERNIGHT ALERTS:') < sBad.text.indexOf('#6 Next'), 'alerts come before the work');
  assert.match(sBad.text, /MISSED\s+HP-Staple-Stall-Watch/);
  assert.match(sBad.text, /FAILED\s+HP-Staple-Continuity/);
  assert.match(sBad.text, /MISSING\s+HP-Staple-Memory-Routine/);
  assert.match(sBad.text, /REFUSED/);
});

test('GH-222: exit code 3 is FINDINGS (with agent count from latest reports when available), separate from FAILED and MISSED', () => {
  const dir = mkdtempSync(join(tmpdir(), 'overnight-findings-'));
  try {
    // Older date has 1 FAIL; latest date (2026-12-20) has 2 FAILs (including a bank-only FAIL) and 1 PASS/WARN.
    writeFileSync(join(dir, 'Old-2026-12-19.txt'), 'memory-check: FAIL  1 files, 1 errors, 0 warnings\n');
    writeFileSync(join(dir, 'Keel-2026-12-20.txt'), 'memory-check: FAIL  5 files, 4 errors, 2 warnings\n');
    writeFileSync(join(dir, 'Silas-2026-12-20.txt'), 'memory-check (bank only): FAIL  1 files, 1 errors, 0 warnings\n');
    writeFileSync(join(dir, 'Marley-2026-12-20.txt'), 'memory-check: WARN  3 files, 0 errors, 5 warnings\n');
    writeFileSync(join(dir, 'Carbon-2026-12-20.txt'), 'memory-check (bank only): PASS  1 files, 0 errors, 0 warnings\n');
    assert.equal(latestMemoryFindingsCount(dir), 2);
    assert.equal(latestMemoryFindingsCount(join(dir, 'missing')), null);

    const now = new Date(2026, 11, 20, 9, 0, 0);
    const findingsOnlyCsv = [
      SCH_HEADER,
      schRow('HP-Staple-Stall-Watch', { lastRun: '20/12/2026 08:55:00', lastResult: '0' }),
      schRow('HP-Staple-Continuity', { lastRun: '20/12/2026 03:10:01', lastResult: '0' }),
      schRow('HP-Staple-Memory-Routine', { lastRun: '20/12/2026 03:20:01', lastResult: '3' }),
    ].join('\r\n');

    const withCount = checkOvernight({ now, platform: 'win32', run: () => findingsOnlyCsv, reportDir: dir });
    assert.deepEqual(withCount.checks.map(c => c.state), ['OK', 'OK', 'FINDINGS']);
    assert.equal(withCount.checks[2].detail, '2 agents');
    assert.deepEqual(withCount.problems, [], 'FINDINGS is not a task failure');
    assert.equal(withCount.findings.length, 1);
    assert.match(formatOvernight(withCount), /FINDINGS\s+HP-Staple-Memory-Routine\s+last run 20\/12\/2026 03:20:01\s+result 3\s+\(2 agents\)/);
    assert.match(formatOvernightAlerts(withCount), /^OVERNIGHT FINDINGS:\n  FINDINGS HP-Staple-Memory-Routine \(2 agents\): last run 20\/12\/2026 03:20:01$/);

    // Without report dir, falls back cleanly to plain FINDINGS
    const noDir = checkOvernight({ now, platform: 'win32', run: () => findingsOnlyCsv, reportDir: join(dir, 'nope') });
    assert.equal(noDir.checks[2].state, 'FINDINGS');
    assert.equal(noDir.checks[2].detail, '');
    assert.match(formatOvernightAlerts(noDir), /^OVERNIGHT FINDINGS:\n  FINDINGS HP-Staple-Memory-Routine: last run 20\/12\/2026 03:20:01$/);

    // Stale (>26h) with result 3 is MISSED, not FINDINGS
    const staleFindingsCsv = [SCH_HEADER, schRow('HP-Staple-Memory-Routine', { lastRun: '18/12/2026 03:20:01', lastResult: '3' })].join('\r\n');
    const stale = checkOvernight({ tasks: ['HP-Staple-Memory-Routine'], now, platform: 'win32', run: () => staleFindingsCsv, findingsCount: 2 });
    assert.equal(stale.checks[0].state, 'MISSED');
    assert.equal(stale.problems.length, 1);

    // CLI: `overnight` and `status` keep FINDINGS clearly apart from FAILED/MISSED
    const gh = {
      repo: REPO,
      get: () => null,
      list: p => (p.startsWith('issues?state=open') ? [issue({ number: 6, title: 'Next', labels: ['type:feature', 'risk:normal', 'ready-to-build'] })] : []),
      write: () => { throw new Error('no writes'); },
    };
    const runCli = (args, fn) => {
      const logs = [], real = console.log;
      console.log = m => logs.push(String(m));
      try { return { code: main(args, gh, undefined, undefined, fn), text: logs.join('\n') }; }
      finally { console.log = real; }
    };

    const oFind = runCli(['overnight'], () => withCount);
    assert.equal(oFind.code, 0, oFind.text);
    assert.match(oFind.text, /All overnight checks ran \(findings to review\)\./);

    const sFind = runCli(['status'], () => withCount);
    assert.equal(sFind.code, 0, sFind.text);
    assert.match(sFind.text, /^OVERNIGHT FINDINGS:/);
    assert.doesNotMatch(sFind.text, /OVERNIGHT ALERTS:/);
    assert.ok(sFind.text.indexOf('OVERNIGHT FINDINGS:') < sFind.text.indexOf('#6 Next'));
    assert.match(sFind.text, /Everything is in place\./);

    // Mixed FAILED + MISSED + FINDINGS: OVERNIGHT ALERTS and OVERNIGHT FINDINGS both shown at top, clearly separated, exit 1
    const mixedCsv = [
      SCH_HEADER,
      schRow('HP-Staple-Stall-Watch', { lastRun: '18/12/2026 01:00:00', lastResult: '0' }),
      schRow('HP-Staple-Continuity', { lastRun: '20/12/2026 03:10:01', lastResult: '1' }),
      schRow('HP-Staple-Memory-Routine', { lastRun: '20/12/2026 03:20:01', lastResult: '3' }),
    ].join('\r\n');
    const mixed = checkOvernight({ now, platform: 'win32', run: () => mixedCsv, reportDir: dir });
    const sMixed = runCli(['status'], () => mixed);
    assert.equal(sMixed.code, 1, sMixed.text);
    assert.match(sMixed.text, /^OVERNIGHT ALERTS:/);
    assert.match(sMixed.text, /OVERNIGHT FINDINGS:/);
    assert.ok(sMixed.text.indexOf('OVERNIGHT ALERTS:') < sMixed.text.indexOf('OVERNIGHT FINDINGS:'));
    assert.ok(sMixed.text.indexOf('OVERNIGHT FINDINGS:') < sMixed.text.indexOf('#6 Next'));
    assert.match(sMixed.text, /REFUSED/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('GH-449: cockpit#n names the cockpit, its issues live here, and its server is high risk', () => {
  const C = 'FusionOSv2/cockpit';
  assert.deepEqual(parseTarget('cockpit#7'), { repo: C, number: 7 });
  assert.deepEqual(issueRef({ title: 'GH-449: One screen', body: '' }, C), { repo: REPO, number: 449 });
  assert.equal(issueRef({ title: 'One screen', body: 'Closes #3' }, C), null, 'its own #3 is not one of ours');
  const high = f => REPOS[C].high.some(r => r.test(f));
  assert.equal(high('server.mjs'), true); assert.equal(high('public/app.css'), false); assert.equal(REPOS[C].ci, null);
});

test('GH-24: commercial has its own issues, and a vault PR names one here or in full in a repo that has its own', () => {
  const C = 'FusionOSv2/commercial', V = 'FusionOSv2/vault', high = (r, f) => REPOS[r].high.some(x => x.test(f));
  assert.deepEqual([parseTarget('commercial#2'), parseTarget('vault#20')], [{ repo: C, number: 2 }, { repo: V, number: 20 }]);
  assert.deepEqual([REPOS[C].ci, REPOS[V].ci, REPOS[C].base, REPOS[V].base], [null, null, 'normal', 'normal']);
  assert.deepEqual(issueRef({ title: 'x', body: 'Part of #1.' }, C), { repo: C, number: 1 });
  const from = (body, title = 'x') => issueRef({ title, body }, V);
  assert.deepEqual(from('Part of FusionOSv2/commercial#1. Notes'), { repo: C, number: 1 });
  assert.deepEqual(from('Closes https://github.com/FusionOSv2/commercial/issues/3'), { repo: C, number: 3 });
  assert.deepEqual(from('Part of FusionOSv2/commercial#1, and warwickallan/staple#24'), { repo: C, number: 1 }, 'the first it is part of');
  assert.deepEqual(from('Asked for in warwickallan/staple#24. Part of FusionOSv2/commercial#1'), { repo: C, number: 1 }, 'being mentioned is not being answered');
  assert.deepEqual(from('Closes warwickallan/staple#24, and part of FusionOSv2/commercial#1'), { repo: REPO, number: 24 });
  assert.deepEqual(from('See warwickallan/staple#24'), { repo: REPO, number: 24 });
  for (const r of [BRAIN, APP, 'FusionOSv2/cockpit']) assert.equal(issueRef({ title: 'x', body: 'Part of FusionOSv2/mabel#7' }, r), null, r + ' reads as it did');
  assert.deepEqual(from('Part of FusionOSv2/commercial#1', 'GH-441: names'), { repo: REPO, number: 441 });
  for (const no of ['Part of #1', 'Part of FusionOSv2/vault#1', 'Part of someone/else#1', 'See FusionOSv2/commercial#1']) assert.equal(from(no), null, no);
  assert.equal(ISSUE_REPOS.includes(C) || ISSUE_REPOS.includes(V), false, 'neither puts cards on this board');
  const guarded = ['.github/workflows/x.yml', 'src/auth.mjs', 'permissions.json', 'config/secrets.md'];
  for (const f of [...guarded, 'schema.sql', 'SCHEMA.SQL', 'db/migrations/1.txt', 'db/Migrations/1.txt']) assert.equal(high(C, f), true, f);
  for (const f of guarded) assert.equal(high(V, f), true, f);
  assert.deepEqual([high(C, 'brief.mjs'), high(V, 'Notes/Made up.md')], [false, false]);
});

test('GH-467: in every other repo, files for signing in, keys, set-up and database changes are high risk; notes and styles are not', () => {
  const high = (r, f) => REPOS[r].high.some(x => x.test(f)), others = Object.keys(REPOS).filter(r => r !== REPO); assert.ok(others.length >= 7);
  for (const r of others) {
    for (const f of ['.github/workflows/x.yml', 'src/auth.mjs', 'permissions.json', 'config/secrets.md', 'migrations/1.sql', 'db/Migrations/1.txt', 'login.html', 'src/LoginScreen.kt', 'src/UserSession.kt', 'src/apiToken.mjs', 'web/log-in.mjs', 'lib/signin.mjs', 'lib/session.mjs',
      'src/user-session.ts', 'sessions/store.mjs', 'lib/credentials.mjs', 'reset_password.mjs', 'oauth.mjs', 'lib/api-token.mjs', '.env', '.env.example', 'app/prod.env', 'keys/x.pem', 'x.key', 'x.jks']) assert.equal(high(r, f), true, `${r} ${f}`);
    for (const f of ['README.md', 'notes/session-notes.md', 'Sessions/2026-12-26.md', 'web/tokens.css', 'src/obsession.mjs', 'src/environment.mjs', 'src/monkey.mjs', 'src/tokenizer-free.md', 'main.mjs']) assert.equal(high(r, f), false, `${r} ${f}`);
  }
  for (const f of ['src/LoginScreen.kt', 'lib/session.mjs']) assert.equal(high(REPO, f), false, 'this repo keeps its own list: ' + f);
});

test("GH-466: a vault PR can't answer a CAP issue, and no command reads one", () => {
  const V = 'FusionOSv2/vault', C = 'FusionOSv2/commercial', K = 'FusionOSv2/cap', why = /a vault PR can't answer a CAP issue; put that work in CAP's own repo/;
  for (const body of [`Part of ${K}#1`, 'closes fusionosv2/CAP#1', `Fixes https://github.com/${K}/issues/1`, `Part of ${C}#1 and part of ${K}#1`, `Part of ${K}#1, and ${REPO}#24`]) {
    assert.equal(issueRef({ title: 'x', body }, V), null, body); assert.equal(issueRef({ title: 'GH-24: x', body }, V), null, body);
    const pull = { number: 20, title: 'x', body, head: { sha: 'a'.repeat(40), ref: 'made-up' } }, read = [];
    const at = repo => ({ repo, get: p => { read.push(`${repo} ${p}`); return p === 'pulls/20' ? pull : assert.fail(p); }, list: p => assert.fail(p) });
    for (const c of ['pr', 'ready', 'brief', 'merge']) {
      read.length = 0; const r = quietly(() => main([c, 'vault#20', ...(c === 'ready' ? ['--as', 'Keel'] : [])], at(REPO), at, () => [], () => ({ checks: [], problems: [] }), { room: () => assert.fail(), find: () => assert.fail(), say: () => assert.fail('nothing is sent') }));
      assert.equal(r.code, 1, c); assert.match(r.logs.join('\n'), why, c); assert.deepEqual(read, [`${V} pulls/20`], c);
    }
  }
  assert.deepEqual(issueRef({ title: 'x', body: `See ${K}#1. Part of ${C}#2` }, V), { repo: C, number: 2 }, 'a mention answers nothing');
  assert.deepEqual(issueRef({ title: 'x', body: 'Part of #1' }, K), { repo: K, number: 1 }, "CAP's own PRs read as they did");
});

test('GH-466: every command on a vault PR reads its issue from the repo the PR names', () => {
  const C = 'FusionOSv2/commercial', V = 'FusionOSv2/vault', asked = [];
  const issue = { number: 1, state: 'open', title: 'Made up', body: '## Done when\n1. It works.', labels: ['type:tool', 'risk:normal', 'ready-to-build'].map(name => ({ name })) };
  const pull = { number: 20, title: 'A made-up note', body: `Part of ${C}#1`, state: 'open', changed_files: 1, created_at: '2026-12-26T00:00:00Z', labels: [], user: { login: 'keel-wa[bot]' }, head: { sha: 'a'.repeat(40), ref: 'made-up' }, base: { ref: 'main', repo: { default_branch: 'main' } } };
  const at = repo => ({ repo,
    get: p => { asked.push(`${repo} ${p}`); if (repo === V && p === 'pulls/20') return pull; if (repo === C && p === 'issues/1') return issue; if (p.startsWith('compare/')) return { files: [] }; throw new Error(`Not Found: ${repo} ${p}`); },
    list: p => { asked.push(`${repo} ${p}`); return p === 'pulls/20/files' ? [{ filename: 'tool.mjs' }] : p.startsWith('pulls?') ? [pull] : []; } });
  for (const c of ['pr', 'brief', 'ready', 'merge']) {
    asked.length = 0; const r = quietly(() => main([c, 'vault#20', ...(c === 'ready' ? ['--as', 'Keel', '--dry'] : [])], at(REPO), at, () => [], () => ({ checks: [], problems: [] }), { room: () => [], find: () => [], say: () => assert.fail('nothing is sent') }));
    assert.ok(asked.includes(`${C} issues/1`), c); assert.equal(asked.some(x => x === `${V} issues/1` || x === `${REPO} issues/1`), false, c);
    if (c === 'brief') assert.match(r.logs.join('\n'), /Issue FusionOSv2\/commercial#1: Made up/);
  }
});

test("GH-449: test results a login can't read are not known, never passed, and stop nothing in a repo without CI", () => {
  const refused = text => ({ list: () => { throw Object.assign(new Error('Command failed: gh api'), { stderr: text }); } });
  const ci = ciOn(refused('gh: Resource not accessible by integration (HTTP 403)'), 'a1');
  assert.deepEqual(ciProblems('FusionOSv2/mabel', ci), []);
  assert.match(ciProblems(REPO, ci)[0], /^the gate is not known/); assert.match(ciProblems('FusionOSv2/staple-app', ci)[0], /^CI is not known/);
  assert.equal(ci.runs.some(r => r.status === 'PASS'), false); assert.match(ci.runs[0].name, /can't read/);
  for (const other of ['gh: API rate limit exceeded (HTTP 403)', 'gh: Not Found (HTTP 404)']) assert.throws(() => ciOn(refused(other), 'a1'), /Command failed/, other);
});

test("GH-449: a branch name can't close an issue when its PR merges", () => {
  for (const b of ['gh-443-small-fixes', 'gh-361-wire-fix', 'fixed', 'gh-1-resolve', 'gh-2-Closes']) assert.deepEqual(mergeSubject('9', b), ['--subject', 'Merge pull request #9'], b);
  for (const b of ['gh-443-fixes-more', 'gh-7-prefix', 'gh-8-disclose', undefined]) assert.deepEqual(mergeSubject('9', b), [], String(b));
});

test('GH-443: a PR means to close an issue only when a sentence of its own says so', () => {
  const means = (body, repo) => meansToClose(body, repo).map(x => x.replace('warwickallan/staple', ''));
  // As real PRs here have written it.
  for (const b of ['Closes #443.', '**Closes #443**', '- Fixes #443', 'Built by: Keel (Opus) \u00b7 Closes #443', 'Part of #409. Closes #443. Goes in Release 11.', 'Requirement: https://github.com/warwickallan/staple/issues/443. Closes #443.',
    'Closes: #443', 'resolves GH-443', 'Closes https://github.com/warwickallan/staple/issues/443', 'Closes warwickallan/staple#443', 'Outcome\r\nCloses #443\r\n']) assert.deepEqual(means(b), ['#443'], b);
  assert.deepEqual(means('Closes #1, closes #2 and #3'), ['#1', '#2', '#3']);
  // PR 453's own words, and others like them.
  for (const b of ['Part of #443. GitHub read that as "fixes GH-443" and closed #443', 'GitHub read it as \u201cfixes #443\u201d', 'It says `Closes #443` there', '```\nCloses #443\n```', '> Closes #443', '<!-- Closes #443 -->', '"It works. Closes #443"',
    'the merge that fixes #443 by accident', 'Closes #443\nPart of #443', 'Closes #4431', 'Part of #443', 'See #443', '', undefined]) assert.equal(means(b).includes('#443'), false, String(b));
  assert.deepEqual(meansToClose('Closes #8', MABEL), ['fusionosv2/mabel#8']);
});

test("GH-443: GitHub's list is held to what the PR says it closes", () => {
  const problems = (body, refs, total = refs.length, repo = REPO) => closingProblems({ pr: { body }, closing: { total, refs }, repo });
  assert.deepEqual(problems('Part of #443', []), []);
  assert.deepEqual(problems('Closes #8', ['warwickallan/staple#8']), []);
  const one = problems('Part of #449\nIt read as "fixes GH-443"', ['warwickallan/staple#443']);
  assert.equal(one.length, 1); assert.match(one[0], /^merging this would close #443, and the PR doesn't say it means to/);
  assert.equal(problems('Closes #8. It read as "fixes GH-443"', ['warwickallan/staple#8', 'warwickallan/staple#443']).length, 1, 'only the one not meant');
  assert.match(problems('Closes #8', [`${REPO}#8`], 1, MABEL)[0], /close warwickallan\/staple#8/, 'the same number in another repo is another issue');
  assert.match(problems('Closes #8', [`${REPO}#8`], 2)[0], /names 1 of them/, 'an issue GitHub counts but does not name is never let through');
});

test('GH-443: the list is read from GitHub, and an answer without one stops the merge', () => {
  const seen = [], env = { STAPLE_GH: 'node C:/x/85-gh-as.mjs Marley' }, reply = closingIssuesReferences => (file, args) => { seen.push([file, ...args]); return JSON.stringify({ data: { repository: { pullRequest: { closingIssuesReferences } } } }); };
  assert.deepEqual(github(env, reply({ totalCount: 1, nodes: [{ number: 443, repository: { nameWithOwner: REPO } }] })).closing('453'), { total: 1, refs: [`${REPO}#443`] });
  assert.deepEqual(seen[0].slice(0, 5), ['node', 'C:/x/85-gh-as.mjs', 'Marley', 'api', 'graphql']); assert.match(seen[0].at(-1), /owner:"warwickallan",name:"staple".*number:453/);
  assert.deepEqual(github(env, reply({ totalCount: 1, nodes: [null] })).closing('5'), { total: 1, refs: [] });
  for (const bad of [null, {}, { totalCount: 1 }]) assert.throws(() => github(env, reply(bad)).closing('5'), /didn't say which issues/);
});

test("GH-443: a commit's message, or the PR's title, can't close an issue the PR doesn't say it closes", () => {
  const problems = (body, messages, more = {}) => commitClosingProblems({ pr: { body, title: 'GH-8: x', ...more }, commits: messages.map(message => ({ sha: SHA, commit: { message } })) });
  assert.deepEqual(problems('Closes #8', ['GH-8: done\n\nCloses #8', 'fix GH-8']), [], 'the PR says so too');
  for (const m of ['fixes #443', 'Tidy\n\nCloses: #443', 'it read as "fixes GH-443"', 'Merge branch gh-1-small-fixes\n\nGH-443: x', 'resolved warwickallan/staple#443', 'close https://github.com/warwickallan/staple/issues/443']) {
    const p = problems('Part of #443', ['fine', m]); assert.equal(p.length, 1, m); assert.match(p[0], /^commit [0-9a-f]+ says .*would close #443, and the PR doesn't say it means to/, m);
  }
  for (const m of ['GH-443: a fix', 'Part of #443', 'prefix #443', 'fixes the list in #443', 'disclose #443', '']) assert.deepEqual(problems('Part of #443', [m]), [], m);
  assert.equal(problems('Part of #443', ['fixes #443', 'fixes GH-443']).length, 1, 'said once for each issue');
  assert.match(problems('Part of #443', [], { title: 'Fixes #443' })[0], /^the PR's title says/);
  assert.match(problems('', ['one'], { commits: 300 })[0], /only 1 of the PR's 300/);
});

test('GH-443: merge refuses before anything is written when the wrong issue would close', () => {
  const run = (body, closing, commits = []) => {
    const writes = [], pr = { number: 5, title: 'GH-259: rebuild', body: `${body}\n\nBuilt by: Keel (Opus)`, state: 'open', draft: false, changed_files: 1, created_at: '2026-12-19T18:00:00Z', head: { sha: SHA, ref: 'gh-259-rebuild' }, base: { ref: 'main', repo: { default_branch: 'main' } } };
    const pass = say(`Cross-family check (Carbon, at \`${SHA.slice(0, 8)}\`): **PASS**\nRan: npm test, 115/115 pass`, 'carbon-wa[bot]');
    const brain = { repo: BRAIN, closing, get: p => (p === 'pulls/5' ? pr : null), write: args => { writes.push(args); return ''; },
      list: p => (p.startsWith('pulls/5/files') ? [{ filename: 'src/core/rebuild.mjs' }] : p.startsWith('issues/5/comments') ? [pass] : p.startsWith('pulls/5/commits') ? commits.map(message => ({ sha: SHA, commit: { message } })) : p.startsWith('pulls?') ? [pr] : []) };
    const go = () => main(['merge', 'brain#5'], { repo: REPO, get: p => (p === 'issues/259' ? issue({ number: 259 }) : null), list: () => [] }, () => brain);
    return { go: () => quietly(go), writes };
  };
  const wrong = run('It read as "fixes warwickallan/staple#443"', () => ({ total: 1, refs: [`${REPO}#443`] })), r = wrong.go();
  assert.equal(r.code, 1); assert.match(r.logs.join('\n'), /would close warwickallan\/staple#443/); assert.deepEqual(wrong.writes, []);
  const down = run('Part of warwickallan/staple#259', () => { throw new Error('HTTP 502'); }); assert.throws(down.go, /502/); assert.deepEqual(down.writes, []);
  const none = () => ({ total: 0, refs: [] }), commit = run('Part of warwickallan/staple#259', none, ['A clean one', 'Tidy\n\nfixes warwickallan/staple#443']), c = commit.go();
  assert.equal(c.code, 1); assert.match(c.logs.join('\n'), /would close warwickallan\/staple#443/); assert.deepEqual(commit.writes, []);
  const fine = run('Closes warwickallan/staple#259', none, ['Fixes warwickallan/staple#259']); assert.equal(fine.go().code, 0); assert.equal(fine.writes.length, 1);
  const meant = run('Closes warwickallan/staple#259', () => ({ total: 1, refs: [`${REPO}#259`] })); assert.equal(meant.go().code, 0); assert.equal(meant.writes.length, 1);
});

// ---- GH-296: MABEL (FusionOSv2/mabel) runs on this process like brain: no CI, so a PASS carries a "Ran:" line ----
const quietly = fn => { const logs = [], real = console.log; console.log = m => logs.push(String(m)); try { return { code: fn(), logs }; } finally { console.log = real; } };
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
  const staple = { repo: REPO, get: p => { throw new Error(`staple asked for ${p}`); }, list: () => [], write: () => { throw new Error('staple write'); } };
  const mabelPr = { number: 5, title: 'GH-296: first MABEL change', body: 'Built by: Percy / Claude Code / claude-opus-5-5', state: 'open', draft: false, changed_files: 1, created_at: '2026-12-20T18:00:00Z', head: { sha: head, ref: 'gh-296-first' }, base: { ref: 'main', repo: { default_branch: 'main' } } };
  const mabel = comments => ({
    repo: MABEL,
    get: p => (p === 'pulls/5' ? mabelPr : p === 'issues/296' ? issue({ number: 296 }) : null),   // GH-301: "GH-296:" here is MABEL's own
    list: p => (p.startsWith('pulls/5/files') ? [{ filename: 'src/app.ts' }] : p.startsWith('issues/5/comments') ? comments : p.startsWith('commits/') ? [] : p.startsWith('pulls?state=all&head=') ? [] : p.startsWith('pulls?') ? [mabelPr] : []),
    write: args => { writes.push(args); return ''; },
  });
  const pass = say(`Cross-family check (Carbon, at \`${head.slice(0, 8)}\`): **PASS**\nRan: npm test, 12/12 pass`);
  const noRan = quietly(() => main(['merge', 'mabel#5'], staple, () => mabel([say(pass.body.replace(/\nRan:.*/, ''))])));
  assert.equal(noRan.code, 1);
  assert.match(noRan.logs.at(-1), /Ran:/);
  assert.equal(writes.length, 0, 'nothing merged while refused');
  const ok = quietly(() => main(['merge', 'mabel#5'], staple, () => mabel([pass])));
  assert.equal(ok.code, 0, ok.logs.join('\n'));
  assert.deepEqual(writes, [['pr', 'merge', '5', '-R', MABEL, '--merge', '--match-head-commit', head]]);
  assert.match(ok.logs.at(-1), /^FusionOSv2\/mabel PR 5 merged\./);
});

test('GH-643: a practice merge checks everything and merges nothing, and a word merge doesn\'t know stops it first', () => {
  const writes = [];
  let asked = 0;
  const pr = { number: 5, title: 'GH-296: first MABEL change', body: 'Built by: Percy / Claude Code / claude-opus-5-5', state: 'open', draft: false, changed_files: 1, created_at: '2026-12-20T18:00:00Z', head: { sha: SHA, ref: 'gh-296-first' }, base: { ref: 'main', repo: { default_branch: 'main' } } };
  const mabel = comments => ({
    repo: MABEL,
    get: p => { asked++; return p === 'pulls/5' ? pr : p === 'issues/296' ? issue({ number: 296 }) : null; },
    list: p => { asked++; return p.startsWith('pulls/5/files') ? [{ filename: 'src/app.ts' }] : p.startsWith('issues/5/comments') ? comments : /^pulls\?(?!state=all&head=)/.test(p) ? [pr] : []; },
    write: args => { writes.push(args); return ''; },
  });
  const staple = { repo: REPO, get: () => null, list: () => [], write: () => { throw new Error('staple write'); } };
  const pass = say(`Cross-family check (Carbon, at \`${SHA.slice(0, 8)}\`): **PASS**\nRan: npm test, 12/12 pass`);
  const merge = (flags, comments = [pass]) => { asked = 0; return quietly(() => main(['merge', 'mabel#5', ...flags], staple, () => mabel(comments))); };
  for (const flags of [['--dry'], ['--as', 'Marley', '--dry'], ['--dry', '--as', 'Marley']]) {
    const r = merge(flags);
    assert.equal(r.code, 0, r.logs.join('\n'));
    assert.equal(r.logs.at(-1), `Would merge FusionOSv2/mabel PR 5 at ${SHA}. Nothing was merged.`);
  }
  const unchecked = merge(['--dry'], []);
  assert.equal(unchecked.code, 1, 'a practice run still says what would refuse it');
  assert.match(unchecked.logs.at(-1), /^REFUSED/);
  for (const [flags, named] of [[['--dry-run'], '--dry-run'], [['--as', 'Marley', '-n'], '-n'], [['--dry', '--force'], '--force'], [['--to', 'Veritas'], '--to'], [['--as'], '--as'], [['dry'], 'dry'], [[''], '""']]) {
    const r = merge(flags);
    assert.equal(r.code, 1, flags.join(' '));
    assert.ok(r.logs.at(-1).includes(`merge doesn't know "${named}"`), r.logs.at(-1));
    assert.equal(asked, 0, `${flags.join(' ')}: stopped before GitHub was asked anything`);
  }
  assert.equal(writes.length, 0, 'nothing was merged');
  assert.equal(merge(['--as', 'Marley']).code, 0);
  assert.equal(writes.length, 1, 'without --dry it still merges');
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
  const fresh = quietly(() => main(['dispatch', 'mabel#4'], staple, r => (r === MABEL ? mabel : client(r, {}, []))));
  assert.equal(fresh.code, 0, fresh.logs.join('\n'));
  const text = fresh.logs.join('\n');
  assert.match(text, /DISPATCH FusionOSv2\/mabel #4: MABEL login/);
  assert.doesNotMatch(text, /PR #10/);
  const usage = quietly(() => main(['dispatch'], staple, () => mabel));
  assert.match(usage.logs.join('\n'), /mabel#n/);
});

test('GH-449: a repo that can\'t be opened is named by dispatch and stops nothing else', () => {
  const COCKPIT = 'FusionOSv2/cockpit';
  const client = (repo, issues = {}) => ({
    repo,
    get: p => issues[Number(/^issues\/(\d+)$/.exec(p)?.[1])] ?? null,
    list: () => [],
    write: () => { throw new Error('dispatch must never write'); },
  });
  const fails = text => () => { throw new Error(text); };
  const broken = text => ({ repo: COCKPIT, get: fails(text), list: fails(text), write: fails(text) });
  const staple = client(REPO, { 450: issue({ number: 450 }) }), mabel = client(MABEL, { 4: issue({ number: 4 }) });
  const go = (what, text, own = staple) => quietly(() => main(['dispatch', what], own, r => (r === COCKPIT ? broken(text) : r === MABEL ? mabel : client(r))));
  for (const text of ["marley-wa isn't installed on FusionOSv2/cockpit: HTTP 404", 'gh: Not Found (HTTP 404)', 'Not Found']) for (const what of ['450', 'mabel#4']) {
    const r = go(what, text), said = r.logs.join('\n');
    assert.equal(r.code, 0, said);
    assert.match(said, /Not read: FusionOSv2\/cockpit\./);
    assert.match(said, /READY to dispatch/);
  }
  assert.throws(() => go('450', 'HTTP 502: Bad Gateway'), /502/, 'any other failure still stops it');
  assert.throws(() => go('cockpit#1', 'Not Found'), /Not Found/, 'its own repo must be readable');
  const blind = { ...client(REPO), list: fails('Not Found') };
  assert.throws(() => go('mabel#4', 'Not Found', blind), /Not Found/, 'Staple is never skipped');
  assert.throws(() => quietly(() => main(['merge', 'cockpit#1'], staple, () => broken('Not Found'))), /Not Found/, 'merge there still refuses');
  assert.doesNotMatch(quietly(() => main(['dispatch', '450'], staple, r => client(r))).logs.join('\n'), /Not read/);
});

test('GH-449: status, and ready on another repo, never open a repo that isn\'t there', () => {
  const opened = [], never = r => { opened.push(r); throw new Error('Not Found'); };
  const staple = { repo: REPO, get: () => null, list: () => [], write: () => { throw new Error('no writes'); } };
  quietly(() => main(['status'], staple, never, () => [], () => ({ checks: [], problems: [] })));
  assert.deepEqual(opened, []);
  for (const repo of [REPO, MABEL]) { const c = readyCase({ repo }), r = c.go(); assert.equal(r.code, 0, r.text); }
});

test('GH-296: the rules name both builders, Keel for Staple and Percy for MABEL, once each', () => {
  const r = rulesText();
  assert.match(r, /Keel builds Staple/);
  assert.match(r, /Percy builds MABEL \(FusionOSv2\/mabel\)/);
  assert.equal((r.match(/Percy/g) ?? []).length, 1);
});

// ---- GH-301: MABEL's issues live in its own repo -------------------------------------------------------------------
test('GH-301: in a MABEL PR, the title, the branch and a bare "#n" mean MABEL\'s own issue; an explicit staple reference means one here', () => {
  const ref = (o, repo = MABEL) => issueRef({ title: 'x', body: '', ...o }, repo), own = n => ({ repo: MABEL, number: n }), here = n => ({ repo: REPO, number: n });
  assert.deepEqual(ref({ body: 'Closes #8\nPart of #1' }), own(8), 'the first reference, as in staple');
  assert.deepEqual(ref({ body: 'Part of #1' }), own(1));
  assert.deepEqual(ref({ body: 'Part of FusionOSv2/mabel#1. One commit.' }), own(1));
  assert.deepEqual(ref({ body: 'Closes https://github.com/FusionOSv2/mabel/issues/8' }), own(8));
  assert.deepEqual(ref({ title: 'GH-8: names' }), own(8));
  assert.deepEqual(ref({ head: { ref: 'gh-8-names' } }), own(8));
  assert.deepEqual(ref({ title: 'GH-8: names', body: 'Part of warwickallan/staple#301' }), own(8), 'the title wins, as it always has');
  assert.deepEqual(ref({ body: 'Part of warwickallan/staple#301' }), here(301));
  assert.deepEqual(ref({ body: 'Requirement: https://github.com/warwickallan/staple/issues/301' }), here(301));
  assert.deepEqual(ref({ body: 'Unblocked by warwickallan/staple#301.\nCloses #8' }), own(8), 'a passing mention does not beat "Closes"');
  for (const body of ['', 'Fixes four of them', 'See #8', 'Closes FusionOSv2/brain#8']) assert.equal(ref({ body }), null, body);
  // brain and staple-app: exactly as before.
  for (const repo of [BRAIN, APP]) {
    assert.deepEqual(ref({ title: 'GH-259: x' }, repo), here(259));
    assert.deepEqual(ref({ head: { ref: 'gh-261-x' } }, repo), here(261));
    assert.deepEqual(ref({ body: 'Closes #5\nPart of warwickallan/staple#260' }, repo), here(260));
    assert.equal(ref({ body: 'Closes #5' }, repo), null);
  }
});

test('GH-301: merge, pr and brief read a MABEL PR\'s issue from the repo it means, and only there', () => {
  const run = (command, body, { mabelIssues = {}, stapleIssues = {}, others = [] } = {}) => {
    const reads = [], writes = [];
    const mPr = { number: 9, title: 'Names', body: `${body}\n\nBuilt by: Percy (Claude)`, state: 'open', draft: false, changed_files: 1, created_at: '2026-12-21T01:00:00Z', head: { sha: SHA, ref: 'names' }, base: { ref: 'master', repo: { default_branch: 'master' } } };
    const pass = say(`Cross-family check (Carbon, at \`${SHA.slice(0, 8)}\`): **PASS**\nRan: node tools/test-all.js, 272 pass`);
    const client = (repo, issues, extra = {}) => ({ repo,
      get: p => { if (p === 'pulls/9' && repo === MABEL) return mPr; const m = /^issues\/(\d+)$/.exec(p); if (!m) throw new Error(`unexpected ${repo} ${p}`); reads.push(`${repo}#${m[1]}`); return issues[m[1]] ?? null; },
      list: () => [], write: () => { throw new Error(`${repo} write`); }, ...extra });
    const mabel = client(MABEL, mabelIssues, {
      list: p => (p.startsWith('pulls/9/files') ? [{ filename: 'tools/x.js' }] : p.startsWith('issues/9/comments') ? [pass] : p.startsWith('pulls?') ? [mPr, ...others] : []),
      write: args => { writes.push(args); return ''; } });
    const r = quietly(() => main([command, 'mabel#9'], client(REPO, stapleIssues), () => mabel));
    return { ...r, text: r.logs.join('\n'), reads, writes };
  };
  const eight = issue({ number: 8, title: 'MABEL eight' }), trap = issue({ number: 8, title: 'Staple eight', state: 'closed' });

  const own = run('merge', 'Closes #8\nPart of #1', { mabelIssues: { 8: eight }, stapleIssues: { 8: trap } });
  assert.equal(own.code, 0, own.text);
  assert.deepEqual(own.reads, [`${MABEL}#8`], 'staple is never asked for a MABEL number');
  assert.deepEqual(own.writes, [['pr', 'merge', '9', '-R', MABEL, '--merge', '--match-head-commit', SHA]]);
  assert.equal(run('pr', 'Closes #8', { mabelIssues: { 8: eight } }).code, 0);
  assert.match(run('brief', 'Closes #8', { mabelIssues: { 8: eight }, stapleIssues: { 8: trap } }).text, /Issue FusionOSv2\/mabel#8: MABEL eight/);

  // MABEL's issue is judged on its own state, and a number it doesn't have is not looked for here.
  const closed = run('merge', 'Closes #8', { mabelIssues: { 8: { ...eight, state: 'closed' } }, stapleIssues: { 8: eight } });
  assert.equal(closed.code, 1); assert.match(closed.text, /#8 is closed/);
  const missing = run('merge', 'Closes #8', { stapleIssues: { 8: eight } });
  assert.equal(missing.code, 1); assert.deepEqual(missing.reads, [`${MABEL}#8`]);

  const cited = run('merge', 'Part of warwickallan/staple#301', { stapleIssues: { 301: issue({ number: 301, title: 'Ours' }) }, mabelIssues: { 301: trap } });
  assert.equal(cited.code, 0, cited.text); assert.deepEqual(cited.reads, [`${REPO}#301`]);
  assert.match(run('brief', 'Part of warwickallan/staple#301', { stapleIssues: { 301: issue({ number: 301, title: 'Ours' }) } }).text, /Issue #301: Ours/);

  const none = run('merge', 'No reference at all');
  assert.equal(none.code, 1); assert.match(none.text, /the PR names no issue/); assert.deepEqual(none.reads, []); assert.deepEqual(none.writes, []);

  // However many PRs an issue has, none is refused for it (Warwick, 27 Dec 2026).
  const other = (n, body) => ({ number: n, title: 'o', body, state: 'closed', merged_at: '2026-12-21T00:00:00Z', created_at: '2026-12-20T20:00:00Z', head: { ref: 'o' } });
  for (const command of ['pr', 'merge']) assert.equal(run(command, 'Closes #8', { mabelIssues: { 8: eight }, others: [1, 2, 3, 4, 5].map(n => other(n, 'Part of #8')) }).code, 0);
});

test('GH-301: a MABEL PR titled "GH-1:" is not a merged PR of staple\'s #1; a brain one still is', () => {
  const p = { number: 2, title: 'GH-1: first', body: '', merged_at: '2026-12-20T20:00:00Z' };
  const count = (issueRepo, prRepo) => mergedForIssue({ repo: issueRepo, number: 1, prsByRepo: [{ repo: prRepo, prs: [p] }] }).length;
  assert.deepEqual([count(REPO, MABEL), count(MABEL, MABEL), count(REPO, BRAIN), count(REPO, REPO)], [0, 1, 1, 1]);
  assert.equal(prNamesIssue({ title: 'x', body: 'Part of warwickallan/staple#1' }, MABEL, REPO, 1), true, 'an explicit reference still counts');
  assert.match(rulesText(), /in a MABEL PR, "#n" is MABEL's own issue/);
});

// ---- GH-24: `ready` asks the right checker -------------------------------------------------------------------------
const PR_URL = (repo, n) => `https://github.com/${repo}/pull/${n}`;
// One PR in one repo, with everything `ready` reads. Buzz is a list of messages; `say` adds to it.
function readyCase({ repo = REPO, built = 'Keel (Opus)', risk = 'normal', comments = [], sha = SHA, state = 'open', gate = 'success', compare = [], files = [repo === REPO ? 'carbon-buzz/x.mjs' : 'src/x.js'], body = '', room = [], sayOk = true, issueOver = {}, plan = () => { throw new Error('nobody asked about the plan'); } } = {}) {
  const n = 7, asks = [], full = { number: n, html_url: PR_URL(repo, n), title: 'GH-9: a change', body: `Built by: ${built}\nWay back: revert\n${body}`, state, draft: false, changed_files: files.length, created_at: '2026-12-21T00:00:00Z', head: { sha, ref: 'gh-9-x' }, base: { ref: 'main', repo: { default_branch: 'main' } } };
  const client = r => ({ repo: r,
    get: p => (p === 'pulls/7' ? full : p === 'issues/9' ? issue({ labels: ['type:tool', `risk:${risk}`, 'ready-to-build'], ...issueOver }) : p.startsWith('compare/') ? { files: compare } : null),
    list: p => (p.startsWith('pulls/7/files') ? files.map(filename => ({ filename })) : p.startsWith('issues/7/comments') ? comments : p.startsWith('commits/') ? (repo === REPO ? [{ name: 'gate', status: 'completed', conclusion: gate }] : []) : p.startsWith('pulls?') ? [full] : []),
    write: () => { throw new Error('ready never writes to GitHub'); } });
  const chat = () => ({ find: (name, since, text) => { asks.push(name); return { channel: `id-of-${name}`, messages: room.filter(m => m.includes(text)) }; },
    say: (channel, text) => { asks.push(channel); room.push(text); return { ok: sayOk, msg: sayOk ? '' : 'timeout' }; } });
  const go = (...more) => { const r = quietly(() => main(['ready', repo === REPO ? '7' : `${repo}#7`, ...more], client(REPO), client, () => [], () => ({ checks: [], problems: [] }), chat, null, plan)); return { ...r, text: r.logs.join('\n') }; };
  return { go, room, asks };
}
const who = c => { const r = c.go(); assert.equal(r.code, 0, r.text); assert.equal(c.room.length, 1, r.text); return /^@(\w+) ready to check/.exec(c.room[0])[1]; };

test('GH-24: ready asks a checker from another provider, at normal and high risk, for Claude and Gemini builds', () => {
  for (const risk of ['normal', 'high']) {
    assert.equal(who(readyCase({ risk })), 'Gravity', `Claude built, ${risk}`);
    assert.equal(who(readyCase({ risk, built: 'Carbon (Gemini)' })), 'Veritas', `Gemini built, ${risk}`);
    assert.equal(who(readyCase({ risk, built: 'Gravity (Gemini 3 Pro)' })), 'Veritas', 'never the builder');
  }
  const c = readyCase({ risk: 'high' }); c.go();
  assert.deepEqual(c.asks, ['staple', 'id-of-staple']);
  assert.ok(c.room[0].startsWith(`@Gravity ready to check: ${PR_URL(REPO, 7)} at \`${SHA}\`. Risk HIGH.`), c.room[0]);
  assert.match(c.room[0], /GH-9: a change \(built by Keel \(Opus\)\)\nBrief: node scripts\/programme\.mjs brief 7$/);
  assert.equal((c.room[0].match(/@/g) ?? []).length, 1, 'only the checker is mentioned');
  assert.doesNotMatch(readyCase({ built: 'Keel (Opus) @Rook' }).go('--dry').text, /@Rook/);
});

test('GH-24: --to picks another checker, but never one whose verdict would not count', () => {
  const c = readyCase(); assert.equal(c.go('--to', 'carbon').code, 0); assert.match(c.room[0], /^@Carbon ready/);
  for (const name of ['Veritas', 'Marley', 'Keel']) {
    const x = readyCase(), r = x.go('--to', name);
    assert.equal(r.code, 1, name); assert.match(r.text, new RegExp(`${name}'s verdict wouldn't count here .*ask Gravity or Carbon`)); assert.deepEqual(x.asks, []);
  }
  // Default clock is 2027-01-10, after Rook starts. Before that day Rook is refused by date (GH-567).
  { const plan = () => ({ fetchedAt: new Date(clock.now() - 3_600_000).toISOString(), windows: [{ kind: 'seven_day', usedPercent: 10, resetsAt: new Date(clock.now() + 86_400_000).toISOString() }] });
    const x = readyCase({ plan }), r = x.go('--to', 'Rook'); assert.equal(r.code, 0, r.text); assert.match(x.room[0], /^@Rook ready/); }
  for (const bad of [['--to'], ['--too', 'Carbon'], ['x']]) assert.match(readyCase().go(...bad).text, /usage: ready/);
});

test('GH-24: whoever ready asks could give a PASS that merge accepts', () => {
  for (const built of ['Keel (Opus)', 'Carbon (Gemini)', 'Rook (GPT-5)']) for (const files of [['carbon-buzz/x.mjs'], ['scripts/programme.mjs']]) for (const repo of [REPO, MABEL, BRAIN]) {
    const x = { pr: pr({ body: `Built by: ${built}` }), files, issue: issue(), comments: [], repo }, can = whoMayCheck(x);
    assert.ok(can.length, built);
    for (const n of can) assert.deepEqual(checkProblems({ ...x, comments: [say(`Cross-family check (${n}, at \`${SHA}\`): **PASS**\nRan: x`, `${n.toLowerCase()}-wa[bot]`)] }), [], `${n} on ${built}`);
  }
});

test('GH-24: asking again at the same commit posts nothing; a new commit is asked for again', () => {
  const room = [], a = readyCase({ room });
  a.go(); const again = a.go();
  assert.equal(again.code, 0); assert.match(again.text, /Gravity was already asked at this commit, in #staple\. Nothing posted/); assert.equal(room.length, 1);
  const next = readyCase({ room, sha: OLD }).go();
  assert.equal(next.code, 0, next.text); assert.equal(room.length, 2); assert.ok(room[1].includes(OLD));
  // Talk about the PR isn't an ask, and an ask to somebody whose verdict doesn't count isn't one either.
  const talk = [`I looked at ${PR_URL(REPO, 7)} at \`${SHA}\``, `@Veritas ready to check: ${PR_URL(REPO, 7)} at \`${SHA}\`. Risk NORMAL.`];
  assert.equal(readyCase({ room: talk }).go().code, 0); assert.match(talk[2], /^@Gravity/);
  // Sending somebody else after the first ask is a choice, so it posts.
  a.go('--to', 'Carbon'); assert.match(room.at(-1), /^@Carbon/);
});

test('GH-24: ready refuses a PR that is not ready, says why, and posts nothing', () => {
  const pass = at => say(`Cross-family check (Gravity, at \`${at}\`): **PASS**\nRan: x`, 'gravity-wa[bot]'), fail = at => say(`Cross-family check (Gravity, at \`${at}\`): **FAIL**\nBlocks: done-when, point 2`, 'gravity-wa[bot]');
  for (const [over, re] of [
    [{ gate: 'failure' }, /the gate is FAIL/], [{ gate: null }, /the gate is/], [{ state: 'closed' }, /not an open, finished PR/],
    [{ issueOver: { labels: ['type:tool', 'risk:normal'] } }, /not marked ready-to-build/], [{ built: 'someone' }, /can't tell the builder's provider/],
    [{ comments: [fail(SHA)] }, /checker failed it: done-when, point 2/],
    [{ comments: [fail(OLD), fail(OLD)] }, /failed 2 times: Marley/],
  ]) { const c = readyCase(over), r = c.go(); assert.equal(r.code, 1, r.text); assert.match(r.text, re); assert.deepEqual(c.asks, [], String(re)); }
  for (const [over, re] of [[{ comments: [pass(SHA)] }, /already checked at this commit/], [{ risk: 'low', files: ['scripts/lessons-gap.mjs'] }, /no checker needed: low risk/], [{ files: ['docs/x.md'] }, /only words change/]]) {
    const c = readyCase(over), r = c.go(); assert.equal(r.code, 0, r.text); assert.match(r.text, re); assert.deepEqual(c.asks, []);
  }
  const dry = readyCase(), r = dry.go('--dry'); assert.match(r.text, /Would post in #staple:\n@Gravity/); assert.deepEqual(dry.asks, []);
  assert.throws(() => readyCase({ sayOk: false }).go(), /did not confirm the message/);
});

test('GH-24: after a FAIL and a new commit, ready asks for a re-check, first from whoever failed it', () => {
  const fail = say(`Cross-family check (Carbon, at \`${OLD}\`): **FAIL**\nBlocks: done-when`, 'carbon-wa[bot]');
  const c = readyCase({ comments: [fail] }); assert.equal(who(c), 'Carbon'); assert.match(c.room[0], /RE-CHECK of a FAIL: rule on the fix, and name this commit/);
  // Saying "fresh" would let the builder's own provider pass at normal risk, but a mention can't open a fresh chat.
  const own = readyCase({ comments: [fail] }); assert.match(own.go('--to', 'Veritas').text, /Veritas's verdict wouldn't count here/); assert.deepEqual(own.asks, []);
  // The checker's own patch, applied unchanged, needs no re-check (rule 5).
  const patch = '--- a/carbon-buzz/x.mjs\n+++ b/carbon-buzz/x.mjs\n@@ -1 +1 @@\n-a\n+b';
  const same = readyCase({ comments: [say(`${fail.body}\n\`\`\`diff\n${patch}\n\`\`\``)], compare: [{ filename: 'carbon-buzz/x.mjs', patch: '@@ -1 +1 @@\n-a\n+b' }] });
  assert.match(same.go().text, /already checked at this commit/); assert.deepEqual(same.asks, []);
});

test('GH-24: a MABEL PR is asked for in #mabel, and told it has no CI; brain is asked for in #staple', () => {
  const m = readyCase({ repo: MABEL, built: 'Percy (Claude)' }); assert.equal(who(m), 'Gravity');
  assert.deepEqual(m.asks, ['mabel', 'id-of-mabel']);
  assert.match(m.room[0], /https:\/\/github\.com\/FusionOSv2\/mabel\/pull\/7/); assert.match(m.room[0], /no CI: put your own test run on a "Ran:" line/); assert.match(m.room[0], /brief FusionOSv2\/mabel#7$/);
  const b = readyCase({ repo: BRAIN }); b.go(); assert.equal(b.asks[0], 'staple');
});

// ---- GH-343: CAP runs as MABEL does, with its own checkers and room ------------------------------------------------
const CAP = 'FusionOSv2/cap';
const capSays = (who, v = 'PASS', login = 'gravity-wa[bot]', sha = SHA) => say(`Cross-family check (${who}, at \`${sha}\`): **${v}**\n${v === 'FAIL' ? 'Blocks: done-when' : 'Ran: npm test, 3/3'}`, login);
const capJob = (o = {}) => ({ pr: pr({ body: 'Built by: Antigravity (Gemini)' }), files: ['src/x.js'], issue: issue(), issuePrs: 1, siblings: null, repo: CAP, comments: [], ...o });

test('GH-343 Done when 1: cap#n works wherever mabel#n does, with MABEL\'s settings', () => {
  assert.deepEqual(parseTarget('cap#7'), { repo: CAP, number: 7 });
  assert.deepEqual(parseTarget('fusionosv2/CAP#3'), { repo: CAP, number: 3 });
  for (const bad of ['other/cap#5', 'cap#', 'cap#5x']) assert.equal(parseTarget(bad), null, bad);
  for (const k of ['ci', 'released', 'ownIssues', 'base']) assert.equal(REPOS[CAP][k], REPOS[MABEL][k], k);
  assert.deepEqual(REPOS[CAP].high.map(String), REPOS[MABEL].high.map(String));
  assert.equal(riskOf({ files: ['src/x.js'], repo: CAP, issue: issue() }), 'normal');
  assert.equal(riskOf({ files: ['src/auth.js'], repo: CAP, issue: issue() }), 'high');
  assert.deepEqual(issueRef({ title: 'x', body: 'Closes #8' }, CAP), { repo: CAP, number: 8 });
  assert.deepEqual(issueRef({ title: 'x', body: 'Part of warwickallan/staple#343' }, CAP), { repo: REPO, number: 343 });
  has(checkProblems(capJob({ pr: pr({ body: 'Built by: Percy (Claude)' }), comments: [say(capSays('Gravity').body.replace(/\nRan:.*/, ''))] })), /has no CI, so the PASS must state/);

  // Each command, on CAP's own issue 9 and PR 7; the Staple client refuses to be asked for either.
  const writes = [], full = { number: 7, html_url: PR_URL(CAP, 7), title: 'A change', body: 'Built by: Antigravity (Gemini)\nCloses #9', state: 'open', draft: false, changed_files: 1, created_at: '2026-12-23T00:00:00Z', head: { sha: SHA, ref: 'x' }, base: { ref: 'main', repo: { default_branch: 'main' } } };
  const cap = { repo: CAP, get: p => (p === 'pulls/7' ? full : p === 'issues/9' ? issue({ title: 'Its own nine' }) : null), write: a => { writes.push(a); return ''; },
    list: p => (p.startsWith('pulls/7/files') ? [{ filename: 'src/x.js' }] : p.startsWith('issues/7/comments') ? [capSays('Gravity, fresh')] : p.startsWith('pulls?state=all&head=') ? [] : p.startsWith('pulls?state=closed') ? [] : p.startsWith('pulls?') ? [full] : []) };
  const staple = { repo: REPO, get: p => { throw new Error(`staple asked for ${p}`); }, list: () => [], write: () => { throw new Error('staple write'); } };
  const go = (...argv) => { const r = quietly(() => main(argv, staple, r => (r === CAP ? cap : { ...staple, repo: r }))); return { code: r.code, text: r.logs.join('\n') }; };
  for (const [argv, re] of [[['dispatch', 'cap#9'], /DISPATCH FusionOSv2\/cap #9: Its own nine/], [['brief', 'cap#7'], /Issue FusionOSv2\/cap#9: Its own nine/], [['pr', 'cap#7'], /follows the programme/], [['ready', 'cap#7'], /already checked at this commit/], [['merge', 'cap#7'], /^FusionOSv2\/cap PR 7 merged\./m]]) {
    const r = go(...argv); assert.equal(r.code, 0, `${argv}: ${r.text}`); assert.match(r.text, re);
  }
  assert.deepEqual(writes, [['pr', 'merge', '7', '-R', CAP, '--merge', '--match-head-commit', SHA]]);
  assert.match(go('dispatch').text, /cap#n/);
});

const FRESH = n => capSays(`${n}, fresh`, 'PASS', `${n.toLowerCase()}-wa[bot]`);
const capMay = (built, o = {}) => whoMayCheck(capJob({ pr: pr({ body: `Built by: ${built}` }), ...o }));

test('GH-370 Done when 1: ready asks Gravity for a fresh check of a Gemini build, Carbon if Gravity built it, and never the builder', () => {
  for (const [built, asked] of [['Antigravity (Gemini)', 'Gravity'], ['Carbon / Antigravity / Gemini Carbon (Medium)', 'Gravity'], ['Gravity (Gemini 3 Pro)', 'Carbon'], ['Gravity / Antigravity (Gemini)', 'Carbon']]) {
    const x = readyCase({ repo: CAP, built }); assert.equal(who(x), asked, built);
    assert.match(x.room[0], /same provider: use a new chat and say "fresh" in the verdict, or it won't count\./);
    assert.deepEqual(capMay(built), [asked], built);
    // The PASS it asks for is one merge accepts; without "fresh", or from the builder, it isn't.
    const job = c => checkProblems(capJob({ pr: pr({ body: `Built by: ${built}` }), comments: [c] })), builder = asked === 'Gravity' ? 'Carbon' : 'Gravity';
    assert.deepEqual(job(FRESH(asked)), []);
    has(job(capSays(asked, 'PASS', `${asked.toLowerCase()}-wa[bot]`)), /both gemini: use another provider, or a fresh checker/);
    for (const login of [`${builder.toLowerCase()}-wa[bot]`, 'marley-wa[bot]']) assert.deepEqual(job(capSays(`${builder}, fresh`, 'PASS', login)), [`no checker's verdict yet: ${builder}'s doesn't count on ${CAP}, because it built this`]);
  }
  const claude = readyCase({ repo: CAP, built: 'Percy (Claude)' }); assert.equal(who(claude), 'Gravity'); assert.doesNotMatch(claude.room[0], /same provider/);
  assert.deepEqual(capMay('Percy (Claude)'), ['Gravity', 'Carbon']);
  // A FAIL is answered by a fresh re-check from the same seat.
  const again = readyCase({ repo: CAP, built: 'Antigravity (Gemini)', comments: [capSays('Gravity, fresh', 'FAIL', 'gravity-wa[bot]', OLD)] });
  assert.equal(who(again), 'Gravity'); assert.match(again.room[0], /RE-CHECK of a FAIL/); assert.doesNotMatch(again.room[0], /same provider/);
  // Nothing changes elsewhere: a checker of the builder's own provider still isn't asked.
  for (const repo of [REPO, MABEL, BRAIN]) assert.equal(who(readyCase({ repo, built: 'Carbon (Gemini)' })), 'Veritas', repo);
});

test('GH-370 Done when 2: the Grok seats and Veritas are not asked about CAP, even by name', () => {
  for (const built of ['Antigravity (Gemini)', 'Percy (Claude)', 'Rook (GPT-5)']) for (const no of ['Veritas', 'Kimbal', 'Elon']) {
    const x = readyCase({ repo: CAP, built }), r = x.go('--to', no);
    assert.equal(r.code, 1); assert.match(r.text, new RegExp(`${no}'s verdict wouldn't count here`)); assert.deepEqual(x.asks, []);
  }
});

test('GH-370 Done when 3: a high-risk CAP change nobody may check goes to Marley, once, and never to the builder\'s provider', () => {
  for (const built of ['Antigravity (Gemini)', 'Gravity (Gemini 3 Pro)']) {
    const x = readyCase({ repo: CAP, risk: 'high', built }); assert.equal(who(x), 'Marley', built);
    assert.deepEqual(x.asks, ['cap', 'id-of-cap']);
    assert.match(x.room[0], /Risk HIGH\.\n.*\nNobody may check this: it is high risk and built by gemini, and the checkers for FusionOSv2\/cap are Gravity \(gemini.*\) and Carbon \(gemini.*\)\. Marley decides who does\./);
    assert.doesNotMatch(x.room[0], /new chat|Give your verdict|Ran:/);
    assert.match(x.go().text, /Marley was already asked at this commit/); assert.equal(x.room.length, 1);
    for (const n of ['Gravity', 'Carbon']) assert.notDeepEqual(checkProblems(capJob({ pr: pr({ body: `Built by: ${built}` }), issue: issue({ labels: ['type:tool', 'risk:high', 'ready-to-build'] }), comments: [FRESH(n)] })), []);
  }
  assert.equal(who(readyCase({ repo: CAP, risk: 'high', built: 'Percy (Claude)' })), 'Gravity');
  assert.equal(who(readyCase({ repo: CAP, built: 'Gravity and Carbon (Gemini)' })), 'Marley', 'normal risk, but both built it');
});

test('GH-370 Done when 4: the rules and the brief say who checks CAP, as the code does', () => {
  assert.match(rulesText(), /CAP is checked by Gravity, or by Carbon if Gravity built it, in a fresh chat when the builder is Gemini too\. The builder,\s+Veritas, the Grok seats \(Kimbal, Elon\), Codex and Rook never check it.*When nobody may.*"ready" asks Marley who does/s);
  const b = (built, o = {}) => briefText({ ...capJob({ pr: pr({ body: `Built by: ${built}` }) }), ...o });
  assert.match(b('Antigravity (Gemini)'), /Who may check: Gravity \(in a fresh chat\), never the builder\./);
  assert.match(b('Gravity (Gemini)'), /Who may check: Carbon \(in a fresh chat\), never the builder\./);
  // As on cap PR 4: a PASS already there doesn't make the builder a checker.
  assert.match(b('Carbon / Antigravity / Gemini Carbon (Medium)', { comments: [capSays('Gravity, fresh')] }), /Who may check: Gravity \(in a fresh chat\), never the builder\./);
  assert.match(b('Percy (Claude)'), /Who may check: Gravity or Carbon, never the builder\./);
  assert.match(b('Antigravity (Gemini)', { files: ['src/auth.js'] }), /Who may check: nobody on this repo's list\. Marley decides who does\./);
  assert.doesNotMatch(b('Carbon (Gemini)', { repo: MABEL }), /Who may check/);
});

test('GH-343 and GH-370 Done when 2: a Veritas or Grok verdict on CAP is passed over, PASS or FAIL, whoever posts it; elsewhere it still counts', () => {
  for (const [c, name = 'Veritas'] of [[capSays('Veritas', 'PASS', 'veritas-wa[bot]')], [capSays('Veritas, Claude, fresh', 'PASS', 'marley-wa[bot]')], [capSays('Claude, fresh', 'PASS', 'veritas-wa[bot]')], [capSays('Veritas', 'FAIL', 'veritas-wa[bot]')],
    ...['Kimbal', 'Elon', 'Grok'].flatMap(n => ['PASS', 'FAIL'].map(v => [capSays(n, v, 'marley-wa[bot]'), n]))]) {
    assert.deepEqual(checkProblems(capJob({ comments: [c] })), [`no checker's verdict yet: ${name}'s doesn't count on FusionOSv2/cap`]);
    // It neither undoes a real PASS nor answers a real FAIL, before or after it.
    const pass = capSays('Gravity, fresh'), fail = say(`${capSays('Gravity, fresh', 'FAIL').body}\nRan: npm test, 2/3`, 'gravity-wa[bot]');
    for (const comments of [[pass, c], [c, pass]]) assert.deepEqual(checkProblems(capJob({ comments })), []);
    for (const comments of [[fail, c], [c, fail]]) has(checkProblems(capJob({ comments })), /^checker failed it: done-when/);
    assert.equal(who(readyCase({ repo: CAP, built: 'Antigravity (Gemini)', comments: [c] })), 'Gravity');
  }
  assert.deepEqual(checkProblems(capJob({ repo: MABEL, comments: [capSays('Veritas', 'PASS', 'veritas-wa[bot]')] })), []);
});

test('GH-343 Done when 3: CAP\'s asks and verdicts go to #cap only; the others go where they did', () => {
  const c = readyCase({ repo: CAP, built: 'Antigravity (Gemini)' }); assert.equal(who(c), 'Gravity');
  assert.deepEqual(c.asks, ['cap', 'id-of-cap']);
  assert.match(c.room[0], /Give your verdict in #cap only, and on the PR\./);
  const claude = readyCase({ repo: CAP, built: 'Percy (Claude)' }); claude.go(); assert.match(claude.room[0], /verdict in #cap only, and on the PR\./);
  const brief = o => briefText({ ...capJob(), ...o });
  const failed = [capSays('Gravity, fresh', 'FAIL', 'gravity-wa[bot]', OLD)];
  for (const text of [c.room[0], brief({}), brief({ comments: failed })]) assert.doesNotMatch(text, /#staple|#general/);
  for (const comments of [[], failed]) {
    assert.match(brief({ comments }), /@mention Marley in Buzz #cap with the verdict/);
    for (const repo of [REPO, MABEL, BRAIN]) assert.match(brief({ comments, repo, files: ['carbon-buzz/x.mjs'] }), /@mention Marley in Buzz #staple with the verdict/);
  }
  const m = readyCase({ repo: MABEL, built: 'Percy (Claude)' }); m.go(); assert.doesNotMatch(m.room[0], /Give your verdict/);
});

test('GH-343 Done when 4: the rules and AGENTS.md say who leads and builds CAP, and the limit on its material stays', () => {
  assert.match(rulesText(), /Travers leads CAP \(FusionOSv2\/cap\) and Antigravity \(Gemini\) builds it/);
  const agents = readFileSync(new URL('../AGENTS.md', import.meta.url), 'utf8');
  assert.match(agents, /Travers leads CAP \(`FusionOSv2\/cap`\) and Antigravity builds it/);
  assert.match(agents, /^- No CAP or biosafety material\./m);
});

test('GH-435: AGENTS.md is short enough to be shown at start-up, with its Limits', () => {
  // Claude Code shows only the first 2,000 characters or so of a start-up message over about 10,000. The start-up scripts print the Limits and
  // the rest as two messages, with a few hundred characters of their own around each. Too long? Shorten a rule; don't raise the number.
  const all = readFileSync(new URL('../AGENTS.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const limits = all.match(/^## Limits\n[\s\S]*?(?=^## )/m)?.[0] ?? '';
  assert.match(limits, /Always ask Warwick first/);
  assert.ok(limits.length <= 8700, `the Limits are ${limits.length} characters`);
  assert.ok(all.length - limits.length <= 8700, `the rest is ${all.length - limits.length} characters`);
});

test('GH-24: Buzz is used as the caller only, through say.mjs, and no key is shown', () => {
  const root = mkdtempSync(join(tmpdir(), 'ready-24-')), bell = join(root, 'bell'), id = a => join(root, a, 'buzz-identity.txt');
  try {
    for (const d of ['bell', 'Keel', 'Percy']) mkdirSync(join(root, d));
    for (const a of ['Keel', 'Percy']) writeFileSync(id(a), `nsec: nsec1${a.toLowerCase()}secret`);
    // A pretend relay: 700 messages, so the ask is on the second page. MODE makes it refuse or go quiet.
    writeFileSync(join(bell, 'lib.mjs'), `
      const all = Array.from({ length: 700 }, (_, i) => ({ id: 'm' + i, created_at: 1000 + i, tags: [], content: i === 3 ? 'the old ask FIND-ME' : 'talk' }));
      export const loadIdentity = f => { if (process.env.MODE === 'leak') throw new Error('bad key nsec1keelsecret'); return { f }; };
      export async function connect() { const on = [];
        return { on: (_, h) => on.push(h), off: (_, h) => on.splice(on.indexOf(h), 1), send(raw) { const [t, sub, f] = JSON.parse(raw); if (t !== 'REQ') return;
          const tell = m => [...on].forEach(h => h(JSON.stringify(m)));
          if (f.kinds[0] === 39000) { for (const n of ['staple', 'mabel']) tell(['EVENT', sub, { id: n, tags: [['d', 'id-' + n], ['name', n]] }]); return tell(['EOSE', sub]); }
          if (process.env.MODE === 'refuse') return tell(['CLOSED', sub, 'rate-limited']);
          for (const e of all.filter(e => e.created_at <= (f.until ?? 1e12)).reverse().slice(0, f.limit)) tell(['EVENT', sub, e]);
          if (process.env.MODE !== 'quiet') tell(['EOSE', sub]); } }; }`);
    writeFileSync(join(bell, 'say.mjs'), `console.log(JSON.stringify({ ok: true, args: process.argv.slice(2) }));`);
    const env = { STAPLE_GH: 'node C:/x/85-gh-as.mjs Keel gh', STAPLE_BUZZ_IDENTITY: id('Keel'), STAPLE_BUZZ_DIR: bell };
    const run = extra => (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, BUZZ_FIND_WAIT_MS: '300', ...extra } });
    const b = buzz(env, run({}));
    assert.deepEqual(b.find('staple', 1, 'FIND-ME'), { channel: 'id-staple', messages: ['the old ask FIND-ME'] });
    assert.deepEqual(b.say('id-staple', 'hello "there"\nline 2').args, [id('Keel'), '--channel', 'id-staple', '--text', 'hello "there"\nline 2']);
    assert.throws(() => b.find('nowhere', 1, 'x'), /0 Buzz rooms are called "nowhere"/);
    // Not being able to look is an error, never "nobody has asked".
    assert.throws(() => buzz(env, run({ MODE: 'refuse' })).find('staple', 1, 'x'), /refused the lookup/);
    assert.throws(() => buzz(env, run({ MODE: 'quiet' })).find('staple', 1, 'x'), /did not finish answering/);
    assert.throws(() => buzz(env, run({ MODE: 'leak' })).find('staple', 1, 'x'), e => /\[key\]/.test(e.message) && !/nsec1/.test(e.message));
    assert.throws(() => buzz({ ...env, STAPLE_BUZZ_IDENTITY: id('Percy') }), /not in Keel's own folder/);
    for (const k of Object.keys(env)) assert.throws(() => buzz({ ...env, [k]: '' }), /^Error: set STAPLE_/, k);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('GH-24: ready works out its settings from the caller\'s name, and never lets it be somebody else\'s', () => {
  const env = (argv, e = {}, exists = () => true) => callerEnv(['ready', '7', ...argv], e, exists);
  const keel = env(['--as', 'Keel']);
  assert.match(keel.STAPLE_GH, /^node \S+gh-as\.mjs Keel gh$/); assert.match(keel.STAPLE_BUZZ_IDENTITY, /\/Keel\/buzz-identity\.txt$/); assert.match(keel.STAPLE_BUZZ_DIR, /buzz-bell$/);
  assert.doesNotThrow(() => buzz(keel), 'the name alone is enough for Buzz');
  // The name STAPLE_GH already holds is enough too.
  const gh = 'node D:/tools/gh-as.mjs Marley gh', marley = env([], { STAPLE_GH: gh });
  assert.equal(marley.STAPLE_GH, gh); assert.match(marley.STAPLE_BUZZ_IDENTITY, /\/Marley\/buzz-identity\.txt$/);
  // What the environment sets wins.
  const own = env(['--as', 'Gravity'], { STAPLE_AGENT_ROOT: '/srv/agents', STAPLE_BUZZ_DIR: '/srv/bell' });
  assert.equal(own.STAPLE_BUZZ_IDENTITY, '/srv/agents/Gravity/buzz-identity.txt'); assert.equal(own.STAPLE_BUZZ_DIR, '/srv/bell');
  assert.equal(env(['--as', 'Keel'], { STAPLE_BUZZ_IDENTITY: '/x/Keel/id.txt' }).STAPLE_BUZZ_IDENTITY, '/x/Keel/id.txt');
  // Not somebody else.
  assert.throws(() => env(['--as', 'Percy'], { STAPLE_GH: gh }), /STAPLE_GH is Marley's, so this can't run as Percy/);
  assert.throws(() => buzz(env(['--as', 'Keel'], { STAPLE_BUZZ_IDENTITY: '/x/Percy/id.txt' })), /not in Keel's own folder/);
  for (const name of [[], ['../Percy'], ['Keel gh'], ['--dry'], ['']]) assert.throws(() => env(['--as', ...name]), /--as needs your own agent name/, name.join());
  assert.throws(() => env(['--as', 'Nobody'], {}, () => false), /no Buzz identity for Nobody at/);
  assert.doesNotThrow(() => env(['--as', 'Nobody', '--dry'], {}, () => false), 'a dry run posts nothing, so needs none');
  // No name, and every other command, get the environment as it was.
  const bare = {}; assert.equal(env([], bare), bare); assert.equal(callerEnv(['merge', '7', '--as', 'Keel'], bare), bare);
  assert.throws(() => buzz(env([], bare)), /set STAPLE_/);
  // The command takes --as in any order, and once.
  const c = readyCase(); assert.equal(c.go('--as', 'Keel', '--to', 'Carbon').code, 0); assert.match(c.room[0], /^@Carbon/);
  assert.match(readyCase().go('--as', 'Keel', '--as', 'Percy').text, /usage: ready/);
});

// ---- GH-308: the checker's own patch, plus the test it asked for -------------------------------------------------------
// The shapes are the three real cases of 21 Dec 2026, with made-up names: two only added lines to a test, one also removed some.
const FIX = '--- a/tools/loop.js\n+++ b/tools/loop.js\n@@ -1,2 +1,2 @@\n keep\n-old\n+new';
const fixed = { filename: 'tools/loop.js', status: 'modified', additions: 1, deletions: 1, patch: '@@ -1,2 +1,2 @@\n keep\n-old\n+new' };
const added = (filename = 'tools/test-loop.js', o = {}) => ({ filename, status: 'modified', additions: 2, deletions: 0, patch: '@@ -5,2 +5,4 @@\n a\n+one\n+two\n b', ...o });
const failWith = (who = 'Carbon', login = 'carbon-wa[bot]') => say(`Cross-family check (${who}, at \`${OLD.slice(0, 8)}\`): **FAIL**\nBlocks: now broken: x\n\`\`\`diff\n${FIX}\n\`\`\``, login);
const confirms = (rest = 'Ran: tools/test-loop.js, 5 passed', o = {}) => verdict('PASS', rest, 'Carbon', o.sha);
const after = (files, comments = [failWith(), confirms()], o = {}) => checkProblems({ ...job(), comments, compare: () => files, ...o });

test('GH-308: the same checker confirms its patch plus added test lines, with no fresh session', () => {
  assert.deepEqual(after([fixed, added()]), []);
  assert.deepEqual(after([fixed, added('tools/test-loop.js', { status: 'added' })]), [], 'a new test file only adds lines');
  assert.deepEqual(after([fixed, added(), added('scripts/y.test.mjs')], [failWith(), confirms('Ran: test-loop and y.test.mjs')]), []);
  assert.deepEqual(after([fixed, added()], undefined, { repo: MABEL }), []);
});

test('GH-308: on CAP, anything more than added test lines still needs a fresh re-check; elsewhere a verdict at this commit is enough', () => {
  const strict = { repo: CAP };
  const refused = {
    'a test line removed': [fixed, added(undefined, { additions: 1, deletions: 1, patch: '@@ -5,2 +5,2 @@\n a\n-b\n+c' })],
    'only removals': [fixed, added(undefined, { additions: 0, deletions: 1, patch: '@@ -5,2 +5,1 @@\n a\n-b' })],
    'another file': [fixed, added('tools/other.js')],
    'a new file that is not a test': [fixed, added('tools/helper.js', { status: 'added' })],
    'a deletion the text does not show': [fixed, added(undefined, { deletions: 1 })],
    'a test whose mode changed, not its text': [fixed, added(undefined, { additions: 0, patch: undefined })],
    'a renamed test': [fixed, added(undefined, { status: 'renamed' })],
    'a test GitHub shows no text for': [fixed, added(undefined, { patch: undefined })],
    'a test GitHub cut short': [fixed, added(undefined, { additions: 900 })],
    'no counts from GitHub': [fixed, added(undefined, { additions: undefined, deletions: undefined })],
    'the patch with a change': [{ ...fixed, patch: fixed.patch + '\n+more' }, added()],
    'the patch left out': [added()],
    'more files than GitHub lists': [fixed, ...Array.from({ length: 299 }, (_, i) => added(`tools/test-loop${i}.js`))],
  };
  for (const [why, files] of Object.entries(refused)) { has(after(files, undefined, strict), /fresh session/, why); assert.deepEqual(after(files), [], why); }
  const another = [failWith(), verdict('PASS', 'Ran: test-loop', 'Gravity')];
  has(after([fixed, added()], another, strict), /fresh session/, 'another checker'); assert.deepEqual(after([fixed, added()], another), []);
  has(after([fixed, added()], [failWith(), confirms(undefined, { sha: OLD.slice(0, 8) })]), /older version/);
  has(after([fixed, added()], [failWith()]), /older version/, 'added tests are never waved through without a verdict');
  assert.deepEqual(after(refused['a test line removed'], [failWith(), verdict('PASS', '', 'Carbon, fresh re-check')]), [], 'a fresh re-check still settles it');
});

test('GH-308: on CAP, the confirming verdict names every added test and has a "Ran:" line', () => {
  const strict = { repo: CAP }, c = rest => after([fixed, added()], [failWith(), confirms(rest)], strict);
  for (const rest of ['', 'The test-loop test is good.', 'Ran: everything', 'Ran: test-loop-extra', 'Ran: my-test-loop']) has(c(rest), /must name them \(tools\/test-loop\.js\) and say what it ran on a "Ran:" line/, rest);
  has(after([fixed, added(), added('tools/test-b.js')], undefined, strict), /must name them \(tools\/test-loop\.js, tools\/test-b\.js\)/);
  assert.deepEqual(after([fixed], [failWith(), confirms('')]), [], 'the patch alone needs neither, as before');
});

test('GH-308: a checker from the builder\'s own provider keeps its FAIL\'s standing', () => {
  const pass = say(`Cross-family check (Veritas, at \`${SHA.slice(0, 8)}\`): **PASS**\nRan: test-loop`, 'veritas-wa[bot]');
  assert.deepEqual(after([fixed, added()], [failWith('Veritas, fresh', 'veritas-wa[bot]'), pass]), []);
  has(after([fixed, added()], [failWith('Veritas', 'veritas-wa[bot]'), pass]), /fresh checker whose verdict says "fresh"/);
  has(after([fixed, added()], [failWith('Veritas, fresh', 'veritas-wa[bot]'), { ...pass, body: pass.body.replace('test-loop', 'everything') }]), /must name them/);
  has(after([fixed, added('tools/other.js')], [failWith('Veritas, fresh', 'veritas-wa[bot]'), pass]), /fresh checker whose verdict says "fresh"/, 'the builder\'s own provider always needs a fresh chat');
});

test('GH-308: one narrow rule says what a test file is, and `rules` prints it', () => {
  for (const f of ['scripts/programme.test.mjs', 'app/server/src/x.test.ts', 'app/ui/src/X.test.tsx', 'src/core/llm.test.mjs', 'tools/test-loop.js', 'app/src/test/java/a/FeedTest.kt', 'app/src/testDebug/java/a/ShotTest.kt']) assert.ok(isTestFile(f), f);
  for (const f of ['src/bin/honcho-test.mjs', 'scripts/staple-test-install.mjs', 'app/staple-tests.txt', 'app/server/src/__tests__/helper.ts', 'src/test/fetchGuard.mjs', 'app/src/test/java/a/FakeServer.kt', 'app/src/main/java/a/FeedTest.kt',
    'cockpit/test-x.js', 'tools/test-data.json', 'tools/sub/test-x.js', 'tools/latest-x.js', 'x.test.mjs.bak', '.github/workflows/tests.yml', 'carbon-buzz/test.mjs']) assert.ok(!isTestFile(f), f);
  assert.match(rulesText(), /lines added\s+to test files \(\*\.test\.js\/ts and kin, tools\/test-\*\.js, app\/src\/test\*\/\.\.\.Test\.kt\)/);
});

test('GH-308: ready and brief tell the checker it can confirm in the same chat, and only then', () => {
  const fail = failWith();
  const c = readyCase({ comments: [fail], compare: [fixed, added()] });
  assert.equal(who(c), 'Carbon');
  assert.match(c.room[0], /Only your patch and added tests \(tools\/test-loop\.js\) changed, so you can confirm in the same chat/);
  assert.ok(!/use a new chat/.test(c.room[0]));
  const other = readyCase({ comments: [fail], compare: [fixed, added('tools/other.js')] });
  assert.equal(who(other), 'Carbon'); assert.match(other.room[0], /rule on the fix, and name this commit/); assert.ok(!/fresh|same chat/.test(other.room[0]));
  const another = readyCase({ comments: [fail], compare: [fixed, added()] }); another.go('--to', 'Gravity');
  assert.match(another.room[0], /^@Gravity[\s\S]*rule on the fix, and name this commit/, 'not the one who wrote the patch');
  const b = fix => briefText({ pr: pr(), files: [], issue: issue(), comments: [fail], fix, ci: [] });
  assert.match(b([fixed, added()]), /added tests \(tools\/test-loop\.js\) changed\. Whoever failed it can confirm in the same chat/);
  assert.match(b([fixed, added('tools/other.js')]), /leave out "fresh": the verdict still counts, unless your provider built this PR/);
});

// ---- GH-310: a FAIL stands until a PASS that answers it ----------------------------------------------------------------
// The real order on a MABEL PR, 21 Dec: a FAIL, a PASS that didn't count (it removed test lines), then a PASS at a newer commit.
const MID = 'c'.repeat(40);
const midPass = (who = 'Carbon', rest = 'Ran: test-loop') => verdict('PASS', rest, who, MID.slice(0, 8));
const removedLines = added(undefined, { deletions: 1, patch: '@@ -5,2 +5,3 @@\n a\n-b\n+one\n+two' });
// What changed from the FAIL to the middle commit, and from the FAIL to the head.
const steps = (toMid, toHead) => (_sha, to) => (to && MID.startsWith(to) ? toMid : toHead);
const three = (last, { mid = midPass(), toMid = [fixed, removedLines], toHead = [fixed, added()], ...o } = {}) => checkProblems({ ...job(), comments: [failWith(), mid, ...(last ? [last] : [])], compare: steps(toMid, toHead), ...o });

test('GH-310: a PASS that did not count leaves the FAIL standing, and the change is measured from that FAIL', () => {
  // On CAP, where a re-check still has to be fresh; what an uncounted PASS leaves behind is the same everywhere.
  const onCap = (last, o) => three(last, { repo: CAP, ...o });
  assert.deepEqual(onCap(confirms()), [], 'the patch plus added tests, from the FAIL to the head');
  has(onCap(confirms('Ran: everything')), /must name them/);
  has(onCap(confirms(), { toHead: [fixed, added('tools/other.js')] }), /fresh session/, 'an unrelated file since the FAIL');
  has(onCap(confirms(), { toHead: [fixed, removedLines] }), /fresh session/);
  has(onCap(verdict('PASS', 'Ran: all', 'Gravity')), /fresh session/, 'another checker still has to be fresh');
  assert.deepEqual(onCap(verdict('PASS', 'Ran: all', 'Gravity, fresh re-check')), []);
  has(checkProblems({ ...job(), comments: [verdict('FAIL', 'Blocks: leak: x', 'Carbon', OLD.slice(0, 8)), verdict('PASS'), verdict('PASS')], repo: CAP }), /fresh session/, 'saying PASS twice is not an answer');
  has(onCap(confirms(), { mid: say('Cross-family check (Carbon, fresh): **PASS**'), toHead: [fixed, added('tools/other.js')] }), /fresh session/, 'a PASS that names no commit answers nothing');
  // Elsewhere: a PASS that names no commit, or by the builder's own provider without a fresh chat, still answers nothing.
  const own = { ...verdict('PASS', 'Ran: all', 'Veritas', MID.slice(0, 8)), user: { login: 'veritas-wa[bot]' } };
  for (const mid of [say('Cross-family check (Carbon): **PASS**'), own]) assert.ok(standingFail({ ...job(), comments: [failWith(), mid], compare: () => [fixed, added()] }), mid.body);
  assert.equal(standingFail({ ...job(), comments: [failWith(), midPass('Gravity')], compare: () => [fixed] }), null, 'one that counted does');
});

test('GH-310: a FAIL that was answered stays answered, and a later PASS is a first check', () => {
  const newer = { toHead: [fixed, added('tools/other.js')] };
  assert.deepEqual(three(verdict('PASS', '', 'Gravity'), { mid: midPass('Gravity, fresh re-check', ''), ...newer }), [], 'by a fresh re-check');
  assert.deepEqual(three(verdict('PASS', '', 'Gravity'), { toMid: [fixed], ...newer }), [], 'by the checker confirming its patch');
  assert.deepEqual(three(verdict('PASS', '', 'Gravity'), { toMid: [fixed, added()], ...newer }), [], 'by the checker confirming its patch and tests');
  has(three(null, { mid: midPass('Gravity, fresh re-check', '') }), /older version/, 'the head still needs its own verdict');
  has(three(null, { ...newer }), /older version/, 'a PASS at an older commit is only old, never "not fresh"');
  const stray = verdict('PASS', '', 'Someone', 'd'.repeat(8));
  assert.deepEqual(checkProblems({ ...job(), comments: [failWith(), midPass('Gravity, fresh re-check', ''), stray, verdict('PASS', '', 'Gravity')], compare: () => newer.toHead }), [], 'a stray PASS afterwards does not undo the answer');
});

test('GH-310: ready and brief treat it as a re-check, and ask for a verdict that will count', () => {
  const comments = [failWith(), say('Cross-family check (Carbon): **PASS**')], answered = [failWith(), midPass()];   // the first names no commit, so it never counted
  const same = readyCase({ comments, compare: [fixed, added()] });
  assert.equal(who(same), 'Carbon'); assert.match(same.room[0], /you can confirm in the same chat/);
  const other = readyCase({ comments, compare: [fixed, added('tools/other.js')] });
  assert.equal(who(other), 'Carbon'); assert.match(other.room[0], /rule on the fix, and name this commit/);
  const brief = (toMid, toHead, comments) => briefText({ pr: pr(), files: ['carbon-buzz/x.mjs'], issue: issue(), comments, compare: steps(toMid, toHead), fix: toHead, ci: [] });
  assert.match(brief([fixed, removedLines], [fixed, added()], comments), /^RE-CHECK[\s\S]*Blocks: now broken: x/);
  assert.match(brief([fixed], [fixed, added('tools/other.js')], answered), /^CHECK/, 'answered: an ordinary brief');
});

// Real git, with real merges, answering as GitHub's compare does: from the merge base, with each file's blob, counts and patch.
function repoCase() {
  const dir = mkdtempSync(join(tmpdir(), 'gh310-')), git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const write = files => { for (const [f, text] of Object.entries(files)) { mkdirSync(join(dir, f, '..'), { recursive: true }); writeFileSync(join(dir, f), text); } git('add', '-A'); git('commit', '-qm', 'x'); return git('rev-parse', 'HEAD'); };
  const compare = (a, b) => {
    const mb = git('merge-base', a, b), A = git('rev-parse', a), B = git('rev-parse', b);
    const files = git('diff', '--no-renames', '--raw', '--no-abbrev', mb, B).split('\n').filter(Boolean).map(l => {
      const [, , , , sha, s, filename] = /^:(\d+) (\d+) (\w+) (\w+) (\w)\t(.+)$/.exec(l) ? [l, ...l.split(/[ \t]/)] : [];
      const [additions, deletions] = git('diff', '--no-renames', '--numstat', mb, B, '--', filename).split('\t').map(Number);
      return { filename, sha, status: { A: 'added', M: 'modified', D: 'removed' }[s], additions, deletions, patch: git('diff', '--no-renames', mb, B, '--', filename).split('\n').slice(1).join('\n').replace(/^[\s\S]*?(?=^@@)/m, '') };
    });
    return { status: A === B ? 'identical' : mb === A ? 'ahead' : mb === B ? 'behind' : 'diverged', merge_base_commit: { sha: mb }, files };
  };
  git('init', '-qb', 'master');
  write({ 'tools/loop.js': 'keep\nold\nend\n', 'tools/test-loop.js': 'a\nb\n', 'tools/test-all.js': 'one\ntwo\nthree\nfour\nfive\nsix\n', 'other.js': '1\n' });
  git('checkout', '-qb', 'pr'); const fail = write({ 'tools/loop.js': 'keep\nold\nend\nmine\n', 'tools/test-all.js': 'one\nmine\ntwo\nthree\nfour\nfive\nsix\n' });
  const fix = '--- a/tools/loop.js\n+++ b/tools/loop.js\n@@ -1,4 +1,4 @@\n keep\n-old\n+new\n end\n mine';
  const patched = { 'tools/loop.js': 'keep\nnew\nend\nmine\n', 'tools/test-loop.js': 'a\nb\nadded\n' };
  const master = files => { git('checkout', '-q', 'master'); write(files); git('checkout', '-q', 'pr'); };
  const merge = () => { try { git('merge', '-q', '--no-edit', 'master'); } catch { /* a conflict: the test settles it by writing the files */ } return git('rev-parse', 'HEAD'); };
  const pr = (o = {}) => ({ base: { ref: 'master' }, head: { sha: git('rev-parse', 'pr') }, ...o });
  const gh = { get: p => (p.startsWith('compare/') ? compare(...p.slice(8).split('...')) : { parents: git('log', '-1', '--format=%P', p.slice(8)).split(' ').map(sha => ({ sha })) }) };
  return { git, write, master, merge, fail, fix, patched, pr, gh, own: (o, from = fail) => compareTo(gh, pr(o))(from), done: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }) };
}
const inRepo = fn => { const r = repoCase(); try { fn(r); } finally { r.done(); } };
const namesOf = files => files.map(f => f.filename);

test('GH-310: merging master in is not the builder\'s change (real git)', () => inRepo(r => {
  r.write(r.patched);
  assert.deepEqual(testsBeside(r.fix, r.own()), ['tools/test-loop.js'], 'before any merge');
  // master changes a file the PR never touched, adds one, and changes one the PR also changed, further down.
  r.master({ 'other.js': '2\n', 'new.js': 'n\n', 'tools/test-all.js': 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n' }); r.merge();
  assert.deepEqual(namesOf(compareTo(r.gh, r.pr())(r.fail, undefined, true)), ['new.js', 'other.js', 'tools/loop.js', 'tools/test-all.js', 'tools/test-loop.js'], 'raw still shows it all');
  assert.deepEqual(namesOf(r.own()), ['tools/loop.js', 'tools/test-loop.js']);
  const pr3 = { ...pr(), ...r.pr() }, who = (sha, v, rest) => say(`Cross-family check (Carbon, at \`${sha.slice(0, 8)}\`): **${v}**\n${rest}`);
  const judge = comments => checkProblems({ ...job(), pr: pr3, comments, compare: compareTo(r.gh, pr3) }), failed = who(r.fail, 'FAIL', `Blocks: now broken: x\n\`\`\`diff\n${r.fix}\n\`\`\``);
  assert.deepEqual(judge([failed, who(pr3.head.sha, 'PASS', 'Ran: test-loop')]), [], 'the same checker confirms after the merge');
  has(judge([failed]), /older version/, 'and it still takes a verdict');
}));

test('GH-310: the FAIL\'s patch alone, with master merged in, still takes a verdict at the new commit (real git)', () => inRepo(r => {
  r.write({ 'tools/loop.js': r.patched['tools/loop.js'] }); r.master({ 'other.js': '2\n' }); r.merge();
  const pr3 = { ...pr(), ...r.pr() }, failed = say(`Cross-family check (Carbon, at \`${r.fail.slice(0, 8)}\`): **FAIL**\nBlocks: now broken: x\n\`\`\`diff\n${r.fix}\n\`\`\``);
  has(checkProblems({ ...job(), pr: pr3, comments: [failed], compare: compareTo(r.gh, pr3) }), /older version/);
}));

test('GH-310: what the builder does during or after the merge still counts (real git)', () => {
  const cases = {
    'a conflict settled by hand': r => { r.master({ 'tools/test-all.js': 'one\ntheirs\ntwo\nthree\nfour\nfive\nsix\n' }); r.merge(); r.write({ 'tools/test-all.js': 'one\nmine and theirs\ntwo\nthree\nfour\nfive\nsix\n' }); },
    'an edit to a file master brought': r => { r.master({ 'other.js': '2\n' }); r.merge(); r.write({ 'other.js': '2\nsneaked\n' }); },
    'a new file': r => { r.master({ 'other.js': '2\n' }); r.merge(); r.write({ 'sneak.js': 'x\n' }); },
    'master\'s change dropped': r => { r.master({ 'other.js': '2\n' }); r.merge(); r.write({ 'other.js': '1\n' }); },
    'its own earlier change dropped for master\'s': r => { r.master({ 'tools/test-all.js': 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n' }); r.merge(); r.write({ 'tools/test-all.js': 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n' }); },
    'history rewritten, so what the checker saw is gone though the patch is there': r => { r.git('checkout', '-qB', 'pr', 'master'); r.write({ 'tools/loop.js': 'keep\nnew\nend\n' }); },
  };
  for (const [why, change] of Object.entries(cases)) inRepo(r => { r.write(r.patched); change(r); assert.equal(testsBeside(r.fix, r.own()), null, why); });
});

test('GH-310: a merged PR is measured against its base as it was before the merge (real git)', () => inRepo(r => {
  r.write(r.patched); r.master({ 'other.js': '2\n' }); r.merge(); const head = r.git('rev-parse', 'HEAD');
  r.git('checkout', '-q', 'master'); r.git('merge', '-q', '--no-ff', '--no-edit', 'pr');
  assert.deepEqual(namesOf(r.own({ head: { sha: head }, merged_at: 'x', merge_commit_sha: r.git('rev-parse', 'HEAD') })), ['tools/loop.js', 'tools/test-loop.js']);
}));

test('GH-310: a file is left out only when it is surely the base\'s', () => {
  const f = (o = {}) => ({ filename: 'x.js', status: 'modified', sha: 'aa', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n a\n+b', ...o });
  const left = (now, base, before = []) => withoutBase({ files: [now], before, brought: [base] }).length;
  assert.equal(left(f(), f()), 0, 'the PR never touched it, and it matches the base');
  assert.equal(left(f({ patch: undefined }), f({ patch: undefined })), 0, 'the same for a file with no text');
  assert.equal(left(f({ sha: 'bb' }), f()), 1, 'the same line, put somewhere else');
  assert.equal(left(f({ sha: undefined }), f({ sha: undefined })), 1, 'no blob to compare');
  assert.equal(left(f(), f({ status: 'added' })), 1);
  assert.equal(left(f({ sha: 'bb' }), f(), [f()]), 0, 'the PR touched it, and only the base\'s lines changed since');
  assert.equal(left(f({ patch: undefined }), f({ patch: undefined }), [f()]), 1, 'the PR touched it, and GitHub shows no text');
  assert.equal(left(f({ additions: 9 }), f({ additions: 9 }), [f()]), 1, 'the PR touched it, and the text is cut short');
  const many = Array.from({ length: 300 }, (_, i) => f({ filename: `${i}.js` }));
  assert.deepEqual(withoutBase({ files: [...many, f()], before: [], brought: many }), [], 'past GitHub\'s 300 files, nothing is sure');
});

// ---- GH-314: board vs GitHub mismatches -----------------------------------------------------------

test('GH-314: findMismatches catches all four disagreement types across governed repos', () => {
  const MABEL = 'FusionOSv2/mabel';
  const link = (repo, n) => `https://github.com/${repo}/issues/${n}\nDetails`;
  const issuesByRepo = {
    [REPO]: [
      { number: 10, state: 'closed', state_reason: 'completed', title: 'Closed staple' },
      { number: 11, state: 'closed', state_reason: 'not_planned', title: 'Cancelled staple' },
      { number: 12, state: 'open', title: 'Reopened staple' },
      { number: 13, state: 'open', title: 'Duplicated staple' },
      { number: 14, state: 'open', title: 'Healthy open' },
      { number: 15, state: 'closed', state_reason: 'completed', title: 'Healthy closed' },
      { number: 16, state: 'open', title: 'PR not issue', pull_request: {} },
    ],
    [MABEL]: [
      { number: 44, state: 'closed', state_reason: 'completed', title: 'Closed mabel' },
      { number: 45, state: 'open', title: 'Healthy mabel' },
    ],
  };
  const cards = [
    { id: 'c10', identifier: 'STA-10', status: 'in_progress', title: 'Still open', description: link(REPO, 10) },
    { id: 'c11', identifier: 'STA-11', status: 'todo', title: 'Person card', assigneeUserId: 'u1', description: link(REPO, 11) },
    { id: 'c12', identifier: 'STA-12', status: 'done', title: 'Finished too early', description: link(REPO, 12) },
    { id: 'c13a', identifier: 'STA-13A', status: 'backlog', title: 'Dup A', description: link(REPO, 13) },
    { id: 'c13b', identifier: 'STA-13B', status: 'todo', title: 'Dup B', description: link(REPO, 13) },
    { id: 'c14', identifier: 'STA-14', status: 'in_progress', title: 'OK open', description: link(REPO, 14) },
    { id: 'c15', identifier: 'STA-15', status: 'done', title: 'OK closed', description: link(REPO, 15) },
    { id: 'c44', identifier: 'STA-44', status: 'backlog', title: 'Mabel open', description: link(MABEL, 44) },
    { id: 'c45', identifier: 'STA-45', status: 'todo', title: 'Mabel OK', description: link(MABEL, 45) },
    { id: 'c-unlinked', identifier: 'STA-151', status: 'todo', title: 'MABEL early card', description: 'No link here' },
    { id: 'c-sub', identifier: 'STA-152', status: 'todo', parentId: 'c14', title: 'Sub-card', description: '' },
    { id: 'c-done-unlinked', identifier: 'STA-153', status: 'done', title: 'Old done card', description: '' },
    { id: 'c-cancel-unlinked', identifier: 'STA-154', status: 'cancelled', title: 'Old cancelled', description: '' },
  ];
  const got = findMismatches({ repos: [REPO, MABEL], issuesByRepo, cards });
  assert.deepEqual(got, [
    { kind: 'closed-issue', repo: REPO, number: 10, desired: 'done', assigned: false, card: 'STA-10', status: 'in_progress', title: 'Still open' },
    { kind: 'closed-issue', repo: REPO, number: 11, desired: 'cancelled', assigned: true, card: 'STA-11', status: 'todo', title: 'Person card' },
    { kind: 'open-issue', repo: REPO, number: 12, card: 'STA-12', status: 'done', title: 'Finished too early' },
    { kind: 'duplicate', repo: REPO, number: 13, cards: ['STA-13A', 'STA-13B'] },
    { kind: 'closed-issue', repo: MABEL, number: 44, desired: 'done', assigned: false, card: 'STA-44', status: 'backlog', title: 'Mabel open' },
    { kind: 'no-issue', card: 'STA-151', status: 'todo', title: 'MABEL early card' },
  ]);
});

test('GH-314: operations and research cards marked no-issue are not reported', () => {
  assert.equal(cardHasNoIssueMark({ description: 'No issue: operations\nWeekly checks' }), true);
  assert.equal(cardHasNoIssueMark({ description: 'Intro\nno issue: research' }), true);
  assert.equal(cardHasNoIssueMark({ description: 'No issue:   ' }), false, 'a blank reason does not exempt');
  for (const label of NO_ISSUE_LABELS) {
    assert.equal(cardHasNoIssueMark({ labels: [label] }), true, label);
    assert.equal(cardHasNoIssueMark({ labels: [{ name: label.toUpperCase() }] }), true, label);
  }
  assert.equal(cardHasNoIssueMark({ labels: ['feature'], description: 'Build thing' }), false);

  const cards = [
    { id: '1', identifier: 'STA-200', status: 'todo', title: 'Ops task', description: 'No issue: operations' },
    { id: '2', identifier: 'STA-201', status: 'in_progress', title: 'Research', labels: [{ name: 'research' }], description: '' },
    { id: '3', identifier: 'STA-202', status: 'backlog', title: 'Tagged', labels: ['no-issue'], description: '' },
    { id: '4', identifier: 'STA-203', status: 'todo', title: 'Build without link', description: 'No issue:   ' },
  ];
  const got = findMismatches({ repos: [REPO], issuesByRepo: { [REPO]: [] }, cards });
  assert.deepEqual(got.map(m => m.card), ['STA-203']);
});

test('GH-314: mismatches command prints one line when clean, lists disagreements and exits 1 otherwise, and never writes', () => {
  const MABEL = 'FusionOSv2/mabel';
  assert.deepEqual([...ISSUE_REPOS], [REPO, MABEL, 'FusionOSv2/cap']);
  let writes = 0;
  const ghFor = issuesByRepo => repo => ({
    repo,
    list: () => issuesByRepo[repo] ?? [],
    write: () => { writes++; throw new Error('must never write'); },
  });
  const run = (argv, issuesByRepo, cards) => {
    const logs = [], real = console.log;
    console.log = m => logs.push(String(m));
    try {
      const code = main(argv, ghFor(issuesByRepo)(REPO), ghFor(issuesByRepo), undefined, undefined, undefined, () => cards);
      return { code, text: logs.join('\n') };
    } finally { console.log = real; }
  };
  const clean = run(
    ['mismatches'],
    { [REPO]: [{ number: 1, state: 'open' }], [MABEL]: [{ number: 2, state: 'closed', state_reason: 'completed' }] },
    [
      { id: 'a', identifier: 'STA-1', status: 'todo', description: `https://github.com/${REPO}/issues/1` },
      { id: 'b', identifier: 'STA-2', status: 'done', description: `https://github.com/${MABEL}/issues/2` },
      { id: 'c', identifier: 'STA-3', status: 'todo', description: 'No issue: operations' },
    ],
  );
  assert.equal(clean.code, 0);
  assert.equal(clean.text.split('\n').length, 1, 'clean output is one line');
  assert.match(clean.text, /^No mismatches \(/);
  assert.equal(writes, 0);

  const dirty = run(
    ['mismatches', '--repo', 'mabel'],
    { [MABEL]: [{ number: 5, state: 'closed', state_reason: 'completed' }] },
    [
      { id: 'm5', identifier: 'STA-50', status: 'backlog', title: 'Old mabel', description: `https://github.com/${MABEL}/issues/5` },
      { id: 'u1', identifier: 'STA-51', status: 'todo', title: 'Unlinked', description: '' },
    ],
  );
  assert.equal(dirty.code, 1);
  assert.match(dirty.text, /closed issue, open card: FusionOSv2\/mabel#5 is closed \(done\), but STA-50 is backlog/);
  assert.match(dirty.text, /no issue link: STA-51 \[todo\] Unlinked/);
  assert.match(dirty.text, /No issue: <reason>/);
  assert.equal(writes, 0);

  const bad = run(['mismatches', '--repo', 'stranger/repo'], {}, []);
  assert.equal(bad.code, 1);
  assert.match(bad.text, /not a governed repo/);
});

test('GH-314: board-read validates URLs/tokens, pages GET requests only, and never echoes tokens', async () => {
  assert.equal(parseBoardUrl('http://127.0.0.1:3100/'), 'http://127.0.0.1:3100');
  assert.throws(() => parseBoardUrl('ftp://127.0.0.1:3100'), /HTTP\(S\)/);
  assert.throws(() => parseBoardUrl('http://u:p@127.0.0.1:3100'), /credentials/);
  assert.throws(() => parseBoardUrl('http://127.0.0.1:3100?a=1'), /query/);

  assert.equal(readToken({ env: { STAPLE_BOARD_KEY: 'tok-env' } }), 'tok-env');
  assert.equal(readToken({ keyFile: 'f.json', readFile: () => '{"token":"tok-json"}\n' }), 'tok-json');
  assert.equal(readToken({ keyFile: 'f.txt', readFile: () => 'tok-plain\n' }), 'tok-plain');
  assert.throws(() => readToken({ env: {} }), /STAPLE_BOARD_KEY/);

  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ method: init.method, url, auth: init.headers.Authorization });
    if (url.endsWith('/api/agents/me')) return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ companyId: 'co-1' }) };
    if (url.includes('offset=0')) return { ok: true, status: 200, headers: new Headers({ 'X-Paperclip-Has-More': 'true' }), text: async () => JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ id: `c${i}` }))) };
    if (url.includes('offset=100')) return { ok: true, status: 200, headers: new Headers({ 'X-Paperclip-Has-More': 'false' }), text: async () => JSON.stringify([{ id: 'c100' }]) };
    throw new Error(`unexpected ${url}`);
  };
  const cards = await listCards({ board: 'http://127.0.0.1:3100', env: { STAPLE_BOARD_KEY: 'secret-xyz' }, fetchImpl });
  assert.equal(cards.length, 101);
  assert.ok(calls.every(c => c.method === 'GET'));

  await assert.rejects(
    () => listCards({
      board: 'http://127.0.0.1:3100',
      company: 'co-1',
      env: { STAPLE_BOARD_KEY: 'super-secret-token' },
      fetchImpl: async () => ({ ok: false, status: 401, headers: new Headers(), text: async () => '{"error":"Unauthorized"}' }),
    }),
    err => /HTTP 401/.test(err.message) && !err.message.includes('super-secret-token'),
  );

  let seenArgs = null;
  const fakeRun = (_cmd, args) => { seenArgs = args; return '[]'; };
  assert.deepEqual(readBoard({}, { STAPLE_GH: 'node gh-as.mjs Gravity gh', STAPLE_AGENT_ROOT: '/agents' }, fakeRun, p => p === '/agents/Gravity/claim-response.json'), []);
  assert.deepEqual(seenArgs.slice(-2), ['--key', '/agents/Gravity/claim-response.json']);
});

test('GH-556: a board list that changes between pages keeps each card once, and reads again if a card came back twice', async () => {
  const all = Array.from({ length: 102 }, (_, i) => ({ id: `c${i}` }));
  const shifted = [all[101], ...all.slice(0, 101)];
  let passes = 0;
  const fetchImpl = async (url) => {
    const offset = Number(new URL(url).searchParams.get('offset') ?? 0);
    if (offset === 0) passes++;
    const list = passes === 1 ? all : shifted;
    const page = (passes === 1 && offset === 100) ? [all[99], all[100]] : list.slice(offset, offset + 100);
    const more = offset + page.length < (passes === 1 && offset === 100 ? 102 : list.length);
    return { ok: true, status: 200, headers: new Headers({ 'X-Paperclip-Has-More': more ? 'true' : 'false' }), text: async () => JSON.stringify(page) };
  };
  const cards = await listCards({ board: 'http://127.0.0.1:3100', company: 'co-1', env: { STAPLE_BOARD_KEY: 'tok' }, fetchImpl });
  assert.equal(cards.length, 102);
  assert.equal(new Set(cards.map(c => c.id)).size, 102);
  assert.ok(cards.some(c => c.id === 'c101'), 'the card the first shifted read missed is in the second read');
  assert.equal(passes, 2, 'a repeated card makes the whole list be read again');
});

test('GH-556: three shifted board reads fail and say so', async () => {
  const page = Array.from({ length: 100 }, (_, i) => ({ id: `c${i}` }));
  let passes = 0;
  const fetchImpl = async (url) => {
    const offset = Number(new URL(url).searchParams.get('offset') ?? 0);
    if (offset === 0) passes++;
    const body = offset === 0 ? page : [page[0]];
    return { ok: true, status: 200, headers: new Headers({ 'X-Paperclip-Has-More': offset === 0 ? 'true' : 'false' }), text: async () => JSON.stringify(body) };
  };
  await assert.rejects(
    () => listCards({ board: 'http://127.0.0.1:3100', company: 'co-1', env: { STAPLE_BOARD_KEY: 'tok' }, fetchImpl }),
    /same card twice after three reads/,
  );
  assert.equal(passes, 3);
});

test('GH-314: --repo ignores cards linked to another governed repo, and a card belongs only to its first link across repos', () => {
  const MABEL = 'FusionOSv2/mabel';
  const stapleCard = { id: 's1', identifier: 'STA-10', status: 'todo', title: 'Staple work', description: `https://github.com/${REPO}/issues/10` };
  const mabelCard = {
    id: 'm1',
    identifier: 'STA-20',
    status: 'todo',
    title: 'MABEL work mentioning Staple',
    description: `https://github.com/${MABEL}/issues/44\nSee also https://github.com/${REPO}/issues/10`,
  };
  const unlinked = { id: 'u1', identifier: 'STA-30', status: 'todo', title: 'Truly unlinked', description: 'No link' };
  const issuesByRepo = {
    [REPO]: [{ number: 10, state: 'closed', state_reason: 'completed', title: 'Closed staple' }],
    [MABEL]: [{ number: 44, state: 'open', title: 'Open mabel' }],
  };
  // (a) Filtering to --repo mabel must not flag a correctly linked Staple card as having no issue.
  assert.deepEqual(
    findMismatches({ repos: [MABEL], issuesByRepo, cards: [stapleCard, mabelCard, unlinked] }),
    [{ kind: 'no-issue', card: 'STA-30', status: 'todo', title: 'Truly unlinked' }],
  );
  // (b) A MABEL card that mentions a Staple issue later is owned by MABEL only, not a duplicate or mismatch on Staple.
  assert.deepEqual(
    findMismatches({ repos: [REPO, MABEL], issuesByRepo, cards: [stapleCard, mabelCard] }),
    [{ kind: 'closed-issue', repo: REPO, number: 10, desired: 'done', assigned: false, card: 'STA-10', status: 'todo', title: 'Staple work' }],
  );
});

test('GH-407: until Gemini is back, a fresh Veritas verdict counts at any risk; after that, and on CAP, the old rule holds', t => {
  const at = '2026-12-25T09:00:00Z', before = '2026-12-24T14:44:59Z', after = '2026-12-27T10:40:00Z', by = (who, created_at, rest = 'Ran: x', login = 'veritas-wa[bot]') => ({ ...say(`Cross-family check (${who}, at \`${SHA}\`): **PASS**\n${rest}`, login), created_at });
  const job7 = { pr: pr({ body: 'Built by: Keel (Opus)\nWay back: revert' }), files: ['scripts/programme.mjs'], issue: issue({ labels: ['type:tool', 'risk:high', 'ready-to-build'] }) }, c = (comment, repo = REPO) => checkProblems({ ...job7, repo, comments: [comment] });
  for (const repo of [REPO, MABEL]) assert.deepEqual(c(by('Veritas, fresh', at), repo), [], repo);
  for (const when of [before, after, undefined]) has(c(by('Veritas, fresh', when)), /high risk needs a checker from another provider/);
  has(c(by('Veritas', at)), /says "fresh"/); has(c(by('Veritas, fresh', at, 'All good.')), /Ran:/);
  has(c(by('Keel, fresh', at, 'Ran: x', 'keel-wa[bot]')), /another provider/); has(c(by('Pax, fresh', at, 'Ran: x', 'pax-wa[bot]')), /another provider/);
  assert.ok(c(by('Veritas, fresh', at), CAP).length, 'never on CAP');
  const was = clock.now; t.after(() => { clock.now = was; });
  const may = repo => whoMayCheck({ ...job7, comments: [], repo });
  assert.ok(!may(REPO).includes('Veritas'));
  clock.now = () => Date.parse(at);
  assert.deepEqual(may(REPO), ['Gravity', 'Veritas', 'Carbon']); assert.deepEqual(may(MABEL), ['Gravity', 'Veritas', 'Carbon']); assert.ok(!may(CAP).includes('Veritas'));
  const x = readyCase({ risk: 'high' }); assert.equal(x.go('--to', 'Veritas').code, 0); assert.match(x.room[0], /^@Veritas ready/); assert.match(x.room[0], /use a new chat and say "fresh"/);
  assert.doesNotMatch(rulesText(), /Until 2026-12-27 10:40Z/);
  assert.match(rulesText(), /PRs checked while the Veritas cover ran are still judged as they were/);
});

// ---- STA-353: Codex checks from the day Warwick said so, with Rook taking over Grok's checks at the cutoff. Made-up dates and rooms; no Codex is run. --------
const FROM = Date.parse(PROGRAMME.next.from), MANY = 25, STOP = PROGRAMME.next.stopAtPlanUsed;
const onDay = (t, at) => { const was = clock.now; t.after(() => { clock.now = was; }); clock.now = () => at; };
const planAt = (usedPercent, at = clock.now() - 3_600_000, resetsAt = clock.now() + 3 * 86_400_000) => () => ({ fetchedAt: new Date(at).toISOString(), windows: [{ kind: 'seven_day', usedPercent, resetsAt: new Date(resetsAt).toISOString() }] });
const codexAsks = n => Array.from({ length: n }, (_, i) => `@Codex ready to check: ${PR_URL(REPO, 100 + i)} at \`${SHA}\`. Risk NORMAL.`);

test('STA-353: before its start date nothing changes: Codex is refused by date, and everyone else is asked as before', t => {
  onDay(t, FROM - 1000);
  const x = readyCase(), r = x.go('--to', 'Codex');
  assert.equal(r.code, 1); assert.match(r.text, /Codex starts checking on 2026-12-26, not before; ask /); assert.deepEqual(x.asks, []);
  assert.equal(who(readyCase()), 'Gravity');
  assert.doesNotMatch(readyCase().go('--to', 'Rook').text, /Codex/);
});

test('STA-353: from its start date Codex can be asked, is told how to answer, and its verdict counts; it is never asked unless named, nor on CAP', t => {
  onDay(t, FROM);
  for (const risk of ['normal', 'high']) {
    const x = readyCase({ risk, plan: planAt(10) }), r = x.go('--to', 'codex');
    assert.equal(r.code, 0, r.text); assert.match(x.room[0], /^@Codex ready to check/); assert.match(x.room[0], /no GitHub account here, .*Marley copies it to the PR/);
    assert.equal(who(readyCase({ risk })), 'Gravity');
    assert.equal(who(readyCase({ risk, built: 'Carbon (Gemini)' })), 'Veritas');
  }
  for (const name of ['Codex', 'Codex, GPT-6.2 Sol', 'Booboo', 'Beauty']) {
    const x = { pr: pr({ body: 'Built by: Keel (Opus)' }), files: ['scripts/programme.mjs'], issue: issue(), repo: REPO };
    assert.deepEqual(checkProblems({ ...x, comments: [say(`Cross-family check (${name}, at \`${SHA}\`): **PASS**\nRan: x`)] }), [], name);
    has(checkProblems({ ...x, comments: [say(`Cross-family check (${name}, at \`${SHA}\`): **PASS**\nRan: x`, 'codex-wa[bot]')] }), /no checker's verdict yet/);   // anyone could register that name
  }
  assert.match(readyCase({ built: 'Rook (GPT-5)', plan: planAt(10) }).go('--to', 'Codex').text, /Codex's verdict wouldn't count here/);
  const cap = readyCase({ repo: CAP, built: 'Percy (Claude)', plan: planAt(10) }).go('--to', 'Codex');
  assert.equal(cap.code, 1); assert.match(cap.text, /wouldn't count here/);
  for (const name of ['Codex', 'Codex, GPT-6.2 Sol', 'Booboo', 'Beauty, fresh']) for (const v of ['PASS', 'FAIL']) has(checkProblems(capJob({ pr: pr({ body: 'Built by: Percy (Claude)' }), comments: [capSays(name, v, 'marley-wa[bot]')] })), /no checker's verdict yet: (Codex|Booboo|Beauty)'s doesn't count/);
  assert.match(rulesText(), /From 2026-12-26, Codex \(GPT\) may check when Gemini's allowance is out/);
  assert.match(rulesText(), /From 2026-12-31 04:00 UTC, Rook \(GPT\) takes over the checks Elon and Kimbal did/);
});

test('STA-353: however many checks it has had, Codex is asked until its plan is nearly used; then it is refused in plain words that name the next free checker, and nothing is posted', t => {
  onDay(t, FROM + 2 * 86_400_000);
  const under = readyCase({ room: codexAsks(MANY), plan: planAt(STOP - 1) }); assert.equal(under.go('--to', 'Codex').code, 0);
  for (const [over, re] of [
    [{ plan: planAt(PROGRAMME.next.stopAtPlanUsed) }, /90% of Codex's plan is used this week, and checks stop at 90%/],
    [{ plan: () => null }, /no reading of Codex's plan/], [{ plan: planAt(1, FROM) }, /no reading of Codex's plan/],
  ]) {
    const x = readyCase(over), had = x.room.length, r = x.go('--to', 'Codex');
    assert.equal(r.code, 1); assert.match(r.text, re); assert.match(r.text, /The next free checker is Gravity: --to Gravity/); assert.equal(x.room.length, had);
  }
  // Already asked at this commit: nothing more is used, so the limit isn't what is said.
  const asked = [...codexAsks(MANY), `@Codex ready to check: ${PR_URL(REPO, 7)} at \`${SHA}\`. Risk NORMAL.`];
  assert.match(readyCase({ room: asked, plan: planAt(99) }).go('--to', 'Codex').text, /Codex was already asked at this commit/);
  // It failed the PR, so it would be asked first for the re-check. Full, it is passed over for the next.
  const fail = say(`Cross-family check (Codex, at \`${OLD}\`): **FAIL**\nBlocks: done-when`);
  const again = o => { const x = readyCase({ comments: [fail], ...o }), before = x.room.length; const r = x.go(); assert.equal(r.code, 0, r.text); return x.room[before]; };
  assert.match(again({ plan: planAt(10) }), /^@Codex/); assert.match(again({ plan: planAt(90) }), /^@Gravity/);
});

test('STA-353: a new plan week starts at nothing used, and only the last seven days\' asks are looked for', t => {
  onDay(t, FROM + 86_400_000);
  assert.equal(nextFull({ reading: planAt(95, clock.now() - 3_600_000, clock.now() - 60_000)() }), null);
  const seen = [], full = { number: 7, html_url: PR_URL(REPO, 7), title: 'GH-9: a change', body: 'Built by: Keel (Opus)', state: 'open', draft: false, changed_files: 1, created_at: '2026-12-21T00:00:00Z', head: { sha: SHA, ref: 'gh-9-x' }, base: { ref: 'main', repo: { default_branch: 'main' } } };
  const gh = { repo: REPO, get: p => (p === 'pulls/7' ? full : issue({ labels: ['type:tool', 'risk:normal', 'ready-to-build'] })), list: p => (p.startsWith('pulls/7/files') ? [{ filename: 'carbon-buzz/x.mjs' }] : p.startsWith('commits/') ? [{ name: 'gate', status: 'completed', conclusion: 'success' }] : p.startsWith('pulls?') ? [full] : []) };
  const chat = () => ({ find: (room, since) => { seen.push([room, since]); return { channel: 'c', messages: [] }; }, say: () => ({ ok: true }) });
  assert.equal(quietly(() => main(['ready', '7', '--to', 'Codex', '--dry'], gh, () => gh, () => [], () => ({ checks: [], problems: [] }), chat, null, planAt(10))).code, 0);
  assert.deepEqual(seen, ['staple', 'mabel'].map(room => [room, Math.floor(clock.now() / 1000) - 7 * 86400]));
});

// ---- GH-567: from 31 December 2026 at 04:00 UTC Rook takes over Elon and Kimbal's checks. Made-up dates; no Rook is run. --------
const ROOK = Date.parse('2026-12-31T04:00:00Z');
const rookAsks = n => Array.from({ length: n }, (_, i) => `@Rook ready to check: ${PR_URL(REPO, 200 + i)} at \`${SHA}\`. Risk NORMAL.`);

test('GH-567: before the cutoff Rook is refused by date, and a plain ready still asks Gravity first', t => {
  onDay(t, ROOK - 1000);
  const x = readyCase(), r = x.go('--to', 'Rook');
  assert.equal(r.code, 1); assert.match(r.text, /Rook starts checking on 2026-12-31 04:00 UTC, not before; ask /); assert.deepEqual(x.asks, []);
  assert.equal(who(readyCase()), 'Gravity');
  assert.equal(who(readyCase({ built: 'Carbon (Gemini)' })), 'Veritas');
});

test('GH-567: at the cutoff --to Rook asks Rook, its PASS counts as a GPT check, and a plain ready still asks Gravity first', t => {
  onDay(t, ROOK);
  for (const risk of ['normal', 'high']) {
    const x = readyCase({ risk, plan: planAt(10) }), r = x.go('--to', 'rook');
    assert.equal(r.code, 0, r.text); assert.match(x.room[0], /^@Rook ready to check/); assert.match(x.room[0], /no GitHub account here, .*Marley copies it to the PR/);
    assert.match(x.room[0], /Name yourself as "Rook"/);
    assert.equal(who(readyCase({ risk })), 'Gravity');
    assert.equal(who(readyCase({ risk, built: 'Carbon (Gemini)' })), 'Veritas');
  }
  const job = { pr: pr({ body: 'Built by: Keel (Opus)' }), files: ['scripts/programme.mjs'], issue: issue(), repo: REPO };
  assert.deepEqual(checkProblems({ ...job, comments: [say(`Cross-family check (Rook, at \`${SHA}\`): **PASS**\nRan: x`, 'marley-wa[bot]')] }), []);
  has(checkProblems({ ...job, comments: [say(`Cross-family check (Rook, at \`${SHA}\`): **PASS**\nRan: x`, 'rook-wa[bot]')] }), /no checker's verdict yet/);
});

test('GH-567: Rook is refused on a PR that Rook or any other GPT or Codex seat built, and on CAP', t => {
  onDay(t, ROOK);
  for (const built of ['Rook (GPT-5)', 'Codex, GPT-6.2 Sol', 'Booboo (GPT)', 'Beauty (GPT)']) {
    const x = readyCase({ built, plan: planAt(10) }), r = x.go('--to', 'Rook');
    assert.equal(r.code, 1, built); assert.match(r.text, /Rook's verdict wouldn't count here/); assert.deepEqual(x.asks, []);
  }
  const cap = readyCase({ repo: CAP, built: 'Percy (Claude)', plan: planAt(10) }).go('--to', 'Rook');
  assert.equal(cap.code, 1); assert.match(cap.text, /wouldn't count here/);
  for (const v of ['PASS', 'FAIL']) has(checkProblems(capJob({ pr: pr({ body: 'Built by: Percy (Claude)' }), comments: [capSays('Rook', v, 'marley-wa[bot]')] })), /no checker's verdict yet: Rook's doesn't count/);
});

test('GH-567: Rook and Codex stop at the same point of the plan, and a refusal names the next free checker', t => {
  onDay(t, ROOK);
  const mixed = [...codexAsks(MANY), ...rookAsks(MANY)];
  const under = readyCase({ room: mixed, plan: planAt(STOP - 1) });
  assert.equal(under.go('--to', 'Rook').code, 0);
  for (const [over, re] of [
    [{ plan: planAt(PROGRAMME.next.stopAtPlanUsed) }, /90% of Codex's plan is used this week, and checks stop at 90%/],
    [{ plan: () => null }, /no reading of Codex's plan/],
  ]) {
    const x = readyCase(over), had = x.room.length, r = x.go('--to', 'Rook');
    assert.equal(r.code, 1); assert.match(r.text, re); assert.match(r.text, /The next free checker is Gravity: --to Gravity/); assert.equal(x.room.length, had);
  }
  const asked = [...mixed, `@Rook ready to check: ${PR_URL(REPO, 7)} at \`${SHA}\`. Risk NORMAL.`];
  assert.match(readyCase({ room: asked, plan: planAt(99) }).go('--to', 'Rook').text, /Rook was already asked at this commit/);
});

test('GH-567: at the cutoff a new Elon or Kimbal verdict no longer counts; one given before the cutoff still does', t => {
  const job = { pr: pr({ body: 'Built by: Keel (Opus)' }), files: ['carbon-buzz/x.mjs'], issue: issue(), repo: REPO };
  const by = (who, created_at) => ({ ...say(`Cross-family check (${who}, at \`${SHA}\`): **PASS**\nRan: x`, 'marley-wa[bot]'), created_at });
  onDay(t, ROOK - 1000);
  for (const who of ['Elon', 'Kimbal', 'Grok']) assert.deepEqual(checkProblems({ ...job, comments: [by(who, '2026-12-31T03:59:59Z')] }), [], who);
  onDay(t, ROOK);
  for (const who of ['Elon', 'Kimbal', 'Grok']) {
    has(checkProblems({ ...job, comments: [by(who, '2026-12-31T04:00:00Z')] }), new RegExp(`no checker's verdict yet: ${who}'s doesn't count`));
    assert.deepEqual(checkProblems({ ...job, comments: [by(who, '2026-12-31T03:59:59Z')] }), [], `${who} before`);
  }
});

test('GH-567: the printed rules say Rook, the shared share, the ended Grok verdicts, and that old Veritas checks still stand', () => {
  const r = rulesText();
  assert.match(r, /From 2026-12-31 04:00 UTC, Rook \(GPT\) takes over the checks Elon and Kimbal did/);
  assert.match(r, /Before the cutoff, Rook is refused and told when it starts\. A plain "ready" still asks Gravity first/);
  assert.match(r, /Rook never checks CAP, nor a PR that Rook or any other GPT or Codex seat built/);
  assert.match(r, /Rook and Codex share the GPT plan: neither takes a check once 90% of its week is used/);
  assert.match(r, /From 2026-12-31 04:00 UTC a new verdict by Elon or Kimbal no longer counts; one given before the cutoff still does/);
  assert.match(r, /PRs checked while the Veritas cover ran are still judged as they were/);
  assert.doesNotMatch(r, /Until 2026-12-27 10:40Z/);
  assert.doesNotMatch(r, /from 2027-01-05 it takes over/i);
});

test('A verdict that says "fresh" after the commit is read as fresh, the same as before it; "not fresh" isn\'t', () => {
  const x = { pr: pr({ body: 'Built by: Keel (Opus)' }), files: ['carbon-buzz/x.mjs'], issue: issue(), repo: REPO };
  const by = inside => checkProblems({ ...x, comments: [say(`Cross-family check (${inside}): **PASS**\nRan: x`, 'veritas-wa[bot]')] });
  for (const ok of [`Veritas, fresh, at \`${SHA}\``, `Veritas, at \`${SHA}\`, fresh`, `Veritas, at \`${SHA}\` fresh`]) assert.deepEqual(by(ok), [], ok);
  for (const no of [`Veritas, at \`${SHA}\``, `Veritas, at \`${SHA}\`, not fresh`]) has(by(no), /says "fresh"/);
  const fail = say(`Cross-family check (Gravity, at \`${OLD}\`): **FAIL**\nBlocks: done-when`, 'gravity-wa[bot]'), again = say(`Cross-family check (Gravity, at \`${SHA}\`, fresh): **PASS**\nRan: x`, 'gravity-wa[bot]');
  assert.deepEqual(checkProblems({ ...x, comments: [fail, again] }), []);
});

test('mismatches: with nothing asked for, it says what the card sync last found, with no key', () => {
  const args = [], said = (status, stdout, stderr = '') => (cmd, a) => { args.push(a); return { status, stdout, stderr }; };
  assert.deepEqual(lastBoardPass(said(0, 'GitHub and the board agree.\n')), { text: 'GitHub and the board agree.', code: 0 });
  assert.match(args[0][0], /board-sync\.mjs$/); assert.deepEqual(args[0].slice(1), ['--check']);
  for (const r of [said(1, 'Out of step:\nstaple#5 has no card'), said(1, 'Card sync has never run here.'), said(null, '', 'broken')]) { const p = lastBoardPass(r); assert.equal(p.code, 1); assert.match(p.text, /--key <your board key file>/); }
  const never = () => { throw new Error('nothing else is read'); };
  const r = quietly(() => main(['mismatches'], { list: never }, never, undefined, undefined, undefined, null, undefined, () => ({ text: 'as the sync has it', code: 0 })));
  assert.deepEqual([r.code, r.logs.join()], [0, 'as the sync has it']);
});

test('mismatches: a work package under its issue\'s card isn\'t a second card, and a card that stands by itself isn\'t a fault', () => {
  const link = `https://github.com/${REPO}/issues/5`, issuesByRepo = { [REPO]: [{ number: 5, state: 'open', title: 'x' }] };
  const main5 = { id: 'a', identifier: 'STA-1', status: 'todo', description: link };
  const below = { id: 'b', identifier: 'STA-2', status: 'todo', parentId: 'a', description: link }, beside = { ...below, parentId: null };
  assert.deepEqual(findMismatches({ repos: [REPO], issuesByRepo, cards: [main5, below] }), []);
  assert.equal(findMismatches({ repos: [REPO], issuesByRepo, cards: [main5, beside] })[0].kind, 'duplicate');
  const alone = { id: 'c', identifier: 'STA-3', status: 'todo', title: 'An ask', description: '' }, gh = { list: () => issuesByRepo[REPO] };
  const r = quietly(() => main(['mismatches', '--repo', REPO], gh, () => gh, undefined, undefined, undefined, () => [main5, alone]));
  assert.equal(r.code, 0); assert.match(r.logs.join('\n'), /^No mismatches\.\nOpen cards with no issue \(1\)/);
});

// ---- Warwick, 27 Dec 2026: "Where agents can't do their jobs ... because of the stupid artificial rules, chance the rules." ----
test('a label counts in bold or plain, and an empty one never does', () => {
  const looks = l => [`${l}: `, `**${l}:** `, `**${l}**: `, `- **${l}:** `, `* ${l}: `];
  const high = body => prProblems(job({ issue: issue({ labels: ['type:tool', 'risk:high', 'ready-to-build'] }), pr: pr({ body }) }));
  for (const l of looks('Way back')) { assert.deepEqual(high(`**Built by:** Keel (Opus)\n${l}revert`), [], l); has(high(`Built by: Keel (Opus)\n${l}`), /Way back/); }
  has(high('**Way back:** revert\n**Built by:**'), /no "Built by:" line/);
  has(high('**Built by:** Keel (Opus)\n**Way back: **'), /Way back/); assert.deepEqual(high('**Built by: Keel (Opus)**\n**Way back: revert**'), []);
  has(high('Built by: Keel (Opus)\nThere is no **way back:** at all'), /Way back/, 'only at the start of a line');
  const brain = (rest, v = 'PASS') => checkProblems({ ...job({ files: ['src/x.mjs'], repo: BRAIN }), comments: [verdict(v, rest)] });
  for (const l of looks('Ran')) { assert.deepEqual(brain(`${l}npm test, 5 pass`), [], l); assert.deepEqual(brain(`${l}\n- npm test, 5 pass`), [], l); has(brain(l), /its own|checker's own test run/, l); }
  for (const l of looks('Blocks')) { has(brain(`${l}leak: x`, 'FAIL'), /checker failed it: leak: x/, l); has(brain(l, 'FAIL'), /none of the allowed reasons/); }
  for (const l of looks('Risk')) assert.equal(riskOf({ files: ['scripts/programme.mjs'], issue: issue(), comments: [say(`${l}low`, 'warwickallan')] }), 'low', l);
});

test('what stays: a FAIL, the builder\'s own provider, high risk, an old commit and no verdict still stop a merge', () => {
  const failed = verdict('FAIL', 'Blocks: leak: x', 'Carbon', OLD.slice(0, 8)), vet = who => ({ ...verdict('PASS', 'Ran: all', who), user: { login: 'veritas-wa[bot]' } });
  const c = (comments, o) => checkProblems({ ...job(o), comments, compare: () => [fixed, added('tools/other.js')] });
  assert.deepEqual(c([failed, verdict('PASS')]), []);
  has(c([]), /no checker's verdict yet/); has(c([failed]), /older version/);
  has(c([failed, verdict('PASS', '', 'Carbon', OLD.slice(0, 8))]), /older version/);
  has(c([failed, say('Cross-family check (Carbon): **PASS**')]), /names no commit/);
  has(c([failed, verdict('FAIL', 'Blocks: leak: y')]), /failed twice/);
  has(c([failed, vet('Veritas')]), /fresh checker whose verdict says "fresh"/); assert.deepEqual(c([failed, vet('Veritas, fresh')]), []);
  has(c([failed, vet('Veritas, fresh')], { files: ['scripts/programme.mjs'] }), /high risk needs a checker from another provider/);
});

test('status notes an issue with many PRs, and that is not a problem', () => {
  const one = n => ({ number: n, title: 'GH-9: part', body: '', state: 'open', created_at: '2026-12-26T00:00:00Z', head: { ref: `gh-9-${n}` } });
  const status = n => { const r = quietly(() => main(['status'], { repo: REPO, get: () => null, list: p => (p.startsWith('pulls?') ? Array.from({ length: n }, (_, i) => one(i + 20)) : p.startsWith('issues?state=open') ? [issue()] : []) }, null, () => [], () => ({ checks: [], problems: [] }))); return { code: r.code, text: r.logs.join('\n') }; };
  assert.match(status(RULES.manyPrs + 1).text, /Note: #9 has 4 PRs/); assert.equal(status(RULES.manyPrs + 1).code, status(0).code);
  assert.doesNotMatch(status(RULES.manyPrs).text, /Note:/);
});

test('GH-506: a verdict goes to Marley and to whoever built the PR, on a first check and a re-check', () => {
  const i = issue({ body: '## Done when\n1. a', title: 'Thing' }), failed = [verdict('FAIL', 'Blocks: leak: y', 'Carbon', OLD.slice(0, 8))];
  const says = (line, comments) => briefText({ pr: pr({ body: line }), files: ['scripts/x.mjs'], issue: i, comments, fix: [] }).split('\n').at(-1);
  for (const comments of [[], failed]) {
    assert.match(says('Built by: Keel (Opus)', comments), /@mention Marley in Buzz #staple with the verdict, and @mention Keel, who built it, in the same message\.$/);
    assert.match(says('Built by: Marley (Claude)', comments), /@mention Marley in Buzz #staple with the verdict\.$/, 'nobody is mentioned twice');
    assert.match(says('No builder here', comments), /with the verdict\. Marley alone: the PR names no builder\.$/);
  }
  assert.match(rulesText(), /@mentions Marley and the builder with the verdict/);
});

test('GH-506: the builder is the first agent the "Built by" line names, never a model, a company or whoever pushed it', () => {
  const of = line => builderOf({ body: line });
  for (const [line, name] of [['Built by: Keel (Opus). Part of #443.', 'Keel'], ['**Built by:** Percy (Claude); pushed by Marley', 'Percy'], ['Built by: **Stark** (Claude Opus 5.6), starting from a draft by GPT', 'Stark'],
    ['Built by: Carbon / Antigravity / Gemini', 'Carbon'], ['Built by: Antigravity (Gemini)', 'Carbon'], ['Built by: Travers / Claude Opus 5.6 (pushed by Carbon)', 'Travers'], ['Built by: Honey Badger (Hermes), finished by Keel (Opus)', 'Honey Badger'], ['Built by: GPT', 'GPT'],
    ['Built by: Claude Opus 5.6', null], ['Built by: Gemini', null], ['Built by: nobody yet', null], ['Built by: None', null], ['Built by:', null], ['', null]]) assert.equal(of(line), name, line);
});

test('a PR for a skill, hook or guard, or a tool its own words leave off, is refused until it says who switches it on and after what (GH-443)', () => {
  const tool = { labels: [{ name: 'type:tool' }] }, at = (body, files = ['skills/bank-v2/SKILL.md'], issue = { labels: [] }) => switchOnProblems({ pr: { body }, files, issue });
  assert.match(at('Built.')[0], /changes a skill, hook or guard \(skills\/bank-v2\/SKILL\.md\), so say who switches it on and after what/);
  for (const ok of ['Switched on by: Mack, after the trial passes', '**Switched on by:** the merge', 'Switched on by: STA-12', 'Switched on by: nobody needed, only its notes change']) assert.deepEqual(at(`Built.\n${ok}`), [], ok);
  for (const no of ['Switched on by: Mack', 'Switched on by: later', '> Switched on by: Mack, after x', 'Switched on by: nobody needed']) assert.equal(at(`Built.\n${no}`).length, 1, no);
  assert.match(at('Triggered by name only during the trial.', ['scripts/x.mjs'], tool)[0], /left off \("by name only"\)/); assert.match(at('It is switched off for now.', ['scripts/x.mjs'], tool)[0], /switched off for now/);
  assert.deepEqual([at('It runs on each pass.', ['scripts/x.mjs'], tool), at('It is switched off for now.', ['app/x.ts']), at('Built.', ['docs/guard-notes.md', 'scripts/guard.test.mjs'])], [[], [], []]);
  assert.match(readyPlan({ pr: { state: 'open', body: 'Built.' }, files: ['skills/a/SKILL.md'], issue: { labels: [] }, comments: [], ci: { status: 'PASS', runs: [] } }).refuse.join(), /who switches it on/);
});

test('GH-568: dispatchText and briefText include points under ## Finished when and **Done means**', () => {
  const finished = issue({ body: 'Why it matters.\n\n## Finished when\n1. the first finished point holds\n2. the second finished point holds\n', title: 'Finished heading' });
  const means = issue({ body: 'Why it matters.\n\n**Done means**\n1. the first means point holds\n2. the second means point holds\n', title: 'Means heading' });
  for (const [card, points] of [[finished, ['1. the first finished point holds', '2. the second finished point holds']], [means, ['1. the first means point holds', '2. the second means point holds']]]) {
    const dispatched = dispatchText({ issue: card, merged: [] });
    const brief = briefText({ pr: pr(), files: ['scripts/programme.mjs'], issue: card });
    for (const point of points) {
      assert.match(dispatched, new RegExp(point.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      assert.match(brief, new RegExp(point.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    }
    assert.doesNotMatch(dispatched, /Done when:\n  \(none\)/);
  }
});
