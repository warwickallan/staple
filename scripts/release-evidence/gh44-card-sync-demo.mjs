#!/usr/bin/env node
// GH-44 / STA-74 release evidence: drives scripts/github-card-sync.mjs against a TEST copy of the board.
//
// Proves: (a) dry-run writes nothing, then --live applies; (b) a card is matched to its GitHub issue by the
// issue link only when it has no parentId and is not cancelled; (c) a missing card is created once and a second
// run creates none; (d) issue closed not_planned -> card cancelled, closed otherwise -> done; (e) the company's
// heartbeat run count is unchanged by the whole exercise.
//
// Issues come from a fixture file (default fixtures/gh44-issues.json), so GitHub is never called.
// Env: STAPLE_URL (default http://localhost:3200, must be a local http address: github-card-sync refuses others),
//      STAPLE_COMPANY_ID, STAPLE_BOARD_KEY (or STAPLE_AGENT_KEY).  Keys are never printed.
// Routes used (all under app/server/src/routes/, as of origin/main ab5233e8):
//   GET  /api/companies/:companyId/issues?limit&offset  issues.ts:8931  (X-Paperclip-Has-More header, as github-card-sync reads it)
//   POST /api/companies/:companyId/issues               issues.ts:13365 (create; seeds and github-card-sync create)
//   PATCH /api/issues/:id                               issues.ts:15109 (github-card-sync update path; not reached by the fixture)
//   GET  /api/companies/:companyId/heartbeat-runs       agents.ts:7327  (run count for (e))
// Usage: node gh44-card-sync-demo.mjs [--issues file.json] [--repo owner/name] [--label demo] [--project ID] [--live]
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { sync } from '../github-card-sync.mjs';
import { createClient, createReporter, isMain, judgeRunCountUnchanged, listRuns, loadEnv, missing, mask, must, runMain, v } from './lib.mjs';

const DEFAULT_FIXTURE = fileURLToPath(new URL('./fixtures/gh44-issues.json', import.meta.url));
const cardsPath = (companyId) => `/api/companies/${encodeURIComponent(companyId)}/issues`;

// First issue link of a description, same rule as github-card-sync.mjs links(...).slice(0, 1).
export function firstIssueLink(description, repo) {
  const escaped = repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`https://github\\.com/${escaped}/issues/(\\d+)(?!\\d)`).exec(String(description ?? ''));
  return m ? Number(m[1]) : null;
}

const liveParents = (cards, repo, n) => cards.filter((c) => !c.parentId && c.status !== 'cancelled' && firstIssueLink(c.description, repo) === n);

// (a) dry run must not write: the fetcher wrapper counts every non-GET to the board.
export function judgeDryRun(writes, cardsBefore, cardsAfter) {
  if (writes.length) return v(false, `dry-run made ${writes.length} write call(s): ${writes.map((w) => `${w.method} ${w.path}`).join(', ')}`);
  if (cardsBefore !== cardsAfter) return v(false, `card count changed ${cardsBefore} -> ${cardsAfter}`);
  return v(true, `no writes, ${cardsAfter} cards unchanged`);
}

// (b) parent matching: the sub-card-only and cancelled-only issues get their own new live parent card,
// i.e. the sub-card and the cancelled card were not matched. Exactly one live parent per issue.
export function judgeParentMatching(cards, repo, { childOnly, cancelledOnly }) {
  const problems = [];
  if (!cards.some((c) => c.parentId && firstIssueLink(c.description, repo) === childOnly)) problems.push(`seed sub-card for #${childOnly} missing, match not exercised`);
  if (!cards.some((c) => c.status === 'cancelled' && !c.parentId && firstIssueLink(c.description, repo) === cancelledOnly)) problems.push(`seed cancelled card for #${cancelledOnly} missing, match not exercised`);
  for (const n of [childOnly, cancelledOnly]) {
    const live = liveParents(cards, repo, n);
    if (live.length !== 1) problems.push(`#${n}: expected exactly 1 live parent card, found ${live.length}`);
  }
  return v(!problems.length, problems.length ? problems.join('; ') : `#${childOnly} (sub-card ignored) and #${cancelledOnly} (cancelled ignored) each got one new parent card`);
}

// (c) created once, and a second run creates none.
export function judgeIdempotent(run1, run2, cards, repo, numbers) {
  const problems = [];
  const second = run2.filter((a) => a.type === 'create');
  if (second.length) problems.push(`second run created ${second.length} card(s): ${second.map((a) => `#${a.number}`).join(', ')}`);
  if (run1.some((a) => a.type === 'duplicate') || run2.some((a) => a.type === 'duplicate')) problems.push('duplicate parent cards reported');
  for (const n of numbers) {
    const parents = liveParents(cards, repo, n);
    const all = cards.filter((c) => !c.parentId && firstIssueLink(c.description, repo) === n);
    // Seeded cancelled history is allowed (one cancelled card for the cancelled-only issue); anything above one real card is a duplicate.
    if (parents.length > 1 || all.length > 2) problems.push(`#${n}: ${all.length} parent cards`);
  }
  return v(!problems.length, problems.length ? problems.join('; ') : `run 1 created ${run1.filter((a) => a.type === 'create').length}, run 2 created 0`);
}

// (d) status mapping from state / state_reason.
export function expectedStatus(issue) {
  if (issue.state !== 'closed') return 'backlog';
  return issue.state_reason === 'not_planned' ? 'cancelled' : 'done';
}
export function judgeStatuses(cards, repo, issues, skip = []) {
  const problems = [];
  const checked = [];
  for (const issue of issues.filter((i) => !skip.includes(i.number))) {
    const want = expectedStatus(issue);
    const mine = cards.filter((c) => !c.parentId && firstIssueLink(c.description, repo) === issue.number);
    if (!mine.length) { problems.push(`#${issue.number}: no card`); continue; }
    if (!mine.some((c) => c.status === want)) problems.push(`#${issue.number}: want ${want}, have ${mine.map((c) => c.status).join('/')}`);
    else checked.push(`#${issue.number}=${want}`);
  }
  return v(!problems.length, problems.length ? problems.join('; ') : checked.join(' '));
}

export async function listCards(client, companyId) {
  const cards = [];
  for (let offset = 0; ; offset += 100) {
    const res = await client.get(`${cardsPath(companyId)}?limit=100&offset=${offset}`);
    const body = must(res, 'list cards');
    if (!Array.isArray(body)) throw new Error('list cards: unexpected response shape');
    cards.push(...body);
    if (res.headers?.get?.('X-Paperclip-Has-More') === 'false' || body.length < 100) break;
  }
  return cards;
}

function wrapFetcher(issues, realFetch, writes) {
  return async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith('https://api.github.com/')) {
      const page = Number(new URL(u).searchParams.get('page') || 1);
      return new Response(JSON.stringify(page === 1 ? issues : []), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if ((init.method ?? 'GET') !== 'GET') writes.push({ method: init.method, path: new URL(u).pathname });
    return realFetch(u, init);
  };
}

export async function run(opts, { fetcher = fetch, log = console.log, readFile = readFileSync } = {}) {
  const cfg = loadEnv(opts.env);
  const key = cfg.boardKey || cfg.agentKey;
  const secrets = [cfg.boardKey, cfg.agentKey, cfg.githubToken];
  const r = createReporter({ log, secrets });
  const gone = missing({ ...cfg, boardKey: key }, ['companyId', 'boardKey']);
  if (gone.length) { r.fail('config', `missing env ${gone.join(', ')}`); return false; }
  const repo = opts.repo, label = opts.label;
  const issues = JSON.parse(readFile(opts.issues, 'utf8'));
  const numbers = issues.map((i) => i.number);
  const client = createClient({ url: cfg.url, key, fetcher, secrets });
  const writes = [];
  const syncCfg = { repo, label, company: cfg.companyId, paperclip: cfg.url, apply: false, ...(opts.project ? { project: opts.project } : {}) };
  const doSync = (apply) => sync({ ...syncCfg, apply }, { fetcher: wrapFetcher(issues, fetcher, writes), env: { PAPERCLIP_API_KEY: key }, log: (l) => r.info(`  action ${l}`) });
  const childOnly = 9004, cancelledOnly = 9005;
  const has = (n, cards) => cards.some((c) => firstIssueLink(c.description, repo) === n);

  let runsBefore;
  try { runsBefore = (await listRuns(client, cfg.companyId)).length; r.pass('read heartbeat runs before', `${runsBefore} runs`); }
  catch (e) { r.fail('read heartbeat runs before', e.message); return false; }

  let cards;
  try { cards = await listCards(client, cfg.companyId); } catch (e) { r.fail('read cards', e.message); return false; }

  if (opts.live) {
    // Seed one sub-card and one cancelled card that link issues, to prove they are not matched.
    try {
      if (!has(childOnly, cards)) {
        const parent = must(await client.post(cardsPath(cfg.companyId), { title: 'GH-44 demo seed parent', status: 'backlog', assigneeAgentId: null, assigneeUserId: null }), 'seed parent');
        must(await client.post(cardsPath(cfg.companyId), { title: 'GH-44 demo seed sub-card', description: `https://github.com/${repo}/issues/${childOnly}\n`, status: 'backlog', parentId: parent.id, assigneeAgentId: null, assigneeUserId: null }), 'seed sub-card');
      }
      if (!has(cancelledOnly, cards)) {
        must(await client.post(cardsPath(cfg.companyId), { title: 'GH-44 demo seed cancelled', description: `https://github.com/${repo}/issues/${cancelledOnly}\n`, status: 'cancelled', assigneeAgentId: null, assigneeUserId: null }), 'seed cancelled card');
      }
      cards = await listCards(client, cfg.companyId);
      r.pass('seed sub-card and cancelled card', `#${childOnly} sub-card, #${cancelledOnly} cancelled`);
    } catch (e) { r.fail('seed sub-card and cancelled card', e.message); return false; }
  } else {
    r.plan(`seed (live only): a sub-card linking #${childOnly} and a cancelled card linking #${cancelledOnly}`);
  }

  // (a) dry run first.
  let dry;
  try {
    const before = (await listCards(client, cfg.companyId)).length;
    dry = await doSync(false);
    const after = (await listCards(client, cfg.companyId)).length;
    r.check('(a) dry-run first writes nothing', judgeDryRun(writes, before, after));
    r.info(`  dry-run plan: ${dry.length} action(s) ${JSON.stringify(dry.reduce((m, a) => ({ ...m, [a.type]: (m[a.type] ?? 0) + 1 }), {}))}`);
  } catch (e) { r.fail('(a) dry-run first writes nothing', mask(e.message, secrets)); return false; }

  if (!opts.live) {
    r.plan('--live would now: run sync with apply, check parent matching (b), run it again for idempotence (c), check statuses (d), recount heartbeat runs (e)');
    try { r.check('(e) heartbeat runs unchanged by dry-run', judgeRunCountUnchanged(runsBefore, (await listRuns(client, cfg.companyId)).length)); }
    catch (e) { r.fail('(e) heartbeat runs unchanged by dry-run', e.message); }
    return r.allOk();
  }

  try {
    const run1 = await doSync(true);
    const run2 = await doSync(true);
    const after = await listCards(client, cfg.companyId);
    r.check('(b) parent matching by issue link, sub-card and cancelled card ignored', judgeParentMatching(after, repo, { childOnly, cancelledOnly }));
    r.check('(c) missing card created once, second run creates none', judgeIdempotent(run1, run2, after, repo, numbers));
    r.check('(d) not_planned -> cancelled, closed otherwise -> done', judgeStatuses(after, repo, issues, [cancelledOnly]));
  } catch (e) { r.fail('live sync', mask(e.message, secrets)); }
  try { r.check('(e) heartbeat run count unchanged', judgeRunCountUnchanged(runsBefore, (await listRuns(client, cfg.companyId)).length)); }
  catch (e) { r.fail('(e) heartbeat run count unchanged', e.message); }
  return r.allOk();
}

export function parseOptions(argv, env = process.env) {
  const { values } = parseArgs({ args: argv, strict: true, options: {
    issues: { type: 'string', default: DEFAULT_FIXTURE }, repo: { type: 'string', default: 'warwickallan/staple' },
    label: { type: 'string', default: 'demo' }, project: { type: 'string' }, live: { type: 'boolean', default: false } } });
  return { ...values, env };
}

if (isMain(import.meta.url)) {
  const env = loadEnv();
  await runMain(async () => run(parseOptions(process.argv.slice(2))), [env.boardKey, env.agentKey]);
}
