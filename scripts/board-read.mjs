#!/usr/bin/env node
// GH-314: read-only board reader for programme.mjs mismatches. GET only; never writes, wakes or prints a key.
//
//   node scripts/board-read.mjs [--board <url>] [--company <id>] [--key <file>]
//
// Token: --key <file> (plain text or JSON {"token": ...}), else STAPLE_BOARD_KEY, else PAPERCLIP_API_KEY.
// URL:   --board <url>, else STAPLE_URL, else PAPERCLIP_API_URL, else http://127.0.0.1:3100.
// Company: --company <id>, else STAPLE_COMPANY_ID, else PAPERCLIP_COMPANY_ID, else GET /api/agents/me.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_BOARD = 'http://127.0.0.1:3100';
export const DEFAULT_AGENT_ROOT = 'C:/Paperclip/Agents';

/** A resolution on a board approval record. The record identifies a board user, without identifying the client they used. */
export function approvalDecisionAt(approval) {
  if (!['approved', 'rejected'].includes(approval?.status)) return null;
  if (typeof approval.decidedByUserId !== 'string' || !approval.decidedByUserId.trim() || approval.decidedByUserId === 'board') return null;
  const at = Date.parse(approval.decidedAt);
  return Number.isFinite(at) ? at : null;
}
/** The key files an agent's own folder may hold, in the order they are tried. The last is the name the Codex runner gives its agent's key. */
const KEY_FILES = ['staple-key.json', 'claim-response.json', 'staple/claim-response.json', 'paperclip-key.json'];

export function parseBoardUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new Error('board URL must be an HTTP(S) URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('board URL must be an HTTP(S) URL');
  if (u.username || u.password) throw new Error('board URL must not embed credentials');
  if (u.search || u.hash) throw new Error('board URL must not include query parameters or hash');
  return u.toString().replace(/\/+$/, '');
}

export function readToken({ keyFile = null, env = process.env, readFile = readFileSync } = {}) {
  if (keyFile) {
    const raw = String(readFile(keyFile, 'utf8')).trim();
    if (!raw) throw new Error(`empty board key file: ${keyFile}`);
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw);
      const tok = typeof parsed.token === 'string' ? parsed.token.trim() : '';
      if (!tok) throw new Error(`board key file has no "token" string: ${keyFile}`);
      if (/[\r\n]/.test(tok)) throw new Error('board token must be single-line');
      return tok;
    }
    if (/[\r\n]/.test(raw)) throw new Error('board token must be single-line');
    return raw;
  }
  const tok = String(env.STAPLE_BOARD_KEY ?? env.PAPERCLIP_API_KEY ?? '').trim();
  if (!tok) throw new Error('reading the board needs STAPLE_BOARD_KEY, PAPERCLIP_API_KEY, or --key <file>');
  if (/[\r\n]/.test(tok)) throw new Error('board token must be single-line');
  return tok;
}

/** `--as <you>`: that agent's own key file, and the name the board gives whoever holds it. It is the first key the board accepts for this
 *  company, as an old key or another board's may lie beside it. When there is none it says why, and never the path or what a file holds. */
export async function ownKey({ me, url, prefix, names = KEY_FILES, env = process.env, fetchImpl = fetch }) {
  if (!/^[A-Za-z][A-Za-z0-9-]*$/.test(me ?? '')) throw new Error('--as takes your own name, as your folder has it: letters, numbers and dashes only.');
  const root = String(env.STAPLE_AGENT_ROOT ?? '').trim() || DEFAULT_AGENT_ROOT, files = names.map(f => join(root, me === 'GPT' ? 'GPT-STA' : me, f)).filter(f => existsSync(f));
  if (!files.length) throw new Error(`${me} has no board key for Staple in its own folder. Ask Mack for one.`);
  const others = new Set();   // boards a key here does work for
  for (const file of files) {
    let token;
    try { token = readToken({ keyFile: file }); } catch { continue; }
    const read = async (path) => {
      let r;
      try { r = await fetchImpl(`${url}/api${path}`, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(30_000), headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } }); if (r.ok) return await r.json(); } catch { r = null; }
      if ([401, 403, 404].includes(r?.status)) return null;   // refused: not a key for this board
      throw new Error(`The board didn't answer, so ${me}'s key couldn't be tried. Try again in a minute.`);
    };
    const who = await read('/agents/me'), company = who?.companyId && await read(`/companies/${encodeURIComponent(who.companyId)}`);
    if (company?.issuePrefix === prefix) return { keyFile: file, name: String(who.name ?? me) };
    if (/^[A-Z][A-Z0-9]*$/.test(company?.issuePrefix ?? '')) others.add(company.issuePrefix);
  }
  // GH-435: a working key for another company isn't a broken key.
  if (others.size) throw new Error(`${prefix} cards belong to another company, and ${me}'s own folder has no key for it, only for ${[...others].join(' and ')}. Nothing is wrong with ${me}'s key. If ${me} needs ${prefix} cards, ask Mack.`);
  throw new Error(`The board doesn't accept any key in ${me}'s own folder. Ask Mack to look at it.`);
}

async function getJson(fetchImpl, url, token) {
  const res = await fetchImpl(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    redirect: 'error',
  });
  const text = await res.text();
  if (!res.ok) {
    let msg = '';
    try { msg = String(JSON.parse(text).error ?? JSON.parse(text).message ?? ''); } catch { /* not JSON */ }
    throw new Error(`board GET ${new URL(url).pathname}: HTTP ${res.status}${msg ? ` (${msg.slice(0, 160)})` : ''}`);
  }
  return { body: JSON.parse(text), headers: res.headers };
}

export async function listCards({ board = null, company = null, keyFile = null, env = process.env, fetchImpl = fetch, readFile = readFileSync } = {}) {
  const base = parseBoardUrl(board ?? (env.STAPLE_URL?.trim() || env.PAPERCLIP_API_URL?.trim() || DEFAULT_BOARD));
  const token = readToken({ keyFile, env, readFile });
  let companyId = String(company ?? env.STAPLE_COMPANY_ID ?? env.PAPERCLIP_COMPANY_ID ?? '').trim();
  if (!companyId) {
    const { body: me } = await getJson(fetchImpl, `${base}/api/agents/me`, token);
    companyId = String(me?.companyId ?? '').trim();
    if (!companyId) throw new Error('could not determine companyId from /api/agents/me; pass --company <id>');
  }
  const readOnce = async () => {
    const cards = [];
    for (let offset = 0; ; offset += 100) {
      const url = `${base}/api/companies/${encodeURIComponent(companyId)}/issues?limit=100&offset=${offset}`;
      const { body, headers } = await getJson(fetchImpl, url, token);
      if (!Array.isArray(body)) throw new Error('unexpected Paperclip issues response');
      cards.push(...body);
      if (headers.get('X-Paperclip-Has-More') === 'false' || body.length < 100) break;
    }
    return cards;
  };
  // Offset pages can repeat a card and skip another when the board moves between pages. Keep each id once;
  // a repeat means the list shifted, so read the whole board again. Three shifted reads fail the pass.
  for (let attempt = 1; attempt <= 3; attempt++) {
    const seen = new Set(), cards = [];
    let twice = false;
    for (const card of await readOnce()) {
      if (card?.id != null && seen.has(card.id)) { twice = true; continue; }
      if (card?.id != null) seen.add(card.id);
      cards.push(card);
    }
    if (!twice) return cards;
  }
  throw new Error('the board listed the same card twice after three reads, so this pass makes nothing');
}

function parseCli(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const w = argv[i];
    if ((w === '--board' || w === '--company' || w === '--key') && argv[i + 1]) opts[w === '--key' ? 'keyFile' : w.slice(2)] = argv[++i];
    else throw new Error(`unknown or incomplete option: ${w}`);
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const cards = await listCards(parseCli(process.argv.slice(2)));
    process.stdout.write(JSON.stringify(cards));
  } catch (e) {
    process.stderr.write(`board-read: ${e.message}\n`);
    process.exitCode = 1;
  }
}
