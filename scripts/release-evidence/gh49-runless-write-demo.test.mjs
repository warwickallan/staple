import test from 'node:test';
import assert from 'node:assert/strict';
import { CAP_CODE, OBSERVED, REQUIRED_CODE, judgeAudit, judgeBurstCap, judgeComment, judgeDenied, parseOptions, priorRunlessWrites, run } from './gh49-runless-write-demo.mjs';
import { collect, mockFetch } from './mock-fetch.mjs';

const AG = 'agent-1';
const ENV = { STAPLE_COMPANY_ID: 'co1', STAPLE_AGENT_ID: AG, STAPLE_AGENT_KEY: 'agent-key-SECRET', STAPLE_BOARD_KEY: 'board-key-SECRET' };
const ok201 = { status: 201, body: {} };
const cap429 = { status: 429, body: { details: { code: CAP_CODE, scope: 'burst', cap: 60, count: 61, retryAfterSeconds: 600 } } };

test('judgeDenied: 403 with the run-context code passes; other status or code fails', () => {
  assert.equal(judgeDenied({ status: 403, body: { details: { code: REQUIRED_CODE } } }).ok, true);
  assert.match(judgeDenied({ status: 201, body: {} }).reason, /expected HTTP 403, got 201/);
  assert.match(judgeDenied({ status: 403, body: { details: { code: 'other' } } }).reason, /details\.code was "other"/);
  assert.match(judgeDenied({ status: 0, error: 'ECONNREFUSED' }).reason, /ECONNREFUSED/);
});
test('judgeComment: 201 by the agent with no run passes', () => {
  assert.equal(judgeComment({ status: 201, body: { authorAgentId: AG, createdByRunId: null } }, AG).ok, true);
  assert.equal(judgeComment({ status: 403, body: {} }, AG).ok, false);
  assert.match(judgeComment({ status: 201, body: { authorAgentId: 'x' } }, AG).reason, /authorAgentId/);
  assert.match(judgeComment({ status: 201, body: { authorAgentId: AG, createdByRunId: 'run9' } }, AG).reason, /createdByRunId/);
});
test('judgeAudit: actorType agent and runId null passes; a user actor or a run id fails', () => {
  const row = { action: 'issue.comment_added', entityId: 'i1', actorType: 'agent', actorId: AG, agentId: AG, runId: null };
  assert.equal(judgeAudit([row], { agentId: AG, issueId: 'i1' }).ok, true);
  assert.match(judgeAudit([{ ...row, actorType: 'user' }], { agentId: AG, issueId: 'i1' }).reason, /actorType user/);
  assert.match(judgeAudit([{ ...row, runId: 'r1' }], { agentId: AG, issueId: 'i1' }).reason, /runId "r1"/);
  assert.match(judgeAudit([], { agentId: AG, issueId: 'i1' }).reason, /no issue\.comment_added/);
});
test('priorRunlessWrites counts only this agent, runless, observed, in the last 10m', () => {
  const now = Date.parse('2026-12-14T12:00:00Z');
  const mk = (o) => ({ action: OBSERVED, runId: null, agentId: AG, createdAt: '2026-12-14T11:55:00Z', ...o });
  assert.equal(priorRunlessWrites([mk(), mk(), mk({ runId: 'r' }), mk({ agentId: 'z' }), mk({ createdAt: '2026-12-14T11:45:00Z' }), mk({ action: 'other' })], AG, now), 2);
});
test('judgeBurstCap: the write past the cap is refused (pass); too lenient or wrong body fails', () => {
  assert.equal(judgeBurstCap({ prior: 1, cap: 60, results: [...Array(59).fill(ok201), cap429] }).ok, true);
  assert.match(judgeBurstCap({ prior: 1, cap: 60, results: Array(60).fill(ok201) }).reason, /should be refused with 429, got 201/);
  assert.match(judgeBurstCap({ prior: 1, cap: 60, results: [...Array(58).fill(ok201), { status: 500, body: {} }, cap429] }).reason, /write 60 of the window should succeed/);
  assert.match(judgeBurstCap({ prior: 0, cap: 60, results: [...Array(60).fill(ok201), { status: 429, body: { details: { code: 'x' } } }] }).reason, /details\.code/);
  assert.match(judgeBurstCap({ prior: 0, cap: 60, results: [...Array(60).fill(ok201), { status: 429, body: { details: { code: CAP_CODE, scope: 'run', cap: 60 } } }] }).reason, /scope/);
  assert.match(judgeBurstCap({ prior: 0, cap: 60, results: [ok201] }).reason, /expected 61 writes/);
});

// A board with PR 92 behaviour. withPr92=false models the old server: runless writes need nothing and have no cap.
function board({ withPr92 = true, runsGrow = false } = {}) {
  const st = { granted: false, observed: [], rows: [], runs: 0 };
  const f = mockFetch(({ method, path, query, body, headers }) => {
    if (path === '/api/agents/agent-1' && method === 'GET') return [200, { id: AG }];
    if (path === '/api/companies/co1/heartbeat-runs') return [200, Array.from({ length: st.runs }, (_, i) => ({ id: i }))];
    if (path === '/api/companies/co1/activity') return [200, st.rows];
    if (path === '/api/agents/agent-1/permission-grants') { st.granted = body.enabled && body.permissionKey === 'tasks:write_without_run'; return [200, {}]; }
    if (path === '/api/companies/co1/issues' && method === 'POST') return [201, { id: 'i1' }];
    if (path === '/api/issues/i1/comments' && method === 'POST') {
      assert.equal(headers['x-paperclip-run-id'], undefined, 'no run header');
      assert.ok(headers.authorization.includes('agent-key'));
      if (withPr92 && !st.granted) return [403, { error: 'no', details: { code: REQUIRED_CODE } }];
      const count = st.rows.filter((r) => r.action === OBSERVED).length;
      if (withPr92 && count >= 60) return [429, { details: { code: CAP_CODE, scope: 'burst', cap: 60, count: count + 1, retryAfterSeconds: 600, mode: 'enforce' } }];
      const at = new Date().toISOString();
      st.rows.unshift({ action: 'issue.comment_added', entityId: 'i1', actorType: 'agent', actorId: AG, agentId: AG, runId: null, createdAt: at });
      st.rows.unshift({ action: OBSERVED, entityId: 'i1', actorType: 'agent', actorId: AG, agentId: AG, runId: null, createdAt: at });
      if (runsGrow) st.runs++;
      return [201, { authorAgentId: AG, createdByRunId: null }];
    }
  });
  return { f, st };
}

test('dry-run reads only and prints the plan', async () => {
  const { f } = board(); const log = collect();
  assert.equal(await run({ ...parseOptions([]), env: ENV }, { fetcher: f, log }), true);
  assert.equal(f.calls.filter((c) => c.method !== 'GET').length, 0);
  assert.ok(log.lines.some((l) => l.startsWith('PLAN --live')));
  assert.ok(!log.lines.join('\n').includes('SECRET'));
});
test('--live on a PR 92 build: all steps PASS, grant revoked at the end', async () => {
  const { f, st } = board(); const log = collect();
  assert.equal(await run({ ...parseOptions(['--live']), env: ENV }, { fetcher: f, log }), true, log.lines.join('\n'));
  for (const s of ['(a)', '(b) granted', '(b) audit', '(c)', 'cleanup', '(d)']) assert.ok(log.lines.some((l) => l.startsWith(`PASS ${s}`)), `${s}\n${log.lines.join('\n')}`);
  assert.equal(st.granted, false);
  assert.equal(st.rows.filter((r) => r.action === OBSERVED).length, 60);
  assert.ok(!log.lines.join('\n').includes('SECRET'));
});
test('--live on a build without PR 92: (a) and (c) FAIL, exit false', async () => {
  const { f } = board({ withPr92: false }); const log = collect();
  assert.equal(await run({ ...parseOptions(['--live']), env: ENV }, { fetcher: f, log }), false);
});
test('--live: FAIL (d) when a heartbeat run appears', async () => {
  const { f } = board({ runsGrow: true }); const log = collect();
  assert.equal(await run({ ...parseOptions(['--live']), env: ENV }, { fetcher: f, log }), false);
  assert.ok(log.lines.some((l) => l.startsWith('FAIL (d) no new heartbeat runs: heartbeat runs changed')));
});
test('no env and server down fail as FAIL lines', async () => {
  const log = collect();
  assert.equal(await run({ ...parseOptions([]), env: {} }, { fetcher: async () => { throw new Error('x'); }, log }), false);
  assert.match(log.lines[0], /^FAIL config: missing env STAPLE_COMPANY_ID, STAPLE_AGENT_ID, STAPLE_AGENT_KEY, STAPLE_BOARD_KEY/);
  const log2 = collect();
  assert.equal(await run({ ...parseOptions([]), env: ENV }, { fetcher: async () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }); }, log: log2 }), false);
  assert.match(log2.lines[0], /^FAIL preflight reads: .*ECONNREFUSED/);
});
