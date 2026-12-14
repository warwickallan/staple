import test from 'node:test';
import assert from 'node:assert/strict';
import { judgeCardStatus, judgeCommentAsSelf, judgeEvidenceComment, judgeFinish, judgeNoRuns, judgeOnlyOwnRun, judgeOwnWake, judgeStatus, judgeWriteLimit, parseOptions, run } from './gh7-accept.mjs';
import { collect, mockFetch } from './mock-fetch.mjs';

const PR = 'https://github.com/warwickallan/staple/pull/99';
const ENV = { STAPLE_BOARD_KEY: 'board-key-SECRET' };

test('each judge has a PASS and a FAIL branch', () => {
  assert.equal(judgeNoRuns([]).ok, true); assert.equal(judgeNoRuns(['issue_assigned']).ok, false);
  assert.equal(judgeStatus(403, 403).ok, true); assert.match(judgeStatus(201, 403).reason, /expected HTTP 403, got 201/);
  assert.equal(judgeOwnWake({ status: 202, body: { id: 'r1' } }).ok, true); assert.equal(judgeOwnWake({ status: 403, body: {} }).ok, false);
  assert.equal(judgeCommentAsSelf({ status: 201, body: { authorAgentId: 'a' } }, 'a').ok, true);
  assert.equal(judgeCommentAsSelf({ status: 201, body: { authorAgentId: 'a', authorUserId: 'u' } }, 'a').ok, false);
  assert.equal(judgeFinish({ status: 200, body: { status: 'done' } }).ok, true); assert.equal(judgeFinish({ status: 200, body: { status: 'todo' } }).ok, false);
  assert.equal(judgeOnlyOwnRun(['x']).ok, true); assert.equal(judgeOnlyOwnRun(['x', 'y']).ok, false); assert.equal(judgeOnlyOwnRun([]).ok, false);
  assert.equal(judgeCardStatus('done', 'done').ok, true); assert.equal(judgeCardStatus('todo', 'done').ok, false);
});
test('judgeEvidenceComment: the PR link must be in a comment written by the agent', () => {
  assert.equal(judgeEvidenceComment([{ body: `Closed with evidence: ${PR}`, authorAgentId: 'a' }], { agentId: 'a', prUrl: PR }).ok, true);
  assert.equal(judgeEvidenceComment({ data: [{ body: `see ${PR}`, authorAgentId: 'a' }] }, { agentId: 'a', prUrl: PR }).ok, true);
  assert.match(judgeEvidenceComment([{ body: 'Updated by me', authorAgentId: 'a' }], { agentId: 'a', prUrl: PR }).reason, /no comment on the card contains/);
  assert.match(judgeEvidenceComment([{ body: PR, authorUserId: 'u' }], { agentId: 'a', prUrl: PR }).reason, /not written by the agent/);
  assert.equal(judgeEvidenceComment(null, { agentId: 'a', prUrl: PR }).ok, false);
});
test('judgeWriteLimit: refused after at most 20 passes; no refusal or too many allowed fails', () => {
  assert.equal(judgeWriteLimit([...Array(19).fill(201), 429, 429]).ok, true);
  assert.equal(judgeWriteLimit(Array(21).fill(201)).ok, false);
  assert.equal(judgeWriteLimit([]).ok, false);
  assert.equal(judgeWriteLimit([...Array(21).fill(201), 429]).ok, false);
});
test('parseOptions: --mode is checked, dry-run is the default', () => {
  assert.equal(parseOptions([]).live, false);
  assert.equal(parseOptions(['--pr-url', PR, '--live']).prUrl, PR);
  assert.throws(() => parseOptions(['--mode', 'x']), /--mode/);
});

// A board where the agent behaves per the GH-7 design. broken.* switches model regressions.
function board(broken = {}) {
  const st = { runs: [], cards: {}, comments: {}, n: 0, writes: 0 };
  const f = mockFetch(({ method, path, body, headers }) => {
    if (path === '/api/companies' && method === 'GET') return [200, []];
    if (path === '/api/companies' && method === 'POST') return [201, { id: 'co7' }];
    if (path === '/api/companies/co7/agents') { const id = `ag${++st.n}`; return [201, { id }]; }
    const key = path.match(/^\/api\/agents\/(ag\d)\/keys$/); if (key) return [201, { token: `tok-${key[1]}-SECRET` }];
    if (path === '/api/companies/co7/archive') return [200, {}];
    if (path === '/api/companies/co7/heartbeat-runs') return [200, st.runs];
    const asAgent = headers.authorization?.includes('tok-');
    if (path === '/api/agents/ag1/wakeup') {
      if (headers.authorization.includes('tok-ag2')) return [broken.foreignWake ? 202 : 403, {}];
      st.runs.push({ id: 'run1', contextSnapshot: { wakeReason: 'on_demand' } }); return [202, { id: 'run1', status: 'queued' }];
    }
    if (path === '/api/companies/co7/issues' && method === 'POST') {
      const id = `i${++st.n}`; st.cards[id] = { id, ...body }; st.comments[id] = [];
      if (broken.assignWakes && body.assigneeAgentId) st.runs.push({ id: `x${id}`, contextSnapshot: { wakeReason: 'issue_assigned' } });
      return [201, st.cards[id]];
    }
    const m = path.match(/^\/api\/issues\/(i\d+)(\/comments)?$/);
    if (m && m[2] && method === 'GET') return [200, st.comments[m[1]]];
    if (m && m[2] && method === 'POST') {
      if (asAgent) {
        if (!headers['x-paperclip-run-id']) return [403, {}];
        if (++st.writes > 20) return [429, {}];
        const text = broken.noEvidence ? 'Updated by me' : body.body;
        st.comments[m[1]].push({ body: text, authorAgentId: 'ag1' }); return [201, { authorAgentId: 'ag1' }];
      }
      st.comments[m[1]].push({ body: body.body, authorUserId: 'u' }); return [201, {}];
    }
    if (m && method === 'PATCH') { Object.assign(st.cards[m[1]], body); return [200, st.cards[m[1]]]; }
    if (m && method === 'GET') return [200, st.cards[m[1]]];
  });
  return { f, st };
}
const o = (args) => ({ ...parseOptions(args), env: ENV });
const deps = (f, log) => ({ fetcher: f, log, sleep: async () => {} });

test('dry-run reads only and prints the plan including the PR link', async () => {
  const { f } = board(); const log = collect();
  assert.equal(await run(o(['--pr-url', PR]), deps(f, log)), true);
  assert.equal(f.calls.filter((c) => c.method !== 'GET').length, 0);
  assert.ok(log.lines.some((l) => l.includes(PR)));
});
test('--live without --pr-url is a config FAIL before any write', async () => {
  const { f } = board(); const log = collect();
  assert.equal(await run(o(['--live']), deps(f, log)), false);
  assert.match(log.lines[0], /^FAIL config: --pr-url is required/);
  assert.equal(f.calls.length, 0);
});
test('--live on a correct server: all PASS, evidence comment read back with the PR link, keys never printed', async () => {
  const { f } = board(); const log = collect();
  assert.equal(await run(o(['--live', '--pr-url', PR, '--watch', '0']), deps(f, log)), true, log.lines.join('\n'));
  assert.ok(log.lines.some((l) => l.startsWith('PASS the closing comment with the PR link reads back')));
  assert.ok(log.lines.some((l) => /^self: \d+\/\d+ passed/.test(l)));
  assert.ok(!log.lines.join('\n').includes('SECRET'));
  assert.ok(f.calls.some((c) => c.path === '/api/companies/co7/archive'));
});
test('--live: the closing comment lacking the PR link FAILs the read-back', async () => {
  const { f } = board({ noEvidence: true }); const log = collect();
  assert.equal(await run(o(['--live', '--pr-url', PR, '--watch', '0']), deps(f, log)), false);
  assert.ok(log.lines.some((l) => l.startsWith('FAIL the closing comment with the PR link reads back from the card: no comment on the card contains')));
});
test('--live: assignment that starts a run, and another agent that can wake it, both FAIL', async () => {
  const { f } = board({ assignWakes: true, foreignWake: true }); const log = collect();
  assert.equal(await run(o(['--live', '--pr-url', PR, '--watch', '0']), deps(f, log)), false);
  assert.ok(log.lines.some((l) => l.startsWith('FAIL assigning and commenting start nothing')));
  assert.ok(log.lines.some((l) => l.startsWith('FAIL another agent cannot wake it: expected HTTP 403, got 202')));
  assert.ok(log.lines.some((l) => l.startsWith('FAIL only its own run happened')));
});
test('no env and server down fail as FAIL lines', async () => {
  const log = collect();
  assert.equal(await run({ ...parseOptions([]), env: {} }, { fetcher: async () => { throw new Error('x'); }, log }), false);
  assert.match(log.lines[0], /^FAIL config: missing env STAPLE_BOARD_KEY/);
  const log2 = collect();
  assert.equal(await run(o([]), { fetcher: async () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }); }, log: log2 }), false);
  assert.match(log2.lines[0], /^FAIL preflight read: .*ECONNREFUSED/);
});

test('--mode normal is a baseline contrast: where assignment wakes the agent it FAILs "assigning and commenting start nothing"', async () => {
  const { f } = board({ assignWakes: true }); const log = collect();
  assert.equal(await run(o(['--live', '--mode', 'normal', '--pr-url', PR, '--watch', '0']), deps(f, log)), false);
  assert.ok(log.lines.some((l) => l.startsWith('FAIL assigning and commenting start nothing')));
  const agent = f.calls.find((c) => c.path === '/api/companies/co7/agents' && c.body.name === 'Outside');
  assert.equal(agent.body.runtimeConfig.heartbeat.wakeOnDemand, true);
  assert.equal('selfWakeOnly' in agent.body.runtimeConfig.heartbeat, false);
});
