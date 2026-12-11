// GH-7 acceptance test against the Staple TEST copy only (127.0.0.1:3200). Run: node accept.mjs [normal|self]
// Needs STAPLE_TEST_LOGIN: the path of the test copy's login file.
//   normal = today's workaround (wakeOnDemand on); self = the new selfWakeOnly setting.
import { readFileSync } from 'node:fs';
const B = 'http://127.0.0.1:3200', mode = process.argv[2] || 'self', WATCH = Number(process.argv[3] || 150);
const password = readFileSync(process.env.STAPLE_TEST_LOGIN, 'utf8').match(/^password:\s*(.+)$/m)[1].trim();
let cookie = '';
async function call(method, path, body, headers = {}) {
  const r = await fetch(B + path, { method, headers: { 'content-type': 'application/json', origin: B, ...headers }, body: body && JSON.stringify(body) });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t.slice(0, 200); }
  return { s: r.status, j, r };
}
const board = (m, p, b) => call(m, p, b, { cookie });
const must = (x, what) => { if (x.s >= 300) throw Error(`${what}: ${x.s} ${JSON.stringify(x.j).slice(0, 300)}`); return x.j; };
const sleep = (s) => new Promise((ok) => setTimeout(ok, s * 1000));
const login = await call('POST', '/api/auth/sign-in/email', { email: 'warwick@staple.test', password }); must(login, 'login');
cookie = login.r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
const co = must(await board('POST', '/api/companies', { name: `GH-7 ${mode} ${new Date().toISOString().slice(11, 19)}` }), 'company');
const hb = { enabled: false, wakeOnDemand: mode === 'normal', maxConcurrentRuns: 1, ...(mode === 'self' ? { selfWakeOnly: true } : {}) };
const ag = must(await board('POST', `/api/companies/${co.id}/agents`, { name: 'Outside', role: 'engineer', adapterType: 'process', adapterConfig: { command: '/bin/true', args: [] }, runtimeConfig: { heartbeat: hb } }), 'agent');
const key = must(await board('POST', `/api/agents/${ag.id}/keys`, { name: 'test' }), 'key').token;
const other = must(await board('POST', `/api/companies/${co.id}/agents`, { name: 'Other', role: 'engineer', adapterType: 'process', adapterConfig: { command: '/bin/true', args: [] } }), 'other agent');
const otherKey = must(await board('POST', `/api/agents/${other.id}/keys`, { name: 'other test' }), 'other key').token;
const me = (m, p, b, run) => call(m, p, b, { authorization: `Bearer ${key}`, ...(run ? { 'x-paperclip-run-id': run } : {}) });
const card = async (o) => must(await board('POST', `/api/companies/${co.id}/issues`, { status: 'todo', ...o }), 'card');
const runs = async () => { const x = must(await board('GET', `/api/companies/${co.id}/heartbeat-runs?agentId=${ag.id}&limit=100`), 'runs'); return (Array.isArray(x) ? x : x.data).map((r) => r.contextSnapshot?.wakeReason || r.wakeReason || r.invocationSource); };
const get = async (id) => must(await board('GET', `/api/issues/${id}`), 'read');
const out = [], check = (name, ok, note = '') => { out.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${note ? '  ' + note : ''}`); };

const a = await card({ title: 'Assigned card', assigneeAgentId: ag.id });
const w = await card({ title: 'In progress card', assigneeAgentId: ag.id });
await board('PATCH', `/api/issues/${w.id}`, { status: 'in_progress' });
await board('POST', `/api/issues/${a.id}/comments`, { body: 'A person comments' });
await sleep(20);
const before = await runs(); check('assigning and commenting start nothing', before.length === 0, JSON.stringify(before));
const foreignWake = await call('POST', `/api/agents/${ag.id}/wakeup`, { source: 'on_demand', triggerDetail: 'manual' }, { authorization: `Bearer ${otherKey}` });
check('another agent cannot wake it', foreignWake.s === 403, String(foreignWake.s));
const noRun = await me('POST', `/api/issues/${a.id}/comments`, { body: 'no run' }); check('a write with no run is still refused', noRun.s === 403, String(noRun.s));
const wake = await me('POST', `/api/agents/${ag.id}/wakeup`, { source: 'on_demand', triggerDetail: 'manual', reason: 'update card', payload: { issueId: a.id } });
check('the agent can start its own run', wake.s < 300 && !!wake.j?.id, `${wake.s} ${wake.j?.status || wake.j?.error || ''}`);
const run = wake.j?.id;
if (run) {
  const c = await me('POST', `/api/issues/${a.id}/comments`, { body: 'Updated by me' }, run);
  check('it comments as itself', c.s < 300 && c.j?.authorAgentId === ag.id && !c.j?.authorUserId, String(c.s));
  const p = await me('PATCH', `/api/issues/${a.id}`, { status: 'done' }, run); check('it finishes the card', p.s < 300 && p.j?.status === 'done', String(p.s));
}
await sleep(WATCH);
const after = await runs(); check('only its own run happened', after.length === 1, JSON.stringify(after));
check('its in-progress card was left alone', (await get(w.id)).status === 'in_progress', (await get(w.id)).status);
check('its finished card was left alone', (await get(a.id)).status === 'done', (await get(a.id)).status);
const rest = []; if (run) for (let i = 0; i < 21; i++) rest.push((await me('POST', `/api/issues/${w.id}/comments`, { body: `n${i}` }, run)).s);
check('the limit of 20 writes a run still holds', rest.at(-1) >= 400 && rest.filter((s) => s < 300).length <= 20, `${rest.filter((s) => s < 300).length} allowed, last ${rest.at(-1)}`);
await board('POST', `/api/companies/${co.id}/archive`, {});
console.log(`\n${mode}: ${out.filter(Boolean).length}/${out.length} passed`); process.exit(out.every(Boolean) ? 0 : 1);
