#!/usr/bin/env node
// GH-9 release evidence: counts the heartbeat runs an ordinary assigned agent (wakeOnDemand on, timer off, like
// a chat seat) gets from each board action, and asserts the expected number per step.
//   create card assigned to it = 1     person comments on it = 1      title-only edit = 0
//   edit of an unassigned card = 0     blocked card created+assigned = 0 (blocked by an unassigned X)     marking its unassigned blocker X done <= 1
//   total <= 3, and no wake reason repeats within a step.
//
// The Worker is a stub that behaves like a healthy assignee (lib.mjs WORKER_STUB_SOURCE: comments on each assigned
// card from its own run, then moves it to backlog). A silent /bin/true agent would itself trigger
// missing_issue_comment and issue_disposition_repair_retry wakes on current main and fail every count. Those
// repair wakes are NOT excluded from the counts: any extra wake of any reason still fails a step.
//
// Step 6 closes X, an UNASSIGNED blocker, not the stub-parked Card A: on origin/main a board PATCH backlog -> done on an
// assigned card also queues issue_status_changed for the assignee (routes/issues.ts statusChangedFromBacklog, no
// closed-status check), which is a separate product question and would add a second wake that has nothing to do
// with #9. X has no assignee, so only issue_blockers_resolved for Card C can fire (assignee guard at routes/issues.ts
// "issue.assigneeAgentId &&" after statusChangedFromBacklog; becameDone -> listWakeableBlockedDependents).
// Env: STAPLE_URL (default http://localhost:3200), STAPLE_BOARD_KEY. A throwaway company and agent are created
// and archived (--live only). Dry-run (default) reads GET /api/companies and prints the plan.
// Usage: node gh9-repro.mjs [--wait 45] [--live]
import { parseArgs } from 'node:util';
import { archiveCompany, createClient, createReporter, createSandbox, isMain, listRuns, loadEnv, mask, missing, must, preflight, runMain, sleep as realSleep, v, wakeReason } from './lib.mjs';

// Expected runs per step. { exact: n } or { max: n }.
export const EXPECTED = [
  { name: 'create one card assigned to the agent', exact: 1 },
  { name: 'a person comments on it', exact: 1 },
  { name: 'a person edits its title only', exact: 0 },
  { name: 'a person edits an unassigned card', exact: 0 },
  { name: 'a card blocked by X is created and assigned', exact: 0 },
  { name: 'the blocker X of a blocked card is marked done', max: 1 },
];
export const TOTAL_MAX = 3;

export function judgeStep(expected, reasons) {
  const n = reasons.length;
  const problems = [];
  if ('exact' in expected && n !== expected.exact) problems.push(`expected exactly ${expected.exact} run(s), got ${n}`);
  if ('max' in expected && n > expected.max) problems.push(`expected at most ${expected.max} run(s), got ${n}`);
  const repeated = [...new Set(reasons.filter((x, i) => reasons.indexOf(x) !== i))];
  if (repeated.length) problems.push(`wake reason repeated: ${repeated.join(', ')}`);
  return v(!problems.length, problems.length ? `${problems.join('; ')} ${JSON.stringify(reasons)}` : `${n} run(s) ${JSON.stringify(reasons)}`);
}
export const judgeTotal = (total, max = TOTAL_MAX) => v(total <= max, total <= max ? `${total} run(s) in total (max ${max})` : `${total} run(s) in total, max ${max}`);

export async function run(opts, { fetcher = fetch, log = console.log, sleep = realSleep } = {}) {
  const cfg = loadEnv(opts.env);
  const secrets = [cfg.boardKey];
  const r = createReporter({ log, secrets });
  const gone = missing(cfg, ['boardKey']);
  if (gone.length) { r.fail('config', `missing env ${gone.join(', ')}`); return false; }
  const board = createClient({ url: cfg.url, key: cfg.boardKey, fetcher, secrets });
  try { r.pass('preflight read', `${await preflight(board)} companies visible`); } catch (e) { r.fail('preflight read', mask(e.message, secrets)); return false; }
  if (!opts.live) {
    r.plan('--live: create a throwaway company and agent "Worker" (wakeOnDemand on, timer off; stub comments on and parks each assigned card, so no repair wakes)');
    for (const s of EXPECTED) r.plan(`--live step "${s.name}": expect ${'exact' in s ? `exactly ${s.exact}` : `at most ${s.max}`} run(s) after ${opts.wait}s`);
    r.plan(`--live: total at most ${TOTAL_MAX}; no repeated wake reason in a step; archive company`);
    return r.allOk();
  }

  let sandbox = null;
  try {
    sandbox = await createSandbox(board, `GH-9 repro ${new Date().toISOString().slice(11, 19)}`, [{ name: 'Worker', worker: true, heartbeat: { enabled: false, wakeOnDemand: true, maxConcurrentRuns: 1 } }]);
    const ag = sandbox.agents[0], co = sandbox.company.id;
    const card = async (o) => must(await board.post(`/api/companies/${co}/issues`, { status: 'todo', ...o }), 'create card');
    const seen = new Set();
    let a, b, c, x;
    const actions = [
      async () => { a = await card({ title: 'Card A', assigneeAgentId: ag.id }); },
      async () => must(await board.post(`/api/issues/${a.id}/comments`, { body: 'A person comments' }), 'comment'),
      async () => must(await board.patch(`/api/issues/${a.id}`, { title: 'Card A, renamed' }), 'rename'),
      async () => { b = await card({ title: 'Card B' }); must(await board.patch(`/api/issues/${b.id}`, { description: 'edited' }), 'edit unassigned'); },
      async () => { x = await card({ title: 'Blocker X' }); c = await card({ title: 'Card C', assigneeAgentId: ag.id, blockedByIssueIds: [x.id] }); },
      async () => must(await board.patch(`/api/issues/${x.id}`, { status: 'done' }), 'mark blocker done'),
    ];
    for (let i = 0; i < EXPECTED.length; i++) {
      await actions[i]();
      await sleep(opts.wait);
      const rows = await listRuns(board, co, ag.id);
      const fresh = rows.filter((x) => !seen.has(x.id));
      fresh.forEach((x) => seen.add(x.id));
      r.check(EXPECTED[i].name, judgeStep(EXPECTED[i], fresh.map(wakeReason)));
    }
    r.check('total runs', judgeTotal(seen.size));
    const st = async (x) => must(await board.get(`/api/issues/${x.id}`), 'read card').status;
    r.info(`  card statuses after: A=${await st(a)} B=${await st(b)} C=${await st(c)}`);
  } catch (e) { r.fail('run', mask(e.message, secrets)); }
  finally { if (sandbox) { const res = await archiveCompany(board, sandbox.company.id); r.info(`  archived throwaway company ${sandbox.company.id}: HTTP ${res.status}`); } }
  return r.allOk();
}

export function parseOptions(argv, env = process.env) {
  const { values } = parseArgs({ args: argv, strict: true, options: { live: { type: 'boolean', default: false }, wait: { type: 'string', default: '45' } } });
  return { live: values.live, wait: Number(values.wait), env };
}

if (isMain(import.meta.url)) {
  const env = loadEnv();
  await runMain(async () => run(parseOptions(process.argv.slice(2))), [env.boardKey]);
}
