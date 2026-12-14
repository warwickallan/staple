import test from 'node:test';
import assert from 'node:assert/strict';
import { expectedStatus, firstIssueLink, judgeDryRun, judgeIdempotent, judgeParentMatching, judgeStatuses, parseOptions, run } from './gh44-card-sync-demo.mjs';
import { collect, mockFetch } from './mock-fetch.mjs';

const repo = 'warwickallan/staple';
const link = (n) => `https://github.com/${repo}/issues/${n}\n`;
const card = (id, n, extra = {}) => ({ id, description: link(n), status: 'backlog', parentId: null, ...extra });
const ENV = { STAPLE_COMPANY_ID: 'co1', STAPLE_BOARD_KEY: 'board-key-SECRET' };

test('firstIssueLink takes the first link of this repo only', () => {
  assert.equal(firstIssueLink(`see ${link(5)} and ${link(6)}`, repo), 5);
  assert.equal(firstIssueLink('https://github.com/other/repo/issues/5', repo), null);
  assert.equal(firstIssueLink(null, repo), null);
});
test('judgeDryRun passes with no writes and fails on a write or a changed card count', () => {
  assert.equal(judgeDryRun([], 3, 3).ok, true);
  assert.match(judgeDryRun([{ method: 'POST', path: '/api/x' }], 3, 3).reason, /write call/);
  assert.match(judgeDryRun([], 3, 4).reason, /card count changed/);
});
test('judgeParentMatching passes when sub-card and cancelled card were ignored, fails when matched or unseeded', () => {
  const seeds = [card('child', 9004, { parentId: 'p' }), card('canc', 9005, { status: 'cancelled' })];
  assert.equal(judgeParentMatching([...seeds, card('n4', 9004), card('n5', 9005)], repo, { childOnly: 9004, cancelledOnly: 9005 }).ok, true);
  // sub-card was matched instead of a new parent being created -> no live parent
  assert.match(judgeParentMatching(seeds, repo, { childOnly: 9004, cancelledOnly: 9005 }).reason, /#9004: expected exactly 1 live parent card, found 0/);
  // duplicate live parents
  assert.match(judgeParentMatching([...seeds, card('a', 9004), card('b', 9004), card('n5', 9005)], repo, { childOnly: 9004, cancelledOnly: 9005 }).reason, /found 2/);
  assert.match(judgeParentMatching([card('n4', 9004), card('n5', 9005)], repo, { childOnly: 9004, cancelledOnly: 9005 }).reason, /seed sub-card/);
});
test('judgeIdempotent passes on a zero-create second run, fails when the second run creates or cards duplicate', () => {
  const cards = [card('a', 9001), card('b', 9003, { status: 'done' })];
  assert.equal(judgeIdempotent([{ type: 'create', number: 9001 }], [], cards, repo, [9001, 9003]).ok, true);
  assert.match(judgeIdempotent([], [{ type: 'create', number: 9001 }], cards, repo, [9001]).reason, /second run created 1/);
  assert.match(judgeIdempotent([], [], [...cards, card('dup', 9001)], repo, [9001]).reason, /#9001: 2 parent cards/);
  assert.match(judgeIdempotent([], [{ type: 'duplicate' }], cards, repo, [9001]).reason, /duplicate/);
});
test('expectedStatus and judgeStatuses: not_planned -> cancelled, completed -> done, open -> backlog', () => {
  const issues = [{ number: 9001, state: 'open' }, { number: 9002, state: 'closed', state_reason: 'not_planned' }, { number: 9003, state: 'closed', state_reason: 'completed' }];
  assert.deepEqual(issues.map(expectedStatus), ['backlog', 'cancelled', 'done']);
  const good = [card('a', 9001), card('b', 9002, { status: 'cancelled' }), card('c', 9003, { status: 'done' })];
  assert.equal(judgeStatuses(good, repo, issues).ok, true);
  const bad = [card('a', 9001), card('b', 9002, { status: 'done' }), card('c', 9003, { status: 'cancelled' })];
  const res = judgeStatuses(bad, repo, issues);
  assert.equal(res.ok, false); assert.match(res.reason, /#9002: want cancelled/); assert.match(res.reason, /#9003: want done/);
  assert.match(judgeStatuses([], repo, issues).reason, /#9001: no card/);
});
test('parseOptions rejects unknown flags and defaults to dry-run', () => {
  assert.equal(parseOptions([]).live, false);
  assert.equal(parseOptions(['--live']).live, true);
  assert.throws(() => parseOptions(['--apply']));
});

// A small stateful board: cards list/create and a heartbeat run count.
function board({ runsAfterWrites = false } = {}) {
  const cards = []; let n = 0; let runs = 0;
  const f = mockFetch(({ method, path, body }) => {
    if (path === '/api/companies/co1/heartbeat-runs') return [200, Array.from({ length: runs }, (_, i) => ({ id: i }))];
    if (path === '/api/companies/co1/issues' && method === 'GET') return [200, cards];
    if (path === '/api/companies/co1/issues' && method === 'POST') { cards.push({ id: `c${++n}`, parentId: null, ...body }); if (runsAfterWrites) runs++; return [201, cards.at(-1)]; }
  });
  return { f, cards };
}

test('dry-run: PASS for the plan, no writes, exit true', async () => {
  const { f, cards } = board(); const log = collect();
  assert.equal(await run({ ...parseOptions([]), env: ENV }, { fetcher: f, log }), true);
  assert.equal(f.calls.filter((c) => c.method !== 'GET').length, 0);
  assert.equal(cards.length, 0);
  assert.ok(log.lines.some((l) => l.startsWith('PASS (a) dry-run first writes nothing')));
  assert.ok(log.lines.some((l) => l.includes('"type":"create"')));
  assert.ok(!log.lines.join('\n').includes('SECRET'));
});
test('--live: every step passes, the second run creates nothing, statuses and run count hold', async () => {
  const { f, cards } = board(); const log = collect();
  assert.equal(await run({ ...parseOptions(['--live']), env: ENV }, { fetcher: f, log }), true, log.lines.join('\n'));
  for (const s of ['(a)', '(b)', '(c)', '(d)', '(e)']) assert.ok(log.lines.some((l) => l.startsWith(`PASS ${s}`)), `${s} missing in\n${log.lines.join('\n')}`);
  const closed = cards.find((c) => c.title?.startsWith('GH-9002'));
  assert.equal(closed.status, 'cancelled');
  assert.equal(cards.find((c) => c.title?.startsWith('GH-9003')).status, 'done');
  assert.ok(!log.lines.join('\n').includes('SECRET'));
});
test('--live: FAIL (e) when the heartbeat run count moves, exit false', async () => {
  const { f } = board({ runsAfterWrites: true }); const log = collect();
  assert.equal(await run({ ...parseOptions(['--live']), env: ENV }, { fetcher: f, log }), false);
  assert.ok(log.lines.some((l) => l.startsWith('FAIL (e) heartbeat run count unchanged: heartbeat runs changed')));
});
test('no env: FAIL config, no stack trace; server down: FAIL as a line', async () => {
  const log = collect();
  assert.equal(await run({ ...parseOptions([]), env: {} }, { fetcher: async () => { throw new Error('should not be called'); }, log }), false);
  assert.match(log.lines[0], /^FAIL config: missing env STAPLE_COMPANY_ID, STAPLE_BOARD_KEY/);
  const log2 = collect();
  const down = async () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }); };
  assert.equal(await run({ ...parseOptions([]), env: ENV }, { fetcher: down, log: log2 }), false);
  assert.match(log2.lines[0], /^FAIL read heartbeat runs before: .*ECONNREFUSED/);
});
