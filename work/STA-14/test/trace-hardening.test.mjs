import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  TRACE_FAILURE_TTL_MS,
  createTraceLoader,
  parseGithubIssueUrl,
  renderTraceHtml,
  safeExternalUrl,
} from '../lib/trace-view.mjs';
import { safeGithubUrl } from '../lib/github-url.mjs';
import { buildBuildView, listBuilds } from '../lib/build-view.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = 'warwickallan/staple';
const ISSUE_URL = `https://github.com/${REPO}/issues/18`;
const NOW = Date.parse('2026-12-14T10:00:00.000Z');

// The page's safeGithubUrl is inline browser JS; extract the exact source so the test runs the real thing.
function loadPageSafeGithubUrl() {
  const html = readFileSync(join(__dirname, '..', 'public', 'build.html'), 'utf8');
  const m = html.match(/\/\/ BEGIN safeGithubUrl\r?\n([\s\S]*?)\/\/ END safeGithubUrl/);
  assert.ok(m, 'build.html must contain the BEGIN/END safeGithubUrl markers');
  return new Function(`${m[1]}\nreturn safeGithubUrl;`)();
}

const ALLOW = [
  'https://github.com/warwickallan/staple/pull/1',
  'https://github.com/warwickallan/staple/issues/18',
  'https://github.com/a/b',
  'https://github.com/a-b/c.d_e/actions/runs/123#step',
  'https://github.com/o/r/pull/9?x=1',
  'https://github.com/o/.github/issues/1',
  'https://github.com/o/r/blob/main/a..b/file.md',
];

const DENY = [
  'http://github.com/a/b/pull/1',
  'https://api.github.com/repos/a/b',
  'https://evilgithub.com/a/b',
  'https://github.com.evil.com/a/b',
  'https://evil.com/github.com/a/b',
  'javascript:alert(1)',
  'data:text/html,<script>alert(1)</script>',
  '//github.com/a/b',
  'https:\\\\github.com\\a\\b',
  'https://github.com\\@evil.com/a/b',
  'https://user@github.com/a/b',
  'https://user:pw@github.com/a/b',
  'https://github.com:8443/a/b',
  'https://github.com:443/a/b',
  'https://github.com/../x/issues/1',
  'https://github.com/a/../issues/1',
  'https://github.com/%2e%2e/x/issues/1',
  'https://github.com/a/%2e%2e/issues/1',
  'https://github.com/a/%2E./issues/1',
  'https://github.com/a/b/%2e%2e/%2e%2e/c',
  'https://github.com/a/b/../../c',
  'https://github.com/a_b/c/pull/1',
  'https://github.com/a/b%2fc/pull/1',
  'https://github.com/',
  'https://github.com/a',
  'https://github.com/./b',
  'https://github.com/a/.',
  '',
  null,
  undefined,
  42,
];

test('safeGithubUrl (shared module) allows only https://github.com/<owner>/<repo>/...', () => {
  for (const u of ALLOW) assert.equal(safeGithubUrl(u) !== null, true, `should allow ${u}`);
  for (const u of DENY) assert.equal(safeGithubUrl(u), null, `should deny ${String(u)}`);
  assert.ok(DENY.length >= 12);
});

test('safeExternalUrl (server) uses the same allow/deny table', () => {
  for (const u of ALLOW) assert.notEqual(safeExternalUrl(u), null, `should allow ${u}`);
  for (const u of DENY) assert.equal(safeExternalUrl(u), null, `should deny ${String(u)}`);
});

test('page safeGithubUrl (inline in build.html) uses the same allow/deny table', () => {
  const pageFn = loadPageSafeGithubUrl();
  for (const u of ALLOW) assert.notEqual(pageFn(u), null, `page should allow ${u}`);
  for (const u of DENY) assert.equal(pageFn(u), null, `page should deny ${String(u)}`);
});

test('renderTraceHtml renders a non-github link as plain text', () => {
  const html = renderTraceHtml({
    ok: true,
    status: 'ok',
    issue: { number: 1, title: 't', state: 'open', url: 'http://github.com/a/b/issues/1', decisions: [] },
    prs: [],
  });
  assert.doesNotMatch(html, /<a href/);
});

const ISSUE_ACCEPT = [
  ['https://github.com/warwickallan/staple/issues/18', { repo: REPO, issue: 18 }],
  ['see https://github.com/a-b/c.d_e/issues/7 now', { repo: 'a-b/c.d_e', issue: 7 }],
  ['https://github.com/o/.github/issues/3', { repo: 'o/.github', issue: 3 }],
];
const ISSUE_REJECT = [
  'https://github.com/../x/issues/1',
  'https://github.com/a/../issues/1',
  'https://github.com/a/b/c/issues/1',
  'https://github.com/%2e%2e/x/issues/1',
  'https://github.com/a/%2e%2e/issues/1',
  'https://github.com/./x/issues/1',
  'https://github.com/a/./issues/1',
  'https://github.com/a_b/c/issues/1',
  'http://github.com/a/b/issues/1',
  'https://github.com/a/b/issues/x',
  'https://github.com/a/b/pull/1',
  '',
];

test('parseGithubIssueUrl accepts valid forms and rejects traversal / extra segments', () => {
  for (const [input, want] of ISSUE_ACCEPT) {
    const got = parseGithubIssueUrl(input);
    assert.ok(got, `should accept ${input}`);
    assert.equal(got.repo, want.repo);
    assert.equal(got.issue, want.issue);
    assert.equal(got.url, `https://github.com/${want.repo}/issues/${want.issue}`);
  }
  for (const input of ISSUE_REJECT) assert.equal(parseGithubIssueUrl(input), null, `should reject ${input}`);
});

test('build-view issue detection rejects traversal and keeps valid links working', () => {
  const mk = (description) => ({ id: 'p', identifier: 'STA-1', title: 'x', status: 'in_progress', description });
  const snap = (cards) => ({ issues: cards, commentsByIssueId: {} });
  const bad = snap([mk('https://github.com/../x/issues/1')]);
  assert.equal(buildBuildView(bad, 'STA-1'), null);
  assert.deepEqual(listBuilds(bad), []);
  const goodSnap = snap([mk(`x ${ISSUE_URL}`)]);
  assert.equal(listBuilds(goodSnap).length, 1);
  assert.equal(buildBuildView(goodSnap, 'STA-1').githubIssueUrl, ISSUE_URL);
});

// ---- negative cache ----
function failingThenOkFetch(state) {
  return async (url) => {
    state.calls += 1;
    const p = new URL(url).pathname;
    if (state.mode === 'throw') throw new Error('network down');
    if (state.mode === 'http500') return new Response('{"message":"boom"}', { status: 500 });
    if (state.mode === 'ratelimit') {
      return new Response('{"message":"rate limit exceeded"}', { status: 403, headers: { 'x-ratelimit-remaining': '0' } });
    }
    const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });
    if (p === `/repos/${REPO}/issues/18`) return json({ number: 18, title: 'T', state: 'open', html_url: ISSUE_URL });
    if (p.endsWith('/comments')) return json([]);
    if (p === `/repos/${REPO}/pulls`) return json([]);
    return new Response('{"message":"Not Found"}', { status: 404 });
  };
}

test('TRACE_FAILURE_TTL_MS is 30 s', () => {
  assert.equal(TRACE_FAILURE_TTL_MS, 30_000);
});

for (const mode of ['throw', 'http500', 'ratelimit']) {
  test(`negative cache (${mode}): repeat within 30 s makes 0 fetches, 31 s retries once, success then is normal`, async () => {
    let clock = NOW;
    const state = { calls: 0, mode };
    const load = createTraceLoader({
      failureTtlMs: TRACE_FAILURE_TTL_MS,
      fetchImpl: failingThenOkFetch(state),
      env: {},
      nowFn: () => clock,
    });

    const first = await load(ISSUE_URL);
    assert.equal(first.ok, false);
    assert.equal(first.cached, false);
    const afterFirst = state.calls;
    assert.ok(afterFirst >= 1);

    clock += 29_000;
    const second = await load(ISSUE_URL);
    assert.equal(second.ok, false);
    assert.equal(second.status, first.status);
    assert.equal(second.error, first.error);
    assert.equal(state.calls, afterFirst, 'no extra fetch inside the window');

    clock += 2_000; // 31 s after the failure
    const third = await load(ISSUE_URL);
    assert.equal(third.ok, false);
    assert.ok(state.calls > afterFirst, 'retries after the TTL');
    const afterThird = state.calls;

    // fails again -> new window starts at t=31 s; GitHub recovers but window still holds
    state.mode = 'ok';
    clock += 5_000;
    const held = await load(ISSUE_URL);
    assert.equal(held.ok, false);
    assert.equal(state.calls, afterThird);

    clock += 26_000; // 31 s after the second failure
    const ok = await load(ISSUE_URL);
    assert.equal(ok.ok, true);
    assert.equal(ok.cached, false);
    assert.ok(state.calls > afterThird);

    // success keeps positive caching
    const callsAfterOk = state.calls;
    clock += 1_000;
    const again = await load(ISSUE_URL);
    assert.equal(again.ok, true);
    assert.equal(again.cached, true);
    assert.equal(state.calls, callsAfterOk);
  });
}

test('negative cache is per issue: a failure on one issue does not block another', async () => {
  let clock = NOW;
  const state = { calls: 0, mode: 'http500' };
  const load = createTraceLoader({
    failureTtlMs: TRACE_FAILURE_TTL_MS,
    fetchImpl: failingThenOkFetch(state),
    env: {},
    nowFn: () => clock,
  });
  await load(ISSUE_URL);
  const n = state.calls;
  await load(`https://github.com/${REPO}/issues/19`);
  assert.ok(state.calls > n);
});

test('server wires the 30 s failure TTL by default', async () => {
  const { createStapleServer } = await import('../server.mjs');
  let clock = NOW;
  const state = { calls: 0, mode: 'http500' };
  const snapshot = {
    issues: [{ id: 'p', identifier: 'STA-18', title: 'x', status: 'in_progress', description: ISSUE_URL }],
    commentsByIssueId: {},
  };
  const { server } = createStapleServer({
    loadSnapshot: async () => snapshot,
    traceFetch: failingThenOkFetch(state),
    traceEnv: {},
    nowFn: () => new Date(clock),
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const a = await fetch(`${base}/api/build/STA-18/trace`);
    const first = await a.json();
    assert.equal(first.ok, false);
    const n = state.calls;
    assert.ok(n >= 1);
    clock += 10_000;
    const b = await fetch(`${base}/api/build/STA-18/trace`);
    assert.equal(b.status, a.status);
    assert.equal(state.calls, n);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
