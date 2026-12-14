import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createTraceLoader,
  escapeHtml,
  parseGithubIssueUrl,
  renderTraceHtml,
  safeExternalUrl,
} from '../lib/trace-view.mjs';
import { createStapleServer } from '../server.mjs';

const REPO = 'warwickallan/staple';
const ISSUE_URL = `https://github.com/${REPO}/issues/18`;
const HEAD_SHA = 'abcdef1234567890abcdef1234567890abcdef12';
const OLD_SHA = '1111222233334444555566667777888899990000';
const NOW = '2026-12-14T10:00:00.000Z';

const makePr = (n, extra = {}) => ({
  number: n,
  title: `GH-18: slice ${n}`,
  state: 'open',
  merged_at: null,
  head: { ref: `gh-18-slice-${n}`, sha: HEAD_SHA },
  body: 'Decision: reuse scripts/trace.mjs directly\nBuilt by: Gravity (Gemini 4)',
  html_url: `https://github.com/${REPO}/pull/${n}`,
  ...extra,
});

const makeComment = (id, body, extra = {}) => ({
  id,
  body,
  html_url: `https://github.com/${REPO}/pull/101#issuecomment-${id}`,
  created_at: '2026-12-14T09:00:00Z',
  ...extra,
});

function mockGitHub(routes, calls = []) {
  return async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ url: String(url), pathname: u.pathname, headers: init.headers || {} });
    let r = routes[u.pathname];
    if (r === undefined) {
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    }
    if (typeof r === 'function') r = r(u, init);
    if (r instanceof Response) return r;
    return new Response(JSON.stringify(r), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
}

function baseRoutes(prs, perPr = {}) {
  const routes = {
    [`/repos/${REPO}/issues/18`]: {
      number: 18,
      title: 'Read-only trace on build page',
      state: 'open',
      html_url: ISSUE_URL,
    },
    [`/repos/${REPO}/issues/18/comments`]: [
      makeComment(1, 'Decision: keep trace read-only and cached'),
    ],
    [`/repos/${REPO}/pulls`]: prs,
  };
  for (const p of prs) {
    const cfg = perPr[p.number] || {};
    routes[`/repos/${REPO}/issues/${p.number}/comments`] = cfg.comments ?? [];
    routes[`/repos/${REPO}/commits/${p.head.sha}/check-runs`] = cfg.checks ?? { check_runs: [] };
  }
  return routes;
}

test('parseGithubIssueUrl and safeExternalUrl validate GitHub and http(s) URLs', () => {
  assert.deepEqual(parseGithubIssueUrl(ISSUE_URL), { repo: REPO, issue: 18, url: ISSUE_URL });
  assert.equal(parseGithubIssueUrl('no link here'), null);
  assert.equal(safeExternalUrl('https://github.com/warwickallan/staple/pull/1'), 'https://github.com/warwickallan/staple/pull/1');
  assert.equal(safeExternalUrl('javascript:alert(1)'), null);
  assert.equal(safeExternalUrl('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(escapeHtml('<script>"&\'</script>'), '&lt;script&gt;&quot;&amp;&#39;&lt;/script&gt;');
});

test('renders PRs with Decision/Built by present vs MISSING, verdicts with STALE vs current vs NONE, and CI summary', async () => {
  const pr1 = makePr(101, {
    state: 'closed',
    merged_at: '2026-12-14T09:30:00Z',
    body: 'Decision: import scripts/trace.mjs\nBuilt by: Gravity (Gemini 4)',
  });
  const pr2 = makePr(102, {
    state: 'open',
    body: 'No trace headers here',
    head: { ref: 'gh-18-second', sha: '74c444983e38' + '0'.repeat(28) },
  });
  const pr3 = makePr(103, {
    state: 'open',
    body: 'Decision: pending CI check\nBuilt by: Rook',
    head: { ref: 'gh-18-third', sha: '9999888877776666555544443333222211110000' },
  });

  const routes = baseRoutes([pr1, pr2, pr3], {
    101: {
      comments: [
        makeComment(10, `Cross-family check (PR #101 at \`${OLD_SHA.slice(0, 8)}…\`): **PASS**`),
        makeComment(11, `Cross-family check (PR #101 re-check at \`${HEAD_SHA.slice(0, 8)}…\`): **PASS**`),
      ],
      checks: {
        check_runs: [{ name: 'CI / gate', status: 'completed', conclusion: 'success', html_url: `https://github.com/${REPO}/actions/runs/101` }],
      },
    },
    102: {
      comments: [
        makeComment(20, 'Cross-family check (PR #102 at `deadbeef…`): **FAIL**'),
      ],
      checks: {
        check_runs: [{ name: 'CI / gate', status: 'completed', conclusion: 'failure', html_url: `https://github.com/${REPO}/actions/runs/102` }],
      },
    },
    103: {
      comments: [],
      checks: {
        check_runs: [{ name: 'CI / gate', status: 'in_progress', conclusion: null, html_url: `https://github.com/${REPO}/actions/runs/103` }],
      },
    },
  });

  const loadTrace = createTraceLoader({ fetchImpl: mockGitHub(routes), env: {}, nowFn: () => new Date(NOW) });
  const data = await loadTrace(ISSUE_URL);
  assert.equal(data.ok, true);
  assert.equal(data.issue.number, 18);
  assert.equal(data.prs.length, 3);

  // PR 101: present Decision & Built by, 1 STALE + 1 current verdict, PASS CI
  assert.equal(data.prs[0].state, 'merged');
  assert.equal(data.prs[0].trace.decision, 'Decision: import scripts/trace.mjs');
  assert.equal(data.prs[0].trace.builtBy, 'Built by: Gravity (Gemini 4)');
  assert.equal(data.prs[0].verdicts[0].stale, true);
  assert.equal(data.prs[0].verdicts[1].stale, false);
  assert.equal(data.prs[0].ci.status, 'PASS');

  // PR 102: MISSING Decision & Built by, STALE FAIL verdict, FAIL CI
  assert.equal(data.prs[1].trace.decision, 'MISSING');
  assert.equal(data.prs[1].trace.builtBy, 'MISSING');
  assert.equal(data.prs[1].verdicts[0].verdict, 'FAIL');
  assert.equal(data.prs[1].verdicts[0].stale, true);
  assert.equal(data.prs[1].ci.status, 'FAIL');

  // PR 103: no verdicts, PENDING CI
  assert.equal(data.prs[2].verdicts.length, 0);
  assert.equal(data.prs[2].ci.status, 'PENDING');

  const html = renderTraceHtml(data);
  assert.match(html, /<h2>Trace<\/h2>/);
  assert.match(html, /Decision: import scripts\/trace\.mjs/);
  assert.match(html, /Built by: Gravity \(Gemini 4\)/);
  assert.match(html, /MISSING/);
  assert.match(html, /STALE/);
  assert.match(html, /NONE/);
  assert.match(html, /PASS \(CI \/ gate\)/);
  assert.match(html, /FAIL \(CI \/ gate\)/);
  assert.match(html, /PENDING \(CI \/ gate\)/);
});

test('TTL cache hits within TTL with 0 extra fetches, re-fetches after expiry, and does not cache errors', async () => {
  let clockMs = Date.parse(NOW);
  const calls = [];
  let failNext = false;
  const baseFetch = mockGitHub(baseRoutes([makePr(101)]), calls);
  const fetchImpl = async (url, init) => {
    if (failNext) return new Response(JSON.stringify({ message: 'Server error' }), { status: 500 });
    return baseFetch(url, init);
  };

  const loadTrace = createTraceLoader({
    ttlMs: 300_000, // 5 minutes
    maxEntries: 2,
    fetchImpl,
    env: {},
    nowFn: () => clockMs,
  });

  const first = await loadTrace(ISSUE_URL);
  assert.equal(first.ok, true);
  assert.equal(first.cached, false);
  const callsAfterFirst = calls.length;
  assert.ok(callsAfterFirst > 0);

  // Within TTL (4m59s later): 0 extra fetches
  clockMs += 299_000;
  const second = await loadTrace(ISSUE_URL);
  assert.equal(second.ok, true);
  assert.equal(second.cached, true);
  assert.equal(calls.length, callsAfterFirst);

  // Past TTL (+2s = 5m01s): re-fetches
  clockMs += 2_000;
  failNext = true;
  const failed = await loadTrace(ISSUE_URL);
  assert.equal(failed.ok, false);
  assert.equal(failed.cached, false);

  // Errors are NOT cached: immediate retry succeeds when GitHub recovers
  failNext = false;
  const recovered = await loadTrace(ISSUE_URL);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.cached, false);
  assert.ok(calls.length > callsAfterFirst);
});

test('GITHUB_TOKEN is sent as Authorization Bearer and never leaked in errors', async () => {
  const token = 'ghp_SUPERSECRETTOKEN987654';
  const calls = [];
  const loadOk = createTraceLoader({
    fetchImpl: mockGitHub(baseRoutes([makePr(101)]), calls),
    env: { GITHUB_TOKEN: token },
    nowFn: () => new Date(NOW),
  });
  const okRes = await loadOk(ISSUE_URL);
  assert.equal(okRes.ok, true);
  assert.equal(calls[0].headers.Authorization, `Bearer ${token}`);

  // 403 rate limit must not leak token
  const load403 = createTraceLoader({
    fetchImpl: async () => new Response(JSON.stringify({ message: `denied for ${token}` }), { status: 403 }),
    env: { GITHUB_TOKEN: token },
    nowFn: () => new Date(NOW),
  });
  const err403 = await load403(ISSUE_URL);
  assert.equal(err403.ok, false);
  assert.equal(err403.status, 'rate_limited');
  assert.doesNotMatch(JSON.stringify(err403), /SUPERSECRETTOKEN/);

  // Network error containing token must be redacted
  const loadNetErr = createTraceLoader({
    fetchImpl: async () => { throw new Error(`fetch failed with Bearer ${token}`); },
    env: { GITHUB_TOKEN: token },
    nowFn: () => new Date(NOW),
  });
  const errNet = await loadNetErr(ISSUE_URL);
  assert.equal(errNet.ok, false);
  assert.doesNotMatch(JSON.stringify(errNet), /SUPERSECRETTOKEN/);
  assert.match(errNet.error, /\[REDACTED\]/);
});

test('graceful unlinked state makes 0 GitHub fetches and renders safely', async () => {
  const calls = [];
  const loadTrace = createTraceLoader({
    fetchImpl: mockGitHub({}, calls),
    env: {},
    nowFn: () => new Date(NOW),
  });
  const res = await loadTrace(null);
  assert.equal(res.ok, false);
  assert.equal(res.status, 'unlinked');
  assert.equal(calls.length, 0);
  const html = renderTraceHtml(res);
  assert.match(html, /No GitHub issue linked/);
});

test('HTML escaping prevents XSS in PR title, Decision, Built by, and rejects javascript: URLs', async () => {
  const evilPr = makePr(109, {
    title: 'GH-18: <img src=x onerror=alert(1)> & "quotes"',
    body: 'Decision: <script>alert("xss")</script>\nBuilt by: <b>Agent</b>',
    html_url: 'javascript:alert(1)',
  });
  const routes = baseRoutes([evilPr]);
  const loadTrace = createTraceLoader({
    fetchImpl: mockGitHub(routes),
    env: {},
    nowFn: () => new Date(NOW),
  });
  const data = await loadTrace(ISSUE_URL);
  assert.equal(data.prs[0].url, null);

  const html = renderTraceHtml(data);
  assert.doesNotMatch(html, /<script>/i);
  assert.doesNotMatch(html, /<img\s/i);
  assert.doesNotMatch(html, /javascript:/i);
  assert.match(html, /&lt;script&gt;alert\(&quot;xss&quot;\)&lt;\/script&gt;/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /&lt;b&gt;Agent&lt;\/b&gt;/);
});

test('server: /api/build/:id/trace serves cached trace, /api/build/:id?include=trace embeds it, /build/:id serves Trace UI', async () => {
  let clockMs = Date.parse(NOW);
  const ghCalls = [];
  const snapshot = {
    fetchedAt: NOW,
    agents: [],
    issues: [
      { id: 'p18', identifier: 'STA-18', title: 'Trace build', status: 'in_progress', parentId: null, description: ISSUE_URL, updatedAt: NOW },
      { id: 's1', identifier: 'STA-19', title: 'Step 1', status: 'done', parentId: 'p18', description: '', updatedAt: NOW },
    ],
    commentsByIssueId: {},
  };

  const { server } = createStapleServer({
    loadSnapshot: async () => snapshot,
    traceFetch: mockGitHub(baseRoutes([makePr(101)]), ghCalls),
    traceEnv: { GITHUB_TOKEN: 'ghp_SERVERTOKEN12345' },
    traceTtlMs: 300_000,
    nowFn: () => new Date(clockMs),
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // 1. /api/build/STA-18/trace returns live trace
    const r1 = await fetch(`${base}/api/build/STA-18/trace`);
    assert.equal(r1.status, 200);
    const t1 = await r1.json();
    assert.equal(t1.ok, true);
    assert.equal(t1.cached, false);
    assert.equal(t1.issue.number, 18);
    assert.equal(t1.prs[0].number, 101);
    const callsAfterFirst = ghCalls.length;
    assert.equal(ghCalls[0].headers.Authorization, 'Bearer ghp_SERVERTOKEN12345');

    // 2. Second request within TTL hits cache (0 extra GitHub calls)
    clockMs += 60_000;
    const r2 = await fetch(`${base}/api/build/STA-18/trace`);
    assert.equal(r2.status, 200);
    const t2 = await r2.json();
    assert.equal(t2.cached, true);
    assert.equal(ghCalls.length, callsAfterFirst);

    // 3. /api/build/STA-18?include=trace embeds trace from cache
    const r3 = await fetch(`${base}/api/build/STA-18?include=trace`);
    assert.equal(r3.status, 200);
    const b3 = await r3.json();
    assert.equal(b3.identifier, 'STA-18');
    assert.equal(b3.trace.ok, true);
    assert.equal(b3.trace.cached, true);
    assert.equal(ghCalls.length, callsAfterFirst);

    // 4. Non-build returns 404
    const r404 = await fetch(`${base}/api/build/STA-999/trace`);
    assert.equal(r404.status, 404);

    // 5. /build/STA-18 HTML includes Trace section loader
    const page = await fetch(`${base}/build/STA-18`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /\/api\/build\/.*\/trace/);
    assert.match(html, /renderTraceSection/);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
