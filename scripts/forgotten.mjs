#!/usr/bin/env node
// GH-420: what Warwick asked for in the last day that no reply put on a card, and cards that have stopped. Code only, no AI.
//
//   node scripts/forgotten.mjs --key <your board key file> [--hours 24]
//
// It reads the chat files on this PC and the board, and changes neither. The list has Warwick's own words in it, so it is
// written to Marley's folder and nowhere else; the screen shows counts only. Private chats are listed by time and name.
// Beside the lists, settings.json may hold { "url": the board's address, "names": { "<chat folder>": "<whose chat>" } }.
//
// It can't judge. A reply that names some other card hides a request, so the replies that named one are counted by chat
// at the end of the list; and a remark that needed no card is listed.
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { parseArgs } from './ask-warwick.mjs';
import { listCards, parseBoardUrl, readToken } from './board-read.mjs';
import { holderSays } from './board-sync.mjs';

const OUT = 'C:/Paperclip/Agents/Marley/forgotten';
export const FEW_WORDS = 4, STILL_DAYS = 2, SHOWN = 700;
const DAY = 86_400_000;
/** Chats whose words are never shown: MABEL's, for its customers, and Travers's, for CAP. */
const PRIVATE = /alfie|mabel|travers|(?:^|[^a-z])cap(?:$|[^a-z])/i;
/** A card, or an issue in our own repos. A pull request isn't one, and "GPT-5" isn't a card, so the letters are named. */
const CARD = /\b(?:STA|FUS|DI|GH)-\d+\b|(?:^|[\s(["'*])[\w./-]*#\d+\b|github\.com\/(?:warwickallan|FusionOSv2)\/[\w.-]+\/issues\/\d+|\/issues\/[A-Z]+-\d+/;

const textIn = (content) => typeof content === 'string' ? content : Array.isArray(content) ? content.filter(c => c?.type === 'text').map(c => c.text).join('\n') : '';
const PASTE = /<pasted_content\b[\s\S]*?<\/pasted_content[^>]*>/g;

/** What Warwick typed in this row, or null. Only a row marked as a person's counts: not a notice, a plugin, another agent or a summary. */
export function typed(row) {
  const queued = row.type === 'attachment' && row.attachment?.type === 'queued_command' ? row.attachment : null;
  if ((row.type !== 'user' && !queued) || row.isSidechain || row.isMeta || row.isCompactSummary) return null;
  if ((queued ? queued.origin : row.origin)?.kind !== 'human') return null;
  const all = textIn(queued ? queued.prompt : row.message?.content).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ' ').replace(/<!--[\s\S]*?-->/g, ' ');
  if (/^\s*<(?:command-|local-command)/.test(all)) return null;   // a slash command
  const own = all.replace(PASTE, ' [pasted text] ').replace(/\s+/g, ' ').trim();
  return own || null;
}
const wordCount = (text) => text.split(' ').filter(w => /[\p{L}\p{N}]/u.test(w)).length;
const enough = (text) => text.includes('[pasted text]') || wordCount(text) > FEW_WORDS;

/** Every message Warwick typed since `since` in one chat, and whether a reply named a card before the next one. */
export async function readChat(lines, since) {
  const asks = [];
  let title = null, open = null;
  for await (const line of lines) {
    if (!line.includes('"human"') && !line.includes('"assistant"') && !line.includes('"custom-title"')) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }   // the last line of a chat in use can be half written
    if (row.type === 'custom-title') { title = row.customTitle || title; continue; }
    const words = typed(row);
    if (words !== null) {
      const at = Date.parse(row.timestamp), last = asks.at(-1);
      // One sent while the agent was busy can be kept twice, once as it waited and once as it was read.
      if (last && last.words === words && at - last.at < 600_000) continue;
      open = { id: row.uuid, at, words, card: null };
      asks.push(open);
    } else if (open && !open.card && row.type === 'assistant' && !row.isSidechain) {
      open.card = CARD.exec(textIn(row.message?.content))?.[0].replace(/^[\s(["'*]/, '') ?? null;
    }
  }
  return { title, asks: asks.filter(a => a.at >= since) };
}

/** All the chats touched since then. One that can't be read is named, never passed over. */
export async function readChats({ root, since, names = {} }) {
  const chats = [], unread = [], seen = new Set();
  for (const folder of readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name)) {
    for (const file of readdirSync(join(root, folder)).filter(f => f.endsWith('.jsonl'))) {
      const path = join(root, folder, file), plain = names[folder] ?? folder.split('-').at(-1);
      try {
        if (statSync(path).mtimeMs < since) continue;
        const { title, asks } = await readChat(createInterface({ input: createReadStream(path, 'utf8'), crlfDelay: Infinity }), since);
        const hidden = PRIVATE.test(folder) || PRIVATE.test(plain) || PRIVATE.test(title ?? '');
        const fresh = asks.filter(a => !seen.has(a.id) && seen.add(a.id));   // a chat that was copied keeps its old rows
        // A hidden chat's title can say what it is about, so only its folder's name is shown.
        if (fresh.length) chats.push({ name: hidden ? plain : names[folder] ?? title ?? plain, hidden, asks: fresh });
      } catch (e) { unread.push({ name: plain, why: e.code ?? 'could not be read' }); }
    }
  }
  return { chats, unread };
}

/** Cards that have stopped. The board's own notes don't count as movement: only a change to the card, or somebody's comment. */
export async function stoppedCards(cards, { now, comments }) {
  const still = [], blocked = [], theirs = [];
  for (const c of cards) {
    if (c.status === 'blocked') {
      // Its holder may only have been able to say so in a comment: the same comment board-sync takes, so the two lists agree.
      const said = !c.unblockDescriptor?.action && (c.assigneeAgentId || c.assigneeUserId) ? (await comments(c)).findLast(m => holderSays(c, [m])) : null;
      blocked.push(said ? { ...c, unblockDescriptor: { action: /\bwaiting on [^\n]*/i.exec(said.body)[0] } } : c);
      continue;
    }
    if (c.assigneeUserId && ['todo', 'in_progress', 'in_review'].includes(c.status)) { theirs.push(c); continue; }
    if (c.status !== 'in_progress') continue;
    let moved = Date.parse(c.updatedAt);
    if (now - moved < STILL_DAYS * DAY) continue;
    for (const m of await comments(c)) if (m.authorAgentId || m.authorUserId) moved = Math.max(moved, Date.parse(m.createdAt));
    if (now - moved >= STILL_DAYS * DAY) still.push({ ...c, moved });
  }
  return { still, blocked, theirs };
}

const time = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')}Z`;
const clip = (s) => s.length > SHOWN ? `${s.slice(0, SHOWN)}… (${s.length} characters in all)` : s;

export function report({ chats, unread, board, boardError, now, hours }) {
  const missed = chats.flatMap(c => c.asks.filter(a => !a.card && enough(a.words)).map(a => ({ ...a, chat: c }))).sort((a, b) => a.at - b.at);
  const all = chats.flatMap(c => c.asks), short = all.filter(a => !a.card && !enough(a.words)).length, named = all.filter(a => a.card).length;
  // A card waiting on Warwick says so at the start of its action, though its owner is the agent who will ask.
  const onPerson = (c) => /^\s*waiting on warwick\b/i.test(c.unblockDescriptor?.action ?? '') || c.unblockDescriptor?.owner === 'board' || Boolean(c.unblockDescriptor?.owner?.userId);
  const on = (c) => c.unblockDescriptor?.action ? ` | waits on ${onPerson(c) ? 'WARWICK' : 'an agent'}: ${hides(c) ? '(private)' : c.unblockDescriptor.action.replace(/\s+/g, ' ').replace(/^ ?waiting on warwick: ?/i, '')}` : ' | who it waits on is not filled in: read the card';
  const hides = (c) => c.visibility === 'private' || PRIVATE.test(c.title);
  const card = (c, more = '') => `- ${c.identifier} ${hides(c) ? '(private)' : c.title}${more}`;
  const part = (title, list, none) => ['', `## ${title}`, ...(list.length ? list : [none])];
  const text = [
    `# Possibly forgotten, ${time(now)}`, '', `Messages Warwick typed in the last ${hours} hours: ${all.length}. A card was named after ${named}, ${short} were only a few words, and ${missed.length} are listed.`, '', 'This sees only the Claude chats kept on this PC. Anything Warwick asked elsewhere is NOT here: the Hermes agents, GPT, or a chat on another machine.',
    ...part('No card named before Warwick wrote again', missed.map(a => `- ${time(a.at)}, ${a.chat.name}: ${a.chat.hidden ? '(private chat, words left out)' : clip(a.words)}`), 'None.'),
    ...(board ? [
      ...part(`In progress, nothing for ${STILL_DAYS} days`, board.still.map(c => card(c, ` (last moved ${time(c.moved)})`)), 'None.'),
      ...part('Blocked', [...board.blocked].sort((a, b) => onPerson(b) - onPerson(a)).map(c => card(c, on(c))), 'None.'),
      ...part('Waiting on a person', board.theirs.map(c => card(c, ` (${c.status.replace('_', ' ')})`)), 'None.'),
    ] : ['', '## Cards', `The board could not be read, so stopped cards are NOT in this list: ${boardError}`]),
    ...(unread.length ? part('Chats that could not be read', unread.map(u => `- ${u.name}: ${u.why}`)) : []),
    ...part('Replies that named a card (not checked that it was the right one)', chats.filter(c => c.asks.some(a => a.card)).map(c => `- ${c.name}: ${c.asks.filter(a => a.card).map(a => `${time(a.at).slice(11)} ${a.card}`).join('; ')}`), 'None.'), '',
  ].join('\n');
  return { text, asked: all.length, missed: missed.length };
}

export async function main(argv, { root = join(homedir(), '.claude', 'projects'), out = OUT, now = Date.now(), fetchImpl = fetch, env = process.env, say = console.log } = {}) {
  const { flags, words } = parseArgs(argv, ['key', 'hours']);
  const hours = Number(flags.hours ?? 24);
  if (words.length || !(hours > 0 && hours <= 24 * 14)) throw new Error('usage: forgotten.mjs --key <your board key file> [--hours 24]');
  const file = join(out, 'settings.json'), settings = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const { chats, unread } = await readChats({ root, since: now - hours * 3_600_000, names: settings.names });
  let board = null, boardError = null;
  try {
    const url = parseBoardUrl(env.STAPLE_URL || settings.url || ''), token = readToken({ keyFile: flags.key, env });
    const comments = async (c) => {
      const r = await fetchImpl(`${url}/api/issues/${encodeURIComponent(c.id)}/comments`, { redirect: 'error', signal: AbortSignal.timeout(30_000), headers: { Authorization: `Bearer ${token}` } });
      const list = r.ok ? await r.json() : null;
      if (!Array.isArray(list)) throw new Error(`the comments of ${c.identifier} gave HTTP ${r.status}`);
      return list;
    };
    board = await stoppedCards(await listCards({ board: url, keyFile: flags.key, env, fetchImpl }), { now, comments });
  } catch (e) { boardError = e.message; }
  const r = report({ chats, unread, board, boardError, now, hours });
  mkdirSync(out, { recursive: true });
  const to = join(out, `${new Date(now).toISOString().slice(0, 16).replace(':', '')}.md`);
  writeFileSync(to, r.text);
  say(`${r.missed} of ${r.asked} messages with no card named. ${board ? `${board.still.length} cards still, ${board.blocked.length} blocked, ${board.theirs.length} waiting on a person.` : 'THE BOARD WAS NOT READ.'}${unread.length ? ` ${unread.length} CHATS NOT READ.` : ''} The list: ${to}`);
  return board && !unread.length ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => { console.error(`forgotten: ${e.message}`); process.exitCode = 2; });
}
