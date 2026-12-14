import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { buildBuildView, listBuilds } from '../lib/build-view.mjs';
import { createStapleServer } from '../server.mjs';
import { STAPLE_COMPANY_ID } from '../lib/paperclip-client.mjs';

const GH = 'https://github.com/warwickallan/staple/issues/52';
const NOW = '2026-12-14T10:00:00.000Z';
const card = (id, identifier, extra = {}) => ({
  id, identifier, title: `Title ${identifier}`, status: 'todo', parentId: null,
  description: '', updatedAt: NOW, ...extra,
});

function snapshot() {
  return {
    fetchedAt: NOW,
    agents: [],
    issues: [
      card('p52', 'STA-52', { description: `${GH}\nAlarm clock`, status: 'in_progress' }),
      card('s1', 'STA-60', { parentId: 'p52', status: 'done' }),
      card('s2', 'STA-61', { parentId: 'p52', status: 'in_progress' }),
      // blocker known only by id (blockedByIssueIds: string[]), resolved from the snapshot
      card('s3', 'STA-62', { parentId: 'p52', status: 'blocked', blockedByIssueIds: ['s2'] }),
      // blocker carried as TaskDependencyItemView[]
      card('s4', 'STA-63', {
        parentId: 'p52', status: 'blocked',
        blockedBy: [
          { id: 'x9', identifier: 'STA-99', title: 'Outside card', status: 'todo' },
          { id: 's1', identifier: 'STA-60', title: 'Title STA-60', status: 'done' },
        ],
      }),
      card('s5', 'STA-64', { parentId: 'p52', status: 'cancelled' }),
      // no GitHub link: not a build
      card('p70', 'STA-70', { description: 'ops work' }),
      card('s7', 'STA-71', { parentId: 'p70', status: 'done' }),
      // sub-card mentioning a GitHub issue is not a build (only parents)
      card('sub-gh', 'STA-72', { parentId: 'p70', description: GH }),
    ],
    commentsByIssueId: {
      s1: [
        { id: 'c2', createdAt: '2026-12-13T12:00:00Z', body: 'second https://github.com/warwickallan/staple/pull/99' },
        { id: 'c1', createdAt: '2026-12-13T11:00:00Z', body: 'first https://github.com/warwickallan/staple/pull/98' },
      ],
    },
  };
}

test('only parent cards with a GitHub issue link are builds', () => {
  const builds = listBuilds(snapshot());
  assert.deepEqual(builds.map((b) => b.identifier), ['STA-52']);
});

test('build view counts sub-cards without any percentage', () => {
  const b = buildBuildView(snapshot(), 'STA-52', { boardUiBaseUrl: 'http://127.0.0.1:3100' });
  assert.equal(b.githubIssueUrl, GH);
  assert.equal(b.progress.done, 1);
  assert.equal(b.progress.total, 4); // cancelled excluded
  assert.equal(b.progress.label, '1 of 4 steps done');
  assert.ok(!JSON.stringify(b).includes('%'));
  assert.deepEqual(b.current.map((c) => c.identifier), ['STA-61']);
});

test('blocked cards name what they wait on, from ids or from blockedBy items; done blockers are dropped', () => {
  const b = buildBuildView(snapshot(), 'STA-52');
  const byId = Object.fromEntries(b.blocked.map((c) => [c.identifier, c]));
  assert.deepEqual(byId['STA-62'].waitingOn.map((w) => `${w.identifier} ${w.title}`), ['STA-61 Title STA-61']);
  assert.deepEqual(byId['STA-63'].waitingOn.map((w) => w.identifier), ['STA-99']);
});

test('evidence is the first PR url in text then comments (oldest first), else the card link', () => {
  const snap = snapshot();
  const b = buildBuildView(snap, 'STA-52', { boardUiBaseUrl: 'http://127.0.0.1:3100' });
  const steps = Object.fromEntries(b.steps.map((s) => [s.identifier, s]));
  assert.equal(steps['STA-60'].evidenceUrl, 'https://github.com/warwickallan/staple/pull/98');
  assert.equal(steps['STA-61'].evidenceUrl, 'http://127.0.0.1:3100/STA/issues/STA-61');
  snap.issues[2].description = 'see https://github.com/warwickallan/staple/pull/7 now';
  const b2 = buildBuildView(snap, 'STA-52');
  assert.equal(b2.steps.find((s) => s.identifier === 'STA-61').evidenceUrl, 'https://github.com/warwickallan/staple/pull/7');
});

test('unknown or non-build identifier gives null', () => {
  assert.equal(buildBuildView(snapshot(), 'STA-70'), null);
  assert.equal(buildBuildView(snapshot(), 'STA-404'), null);
});

test('server: /api/build/:id serves the view, 404 for a non-build, /build/:id serves html', async () => {
  const { server } = createStapleServer({ loadSnapshot: async () => snapshot(), nowFn: () => new Date(NOW) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const ok = await fetch(`${base}/api/build/STA-52`);
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).progress.done, 1);
    assert.equal((await fetch(`${base}/api/build/STA-70`)).status, 404);
    const page = await fetch(`${base}/build/STA-52`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<html/i);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

// ---- real loader behind the server, fake Paperclip fetch ----
const PR = (n) => `https://github.com/warwickallan/staple/pull/${n}`;

async function serveWithFetch(fetchImpl) {
  const { server } = createStapleServer({
    fetchImpl,
    readFile: () => JSON.stringify({ token: 'pcp_test_token_0001' }),
    keyFile: 'mem',
    nowFn: () => new Date(NOW),
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

test('server: /api/build finds comment-only PR links even when >50 newer done cards fill the global comment cap', async () => {
  // 60 unrelated done cards, all newer than the build, would take every global comment slot
  const filler = Array.from({ length: 60 }, (_, i) =>
    card(`f${i}`, `STA-${200 + i}`, { status: 'done', updatedAt: '2026-12-14T09:59:00.000Z' }));
  const issues = [
    ...filler,
    card('p52', 'STA-52', { description: GH, status: 'in_progress', updatedAt: '2026-12-01T00:00:00.000Z' }),
    card('s1', 'STA-60', { parentId: 'p52', status: 'in_progress', updatedAt: '2026-12-01T00:00:00.000Z' }),
    card('s2', 'STA-61', { parentId: 'p52', status: 'todo', updatedAt: '2026-12-01T00:00:00.000Z' }),
  ];
  const commentFetches = [];
  const fetchImpl = async (u) => {
    const p = new URL(u).pathname.replace(/^\/api/, '');
    if (p === '/agents/me') return new Response(JSON.stringify({ companyId: STAPLE_COMPANY_ID }));
    if (p.endsWith('/issues')) return new Response(JSON.stringify(issues));
    const m = p.match(/^\/issues\/([^/]+)\/comments$/);
    if (m) {
      commentFetches.push(m[1]);
      if (m[1] === 's1') return new Response(JSON.stringify([{ id: 'c1', createdAt: '2026-12-02T00:00:00Z', body: `PR ${PR(301)}` }]));
      if (m[1] === 's2') return new Response(JSON.stringify([{ id: 'c2', createdAt: '2026-12-02T00:00:00Z', body: `PR ${PR(302)}` }]));
      return new Response('[]');
    }
    return new Response('[]');
  };
  const app = await serveWithFetch(fetchImpl);
  try {
    const res = await fetch(`${app.base}/api/build/STA-52`);
    assert.equal(res.status, 200);
    const view = await res.json();
    const steps = Object.fromEntries(view.steps.map((s) => [s.identifier, s]));
    assert.equal(steps['STA-60'].evidenceUrl, PR(301));
    assert.equal(steps['STA-61'].evidenceUrl, PR(302));
    // comments fetched for this build only, never for the unrelated cards
    assert.deepEqual([...commentFetches].sort(), ['p52', 's1', 's2']);
  } finally {
    await app.close();
  }
});

test('server: /api/build is 503 when /issues fails but /agents works; 404 only for a loaded non-build', async () => {
  let issuesOk = false;
  const fetchImpl = async (u) => {
    const p = new URL(u).pathname.replace(/^\/api/, '');
    if (p === '/agents/me') return new Response(JSON.stringify({ companyId: STAPLE_COMPANY_ID }));
    if (p.endsWith('/issues')) {
      return issuesOk ? new Response(JSON.stringify([card('p70', 'STA-70', { description: 'ops' })])) : new Response('boom', { status: 500 });
    }
    return new Response('[]');
  };
  const app = await serveWithFetch(fetchImpl);
  try {
    const down = await fetch(`${app.base}/api/build/STA-52`);
    assert.equal(down.status, 503);
    assert.equal((await down.json()).ok, false);
    issuesOk = true;
    assert.equal((await fetch(`${app.base}/api/build/STA-52`)).status, 404);
  } finally {
    await app.close();
  }
});
