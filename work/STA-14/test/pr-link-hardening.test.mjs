import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBuildView } from '../lib/build-view.mjs';

const ISSUE = 'https://github.com/warwickallan/staple/issues/18';
const GOOD_PR = 'https://github.com/warwickallan/staple/pull/128';

function evidenceFor(stepDescription, stepComments = []) {
  const parent = { id: 'p', identifier: 'STA-1', title: 'Build', status: 'in_progress', description: ISSUE };
  const step = { id: 's', identifier: 'STA-2', title: 'Step', status: 'in_progress', parentId: 'p', description: stepDescription };
  const snapshot = { issues: [parent, step], commentsByIssueId: { s: stepComments } };
  const view = buildBuildView(snapshot, 'STA-1');
  const all = JSON.stringify(view);
  return { view, all };
}

test('a valid PR link in a step is used as evidence', () => {
  const { all } = evidenceFor(`see ${GOOD_PR}`);
  assert.ok(all.includes(GOOD_PR));
});

for (const bad of [
  'https://github.com/../x/pull/1',
  'https://github.com/a/../pull/1',
  'https://github.com/./x/pull/1',
  'https://github.com/a/./pull/1',
  'https://github.com/a_b/x/pull/1',
]) {
  test(`a PR link with a bad owner/repo is never used as evidence: ${bad}`, () => {
    const { all } = evidenceFor(`see ${bad}`, [{ body: bad, createdAt: '2026-12-14T00:00:00Z' }]);
    assert.ok(!all.includes(bad), `should not surface ${bad}`);
  });
}

test('a bad PR link before a good one is skipped and the good one is used', () => {
  const { all } = evidenceFor(`https://github.com/../x/pull/1 then ${GOOD_PR}`);
  assert.ok(!all.includes('https://github.com/../x/pull/1'));
  assert.ok(all.includes(GOOD_PR));
});

test('a bad PR link in text falls through to a good one in comments', () => {
  const { all } = evidenceFor('https://github.com/a/../pull/1', [{ body: `done in ${GOOD_PR}`, createdAt: '2026-12-14T00:00:00Z' }]);
  assert.ok(all.includes(GOOD_PR));
});
