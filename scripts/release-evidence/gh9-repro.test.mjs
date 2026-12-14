import test from 'node:test';
import assert from 'node:assert/strict';
import { EXPECTED, TOTAL_MAX, judgeStep, judgeTotal, parseOptions, run } from './gh9-repro.mjs';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { WORKER_STUB_SOURCE } from './lib.mjs';
import { collect, mockFetch } from './mock-fetch.mjs';

const ENV = { STAPLE_BOARD_KEY: 'board-key-SECRET' };
const step = (name) => EXPECTED.find((s) => s.name.includes(name));

test('judgeStep exact: right count passes, wrong count fails (every exact step)', () => {
  for (const s of EXPECTED.filter((e) => 'exact' in e)) {
    assert.equal(judgeStep(s, Array(s.exact).fill('r')).ok, true, s.name);
    assert.equal(judgeStep(s, Array(s.exact + 1).fill(0).map((_, i) => `r${i}`)).ok, false, s.name);
  }
  assert.match(judgeStep(step('title only'), ['issue_commented']).reason, /expected exactly 0 run\(s\), got 1/);
  assert.match(judgeStep(step('create one card'), []).reason, /expected exactly 1 run\(s\), got 0/);
  assert.match(judgeStep(step('unassigned'), ['x']).reason, /exactly 0/);
  assert.match(judgeStep(step('blocked by X'), ['issue_assigned']).reason, /exactly 0/);
});
test('judgeStep max: blocker done allows 0 or 1, fails on 2; a repeated wake reason fails', () => {
  const done = step('blocker X');
  assert.equal(judgeStep(done, []).ok, true);
  assert.equal(judgeStep(done, ['issue_blockers_resolved']).ok, true);
  assert.match(judgeStep(done, ['a', 'b']).reason, /at most 1/);
  assert.match(judgeStep({ exact: 2 }, ['issue_commented', 'issue_commented']).reason, /wake reason repeated: issue_commented/);
});
test('judgeTotal: 3 passes, 4 fails', () => {
  assert.equal(judgeTotal(TOTAL_MAX).ok, true);
  assert.match(judgeTotal(TOTAL_MAX + 1).reason, /4 run\(s\) in total, max 3/);
});

// scenario: runs created per action, by name of the action.
// Server model (origin/main): a run that ends without the stub's behaviour raises repair wakes. Silent agent
// (/bin/true): issue_assigned run -> missing_issue_comment (run-lifecycle.ts:2895-2924); any other successful run
// that leaves the card todo -> issue_disposition_repair_retry (recovery/service.ts:4331). The worker stub avoids both.
// extra.repairWake adds a repair wake even for the worker stub, to show the repro does not exclude those reasons.
function board(extra = {}) {
  const runs = []; let n = 0; const cards = {}; let agentCfg = null;
  const spawn = (why) => {
    runs.push({ id: `r${runs.length}`, contextSnapshot: { wakeReason: why } });
    const silent = agentCfg?.command === '/bin/true';
    // the worker stub parks every assigned todo/in_progress card in backlog (lib.mjs WORKER_STUB_SOURCE)
    if (!silent) for (const c of Object.values(cards)) if (c.assigneeAgentId && (!c.status || c.status === 'todo' || c.status === 'in_progress')) c.status = 'backlog';
    if (silent || extra.repairWake) runs.push({ id: `r${runs.length}`, contextSnapshot: { wakeReason: why === 'issue_assigned' ? 'missing_issue_comment' : 'issue_disposition_repair_retry' } });
  };
  const f = mockFetch(({ method, path, body }) => {
    if (path === '/api/companies' && method === 'GET') return [200, []];
    if (path === '/api/companies' && method === 'POST') return [201, { id: 'co9' }];
    if (path === '/api/companies/co9/agents') { agentCfg = body.adapterConfig; return [201, { id: 'ag9' }]; }
    if (path === '/api/companies/co9/archive') return [200, {}];
    if (path === '/api/companies/co9/heartbeat-runs') return [200, runs];
    if (path === '/api/companies/co9/issues' && method === 'POST') {
      const id = `i${++n}`; cards[id] = { id, ...body };
      if (body.assigneeAgentId && !body.blockedByIssueIds) spawn('issue_assigned');
      if (body.blockedByIssueIds && extra.blockedSpawns) spawn('issue_assigned');
      return [201, cards[id]];
    }
    const m = path.match(/^\/api\/issues\/(i\d+)(\/comments)?$/);
    if (m && m[2] && method === 'POST') { if (cards[m[1]].assigneeAgentId) spawn('issue_commented'); return [201, {}]; }
    if (m && method === 'PATCH') {
      const before = cards[m[1]].status;
      Object.assign(cards[m[1]], body);
      if (body.title && extra.titleSpawns) spawn('issue_commented');
      // routes/issues.ts statusChangedFromBacklog: backlog -> anything (incl. done) wakes an assignee
      if (body.status !== undefined && before === 'backlog' && body.status !== 'backlog' && cards[m[1]].assigneeAgentId) spawn('issue_status_changed');
      // becameDone -> listWakeableBlockedDependents -> issue_blockers_resolved
      if (body.status === 'done' && before !== 'done') for (const d of Object.values(cards)) if (d.assigneeAgentId && (d.blockedByIssueIds || []).includes(m[1])) spawn('issue_blockers_resolved');
      return [200, cards[m[1]]];
    }
    if (m && method === 'GET') return [200, cards[m[1]]];
  });
  return { f, runs };
}
const o = (args) => ({ ...parseOptions(args), env: ENV });

test('dry-run reads GET /api/companies only and prints the plan', async () => {
  const { f } = board(); const log = collect();
  assert.equal(await run(o([]), { fetcher: f, log, sleep: async () => {} }), true);
  assert.equal(f.calls.filter((c) => c.method !== 'GET').length, 0);
  assert.equal(log.lines.filter((l) => l.startsWith('PLAN')).length, EXPECTED.length + 2);
});
test('--live against a fixed server: every step PASS, total 3, company archived', async () => {
  const { f, runs } = board(); const log = collect();
  assert.equal(await run(o(['--live', '--wait', '0']), { fetcher: f, log, sleep: async () => {} }), true, log.lines.join('\n'));
  assert.equal(runs.length, 3);
  assert.ok(log.lines.some((l) => l.startsWith('PASS total runs')));
  assert.ok(f.calls.some((c) => c.path === '/api/companies/co9/archive'));
  assert.ok(!log.lines.join('\n').includes('SECRET'));
});
test('--live against the unfixed behaviour: title edit wakes the agent -> FAIL for that step and total', async () => {
  const { f } = board({ titleSpawns: true }); const log = collect();
  assert.equal(await run(o(['--live', '--wait', '0']), { fetcher: f, log, sleep: async () => {} }), false);
  assert.ok(log.lines.some((l) => l.startsWith('FAIL a person edits its title only: expected exactly 0')));
});
test('--live: blocked card that wakes the agent FAILs and pushes the total over 3', async () => {
  const { f } = board({ blockedSpawns: true }); const log = collect();
  assert.equal(await run(o(['--live', '--wait', '0']), { fetcher: f, log, sleep: async () => {} }), false);
  assert.ok(log.lines.some((l) => l.startsWith('FAIL a card blocked by X')));
  assert.ok(log.lines.some((l) => l.startsWith('FAIL total runs: 4 run(s) in total, max 3')));
});
test('no env and server down fail as FAIL lines, no stack trace', async () => {
  const log = collect();
  assert.equal(await run({ ...parseOptions([]), env: {} }, { fetcher: async () => { throw new Error('x'); }, log }), false);
  assert.match(log.lines[0], /^FAIL config: missing env STAPLE_BOARD_KEY/);
  const log2 = collect();
  assert.equal(await run(o([]), { fetcher: async () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }); }, log: log2 }), false);
  assert.match(log2.lines[0], /^FAIL preflight read: .*ECONNREFUSED/);
});

test('--live creates the Worker as the stub (node -e), not /bin/true, with no secret in its config', async () => {
  const { f } = board(); const log = collect();
  await run(o(['--live', '--wait', '0']), { fetcher: f, log, sleep: async () => {} });
  const create = f.calls.find((c) => c.path === '/api/companies/co9/agents');
  assert.equal(create.body.adapterConfig.command, 'node');
  assert.equal(create.body.adapterConfig.args[0], '-e');
  assert.equal(create.body.adapterConfig.args[1], WORKER_STUB_SOURCE);
  assert.ok(!JSON.stringify(create.body).includes('SECRET'));
});
test('a silent /bin/true agent is caught: missing_issue_comment / repair wakes fail the counts (why the stub exists)', async () => {
  const { f } = board(); const log = collect();
  const real = f;
  const silent = async (url, init = {}) => {
    if (new URL(String(url)).pathname === '/api/companies/co9/agents' && init.body) {
      const b = JSON.parse(init.body); b.adapterConfig = { command: '/bin/true', args: [] }; init = { ...init, body: JSON.stringify(b) };
    }
    return real(url, init);
  };
  assert.equal(await run(o(['--live', '--wait', '0']), { fetcher: silent, log, sleep: async () => {} }), false);
  assert.ok(log.lines.some((l) => l.startsWith('FAIL create one card assigned to the agent: expected exactly 1 run(s), got 2') && l.includes('missing_issue_comment')), log.lines.join('\n'));
});
test('repair wakes are NOT excluded: a worker-stub run that still raises issue_disposition_repair_retry FAILs', async () => {
  const { f } = board({ repairWake: true }); const log = collect();
  assert.equal(await run(o(['--live', '--wait', '0']), { fetcher: f, log, sleep: async () => {} }), false);
  assert.ok(log.lines.some((l) => l.startsWith('FAIL') && l.includes('issue_disposition_repair_retry')), log.lines.join('\n'));
});

// The stub itself, run for real as a child process against a local fake of the server routes it uses.
test('WORKER_STUB_SOURCE: comments as its own run on each todo/in_progress card, parks it in backlog, leaves others, prints no token', async () => {
  const seen = [];
  const srv = createServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, run: req.headers['x-paperclip-run-id'], body: b ? JSON.parse(b) : null });
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET') return res.end(JSON.stringify([{ id: 'i1', title: 'Card A', status: 'todo' }, { id: 'i2', title: 'Card B', status: 'in_progress' }, { id: 'i3', title: 'Parked', status: 'backlog' }, { id: 'i4', title: 'Done', status: 'done' }]));
      res.statusCode = 201; res.end('{}');
    });
  });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${srv.address().port}`;
  try {
    const out = await new Promise((ok) => execFile(process.execPath, ['-e', WORKER_STUB_SOURCE], { env: { PAPERCLIP_API_URL: url, PAPERCLIP_API_KEY: 'run-token-SECRET', PAPERCLIP_RUN_ID: 'run-7', PAPERCLIP_COMPANY_ID: 'co', PAPERCLIP_AGENT_ID: 'ag' } }, (err, stdout, stderr) => ok({ err, stdout, stderr })));
    assert.equal(out.err, null, out.stderr);
    assert.ok(!(out.stdout + out.stderr).includes('SECRET'));
    assert.equal(seen[0].url, '/api/companies/co/issues?assigneeAgentId=ag&limit=100');
    const writes = seen.slice(1).map((x) => `${x.method} ${x.url}`);
    assert.deepEqual(writes, ['POST /api/issues/i1/comments', 'PATCH /api/issues/i1', 'POST /api/issues/i2/comments', 'PATCH /api/issues/i2']);
    assert.ok(seen.every((x) => x.auth === 'Bearer run-token-SECRET' && x.run === 'run-7'));
    assert.deepEqual(seen[2].body, { status: 'backlog' });
    assert.match(seen[1].body.body, /Card A/);
  } finally { srv.close(); }
  const bad = await new Promise((ok) => execFile(process.execPath, ['-e', WORKER_STUB_SOURCE], { env: { PAPERCLIP_API_URL: 'http://127.0.0.1:1', PAPERCLIP_API_KEY: 'tok-SECRET' } }, (err, so, se) => ok({ err, se })));
  assert.ok(bad.err && !bad.se.includes('SECRET'), 'unreachable server: non-zero exit, no token printed');
});

test('step 6: closing the stub-parked assigned Card A wakes it (issue_status_changed) plus C = 2 runs, FAIL; closing unassigned X = 1 run, PASS', async () => {
  const done = EXPECTED.find((s) => s.name.includes('blocker X'));
  const old = board(); const post = (p, b) => old.f(`http://x${p}`, { method: 'POST', body: JSON.stringify(b) }).then((r) => r.json());
  const patch = (p, b) => old.f(`http://x${p}`, { method: 'PATCH', body: JSON.stringify(b) });
  await post('/api/companies', {}); await post('/api/companies/co9/agents', { adapterConfig: { command: 'node' } });
  const A = await post('/api/companies/co9/issues', { status: 'todo', title: 'Card A', assigneeAgentId: 'ag9' });
  await post('/api/companies/co9/issues', { status: 'todo', title: 'Card C', assigneeAgentId: 'ag9', blockedByIssueIds: [A.id] });
  const before = old.runs.length;
  await patch(`/api/issues/${A.id}`, { status: 'done' });
  const reasons = old.runs.slice(before).map((r) => r.contextSnapshot.wakeReason);
  assert.deepEqual(reasons.sort(), ['issue_blockers_resolved', 'issue_status_changed']);
  assert.equal(judgeStep(done, reasons).ok, false);
  const { f, runs } = board(); const log = collect();
  assert.equal(await run(o(['--live', '--wait', '0']), { fetcher: f, log, sleep: async () => {} }), true, log.lines.join('\n'));
  assert.deepEqual(runs.slice(-1).map((r) => r.contextSnapshot.wakeReason), ['issue_blockers_resolved']);
  assert.equal(runs.length, 3);
  assert.ok(f.calls.some((c) => c.method === 'PATCH' && c.body?.status === 'done' && c.path !== '/api/issues/i1'), 'closes X, not A');
  assert.ok(!f.calls.some((c) => c.method === 'PATCH' && c.path === '/api/issues/i1' && c.body?.status === 'done'));
});
