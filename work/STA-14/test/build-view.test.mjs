import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { buildBuildView, listBuilds } from '../lib/build-view.mjs';
import { createStapleServer } from '../server.mjs';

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
