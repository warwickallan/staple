// Shared helpers for the release-evidence demo scripts. Node built-ins only.
// Keys are read from the environment and are never printed: every outgoing line passes through mask().
import { pathToFileURL } from 'node:url';

export const DEFAULT_URL = 'http://localhost:3200';

export function loadEnv(env = process.env) {
  return {
    url: (env.STAPLE_URL || DEFAULT_URL).replace(/\/+$/, ''),
    companyId: env.STAPLE_COMPANY_ID || '',
    boardKey: env.STAPLE_BOARD_KEY || '',
    agentKey: env.STAPLE_AGENT_KEY || '',
    agentId: env.STAPLE_AGENT_ID || '',
    githubToken: env.GITHUB_TOKEN || '',
  };
}

export function mask(text, secrets = []) {
  let out = String(text ?? '');
  for (const s of secrets) if (s && s.length >= 4) out = out.split(s).join('***');
  return out;
}

// Names of required env values that are missing; the caller turns this into a FAIL step.
export function missing(cfg, names) {
  const label = { companyId: 'STAPLE_COMPANY_ID', boardKey: 'STAPLE_BOARD_KEY', agentKey: 'STAPLE_AGENT_KEY', agentId: 'STAPLE_AGENT_ID' };
  return names.filter((n) => !cfg[n]).map((n) => label[n] ?? n);
}

export function createReporter({ log = console.log, secrets = [] } = {}) {
  const results = [];
  const say = (line) => log(mask(line, secrets));
  return {
    results,
    info: (line) => say(line),
    plan: (line) => say(`PLAN ${line}`),
    // verdict is { ok, reason } as returned by the pure judge functions.
    check(step, verdict) {
      const ok = Boolean(verdict?.ok);
      results.push({ step, ok, reason: verdict?.reason ?? '' });
      say(ok ? `PASS ${step}${verdict.reason ? ` (${verdict.reason})` : ''}` : `FAIL ${step}: ${verdict?.reason || 'no reason given'}`);
      return ok;
    },
    pass: (step, reason = '') => { results.push({ step, ok: true, reason }); say(`PASS ${step}${reason ? ` (${reason})` : ''}`); return true; },
    fail: (step, reason) => { results.push({ step, ok: false, reason }); say(`FAIL ${step}: ${reason}`); return false; },
    allOk: () => results.length > 0 && results.every((r) => r.ok),
  };
}

export const v = (ok, reason = '') => ({ ok: Boolean(ok), reason });

// A small JSON client. A network error comes back as status 0 with `error` set, never as a throw.
export function createClient({ url, key = '', fetcher = fetch, secrets = [] }) {
  async function call(method, path, body, headers = {}) {
    try {
      const init = {
        method,
        headers: { 'content-type': 'application/json', origin: url, ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers },
      };
      if (body !== undefined) init.body = JSON.stringify(body);
      const r = await fetcher(new URL(path, `${url}/`).toString(), init);
      const text = await r.text();
      let parsed = null;
      try { parsed = JSON.parse(text); } catch { parsed = null; }
      return { status: r.status, body: parsed, text: text.slice(0, 400), headers: r.headers };
    } catch (e) {
      const why = e?.cause?.code || e?.cause?.message || e?.message || String(e);
      return { status: 0, body: null, text: '', error: mask(`${e?.message ?? e}${e?.cause?.code ? ` (${why})` : ''}`, secrets), headers: null };
    }
  }
  return { call, get: (p, h) => call('GET', p, undefined, h), post: (p, b, h) => call('POST', p, b ?? {}, h), patch: (p, b, h) => call('PATCH', p, b ?? {}, h) };
}

// Throws unless the response is 2xx. Used for steps that cannot continue without the answer.
export function must(res, what) {
  if (res.status === 0) throw new Error(`${what}: ${res.error}`);
  if (res.status >= 300) throw new Error(`${what}: HTTP ${res.status} ${res.text.slice(0, 200)}`);
  return res.body;
}

const asArray = (x) => (Array.isArray(x) ? x : Array.isArray(x?.data) ? x.data : null);

// GET /api/companies/:companyId/heartbeat-runs (app/server/src/routes/agents.ts:7327), limit max 1000
// (HEARTBEAT_RUN_LIST_MAX_LIMIT in app/packages/shared/src/constants.ts:1715). Returns the run rows.
export async function listRuns(client, companyId, agentId) {
  const q = `limit=1000${agentId ? `&agentId=${encodeURIComponent(agentId)}` : ''}`;
  const rows = asArray(must(await client.get(`/api/companies/${encodeURIComponent(companyId)}/heartbeat-runs?${q}`), 'list heartbeat runs'));
  if (!rows) throw new Error('list heartbeat runs: unexpected response shape');
  if (rows.length >= 1000) throw new Error('list heartbeat runs: result hit the 1000 limit, count is not reliable');
  return rows;
}

export const wakeReason = (run) => run?.contextSnapshot?.wakeReason || run?.wakeReason || run?.invocationSource || 'unknown';

// Pure: heartbeat run count must not change (used by #44 and #49).
export function judgeRunCountUnchanged(before, after, what = 'heartbeat runs') {
  return v(before === after, before === after ? `${what}: ${before} before, ${after} after` : `${what} changed: ${before} before, ${after} after`);
}

export function isMain(metaUrl) {
  return Boolean(process.argv[1]) && metaUrl === pathToFileURL(process.argv[1]).href;
}

// Runs a script's main() and turns any throw into a FAIL line and exit code 1 (no stack traces).
export async function runMain(fn, secrets = []) {
  try {
    const ok = await fn();
    process.exitCode = ok ? 0 : 1;
  } catch (e) {
    console.log(mask(`FAIL fatal: ${e?.message ?? e}`, secrets));
    process.exitCode = 1;
  }
}

export const sleep = (s) => new Promise((ok) => setTimeout(ok, s * 1000));

// Source of the "worker" stub agent (run as: node -e <source>). A silent /bin/true agent is NOT a healthy worker on
// origin/main, so the stub does what a real assignee does on each run: for every card assigned to it that is still
// todo/in_progress it (1) posts a comment from its own run (Authorization: the run token PAPERCLIP_API_KEY,
// X-Paperclip-Run-Id: PAPERCLIP_RUN_ID) and (2) records a disposition by moving the card to "backlog".
// Why each step is needed (all file:line on origin/main, app/server/src):
//   (1) services/heartbeat/run-lifecycle.ts:2847-2870 (finalizeIssueCommentPolicy -> findRunIssueComment, :2433 matches
//       createdByRunId = this run) else :2895/:2924 queue a "missing_issue_comment" wake, for wakeReason issue_assigned
//       (services/heartbeat/queue.ts:311-323). Called from run-completion.ts:1085.
//   (2) run-completion.ts:1105 -> recovery/service.ts:4331 scheduleDispositionRepairAttempt queues
//       "issue_disposition_repair_retry" when the run succeeded and the card is still todo/in_progress
//       (recovery/legacy-continuation.ts:71 skips any other status as "recorded_disposition").
// "backlog" is a recorded disposition. in_review (needs a review path, routes/issues.ts INVALID_AGENT_IN_REVIEW_DISPOSITION)
// and blocked (needs unresolved blockers or unblockDescriptor, routes/issues.ts:~16096) are refused for a bare stub, and
// done would resolve cards. Caveat: a LATER board backlog -> done on a card parked here wakes its assignee with
// issue_status_changed (routes/issues.ts statusChangedFromBacklog), so callers must not close a parked, assigned card.
// The process adapter injects PAPERCLIP_API_URL / _AGENT_ID / _COMPANY_ID (adapter-utils server-utils.ts buildPaperclipEnv),
// PAPERCLIP_RUN_ID and the run token PAPERCLIP_API_KEY (adapters/process/execute.ts:55-60); it does not set PAPERCLIP_TASK_ID,
// so the stub finds its cards by listing the issues assigned to it. It never prints the token.
export const WORKER_STUB_SOURCE = [
  "const e=process.env,base=(e.PAPERCLIP_API_URL||'').replace(/\\/+$/,'').replace(/\\/api$/,'');",
  "const h={authorization:'Bearer '+e.PAPERCLIP_API_KEY,'content-type':'application/json','x-paperclip-run-id':e.PAPERCLIP_RUN_ID};",
  "const call=async(m,p,b)=>{const r=await fetch(base+p,{method:m,headers:h,body:b?JSON.stringify(b):undefined});if(!r.ok)throw new Error(m+' '+p.split('?')[0]+' -> HTTP '+r.status);return r.json()};",
  "(async()=>{",
  "const l=await call('GET','/api/companies/'+e.PAPERCLIP_COMPANY_ID+'/issues?assigneeAgentId='+e.PAPERCLIP_AGENT_ID+'&limit=100');",
  "for(const i of (Array.isArray(l)?l:(l.data||l.issues||[])).filter(x=>x.status==='todo'||x.status==='in_progress')){",
  "await call('POST','/api/issues/'+i.id+'/comments',{body:'Worker stub: picked up '+i.title});",
  "await call('PATCH','/api/issues/'+i.id,{status:'backlog'});}",
  "})().catch(x=>{console.error(String(x&&x.message||x));process.exit(1)});",
].join('\n');

// Throwaway company with agents, for the GH-7 / GH-9 scripts (test copy only; --live only).
// POST /api/companies (routes/companies.ts:1212), POST /api/companies/:companyId/agents (routes/agents.ts:4984),
// POST /api/agents/:id/keys (routes/agents.ts:6300, needs an unscoped board key; returns { token }).
export async function createSandbox(board, name, agents) {
  const company = must(await board.post('/api/companies', { name }), 'create company');
  const made = [];
  for (const a of agents) {
    const agent = must(await board.post(`/api/companies/${company.id}/agents`, {
      name: a.name, role: 'engineer', adapterType: 'process',
      adapterConfig: a.worker ? { command: 'node', args: ['-e', WORKER_STUB_SOURCE] } : { command: '/bin/true', args: [] },
      ...(a.heartbeat ? { runtimeConfig: { heartbeat: a.heartbeat } } : {}),
    }), `create agent ${a.name}`);
    const token = a.withKey ? must(await board.post(`/api/agents/${agent.id}/keys`, { name: 'release-evidence' }), `create key ${a.name}`).token : null;
    made.push({ ...agent, token });
  }
  return { company, agents: made };
}

// POST /api/companies/:companyId/archive (routes/companies.ts:1380)
export const archiveCompany = (board, companyId) => board.post(`/api/companies/${companyId}/archive`, {});

// A plain GET against the board that proves the URL and board key work, without writing.
// GET /api/companies (routes/companies.ts:386)
export async function preflight(board) {
  const body = must(await board.get('/api/companies'), 'read companies');
  return Array.isArray(body) ? body.length : (asArray(body)?.length ?? 0);
}
