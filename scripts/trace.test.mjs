import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run } from './trace.mjs';

const REPO = 'warwickallan/staple';
const SHA = '22b4091b0000000000000000000000000000abcd';

const pr = (n, o = {}) => ({
  number: n, title: `GH-44: thing ${n}`, state: 'closed', merged_at: null,
  head: { ref: `gh-44-thing-${n}`, sha: SHA }, body: '', html_url: `https://github.com/${REPO}/pull/${n}`, ...o,
});
const comment = (id, body, extra = {}) => ({ id, body, html_url: `https://github.com/${REPO}/pull/1#issuecomment-${id}`, created_at: '2026-12-13T10:00:00Z', ...extra });

// Mock GitHub (and optional board) by URL path. routes: { '/repos/x/pulls': value | fn }
function mock(routes, calls = []) {
  return async (url, init = {}) => {
    const u = new URL(url);
    const key = u.origin === 'https://api.github.com' ? u.pathname : u.origin + u.pathname;
    calls.push({ url: String(url), init });
    let r = routes[key];
    if (r === undefined) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    if (typeof r === 'function') r = r(u);
    if (r instanceof Response) return r;
    return new Response(JSON.stringify(r), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

const issue = (n, o = {}) => ({ number: n, title: `Issue ${n}`, state: 'open', html_url: `https://github.com/${REPO}/issues/${n}`, ...o });
const ok = (conclusion, name = 'gate', status = 'completed') => ({ check_runs: [{ name, status, conclusion, html_url: `https://github.com/${REPO}/actions/runs/9` }] });

function base(extra = {}) {
  return {
    [`/repos/${REPO}/issues/44`]: issue(44),
    [`/repos/${REPO}/issues/44/comments`]: [comment(5, 'Decision: ship it as one script')],
    [`/repos/${REPO}/pulls`]: [],
    ...extra,
  };
}
const withPr = (p, comments = [], checks = ok('success')) => base({
  [`/repos/${REPO}/pulls`]: [p],
  [`/repos/${REPO}/issues/${p.number}/comments`]: comments,
  [`/repos/${REPO}/commits/${p.head.sha}/check-runs`]: checks,
});

test('T1: issue to PRs by title, branch and Part of; #4 does not match #44', async () => {
  const prs = [
    pr(1, { title: 'GH-4: other', head: { ref: 'x', sha: SHA } }),
    pr(2, { title: 'unrelated', head: { ref: 'gh-4-other', sha: SHA } }),
    pr(3, { title: 'gh-44: lower', head: { ref: 'x', sha: SHA } }),
    pr(4, { title: 'misc', head: { ref: 'gh-44-branch', sha: SHA } }),
    pr(5, { title: 'misc', head: { ref: 'x', sha: SHA }, body: 'Part of #44.' }),
    pr(6, { title: 'misc', head: { ref: 'x', sha: SHA }, body: 'Fixes #440 and part of #4' }),
    pr(7, { title: 'misc', head: { ref: 'x', sha: SHA }, body: 'nothing' }),
  ];
  const routes = base({ [`/repos/${REPO}/pulls`]: prs });
  for (const p of prs) { routes[`/repos/${REPO}/issues/${p.number}/comments`] = []; routes[`/repos/${REPO}/commits/${SHA}/check-runs`] = { check_runs: [] }; }
  const r = await run(['44', '--json'], { fetch: mock(routes), env: {} });
  assert.equal(r.code, 0);
  const o = JSON.parse(r.stdout);
  assert.deepEqual(o.prs.map(p => p.number), [3, 4, 5]);
  assert.equal(o.issue.number, 44);
  // issue-level decision
  assert.equal(o.issue.decisions[0].line, 'Decision: ship it as one script');
  const r4 = await run(['#4', '--json'], { fetch: mock({ ...routes, [`/repos/${REPO}/issues/4`]: issue(4), [`/repos/${REPO}/issues/4/comments`]: [] }), env: {} });
  assert.deepEqual(JSON.parse(r4.stdout).prs.map(p => p.number), [1, 2, 6]);
});

test('T2: trace lines verbatim, MISSING when absent; decisions from PR comments with URL', async () => {
  const body = 'Summary\nDecision: use fetch, no deps\nlesson: read the API limits\nBuilt by: Codex (GPT-5)\nDecision: second ignored';
  const p = pr(10, { body });
  const r = await run(['44', '--json'], { fetch: mock(withPr(p, [comment(77, 'Decision: merged after check\nmore')])), env: {} });
  const o = JSON.parse(r.stdout).prs[0];
  assert.equal(o.trace.decision, 'Decision: use fetch, no deps');
  assert.equal(o.trace.lesson, 'lesson: read the API limits');
  assert.equal(o.trace.builtBy, 'Built by: Codex (GPT-5)');
  assert.equal(o.decisions[0].line, 'Decision: merged after check');
  assert.match(o.decisions[0].url, /issuecomment-77/);
  const p2 = pr(11, { body: 'Decision: only this' });
  const r2 = await run(['44', '--json'], { fetch: mock(withPr(p2)), env: {} });
  const o2 = JSON.parse(r2.stdout).prs[0].trace;
  assert.equal(o2.lesson, 'MISSING');
  assert.equal(o2.builtBy, 'MISSING');
  const txt = await run(['44'], { fetch: mock(withPr(p2)), env: {} });
  assert.match(txt.stdout, /Lesson: MISSING|Lesson:\s+MISSING/);
});

test('T3: verdict formats parse; stale vs current vs unchecked', async () => {
  const head = '74c444983e38' + '0'.repeat(28);
  const p = pr(20, { head: { ref: 'gh-44-x', sha: head } });
  const comments = [
    comment(1, 'Cross-family check (Claude Sonnet), PR #104 at `ca58049827452a12bad2fb042a57f0db66407065`: **PASS**\nrest', { created_at: '2026-12-12T01:00:00Z' }),
    comment(2, 'Cross-family check (PR #108 at `3995ab13…`, base `ab5233e8…`): **FAIL**'),
    comment(3, 'Cross-family check (PR #108 re-check at `74c444983e38…`, base `ab5233e8…`, checked against `origin/main` `982843d0…`): **FAIL**'),
    comment(4, 'Checked by: Rook'),
    comment(5, 'chatter'),
  ];
  const r = await run(['44', '--json'], { fetch: mock(withPr(p, comments)), env: {} });
  const v = JSON.parse(r.stdout).prs[0].verdicts;
  assert.equal(v.length, 3);
  assert.deepEqual(v.map(x => [x.verdict, x.sha, x.recheck, x.stale]), [
    ['PASS', 'ca58049827452a12bad2fb042a57f0db66407065', false, true],
    ['FAIL', '3995ab13', false, true],
    ['FAIL', '74c444983e38', true, false],
  ]);
  assert.equal(v[0].date, '2026-12-12');
  assert.match(v[2].url, /issuecomment-3/);
  const none = await run(['44', '--json'], { fetch: mock(withPr(pr(21), [comment(1, 'Checked by: Rook')])), env: {} });
  const o = JSON.parse(none.stdout).prs[0];
  assert.equal(o.verdicts.length, 0);
  const txt = await run(['44'], { fetch: mock(withPr(pr(21), [])), env: {} });
  assert.match(txt.stdout, /unchecked/);
  const stxt = await run(['44'], { fetch: mock(withPr(p, comments)), env: {} });
  assert.match(stxt.stdout, /STALE/);
});

test('T4: CI gate mapping', async () => {
  const ci = async (checks) => JSON.parse((await run(['44', '--json'], { fetch: mock(withPr(pr(30), [], checks)), env: {} })).stdout).prs[0].ci;
  assert.equal((await ci(ok('success'))).status, 'PASS');
  const f = await ci(ok('failure'));
  assert.equal(f.status, 'FAIL');
  assert.match(f.url, /actions\/runs\/9/);
  assert.equal((await ci(ok('cancelled'))).status, 'FAIL');
  assert.equal((await ci(ok('timed_out'))).status, 'FAIL');
  assert.equal((await ci({ check_runs: [{ name: 'CI / gate', status: 'in_progress', conclusion: null, html_url: 'u' }] })).status, 'PENDING');
  assert.equal((await ci({ check_runs: [] })).status, 'no CI');
  // no gate: summarise all runs
  const s = await ci({ check_runs: [{ name: 'a', status: 'completed', conclusion: 'success', html_url: 'u' }, { name: 'b', status: 'completed', conclusion: 'failure', html_url: 'v' }] });
  assert.equal(s.status, 'FAIL');
  assert.equal(s.runs.length, 2);
});

test('T5: STA-n resolves via card description; no link and no key exit 1', async () => {
  const board = 'http://board.test:3100';
  const env = { STAPLE_BOARD_KEY: 'k-secret', STAPLE_URL: board };
  const calls = [];
  const routes = withPr(pr(40));
  routes[`${board}/api/issues/STA-74`] = { identifier: 'STA-74', description: `See https://github.com/${REPO}/issues/44 for scope\nand https://github.com/${REPO}/issues/9` };
  const r = await run(['STA-74', '--json'], { fetch: mock(routes, calls), env });
  assert.equal(r.code, 0);
  assert.equal(JSON.parse(r.stdout).issue.number, 44);
  assert.equal(calls[0].init.headers.authorization ?? calls[0].init.headers.Authorization, 'Bearer k-secret');
  const none = { ...routes, [`${board}/api/issues/STA-75`]: { identifier: 'STA-75', description: 'no link' } };
  const r2 = await run(['STA-75'], { fetch: mock(none), env });
  assert.equal(r2.code, 1);
  assert.match(r2.stderr, /no GitHub issue link/i);
  const r3 = await run(['STA-74'], { fetch: mock(routes), env: {} });
  assert.equal(r3.code, 1);
  assert.match(r3.stderr, /STAPLE_BOARD_KEY/);
  assert.doesNotMatch(r2.stdout + r2.stderr, /k-secret/);
});

test('T5b: --pr derives the issue from title, branch or Part of', async () => {
  const p = pr(108, { title: 'GH-44: x' });
  const routes = base({ [`/repos/${REPO}/pulls/108`]: p, [`/repos/${REPO}/issues/108/comments`]: [], [`/repos/${REPO}/commits/${SHA}/check-runs`]: ok('success') });
  const r = await run(['--pr', '108', '--json'], { fetch: mock(routes), env: {} });
  const o = JSON.parse(r.stdout);
  assert.equal(o.issue.number, 44);
  assert.deepEqual(o.prs.map(x => x.number), [108]);
});

test('T6: token never printed; 403 and 429 exit 2 with a message', async () => {
  const env = { GITHUB_TOKEN: 'ghp_SECRETTOKEN123' };
  const calls = [];
  const r = await run(['44'], { fetch: mock(withPr(pr(50)), calls), env });
  assert.equal(r.code, 0);
  assert.equal(calls[0].init.headers.Authorization, 'Bearer ghp_SECRETTOKEN123');
  assert.doesNotMatch(r.stdout + r.stderr, /SECRETTOKEN/);
  const denied = async () => new Response(JSON.stringify({ message: 'API rate limit exceeded for ghp_SECRETTOKEN123' }), { status: 403, headers: { 'x-ratelimit-remaining': '0' } });
  const r2 = await run(['44'], { fetch: denied, env });
  assert.equal(r2.code, 2);
  assert.match(r2.stderr, /rate limit|403/i);
  assert.doesNotMatch(r2.stdout + r2.stderr, /SECRETTOKEN/);
  const r3 = await run(['44'], { fetch: async () => new Response('{}', { status: 429 }), env: {} });
  assert.equal(r3.code, 2);
});
