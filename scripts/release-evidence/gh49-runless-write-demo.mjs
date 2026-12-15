#!/usr/bin/env node
// GH-49 / STA-72 release evidence: an agent key with NO heartbeat run writing to a card.
// NEEDS PR 92 (branch gh-49-chat-writes) MERGED AND DEPLOYED to the test copy. On a build without it,
// step (b) fails, which is the correct result.
//
// Proves: (a) without the tasks:write_without_run grant a runless comment is HTTP 403 with
// details.code cross_issue_influence_run_context_required; (b) after the board grants it, the comment succeeds
// and the activity row has actorType agent and runId null; (c) the write that goes past 60 in 10 minutes is refused
// with HTTP 429 cross_issue_influence_cap_exceeded (scope burst); (d) the company's heartbeat run count is the
// same before and after.
//
// Env: STAPLE_URL (default http://localhost:3200), STAPLE_COMPANY_ID, STAPLE_AGENT_ID, STAPLE_AGENT_KEY (the
//      agent's own key), STAPLE_BOARD_KEY (board key used only to grant, create the demo card and read audit).
// Dry-run (default) reads only. --live: revokes then grants the permission, creates one card, posts up to 61
// comments, then revokes the grant again. NOTE: it uses up the agent's 10-minute runless burst budget; use a
// throwaway agent. Wake requests have no list endpoint, so (d) counts heartbeat runs only.
// Usage: node gh49-runless-write-demo.mjs [--live] [--cap 60]
import { parseArgs } from 'node:util';
import { createClient, createReporter, isMain, judgeRunCountUnchanged, listRuns, loadEnv, mask, missing, must, runMain, v } from './lib.mjs';

export const PERMISSION = 'tasks:write_without_run';
export const REQUIRED_CODE = 'cross_issue_influence_run_context_required';
export const CAP_CODE = 'cross_issue_influence_cap_exceeded';
export const OBSERVED = 'issue.cross_issue_influence_observed';
const BURST_WINDOW_MS = 10 * 60 * 1000;

// (a) PR 92 app/server/src/__tests__/agent-write-without-run-routes.test.ts: 403 + body.details.code.
export function judgeDenied(res) {
  if (res.status === 0) return v(false, `no response: ${res.error}`);
  if (res.status !== 403) return v(false, `expected HTTP 403, got ${res.status}`);
  const code = res.body?.details?.code;
  return v(code === REQUIRED_CODE, code === REQUIRED_CODE ? `403 ${code}` : `403 but details.code was ${JSON.stringify(code)}, expected ${REQUIRED_CODE}`);
}

// (b) the comment POST returns 201 with authorAgentId set and createdByRunId null.
export function judgeComment(res, agentId) {
  if (res.status !== 201) return v(false, `expected HTTP 201, got ${res.status || res.error}`);
  if (res.body?.authorAgentId !== agentId) return v(false, `authorAgentId was ${res.body?.authorAgentId}, expected the agent`);
  if (res.body?.createdByRunId != null) return v(false, `createdByRunId was ${res.body.createdByRunId}, expected null`);
  return v(true, '201, authored by the agent, no run');
}

// (b) audit: the comment_added row for the card is actorType agent, from this agent, runId null.
export function judgeAudit(rows, { agentId, issueId }) {
  const row = (rows ?? []).find((r) => r.action === 'issue.comment_added' && r.entityId === issueId);
  if (!row) return v(false, 'no issue.comment_added activity row for the card');
  const problems = [];
  if (row.actorType !== 'agent') problems.push(`actorType ${row.actorType}`);
  if (row.actorId !== agentId && row.agentId !== agentId) problems.push('actor is not the agent');
  if (row.runId !== null) problems.push(`runId ${JSON.stringify(row.runId)}, expected null`);
  return v(!problems.length, problems.length ? problems.join('; ') : 'actorType agent, runId null');
}

// Runless writes already counted in the rolling 10-minute burst window (what the cap counts).
export function priorRunlessWrites(rows, agentId, now = Date.now()) {
  return (rows ?? []).filter((r) => r.action === OBSERVED && r.runId == null && r.agentId === agentId && now - Date.parse(r.createdAt) < BURST_WINDOW_MS).length;
}

// (c) results = responses of the writes sent in order. The first (cap - prior) must be 201, the next 429 burst.
export function judgeBurstCap({ prior, cap = 60, results }) {
  const allowed = Math.max(0, cap - prior);
  if (results.length !== allowed + 1) return v(false, `expected ${allowed + 1} writes (prior ${prior}, cap ${cap}), sent ${results.length}`);
  const early = results.slice(0, allowed).findIndex((r) => r.status !== 201);
  if (early !== -1) return v(false, `write ${prior + early + 1} of the window should succeed, got ${results[early].status || results[early].error}`);
  const last = results[allowed];
  if (last.status !== 429) return v(false, `write ${cap + 1} should be refused with 429, got ${last.status || last.error}`);
  const d = last.body?.details ?? {};
  if (d.code !== CAP_CODE) return v(false, `429 details.code was ${JSON.stringify(d.code)}, expected ${CAP_CODE}`);
  if (d.scope !== 'burst') return v(false, `429 details.scope was ${JSON.stringify(d.scope)}, expected burst`);
  if (d.cap !== cap) return v(false, `429 details.cap was ${JSON.stringify(d.cap)}, expected ${cap}`);
  return v(true, `${allowed} accepted after ${prior} already counted, write ${cap + 1} refused 429 burst cap ${d.cap}`);
}

export async function run(opts, { fetcher = fetch, log = console.log, now = () => Date.now() } = {}) {
  const cfg = loadEnv(opts.env);
  const secrets = [cfg.boardKey, cfg.agentKey];
  const r = createReporter({ log, secrets });
  const gone = missing(cfg, ['companyId', 'agentId', 'agentKey', 'boardKey']);
  if (gone.length) { r.fail('config', `missing env ${gone.join(', ')}`); return false; }
  const board = createClient({ url: cfg.url, key: cfg.boardKey, fetcher, secrets });
  const agent = createClient({ url: cfg.url, key: cfg.agentKey, fetcher, secrets });
  const co = encodeURIComponent(cfg.companyId);
  const cap = opts.cap;
  // GET /api/companies/:companyId/activity?agentId=&limit= (routes/activity.ts:235, max limit 500).
  const activity = async (extra = '') => {
    const rows = must(await board.get(`/api/companies/${co}/activity?agentId=${encodeURIComponent(cfg.agentId)}&limit=500${extra}`), 'read activity');
    if (!Array.isArray(rows)) throw new Error('read activity: unexpected response shape');
    return rows;
  };
  // PATCH /api/agents/:id/permission-grants {permissionKey, enabled} (routes/agent-permission-grants.ts:14), board only.
  const grant = async (enabled) => must(await board.patch(`/api/agents/${encodeURIComponent(cfg.agentId)}/permission-grants`, { permissionKey: PERMISSION, enabled }), `grant ${enabled}`);
  // POST /api/issues/:id/comments with the agent key and NO x-paperclip-run-id header (routes/issues.ts:20075).
  const comment = (issueId, body) => agent.post(`/api/issues/${encodeURIComponent(issueId)}/comments`, { body });

  let runsBefore;
  try {
    must(await board.get(`/api/agents/${encodeURIComponent(cfg.agentId)}`), 'read agent'); // routes/agents.ts:4359
    runsBefore = (await listRuns(board, cfg.companyId)).length;
    const prior = priorRunlessWrites(await activity(), cfg.agentId, now());
    r.pass('preflight reads', `agent found, ${runsBefore} heartbeat runs, ${prior}/${cap} runless writes already in the last 10m`);
  } catch (e) { r.fail('preflight reads', e.message); return false; }

  if (!opts.live) {
    r.plan(`--live: revoke ${PERMISSION}, create a demo card, expect 403 ${REQUIRED_CODE} on a runless comment`);
    r.plan(`--live: grant ${PERMISSION}, comment, expect 201 and an activity row actorType agent runId null`);
    r.plan(`--live: keep commenting until write ${cap + 1} of the window, expect 429 ${CAP_CODE} scope burst`);
    r.plan('--live: revoke the grant, recount heartbeat runs (must equal the count above)');
    return r.allOk();
  }

  let issueId = null;
  try {
    await grant(false);
    // POST /api/companies/:companyId/issues (routes/issues.ts:13365). Unassigned, so nothing can wake.
    issueId = must(await board.post(`/api/companies/${co}/issues`, { title: `GH-49 runless write demo ${new Date(now()).toISOString().slice(11, 19)}`, status: 'todo', assigneeAgentId: null, assigneeUserId: null }), 'create demo card').id;
    r.check('(a) no grant: runless comment refused 403', judgeDenied(await comment(issueId, 'runless write without grant')));
  } catch (e) { r.fail('(a) no grant: runless comment refused 403', mask(e.message, secrets)); return false; }

  try {
    await grant(true);
    r.check('(b) granted: runless comment succeeds', judgeComment(await comment(issueId, 'runless write with grant'), cfg.agentId));
    r.check('(b) audit row is actorType agent, runId null', judgeAudit(await activity(), { agentId: cfg.agentId, issueId }));
  } catch (e) { r.fail('(b) granted: runless comment succeeds', mask(e.message, secrets)); }

  try {
    const prior = priorRunlessWrites(await activity(), cfg.agentId, now());
    const results = [];
    for (let i = 0; i <= Math.max(0, cap - prior); i++) results.push(await comment(issueId, `cap probe ${i + 1}`));
    r.check(`(c) write ${cap + 1} in 10m refused`, judgeBurstCap({ prior, cap, results }));
  } catch (e) { r.fail(`(c) write ${cap + 1} in 10m refused`, mask(e.message, secrets)); }

  try { await grant(false); r.pass('cleanup: grant revoked'); } catch (e) { r.fail('cleanup: grant revoked', mask(e.message, secrets)); }
  try { r.check('(d) no new heartbeat runs', judgeRunCountUnchanged(runsBefore, (await listRuns(board, cfg.companyId)).length)); }
  catch (e) { r.fail('(d) no new heartbeat runs', e.message); }
  return r.allOk();
}

export function parseOptions(argv, env = process.env) {
  const { values } = parseArgs({ args: argv, strict: true, options: { live: { type: 'boolean', default: false }, cap: { type: 'string', default: '60' } } });
  return { live: values.live, cap: Number(values.cap), env };
}

if (isMain(import.meta.url)) {
  const env = loadEnv();
  await runMain(async () => run(parseOptions(process.argv.slice(2))), [env.boardKey, env.agentKey]);
}
