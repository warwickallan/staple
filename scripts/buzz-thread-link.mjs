#!/usr/bin/env node
// Buzz thread link on a card (GH-4 A, part of #4). Plain Node: no model, no Buzz connection.
// When a job starts, its card gets one comment "Buzz thread: <link>", so Warwick can open the job's conversation.
// The link is Buzz's own message deep link, the form `buzz messages thread --link` accepts:
//   buzz://message?channel=<channel UUID>&id=<root event id>&thread=<root event id>
//
//   node scripts/buzz-thread-link.mjs <card> (--link <buzz://message link> | --channel <UUID> --root <event id>)
//        [--api <board URL>] [--key-file <file>] [--run-id <run id>] [--live]
//
// <card> is an identifier such as STA-72, or the card's UUID.
// Dry run by default: it reads the card and its comments and says what it would post. --live posts the comment.
// It checks the card exists, and posts nothing when a comment on the card already carries the same link.
// The agent's own key comes from --key-file or PAPERCLIP_API_KEY and is never printed. Agent writes need a run id
// (--run-id or PAPERCLIP_RUN_ID): Paperclip refuses an agent comment without one. The board URL comes from --api or
// PAPERCLIP_API_URL, else http://127.0.0.1:3100.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const DEFAULT_API = 'http://127.0.0.1:3100';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EVENT = /^[0-9a-f]{64}$/i;
const CARD = /^([A-Za-z][A-Za-z0-9]{0,9}-\d{1,7}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const PAGE = 500;   // the board's own maximum comments per page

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

// Every Buzz message link in a comment, as thread links, so the same thread written another way still counts
// (parameters in another order, a reply's link that names the thread, upper-case hex).
export function linksInText(text) {
  if (typeof text !== 'string') return [];
  const out = [];
  for (const m of text.matchAll(/buzz:\/\/message\?[^\s)<>\]"'`]+/gi)) {
    try { out.push(parseBuzzLink(m[0].replace(/&amp;/g, '&'))); } catch { /* not a usable link */ }
  }
  return out;
}

export const commentBody = (link) => `Buzz thread: ${link}`;

export function apiBase(url = DEFAULT_API) {
  const u = new URL(String(url));
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('--api must be an http(s) URL');
  return u.href.replace(/\/+$/, '').replace(/\/api$/, '');
}

async function call(fetchFn, base, path, { method = 'GET', key, runId, body } = {}) {
  const headers = { accept: 'application/json', authorization: `Bearer ${key}` };
  if (runId) headers['x-paperclip-run-id'] = runId;
  if (body) headers['content-type'] = 'application/json';
  const res = await fetchFn(`${base}/api${path}`, { method, headers, body: body && JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  if (!res.ok) {
    const why = typeof json?.error === 'string' ? json.error.slice(0, 200) : `HTTP ${res.status}`;
    const err = new Error(`${method} ${path}: ${res.status} ${why}`); err.status = res.status; throw err;
  }
  return json;
}

export async function linkThread({ card, link, api = DEFAULT_API, key, runId, live = false, fetchFn = fetch }) {
  if (!CARD.test(String(card ?? ''))) throw new Error('card must be an identifier like STA-72, or a card UUID');
  if (!key) throw new Error('no key: use --key-file or PAPERCLIP_API_KEY (the agent\'s own key)');
  if (live && !runId) throw new Error('--live needs a run id (--run-id or PAPERCLIP_RUN_ID): the board refuses agent writes without one');
  const base = apiBase(api);
  const body = commentBody(link);
  let issue;
  try { issue = await call(fetchFn, base, `/issues/${encodeURIComponent(card)}`, { key, runId }); }
  catch (e) { if (e.status === 404) throw new Error(`card ${card} not found`); throw e; }
  if (!issue?.id) throw new Error(`card ${card} not found`);
  const name = issue.identifier ?? card;
  for (let after = null, page = 0; page < 100; page++) {
    const q = `?order=asc&limit=${PAGE}${after ? `&after=${encodeURIComponent(after)}` : ''}`;
    const list = await call(fetchFn, base, `/issues/${issue.id}/comments${q}`, { key, runId });
    if (!Array.isArray(list)) throw new Error('comments: unexpected answer from the board');
    if (list.some(c => linksInText(c?.body).includes(link))) return { action: 'exists', card: name, body };
    if (list.length < PAGE) break;
    after = list.at(-1)?.id;
    if (!after) break;
  }
  if (!live) return { action: 'dry-run', card: name, body };
  const posted = await call(fetchFn, base, `/issues/${issue.id}/comments`, { method: 'POST', key, runId, body: { body } });
  return { action: 'posted', card: name, body, commentId: posted?.id ?? null };
}

export function parseArgs(argv, env = process.env) {
  const a = { live: false };
  const take = (i, name) => { const v = argv[i + 1]; if (!v || v.startsWith('--')) throw new Error(`${name} needs a value`); return v; };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i];
    if (x === '--live') a.live = true;
    else if (['--link', '--channel', '--root', '--api', '--key-file', '--run-id'].includes(x)) { a[x.slice(2)] = take(i, x); i++; }
    else if (x.startsWith('--')) throw new Error(`unknown argument ${x}`);
    else if (a.card) throw new Error('give one card');
    else a.card = x;
  }
  if (!a.card) throw new Error('usage: buzz-thread-link.mjs <card> (--link <buzz link> | --channel <UUID> --root <event id>) [--api URL] [--key-file FILE] [--run-id ID] [--live]');
  if (a.link && (a.channel || a.root)) throw new Error('use --link, or --channel with --root, not both');
  const link = a.link ? parseBuzzLink(a.link) : threadLink(a.channel, a.root);
  const key = (a['key-file'] ? readFileSync(a['key-file'], 'utf8') : env.PAPERCLIP_API_KEY ?? '').trim();
  return { card: a.card, link, api: a.api ?? env.PAPERCLIP_API_URL ?? DEFAULT_API, key, runId: a['run-id'] ?? env.PAPERCLIP_RUN_ID ?? null, live: a.live };
}

async function main() {
  try {
    const r = await linkThread(parseArgs(process.argv.slice(2)));
    const say = { exists: 'already has this link; nothing posted', 'dry-run': 'dry run; would post (add --live to post)', posted: 'posted' }[r.action];
    console.log(`${r.card}: ${say}\n  ${r.body}`);
  } catch (e) { console.error(`buzz-thread-link: ${e.message}`); process.exitCode = 1; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
