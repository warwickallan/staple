#!/usr/bin/env node
// GitHub issue labels select cards; Paperclip retains ownership of assignment and live status.
import { pathToFileURL } from 'node:url';

const terminal = new Set(['done', 'cancelled']);

function options(argv) {
  const result = { paperclip: 'http://127.0.0.1:3200', apply: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--apply') { result.apply = true; continue; }
    if (!['--repo', '--label', '--paperclip', '--company', '--project'].includes(arg) || !argv[i + 1]) throw new Error('Invalid command-line arguments');
    result[arg.slice(2)] = argv[++i];
  }
  if (!/^[^/\s]+\/[^/\s]+$/.test(result.repo ?? '') || !result.label || !result.company) {
    throw new Error('Required: --repo owner/name --label LABEL --company ID');
  }
  const endpoint = new URL(result.paperclip);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname) || endpoint.protocol !== 'http:') throw new Error('--paperclip must be a local HTTP address');
  return result;
}

async function json(fetcher, url, init = {}) {
  const response = await fetcher(url, init);
  if (!response.ok) throw new Error(`${init.method ?? 'GET'} ${new URL(url).pathname}: HTTP ${response.status}`);
  return { body: await response.json(), headers: response.headers };
}

export function firstIssueNumber(description, repo) {
  const escaped = repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`https://github\\.com/${escaped}/issues/(\\d+)(?!\\d)`).exec(String(description ?? ''));
  return match ? Number(match[1]) : null;
}

// Pure comparison shared with programme.mjs mismatches (GH-314). When `label` is omitted/null, compares every linked
// card against its issue's state without gating on a label or planning new card creations.
export function plan(issues, cards, { repo, label = null }) {
  const byNumber = new Map();
  // A card belongs to the first issue it links; later links are only mentions.
  // Only live parent cards match an issue; sub-cards and cancelled history are ignored.
  const cancelled = new Set();
  for (const card of cards) {
    if (card.parentId) continue;
    const number = firstIssueNumber(card.description, repo);
    if (number === null) continue;
    if (card.status === 'cancelled') { cancelled.add(number); continue; }
    const group = byNumber.get(number) ?? [];
    group.push(card);
    byNumber.set(number, group);
  }
  const actions = [];
  const seenNumbers = new Set();
  for (const issue of issues) {
    if (issue.pull_request || seenNumbers.has(issue.number)) continue;
    seenNumbers.add(issue.number);
    const group = byNumber.get(issue.number) ?? [];
    if (group.length > 1) { actions.push({ type: 'duplicate', number: issue.number, cards: group.map(card => card.id) }); continue; }
    if (label) {
      const labelled = issue.labels?.some(l => (typeof l === 'string' ? l : l.name) === label) ?? false;
      if (!labelled) { if (group.length) actions.push({ type: 'unlabelled', number: issue.number, card: group[0].id }); continue; }
    } else if (!group.length) {
      continue;
    }
    const desired = issue.state === 'closed' ? (issue.state_reason === 'not_planned' ? 'cancelled' : 'done') : null;
    if (!group.length) {
      // A cancelled parent only stops a closed issue getting a fresh terminal card every run.
      if (desired && cancelled.has(issue.number)) continue;
      actions.push({ type: 'create', number: issue.number, title: `GH-${issue.number}: ${issue.title}`, description: `https://github.com/${repo}/issues/${issue.number}\n`, status: desired ?? 'backlog' });
      continue;
    }
    const card = group[0];
    if (issue.state === 'open' && card.status === 'done') { actions.push({ type: 'reopened', number: issue.number, card: card.id }); continue; }
    if (desired && !terminal.has(card.status) && card.status !== desired) {
      if (card.assigneeAgentId || card.assigneeUserId) actions.push({ type: 'assigned-skip', number: issue.number, card: card.id, desired });
      else actions.push({ type: 'update', number: issue.number, card: card.id, status: desired });
    }
  }
  return actions;
}

export async function sync(config, { fetcher = fetch, env = process.env, log = console.log } = {}) {
  const opts = { ...config, paperclip: config.paperclip ?? 'http://127.0.0.1:3200' };
  if (!env.PAPERCLIP_API_KEY) throw new Error('PAPERCLIP_API_KEY is required');
  const ghHeaders = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  if (env.GH_TOKEN) ghHeaders.Authorization = `Bearer ${env.GH_TOKEN}`;
  const pcHeaders = { Authorization: `Bearer ${env.PAPERCLIP_API_KEY}`, 'Content-Type': 'application/json' };
  const github = [];
  for (let page = 1; ; page++) {
    const url = `https://api.github.com/repos/${opts.repo}/issues?state=all&per_page=100&page=${page}`;
    const { body } = await json(fetcher, url, { headers: ghHeaders });
    if (!Array.isArray(body)) throw new Error('Unexpected GitHub issue response');
    github.push(...body.filter(issue => !issue.pull_request));
    if (body.length < 100) break;
  }
  const base = new URL(opts.paperclip);
  const cards = [];
  for (let offset = 0; ; offset += 100) {
    const url = new URL(`/api/companies/${encodeURIComponent(opts.company)}/issues`, base);
    url.searchParams.set('limit', '100');
    url.searchParams.set('offset', String(offset));
    const { body, headers } = await json(fetcher, url, { headers: pcHeaders });
    if (!Array.isArray(body)) throw new Error('Unexpected Paperclip issue response');
    cards.push(...body);
    if (headers.get('X-Paperclip-Has-More') === 'false' || body.length < 100) break;
  }
  const actions = plan(github, cards, { repo: opts.repo, label: opts.label });
  for (const action of actions) log(JSON.stringify(action));
  if (!opts.apply) return actions;
  for (const action of actions) {
    if (action.type === 'create') {
      // A closed issue's card is created already done or cancelled: Paperclip refuses an agent's later
      // status change without a heartbeat run, and a run would mean a wake.
      const body = { title: action.title, description: action.description, status: action.status, assigneeAgentId: null, assigneeUserId: null };
      if (opts.project) body.projectId = opts.project;
      await json(fetcher, new URL(`/api/companies/${encodeURIComponent(opts.company)}/issues`, base), { method: 'POST', headers: pcHeaders, body: JSON.stringify(body) });
    } else if (action.type === 'update') {
      // The same closing rule as everywhere else (GH-443): a merge closes an issue without asking whether what it built is on.
      if (action.status === 'done') {
        const [{ whyNotClosed }, { isToolWork, seenInUse }] = await Promise.all([import('./closing-rule.mjs'), import('./brief.mjs')]);
        const { body: comments } = await json(fetcher, new URL(`/api/issues/${encodeURIComponent(action.card)}/comments`, base), { headers: pcHeaders });
        const its = cards.find(c => c.id === action.card), why = whyNotClosed({ card: its, unused: isToolWork({ issue: github.find(i => i.number === action.number), title: its?.title }) && !seenInUse(comments), comments, cards });
        if (why !== null) { log(JSON.stringify({ type: 'left-open', number: action.number, card: action.card, why })); continue; }
      }
      // An agent key needs a heartbeat run to change a card it doesn't own; report it and carry on.
      try { await json(fetcher, new URL(`/api/issues/${encodeURIComponent(action.card)}`, base), { method: 'PATCH', headers: pcHeaders, body: JSON.stringify({ status: action.status }) }); }
      catch (error) {
        if (!/: HTTP 403$/.test(error.message)) throw error;
        log(JSON.stringify({ type: 'update-refused', number: action.number, card: action.card, error: error.message }));
      }
    }
  }
  return actions;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const config = options(process.argv.slice(2));
    await sync(config);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
