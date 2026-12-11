// GH-9 reproduction against the Staple TEST copy only (127.0.0.1:3200). Run: node repro.mjs [seconds per step]
// Needs STAPLE_TEST_LOGIN: the path of the test copy's login file.
//   normal = today's workaround (wakeOnDemand on); self = the new selfWakeOnly setting.
import { readFileSync } from 'node:fs';
const B = 'http://127.0.0.1:3200', WAIT = Number(process.argv[2] || 45);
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
const co = must(await board('POST', '/api/companies', { name: `GH-9 repro ${new Date().toISOString().slice(11, 19)}` }), 'company');
// An ordinary agent whose runs do nothing, like a chat seat: wake on demand on, timer off.
const ag = must(await board('POST', `/api/companies/${co.id}/agents`, { name: 'Worker', role: 'engineer', adapterType: 'process', adapterConfig: { command: '/bin/true', args: [] }, runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: true, maxConcurrentRuns: 1 } } }), 'agent');
const card = async (o) => must(await board('POST', `/api/companies/${co.id}/issues`, { status: 'todo', ...o }), 'card');
const allRuns = async () => { const x = must(await board('GET', `/api/companies/${co.id}/heartbeat-runs?agentId=${ag.id}&limit=200`), 'runs'); return Array.isArray(x) ? x : x.data; };
const status = async (id) => must(await board('GET', `/api/issues/${id}`), 'read').status;
let seen = 0;
async function step(name, fn) {
  await fn(); await sleep(WAIT);
  const rs = await allRuns(), fresh = rs.slice(0, rs.length - seen); seen = rs.length;
  const why = fresh.map((r) => r.contextSnapshot?.wakeReason || r.wakeReason || r.invocationSource);
  console.log(`${String(fresh.length).padStart(2)} runs  ${name}  ${JSON.stringify(why)}`);
}
let a, b, c;
await step('create one card assigned to the agent', async () => { a = await card({ title: 'Card A', assigneeAgentId: ag.id }); });
await step('a person comments on it', () => board('POST', `/api/issues/${a.id}/comments`, { body: 'A person comments' }));
await step('a person edits its title only', () => board('PATCH', `/api/issues/${a.id}`, { title: 'Card A, renamed' }));
await step('a person edits an unassigned card', async () => { b = await card({ title: 'Card B' }); await board('PATCH', `/api/issues/${b.id}`, { description: 'edited' }); });
await step('a card blocked by A is created and assigned', async () => { c = await card({ title: 'Card C', assigneeAgentId: ag.id, blockedByIssueIds: [a.id] }); });
await step('A is marked done', () => board('PATCH', `/api/issues/${a.id}`, { status: 'done' }));
console.log(`\nCard statuses after ${WAIT}s steps: A=${await status(a.id)} B=${await status(b.id)} C=${await status(c.id)}`);
console.log(`Total runs: ${(await allRuns()).length}. Company ${co.id} is throwaway (test copy only).`);
