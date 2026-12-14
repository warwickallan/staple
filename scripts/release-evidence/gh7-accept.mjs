#!/usr/bin/env node
// GH-7 release evidence: an agent with selfWakeOnly is never woken by assignment or comments, cannot be woken by another agent, can wake itself, writes only
// inside its own run, finishes its card with a comment that carries the PR link as evidence, and is held to
// the 20-writes-per-run limit. The /bin/true stub is fine here: with selfWakeOnly the server queues no
// missing_issue_comment retry (run-lifecycle.ts:2560) and skips any non-self wake, including a disposition repair
// (queue.ts:2931). --mode normal (wakeOnDemand on, no selfWakeOnly) is an EXPECTED-FAIL baseline contrast: assignment
// and comments do wake the agent there, so "assigning and commenting start nothing" must FAIL.
//
// Env: STAPLE_URL (default http://localhost:3200), STAPLE_BOARD_KEY. No company or agent id is needed: the
// script builds a throwaway company with two agents and archives it at the end. Keys are never printed.
// Dry-run (default) only reads GET /api/companies and prints the plan. --live creates the company and runs it.
// Usage: node gh7-accept.mjs --pr-url https://github.com/OWNER/REPO/pull/N [--mode self|normal] [--watch 150] [--live]
import { parseArgs } from 'node:util';
import { archiveCompany, createClient, createReporter, createSandbox, isMain, listRuns, loadEnv, mask, missing, must, preflight, runMain, sleep as realSleep, v, wakeReason } from './lib.mjs';

const asArray = (x) => (Array.isArray(x) ? x : Array.isArray(x?.data) ? x.data : []);

export const judgeNoRuns = (reasons) => v(reasons.length === 0, reasons.length === 0 ? 'no runs after assigning and commenting' : `runs started: ${JSON.stringify(reasons)}`);
export const judgeStatus = (got, want, note = '') => v(got === want, got === want ? `HTTP ${got}${note}` : `expected HTTP ${want}, got ${got}`);
export const judgeOwnWake = (res) => v(res.status < 300 && Boolean(res.body?.id), `${res.status || res.error} ${res.body?.status || res.body?.error || ''}`.trim());
export const judgeCommentAsSelf = (res, agentId) => v(res.status < 300 && res.body?.authorAgentId === agentId && !res.body?.authorUserId, `HTTP ${res.status}, authorAgentId ${res.body?.authorAgentId ?? 'none'}`);
export const judgeFinish = (res) => v(res.status < 300 && res.body?.status === 'done', `HTTP ${res.status}, status ${res.body?.status ?? 'none'}`);
export const judgeOnlyOwnRun = (reasons) => v(reasons.length === 1, `${reasons.length} run(s): ${JSON.stringify(reasons)}`);
export const judgeCardStatus = (got, want) => v(got === want, got === want ? `status ${got}` : `expected ${want}, got ${got}`);
// The evidence comment: some comment on the card contains the PR link, written by the agent.
export function judgeEvidenceComment(comments, { agentId, prUrl }) {
  const list = asArray(comments);
  const hit = list.find((c) => typeof c.body === 'string' && c.body.includes(prUrl));
  if (!hit) return v(false, `no comment on the card contains ${prUrl} (${list.length} comments read)`);
  if (hit.authorAgentId !== agentId) return v(false, 'the comment carrying the PR link was not written by the agent');
  return v(true, 'closing comment read back from the card contains the PR link');
}
export function judgeWriteLimit(statuses, limit = 20) {
  const ok = statuses.filter((s) => s < 300).length;
  const last = statuses.at(-1);
  const pass = statuses.length > 0 && last >= 400 && ok <= limit;
  return v(pass, pass ? `${ok} allowed, last ${last}` : `${ok} allowed, last ${last ?? 'none'} (want last >= 400 and at most ${limit} allowed)`);
}

export async function run(opts, { fetcher = fetch, log = console.log, sleep = realSleep } = {}) {
  const cfg = loadEnv(opts.env);
  const secrets = [cfg.boardKey, cfg.agentKey];
  const r = createReporter({ log, secrets });
  const gone = missing(cfg, ['boardKey']);
  if (gone.length) { r.fail('config', `missing env ${gone.join(', ')}`); return false; }
  if (opts.live && !opts.prUrl) { r.fail('config', '--pr-url is required with --live (the closing comment carries it as evidence)'); return false; }
  const board = createClient({ url: cfg.url, key: cfg.boardKey, fetcher, secrets });
  try { r.pass('preflight read', `${await preflight(board)} companies visible`); } catch (e) { r.fail('preflight read', mask(e.message, secrets)); return false; }
  if (!opts.live) {
    r.plan(`--live: create a throwaway company, agent "Outside" (heartbeat selfWakeOnly=${opts.mode === 'self'}, wakeOnDemand=${opts.mode === 'normal'}) and agent "Other", with keys`);
    r.plan('--live: assign two cards, comment as a person, wait, expect 0 runs; other agent wakeup -> 403; runless write -> 403');
    r.plan(`--live: agent wakes itself, comments "Closed with evidence: ${opts.prUrl || '<--pr-url>'}", marks done, evidence comment read back; 21 writes -> limit; archive company`);
    return r.allOk();
  }

  let sandbox = null;
  try {
    const mode = opts.mode;
    const hb = { enabled: false, wakeOnDemand: mode === 'normal', maxConcurrentRuns: 1, ...(mode === 'self' ? { selfWakeOnly: true } : {}) };
    sandbox = await createSandbox(board, `GH-7 ${mode} ${new Date().toISOString().slice(11, 19)}`, [{ name: 'Outside', heartbeat: hb, withKey: true }, { name: 'Other', withKey: true }]);
    const [ag, other] = sandbox.agents, co = sandbox.company.id;
    const me = createClient({ url: cfg.url, key: ag.token, fetcher, secrets: [...secrets, ag.token, other.token] });
    const them = createClient({ url: cfg.url, key: other.token, fetcher, secrets: [...secrets, ag.token, other.token] });
    secrets.push(ag.token, other.token);
    const withRun = (run) => (run ? { 'x-paperclip-run-id': run } : {});
    const card = async (o) => must(await board.post(`/api/companies/${co}/issues`, { status: 'todo', ...o }), 'create card');
    const reasons = async () => (await listRuns(board, co, ag.id)).map(wakeReason);
    const read = async (id) => must(await board.get(`/api/issues/${id}`), 'read card');

    const a = await card({ title: 'Assigned card', assigneeAgentId: ag.id });
    const w = await card({ title: 'In progress card', assigneeAgentId: ag.id });
    must(await board.patch(`/api/issues/${w.id}`, { status: 'in_progress' }), 'start card');
    must(await board.post(`/api/issues/${a.id}/comments`, { body: 'A person comments' }), 'person comment');
    await sleep(20);
    r.check('assigning and commenting start nothing', judgeNoRuns(await reasons()));
    r.check('another agent cannot wake it', judgeStatus((await them.post(`/api/agents/${ag.id}/wakeup`, { source: 'on_demand', triggerDetail: 'manual' })).status, 403));
    r.check('a write with no run is still refused', judgeStatus((await me.post(`/api/issues/${a.id}/comments`, { body: 'no run' })).status, 403));
    const wake = await me.post(`/api/agents/${ag.id}/wakeup`, { source: 'on_demand', triggerDetail: 'manual', reason: 'update card', payload: { issueId: a.id } });
    r.check('the agent can start its own run', judgeOwnWake(wake));
    const run = wake.body?.id;
    if (run) {
      const evidence = `Closed with evidence: ${opts.prUrl}`;
      r.check('it comments as itself, with the PR link', judgeCommentAsSelf(await me.post(`/api/issues/${a.id}/comments`, { body: evidence }, withRun(run)), ag.id));
      r.check('it finishes the card', judgeFinish(await me.patch(`/api/issues/${a.id}`, { status: 'done' }, withRun(run))));
      // GET /api/issues/:id/comments (routes/issues.ts:18122) read back as the board.
      r.check('the closing comment with the PR link reads back from the card', judgeEvidenceComment((await board.get(`/api/issues/${a.id}/comments?order=asc&limit=100`)).body, { agentId: ag.id, prUrl: opts.prUrl }));
    }
    await sleep(opts.watch);
    r.check('only its own run happened', judgeOnlyOwnRun(await reasons()));
    r.check('its in-progress card was left alone', judgeCardStatus((await read(w.id)).status, 'in_progress'));
    r.check('its finished card was left alone', judgeCardStatus((await read(a.id)).status, 'done'));
    const rest = [];
    if (run) for (let i = 0; i < 21; i++) rest.push((await me.post(`/api/issues/${w.id}/comments`, { body: `n${i}` }, withRun(run))).status);
    r.check('the limit of 20 writes a run still holds', judgeWriteLimit(rest));
  } catch (e) { r.fail('run', mask(e.message, secrets)); }
  finally { if (sandbox) { const res = await archiveCompany(board, sandbox.company.id); r.info(`  archived throwaway company ${sandbox.company.id}: HTTP ${res.status}`); } }
  log(`${opts.mode}: ${r.results.filter((x) => x.ok).length}/${r.results.length} passed`);
  return r.allOk();
}

export function parseOptions(argv, env = process.env) {
  const { values } = parseArgs({ args: argv, strict: true, options: { live: { type: 'boolean', default: false }, mode: { type: 'string', default: 'self' }, watch: { type: 'string', default: '150' }, 'pr-url': { type: 'string' } } });
  if (!['self', 'normal'].includes(values.mode)) throw new Error('--mode must be self or normal');
  return { live: values.live, mode: values.mode, watch: Number(values.watch), prUrl: values['pr-url'] ?? '', env };
}

if (isMain(import.meta.url)) {
  const env = loadEnv();
  await runMain(async () => run(parseOptions(process.argv.slice(2))), [env.boardKey]);
}
