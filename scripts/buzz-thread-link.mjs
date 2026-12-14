#!/usr/bin/env node
// Buzz thread link & promote on a card (GH-4 A, GH-17). Plain Node: no model, no Buzz connection.
// Link mode attaches one comment "Buzz thread: <link>" to an existing card.
// Promote mode (--create) idempotently creates one unassigned card and attaches the canonical link comment.
// The link is Buzz's own message deep link, the form `buzz messages thread --link` accepts:
//   buzz://message?channel=<channel UUID>&id=<root event id>&thread=<root event id>
//
//   node scripts/buzz-thread-link.mjs <card> (--link <buzz://message link> | --channel <UUID> --root <event id>)
//        [--api <board URL>] [--key-file <file>] [--run-id <run id>] [--runless] [--live]
//   node scripts/buzz-thread-link.mjs --create --title <title> (--link <buzz://message link> | --channel <UUID> --root <event id>)
//        [--parent <card>] [--description <text>] [--company <company UUID>]
//        [--api <board URL>] [--key-file <file>] [--run-id <run id>] [--runless] [--live]
//
// <card> (or --parent) is an identifier such as STA-72, or the card's UUID.
// Dry run by default: it reads the board and says what it would do without POST/PATCH. --live executes.
// Promote mode checks company cards first and creates nothing when a card already carries a dedicated thread-link
// line for that canonical thread in its description or a comment; new cards also carry that line in description.
// The agent's own key comes from --key-file or PAPERCLIP_API_KEY and is never printed. --run-id / PAPERCLIP_RUN_ID
// is optional: pre-authorised seats (tasks:write_without_run, #49) can write without a run id (no automatic wakes).
// With --runless, PAPERCLIP_RUN_ID from the environment is ignored unless --run-id is passed explicitly on the CLI.
// The board URL comes from --api or PAPERCLIP_API_URL, else http://127.0.0.1:3100.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const DEFAULT_API = 'http://127.0.0.1:3100';
export const MAX_TITLE_CHARS = 240;
export const MAX_DESCRIPTION_CHARS = 4000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EVENT = /^[0-9a-f]{64}$/i;
const CARD = /^([A-Za-z][A-Za-z0-9]{0,9}-\d{1,7}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const PAGE = 500;          // the board's own maximum comments per page
const SEARCH_PAGE = 100;   // issues per page when scanning for an already-promoted thread
const MAX_SEARCH_PAGES = 10;

export function threadLink(channel, root) {
  if (!UUID.test(String(channel ?? ''))) throw new Error('channel must be a Buzz channel UUID');
  if (!EVENT.test(String(root ?? ''))) throw new Error('root must be the 64-character hex id of the thread\'s first message');
  const c = channel.toLowerCase(), r = root.toLowerCase();
  return `buzz://message?channel=${c}&id=${r}&thread=${r}`;
}

// A Buzz message link -> the link to its thread (the thread root if the link names one, else the message itself).
export function parseBuzzLink(link) {
  let u;
  try { u = new URL(String(link)); } catch { throw new Error('not a Buzz message link'); }
  if (u.protocol !== 'buzz:' || u.hostname !== 'message') throw new Error('not a buzz://message link');
  const channel = u.searchParams.get('channel');
  return threadLink(channel, u.searchParams.get('thread') || u.searchParams.get('id'));
}

const BUZZ_LINK_RE = /buzz:\/\/message\?[^\s)<>\]"'`]+/gi;

function normalizeBuzzLinkMatch(raw) {
  try { return parseBuzzLink(raw.replace(/&amp;/g, '&')); } catch { return null; }
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Every Buzz message link in a comment, as thread links, so the same thread written another way still counts
// (parameters in another order, a reply's link that names the thread, upper-case hex).
export function linksInText(text) {
  if (typeof text !== 'string') return [];
  const out = [];
  for (const m of text.matchAll(BUZZ_LINK_RE)) {
    const normalized = normalizeBuzzLinkMatch(m[0]);
    if (normalized) out.push(normalized);
  }
  return out;
}

export const commentBody = (link) => `Buzz thread: ${link}`;

export function hasCanonicalThreadLine(text, canonicalLink) {
  if (typeof text !== 'string' || !text) return false;
  const escaped = escapeRegExp(canonicalLink);
  const dedicatedLine = new RegExp(`^(?:Buzz thread:\\s*|See\\s+)?(?:\\[[^\\]]+\\]\\(${escaped}\\)|${escaped})$`);
  return text.split(/\r?\n/).some((line) => {
    const normalized = line.replace(BUZZ_LINK_RE, m => normalizeBuzzLinkMatch(m) ?? m).trim();
    return dedicatedLine.test(normalized);
  });
}

export function apiBase(url = DEFAULT_API) {
  const u = new URL(String(url));
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('--api must be an http(s) URL');
  return u.href.replace(/\/+$/, '').replace(/\/api$/, '');
}

export function redactSecret(text, secret) {
  const s = String(text ?? '');
  if (!secret) return s;
  return s.split(String(secret)).join('[REDACTED]');
}

async function call(fetchFn, base, path, { method = 'GET', key, runId, body } = {}) {
  const headers = { accept: 'application/json', authorization: `Bearer ${key}` };
  if (runId) headers['x-paperclip-run-id'] = runId;
  if (body) headers['content-type'] = 'application/json';
  const res = await fetchFn(`${base}/api${path}`, { method, headers, body: body && JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  if (!res.ok) {
    const rawWhy = typeof json?.error === 'string' ? json.error.slice(0, 200) : `HTTP ${res.status}`;
    const why = redactSecret(rawWhy, key);
    const err = new Error(`${method} ${path}: ${res.status} ${why}`); err.status = res.status; throw err;
  }
  return json;
}

async function hasThreadLink(fetchFn, base, issueId, link, { key, runId, exact = false }) {
  const matches = exact
    ? body => hasCanonicalThreadLine(body, link)
    : body => linksInText(body).includes(link);
  for (let after = null, page = 0; page < 100; page++) {
    const q = `?order=asc&limit=${PAGE}${after ? `&after=${encodeURIComponent(after)}` : ''}`;
    const list = await call(fetchFn, base, `/issues/${issueId}/comments${q}`, { key, runId });
    if (!Array.isArray(list)) throw new Error('comments: unexpected answer from the board');
    if (list.some(c => matches(c?.body))) return true;
    if (list.length < PAGE) break;
    after = list.at(-1)?.id;
    if (!after) break;
  }
  return false;
}

export async function linkThread({ card, link, api = DEFAULT_API, key, runId = null, live = false, fetchFn = fetch }) {
  if (!CARD.test(String(card ?? ''))) throw new Error('card must be an identifier like STA-72, or a card UUID');
  const canonicalLink = parseBuzzLink(link);
  if (!key) throw new Error('no key: use --key-file or PAPERCLIP_API_KEY (the agent\'s own key)');
  const base = apiBase(api);
  const body = commentBody(canonicalLink);
  let issue;
  try { issue = await call(fetchFn, base, `/issues/${encodeURIComponent(card)}`, { key, runId }); }
  catch (e) { if (e.status === 404) throw new Error(`card ${card} not found`); throw e; }
  if (!issue?.id) throw new Error(`card ${card} not found`);
  const name = issue.identifier ?? card;
  if (await hasThreadLink(fetchFn, base, issue.id, canonicalLink, { key, runId })) {
    return { action: 'exists', card: name, body };
  }
  if (!live) return { action: 'dry-run', card: name, body };
  const posted = await call(fetchFn, base, `/issues/${issue.id}/comments`, { method: 'POST', key, runId, body: { body } });
  return { action: 'posted', card: name, body, commentId: posted?.id ?? null };
}

export async function promoteThread({
  link,
  title,
  description = null,
  parent = null,
  company = null,
  api = DEFAULT_API,
  key,
  runId = null,
  live = false,
  fetchFn = fetch,
}) {
  const canonicalLink = parseBuzzLink(link);
  const body = commentBody(canonicalLink);
  const trimmedTitle = String(title ?? '').trim();
  if (!trimmedTitle) throw new Error('--title is required for --create');
  if (trimmedTitle.length > MAX_TITLE_CHARS) throw new Error(`--title must be at most ${MAX_TITLE_CHARS} characters`);
  let desc = null;
  if (description !== null && description !== undefined) {
    if (typeof description !== 'string') throw new Error('--description must be text');
    if (description.length > MAX_DESCRIPTION_CHARS) throw new Error(`--description must be at most ${MAX_DESCRIPTION_CHARS} characters`);
    if (description.trim().length > 0) desc = description;
  }
  const fullDesc = desc ? `${body}\n\n${desc}` : body;
  if (fullDesc.length > MAX_DESCRIPTION_CHARS) {
    throw new Error(`--description must be at most ${MAX_DESCRIPTION_CHARS} characters (including canonical thread link)`);
  }
  if (parent !== null && parent !== undefined && !CARD.test(String(parent))) {
    throw new Error('--parent must be an identifier like STA-72, or a card UUID');
  }
  if (company !== null && company !== undefined && !UUID.test(String(company))) {
    throw new Error('--company must be a company UUID');
  }
  if (!key) throw new Error('no key: use --key-file or PAPERCLIP_API_KEY (the agent\'s own key)');
  const base = apiBase(api);

  let parentId = null;
  let parentName = null;
  let companyId = company ?? null;
  if (parent) {
    let parentIssue;
    try { parentIssue = await call(fetchFn, base, `/issues/${encodeURIComponent(parent)}`, { key, runId }); }
    catch (e) { if (e.status === 404) throw new Error(`parent card ${parent} not found`); throw e; }
    if (!parentIssue?.id) throw new Error(`parent card ${parent} not found`);
    parentId = parentIssue.id;
    parentName = parentIssue.identifier ?? parent;
    if (companyId && parentIssue.companyId && parentIssue.companyId !== companyId) {
      throw new Error(`parent card ${parentName} belongs to a different company`);
    }
    companyId = companyId ?? parentIssue.companyId ?? null;
  }

  if (!companyId) {
    const me = await call(fetchFn, base, '/agents/me', { key, runId });
    companyId = me?.companyId ?? null;
  }
  if (!companyId || !UUID.test(String(companyId))) {
    throw new Error('no company: use --company, PAPERCLIP_COMPANY_ID, or --parent');
  }

  // Idempotency check ("promote once"): search company issues matching the canonical 64-hex thread root
  // (board search matches descriptions & comments case-insensitively), then require the exact canonical
  // line in a comment or in the issue description. If only the description holds it (e.g. a prior run
  // failed to post the comment), --live recovery posts only the missing comment without creating a second card.
  const root = new URL(canonicalLink).searchParams.get('thread');
  const seenIssueIds = new Set();
  for (let page = 0; page < MAX_SEARCH_PAGES; page++) {
    const offset = page * SEARCH_PAGE;
    const q = `?q=${encodeURIComponent(root)}&limit=${SEARCH_PAGE}${offset ? `&offset=${offset}` : ''}`;
    const issues = await call(fetchFn, base, `/companies/${encodeURIComponent(companyId)}/issues${q}`, { key, runId });
    if (!Array.isArray(issues)) throw new Error('issues: unexpected answer from the board');
    for (const issue of issues) {
      if (!issue?.id || seenIssueIds.has(issue.id)) continue;
      seenIssueIds.add(issue.id);
      const cardName = issue.identifier ?? issue.id;
      if (await hasThreadLink(fetchFn, base, issue.id, canonicalLink, { key, runId, exact: true })) {
        return { action: 'exists', card: cardName, issueId: issue.id, body };
      }
      let inDescription = hasCanonicalThreadLine(issue.description, canonicalLink);
      if (!inDescription && issue.descriptionTruncated) {
        const fullIssue = await call(fetchFn, base, `/issues/${encodeURIComponent(issue.id)}`, { key, runId });
        inDescription = hasCanonicalThreadLine(fullIssue?.description, canonicalLink);
      }
      if (inDescription) {
        if (!live) {
          return { action: 'exists', card: cardName, issueId: issue.id, body };
        }
        const posted = await call(fetchFn, base, `/issues/${issue.id}/comments`, {
          method: 'POST',
          key,
          runId,
          body: { body },
        });
        return { action: 'exists', card: cardName, issueId: issue.id, body, commentId: posted?.id ?? null };
      }
    }
    if (issues.length < SEARCH_PAGE) break;
  }

  if (!live) {
    return { action: 'dry-run', companyId, parent: parentName, title: trimmedTitle, description: fullDesc, body };
  }

  const createBody = {
    title: trimmedTitle,
    parentId,
    assigneeAgentId: null,
    description: fullDesc,
  };
  const created = await call(fetchFn, base, `/companies/${encodeURIComponent(companyId)}/issues`, {
    method: 'POST',
    key,
    runId,
    body: createBody,
  });
  if (!created?.id) throw new Error('create issue: unexpected answer from the board');
  const name = created.identifier ?? created.id;
  let posted;
  try {
    posted = await call(fetchFn, base, `/issues/${created.id}/comments`, {
      method: 'POST',
      key,
      runId,
      body: { body },
    });
  } catch (e) {
    const err = new Error(`created card ${name} (${created.id}), but failed to post thread comment: ${e.message}`);
    err.status = e.status;
    err.createdCard = name;
    err.createdIssueId = created.id;
    throw err;
  }
  return {
    action: 'created',
    card: name,
    issueId: created.id,
    parent: parentName,
    title: trimmedTitle,
    body,
    commentId: posted?.id ?? null,
  };
}

export function parseArgs(argv, env = process.env) {
  const a = { live: false, create: false, runless: false };
  const take = (i, name) => { const v = argv[i + 1]; if (v === undefined || v.startsWith('--')) throw new Error(`${name} needs a value`); return v; };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === '--live') a.live = true;
    else if (x === '--create') a.create = true;
    else if (x === '--runless') a.runless = true;
    else if (['--link', '--channel', '--root', '--api', '--key-file', '--run-id', '--title', '--parent', '--description', '--company'].includes(x)) {
      a[x.slice(2)] = take(i, x); i++;
    }
    else if (x.startsWith('--')) throw new Error(`unknown argument ${x}`);
    else if (a.card) throw new Error('give one card');
    else a.card = x;
  }
  const usage = 'usage: buzz-thread-link.mjs (<card> | --create --title <title> [--parent <card>] [--description <text>] [--company <UUID>]) (--link <buzz link> | --channel <UUID> --root <event id>) [--api URL] [--key-file FILE] [--run-id ID] [--runless] [--live]';
  if (a.create) {
    if (a.card) throw new Error('do not pass a card argument with --create; use --parent to attach under a parent card');
    if (!a.title?.trim()) throw new Error('--create requires --title');
  } else {
    for (const flag of ['title', 'parent', 'description', 'company']) {
      if (a[flag] !== undefined) throw new Error(`--${flag} can only be used with --create`);
    }
    if (!a.card) throw new Error(usage);
  }
  if (a.link && (a.channel || a.root)) throw new Error('use --link, or --channel with --root, not both');
  const link = a.link ? parseBuzzLink(a.link) : threadLink(a.channel, a.root);
  const key = (a['key-file'] ? readFileSync(a['key-file'], 'utf8') : env.PAPERCLIP_API_KEY ?? '').trim();
  const common = {
    link,
    api: a.api ?? env.PAPERCLIP_API_URL ?? DEFAULT_API,
    key,
    runId: a['run-id'] ?? (a.runless ? null : env.PAPERCLIP_RUN_ID ?? null),
    live: a.live,
  };
  if (a.create) {
    return {
      create: true,
      title: a.title,
      description: a.description ?? null,
      parent: a.parent ?? null,
      company: a.company ?? env.PAPERCLIP_COMPANY_ID ?? null,
      ...common,
    };
  }
  return { card: a.card, ...common };
}

async function main() {
  let keyForRedaction = process.env.PAPERCLIP_API_KEY ?? '';
  try {
    const opts = parseArgs(process.argv.slice(2));
    keyForRedaction = opts.key || keyForRedaction;
    if (opts.create) {
      const r = await promoteThread(opts);
      const say = r.action === 'exists' && 'commentId' in r
        ? `${r.card}: already promoted; posted missing link comment`
        : {
          exists: `${r.card}: already linked to this thread; nothing created`,
          'dry-run': `dry run; would create unassigned card "${r.title}"${r.parent ? ` under ${r.parent}` : ''} and post (add --live to execute)`,
          created: `${r.card}: created unassigned card and linked thread`,
        }[r.action];
      console.log(`${say}\n  ${r.body}`);
    } else {
      const r = await linkThread(opts);
      const say = { exists: 'already has this link; nothing posted', 'dry-run': 'dry run; would post (add --live to post)', posted: 'posted' }[r.action];
      console.log(`${r.card}: ${say}\n  ${r.body}`);
    }
  } catch (e) {
    console.error(`buzz-thread-link: ${redactSecret(e.message, keyForRedaction)}`);
    process.exitCode = 1;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
