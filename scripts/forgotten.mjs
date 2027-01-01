#!/usr/bin/env node
// GH-420: what Warwick asked for in the last day that no reply put on a card, and cards that have stopped. Code only, no AI.
//
//   node scripts/forgotten.mjs --key <your board key file> [--hours 24] [--tell <your own name>]
//
// --tell signs in to Buzz and GitHub as that name, so nothing else has to be set. Only STAPLE_GH, if it is set, comes before it.
//
// GH-524: it also lists unverified card quotes attributed to Warwick that aren't in the decisions list, and messages that look like more than one
// ask when the replies name only one card, and waits set more than a day ahead. With --tell it says in Buzz, as you, that the list is ready, so a timer can run it: counts only.
// GH-620: the same notice then names each agent's own lines to them, by card, page or skill, with what to do about each, and never Warwick's words or anything private.
// Everything the board check's last pass found is here too, by who it is for, because that check wakes nobody about it (Warwick, 31 Dec 2026).
//
// It lists board approval decisions that no note in the decisions list names, however old. It never writes the note:
// whoever asked does, with `decisions.mjs add`.
//
// A yes that names a card, for one job or standing (GH-614), and that card must point at each other: the note has a line "card: STA-12", or "card: none, <why>", and the card has the note's name
// or its approval's id on it. A yes whose card is parked, dropped, quiet or silent about it, or closed without saying it was carried out, is listed under whoever asked, and --tell names the card to them,
// with no words. A standing yes with no card line (none was asked for before 29 Dec 2026) goes on one line, by who asked, unless its question only asks for leave or a choice. What closed before the board check began telling people of missing proof is only listed.
// Once the job is done, a line on that card takes that yes off the list, whatever happens to the card (GH-569): "Carried out: <the note's name> | <what was done, and when>".
// Open cards whose work has all merged, with nothing said since, come from the board check's last pass. Nothing here closes or changes a card.
//
// Last come lines in our own rules and notes that say something needs Warwick and give no source, and pointers to files that are gone or retired (needs-warwick.mjs, STA-483),
// and shared skills that nobody uses, under their owner (GH-599).
//
// It reads the chat files on this PC, those pages and the board, and changes none of them. The list has Warwick's own words in it, so it is
// written to Marley's folder and nowhere else; the screen shows counts only. Private chats are listed by time and name.
// Beside the lists, settings.json may hold { "url": the board's address, "names": { "<chat folder>": "<whose chat>" } }.
//
// It can't judge. A reply that names some other card hides a request, so the replies that named one are counted by chat
// at the end of the list; and a remark that needed no card is listed.
import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { parseArgs } from './ask-warwick.mjs';
import { approvalDecisionAt, listCards, parseBoardUrl, readToken } from './board-read.mjs';
import { STAPLE_ROOM, holderSays } from './board-sync.mjs';
import { unproved } from './brief.mjs';
import { adviceFor, idleSkills, lookThrough } from './needs-warwick.mjs';
import { buzz } from './programme.mjs';

const OUT = 'C:/Paperclip/Agents/Marley/forgotten', DECISIONS = 'C:/Vault/Decisions', RULES = 'C:/Staple/AGENTS.md', SYNC = 'C:/ClaudeStuff/ClaudeHP/logs/board-sync/status.json';
export const FEW_WORDS = 4, STILL_DAYS = 2, SHOWN = 700, NEAR = 120;
const DAY = 86_400_000;
/** Chats whose words are never shown: MABEL's, for its customers, and Travers's, for CAP. */
const PRIVATE = /alfie|mabel|travers|(?:^|[^a-z])cap(?:$|[^a-z])/i;
/** A card, or an issue in our own repos. A pull request isn't one, and "GPT-5" isn't a card, so the letters are named. */
const CARD = /\b(?:STA|FUS|DI|GH)-\d+\b|(?:^|[\s(["'*])[\w./-]*#\d+\b|github\.com\/(?:warwickallan|FusionOSv2)\/[\w.-]+\/issues\/\d+|\/issues\/[A-Z]+-\d+/;

const ALL_CARDS = new RegExp(CARD.source, 'g');
/** One name for a card or issue, however a reply writes it. */
const oneName = (s) => { const id = /[A-Z]+-\d+$/.exec(s)?.[0]; return id && !id.startsWith('GH-') ? id : s.replace(/^.*\/issues\/|^GH-|^(?:[\w./-]*\/)?staple#|^#/, '#'); };

const textIn = (content) => typeof content === 'string' ? content : Array.isArray(content) ? content.filter(c => c?.type === 'text').map(c => c.text).join('\n') : '';
const PASTE = /<pasted_content\b[\s\S]*?<\/pasted_content[^>]*>/g;

/** What Warwick typed in this row, or null. Only a row marked as a person's counts: not a notice, a plugin, another agent or a summary. */
const typedAs = (row) => {
  const queued = row.type === 'attachment' && row.attachment?.type === 'queued_command' ? row.attachment : null;
  if ((row.type !== 'user' && !queued) || row.isSidechain || row.isMeta || row.isCompactSummary) return null;
  if ((queued ? queued.origin : row.origin)?.kind !== 'human') return null;
  const all = textIn(queued ? queued.prompt : row.message?.content).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ' ').replace(/<!--[\s\S]*?-->/g, ' ');
  if (/^\s*<(?:command-|local-command)/.test(all)) return null;   // a slash command
  return all.replace(PASTE, ' [pasted text] ');
};
export const typed = (row) => typedAs(row)?.replace(/\s+/g, ' ').trim() || null;

const DO = 'add|ask|build|bring|change|check|close|commission|compare|confirm|consider|create|delete|do|draft|drop|ensure|explain|extend|find|fix|get|give|have|help|include|install|investigate|keep|let|list|look|make|merge|move|open|put|read|record|remove|rename|retain|review|run|send|set|show|start|stop|sort|switch|take|tell|test|try|turn|update|use|write';
const ASKS = new RegExp(`^(?:(?:and|also|then|so|please|pls|ok|okay|yes|now|next|first|second|finally|\\w+,)[ ,]+)*(?:(?:can|could|will|would) (?:you|we|i)\\b|i (?:\\w+ )?(?:want|need)\\b|we (?:\\w+ )?need\\b|make sure\\b|(?:please|pls) \\w+|(?:${DO})\\b)`, 'i');
// An order whose verb isn't in that list still has its shape: one plain word, then the thing it is done to ("Oil the hinge"). What can't be an order is left out by its first word.
const NOT_ORDER = "a|about|after|all|also|and|any|are|as|at|because|been|before|both|but|by|can|cos|could|despite|did|do|does|during|each|either|every|everything|for|from|had|has|have|he|her|here|his|how|if|in|into|is|isnt|it|its|just|like|maybe|me|might|more|most|my|neither|no|not|nothing|of|off|on|once|only|or|our|out|over|per|same|see|she|should|since|so|some|still|than|thanks|that|thats|the|their|them|then|there|these|they|this|those|though|through|to|under|unless|until|up|upon|via|was|we|were|what|whats|when|where|whether|which|while|who|why|will|with|within|without|would|yes|you|your";
const ORDER = new RegExp(`^(?:(?:and|also|then|so|please|pls|ok|okay|yes|now|next|first|finally)[ ,]+)*(?!(?:${NOT_ORDER})\\b)(?![a-z]+(?:ing|ed|s|ly)\\b)[a-z]{2,} (?:the|a|an|my|our|your|them|every|each|all|both)\\b`, 'i');
const isAsk = x => ASKS.test(x) || ORDER.test(x);
/** How many things a message looks like it asks for: its questions, and its sentences or lines that begin as an order. It can't judge: a person does. */
export function asksIn(text) {
  // What Warwick quotes back (">") was somebody else's.
  return String(text ?? '').replace(/^\s*>.*$/gm, ' ').split(/[\r\n]+|(?<=[.!?])\s+|[;,]?\s+(?:and )?(?:then|also)\s+|,?\s+and\s+(?=(?:can|could|make sure|please|get|tell|ask)\b)/i)
    .map(x => x.replace(/^[\s\-*•\d.)(]+/, '').trim()).filter(x => /\p{L}/u.test(x)).reduce((n, x) => {
      // A sentence that asks counts once, or once for each part of it that is an order by itself: "paint the shed, fix the gate and oil the hinge".
      const asks = /\?[!?]*$/.test(x) || isAsk(x);
      return n + (asks ? Math.max(1, x.split(/,\s*(?:and\s+)?|\s+and\s+/i).filter(y => isAsk(y.trim())).length) : 0);
    }, 0);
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
      open = { id: row.uuid, at, words, card: null, cards: new Set(), wants: asksIn(typedAs(row)) };
      asks.push(open);
    } else if (open && row.type === 'assistant' && !row.isSidechain) {
      for (const m of textIn(row.message?.content).matchAll(ALL_CARDS)) { const named = m[0].replace(/^[\s(["'*]/, ''); open.card ??= named; open.cards.add(oneName(named)); }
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

const plain = (s) => String(s).toLowerCase().replace(/['’]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const runs = (s) => { const w = plain(s).split(' '); return w.length < 3 ? [w.join(' ')] : w.slice(2).map((_, i) => w.slice(i, i + 3).join(' ')); };
/** Is this quote in one of these texts? What an agent left out ("...", "[...]") is passed over, and a typo put right doesn't hide a match. */
export function recorded(quote, texts) {
  const parts = quote.split(/\[?(?:\.{3}|…)\]?|\[[^\]]*\]/).filter(p => plain(p).split(' ').length >= 3), list = (parts.length ? parts : [quote]).map(runs);
  return texts.some(t => list.every(l => l.filter(r => ` ${t} `.includes(` ${r} `)).length >= l.length * 0.6));
}
const SAID = /^(?:'s (?:own )?(?:words?|yes|no|ask|order|answer)\b)?(?!'s)[^`]*:[\s*_(]*$|\b(?:asked|said|wrote|typed)\b[^`:]*$/i, NEXT = /^[^`:]*\b(?:\d{1,2} [A-Z][a-z]{2,8}|\d{4})\b[^`]*:[\s*_(]*$/, SPOKEN_TO = /\b(?:ask|asked|asks|tell|tells|told)\s+[*_]*$/i;
/** Text a card attributes to Warwick, as leads to verify against their source: card text alone does not prove who spoke. `said` is whether the card gives it as Warwick's own words
 *  (`Warwick, Fern's chat, 09:00Z: "..."`, `Warwick asked for it ("...")`, or lines quoted just below), or only has a quote somewhere behind the name. */
export function quotedIn(text) {
  const found = [], lines = String(text ?? '').split(/\r?\n/), add = (words, said) => found.push({ words: words.replace(/\s+/g, ' ').trim(), said });
  lines.forEach((line, i) => {
    // Close behind the name, in the same sentence, or following on from another quote of Warwick's: anything further off is usually somebody else's.
    let from = null, quoted = false, said = false, toThem = false, saying = false;
    // Inside code marks it is an example.
    const code = [...line.matchAll(/`[^`]*`/g)].map(c => [c.index, c.index + c[0].length]), inCode = i => code.some(([a, b]) => i > a && i < b);
    for (const m of line.matchAll(/\bWarwick\b|"([^"\n]+)"|“([^”\n]+)”/g)) {
      const words = m[1] ?? m[2];
      if (!words) { from = m.index + 7; quoted = false; toThem = SPOKEN_TO.test(line.slice(0, m.index)); continue; }
      const between = from === null ? null : line.slice(from, m.index).replace(quoted ? /^[\s.,;)]+/ : '', '');
      from = between !== null && between.length <= NEAR && !/[.!?]\s/.test(between) ? m.index + m[0].length : null;
      if (from !== null) { said = quoted ? said && /^$|\b(?:and|then)\s*$/i.test(between) || (saying && NEXT.test(between)) : !toThem && !inCode(m.index) && SAID.test(between); saying = quoted ? saying : !toThem && /^[^`:]*$/.test(between); add(words, said); }
      quoted = from !== null;
    }
    if (!/\bWarwick\b/.test(line)) return;
    let below = i + 1;
    if (/:[\s*_]*$/.test(line)) { while (lines[below] !== undefined && !lines[below].trim()) below++; const under = []; while (/^\s*>/.test(lines[below] ?? '')) under.push(lines[below++].replace(/^[\s>]+/, '')); if (under.length) add(under.join(' ').replace(/^["“]|["”]$/g, ''), !toThem && SAID.test(line.slice(line.lastIndexOf('Warwick') + 7))); }
  });
  return found.filter(q => wordCount(q.words) >= FEW_WORDS);
}
export const quotesOf = text => quotedIn(text).map(q => q.words);
/** A question by itself settles nothing. One that asks for something ("can you ...?") is an order put politely. */
const onlyAsks = words => words.split(/(?<=[.!?])\s+/).every(x => /\?[!?]*$/.test(x) && !isAsk(x));
/** Unverified quotes from the cards since then that aren't already in the decisions list. Matches in the house rules are only counted. */
export async function unrecorded(cards, { since, comments, decisions, rules = '' }) {
  const lost = [], house = [plain(rules)], list = decisions.map(plain); let inRules = 0;
  for (const c of cards.filter(x => Date.parse(x.updatedAt) >= since)) {
    const said = (await comments(c)).filter(m => !m.deletedAt && Date.parse(m.createdAt) >= since).map(m => m.body), seen = new Set();
    // The same words twice on one card count once, as an order if either is given as one.
    for (const { words: q, said: own } of [...(Date.parse(c.createdAt) >= since ? [c.description] : []), ...said].flatMap(quotedIn).sort((a, b) => b.said - a.said)) {
      if (seen.has(plain(q)) || recorded(q, list)) continue;
      seen.add(plain(q));
      if (recorded(q, house)) inRules++; else lost.push({ card: c, words: q, order: own && !onlyAsks(q) });
    }
  }
  return { lost, inRules };
}
/** Approval decisions recorded by the board that no note names by ID (its first eight characters are enough). `cardsOf` gives
 *  the cards a question is on: its words are shown only when every one of them is open to all. */
export async function unnamedAnswers({ approvals, cards, decisions, cardsOf, agents = [] }) {
  const named = new Set(decisions.flatMap(d => d.toLowerCase().match(/\b[0-9a-f]{8}\b/g) ?? [])), gone = [];
  for (const a of approvals) {
    const at = approvalDecisionAt(a);
    if (at === null || a.type !== 'request_board_approval' || a.payload?.kind || named.has(a.id.slice(0, 8).toLowerCase())) continue;
    const on = (await cardsOf(a)).map(x => cards.find(c => c.id === x.id) ?? x), open = on.length > 0 && on.every(c => c.visibility === 'open' && !PRIVATE.test(c.title ?? '')) && !PRIVATE.test(a.payload?.title ?? '');
    gone.push({ id: a.id.slice(0, 8), at, yes: a.status === 'approved', by: agents.find(x => x.id === a.requestedByAgentId)?.name ?? null, cards: on.map(c => c.identifier).filter(Boolean), title: open ? String(a.payload?.title ?? '').replace(/\s+/g, ' ').trim() : null });
  }
  return gone.sort((a, b) => a.at - b.at);
}
export const HOW_CARRIED = "Already done? Write this on its card, on a line of its own, and it drops off: Carried out: <the note's name, or the first 8 or more characters of its approval number> | <what was done, and when>";
/** Whether this text has a line saying the job of this yes was done. It must name this yes and say what was done. A quoted line, an example in a code block or an unfilled form says nothing. */
export function carriedOut(text, { note, approval = null }) {
  return String(text ?? '').replace(/^ {0,3}(`{3,}|~{3,})[\s\S]*?(?:^ {0,3}\1|$(?![\s\S]))/gm, '').split(/\r?\n/).some(line => {
    const [, name, done] = /^ {0,3}(?:[-*•]\s+)?[*_]*carried out[*_]*:[*_]*\s*([^|]*)\|(.*)$/i.exec(line) ?? [];
    if (name === undefined || !/[\p{L}\p{N}]/u.test(done.replace(/<[^>]*>/g, ''))) return false;
    const said = name.replace(/[`*_]/g, '').trim().toLowerCase().replace(/^approval\s+/, '').replace(/\.md$/, '');
    return said === note.toLowerCase() || (/^[0-9a-f][0-9a-f-]{7,35}$/.test(said) && Boolean(approval?.toLowerCase().startsWith(said)));
  });
}
/** A standing yes to "May we…?" permits something, and one to "Who…?" or "How…?" settles it: neither leaves a job behind. */
const ONLY_PERMITS = /^(?:may|can|could|might|is|are|who|what|which|where|when|why|how)\b/i;
/** Each yes that could be lost, under whoever asked: one to one job, or a standing one that names the card that does it (GH-614). With them comes the notes that don't say which card does the job: `unlinked` for one job, `loose` for standing ones that ask for something. `whole(c)` gives a card with its full text, `cardsOf` the cards
 *  a question is on: the board shows the question there, so that card names it already. A card on another board can't be looked up here. */
export async function yesesAdrift({ notes, cards, approvals = [], agents = [], comments, whole = c => c, cardsOf = () => [], waits = null, now }) {
  const field = (n, k) => new RegExp(`^${k}:[ \\t]*(.*?)[ \\t]*$`, 'm').exec(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(n.text)?.[1].replace(/\r/g, '') ?? '')?.[1] ?? '';
  const replaced = new Set(notes.map(n => field(n, 'replaces')).filter(Boolean)), boards = new Set(cards.map(c => c.identifier.split('-')[0])), found = [], unlinked = [], loose = [];
  for (const n of notes) {
    const standing = field(n, 'lasts') === 'standing';
    if ((!standing && field(n, 'lasts') !== 'once') || field(n, 'answer') !== 'yes' || replaced.has(n.id)) continue;
    const line = field(n, 'card'), id = /approval ([0-9a-f-]{36})/i.exec(field(n, 'proof'))?.[1].toLowerCase(), asked = approvals.find(a => a.id.toLowerCase() === id);
    const by = agents.find(a => a.id === asked?.requestedByAgentId || a.name.toLowerCase() === field(n, 'chat').toLowerCase())?.name ?? 'Marley';
    if (!line) {
      const question = (/^## What was asked\r?\n+(.+)/m.exec(n.text)?.[1] ?? '').replace(/^\([^)]*\)\s*/, '').trim();
      if (!standing) unlinked.push(n.id); else if (question && !ONLY_PERMITS.test(question)) loose.push({ note: n.id, by });
      continue;
    }
    const say = (card, why, closed = null) => found.push({ note: n.id, at: Date.parse(field(n, 'date')), by, card, why, ...(standing && { standing }), ...(closed && { closed }) });
    for (const name of /^none\b/i.test(line) ? [] : line.match(/\b[A-Z][A-Z0-9]{1,5}-\d+\b/g) ?? []) {
      const c = cards.find(x => x.identifier === name);
      if (!c) { if (boards.has(name.split('-')[0])) say(name, "isn't on the board"); continue; }
      const said = [await comments(c)].flat().filter(m => !m.deletedAt), about = (await whole(c)).description;
      if ([about, ...said.map(m => m.body)].some(x => carriedOut(x, { note: n.id, approval: id }))) continue;
      if (c.status === 'cancelled') { say(name, 'was cancelled', standing ? c.cancelledAt ?? c.updatedAt : null); continue; }
      const text = [about, ...said.map(m => m.body)].join('\n').toLowerCase();
      // Warwick's own words on the card tie it to the yes as well. A few words, or a pressed button's, could be about anything.
      const words = plain((/^## Warwick's words\r?\n((?:>.*(?:\r?\n|$))+)/m.exec(n.text)?.[1] ?? '').replace(/^>/gm, '')), quoted = words.split(' ').length >= 4 && !/\bpressed\b/.test(words) && ` ${plain(text)} `.includes(` ${words} `);
      const tied = quoted || text.includes(n.id.toLowerCase()) || Boolean(id && (text.includes(id.slice(0, 8)) || (await cardsOf({ id })).some(x => x.id === c.id)));
      // GH-614: a closed card says the yes was carried out with that line, or by naming the yes and proving every one of its finish points.
      if (c.status === 'done') { if (!tied || unproved({ description: about, comments: said })?.length !== 0) say(name, 'closed without saying the yes was carried out', c.completedAt ?? c.updatedAt); continue; }
      const wait = waits?.find(w => w.card === name && Date.parse(w.until) > now), moved = Math.max(Date.parse(c.updatedAt), ...said.map(m => Date.parse(m.createdAt)));
      if (c.status === 'backlog') say(name, wait ? `is parked, waiting on ${wait.on}` : 'is parked');
      else if (c.status !== 'blocked' && !wait && now - moved >= STILL_DAYS * DAY) say(name, `has had nothing on it for ${Math.floor((now - moved) / DAY)} days`);
      if (!tied) say(name, "doesn't mention the yes, so whoever has it may not know");
    }
  }
  return { found: found.sort((a, b) => a.by.localeCompare(b.by) || a.at - b.at), unlinked, ...(loose.length && { loose }) };
}
/** The yeses whose askers are told. One whose card closed before the board check began telling people (`from`), or when that isn't known, is only listed (GH-614). */
export const toTell = (found, from) => found.filter(y => !y.closed || Date.parse(y.closed) >= Date.parse(from));
/** What to do about a finding of the board check whose own words only say what is so, by its kind. */
const TO_DO = { proven: '. Close it, or say what is left', quiet: '. Carry on with it, or say that', parked: '. Say it, or start it', issue: '. Put the two in step, or say why not', release: '. Close it, or say what is left' };
/** GH-620: each agent's own lines in the list, by name, with what to do about each. A line that is nobody's, or that only waits for its day, stays in the list: nobody has to do anything about it.
 *  No words of Warwick's, no private chat or page, and no person: only agents are told. `check` is left out when its last pass failed, because it may be old. */
export function ownLines({ chats = [], orders = null, answers = null, yeses = [], loose = [], merged = null, check = null, pages = null, skills = null, board = null, agents = [] }) {
  // The same advice about several things is one line, with their names first.
  const by = new Map(), add = (name, what, says) => { if (!name || /^(?:warwick|board)$/i.test(name)) return; const own = by.get(name) ?? by.set(name, new Map()).get(name); own.set(says, (own.get(says) ?? new Set()).add(what)); };
  const named = new Set(agents.map(a => a.name)), holder = c => agents.find(a => a.id === c.assigneeAgentId)?.name, when = list => list.map(a => time(a.at)).join(', ');
  for (const c of chats.filter(x => !x.hidden && named.has(x.name))) {
    const none = c.asks.filter(a => !a.card && enough(a.words)), several = c.asks.filter(a => a.cards?.size === 1 && a.wants > 1);
    if (none.length) add(c.name, when(none), 'your replies named no card for what Warwick wrote in your chat then. Find or make its card, unless it asked for nothing');
    for (const a of several) add(c.name, a.card, `what Warwick wrote at ${time(a.at)} looks like more than one job. Check each has a card`);
  }
  for (const o of orders?.lost.filter(x => x.order) ?? []) add(holder(o.card), o.card.identifier, `words given as Warwick's that the decisions list doesn't have. Find where Warwick typed them and record them, or mark them unconfirmed`);
  for (const a of answers ?? []) add(a.by, `question ${a.id}${a.cards.length ? ` on ${a.cards.join(' and ')}` : ''}`, 'answered, but in no decision note. Record it: decisions.mjs add <file> --approval <that number>');
  for (const y of yeses) add(y.by, null, `${y.card} ${y.why} (a yes recorded ${time(y.at)}). Check the source on the decision note and update the card`);
  for (const y of loose) add(y.by, `the standing yes of ${y.note.slice(0, 10)}`, "names no card. Put the job's card on the note's card line");
  const found = check && !check.error ? check.found : [];
  for (const f of found) add(f.tell, null, `${f.says}${TO_DO[f.key?.split(' ')[0]] ?? ''}`);
  for (const m of merged ?? []) if (!found.some(f => f.tell === m.holder && f.says.startsWith(`${m.card} `))) add(m.holder, m.card, `all the work has merged, and nothing was said since. Close it, or say what is left`);
  for (const [list, say] of [[pages?.needs, x => `something said to need Warwick, with no source. To do: ${adviceFor(x)}`], [pages?.dead, () => 'points to a file that is gone or retired. Point it at the right one, or take it out']]) for (const x of list ?? []) if (!PRIVATE.test(`${x.owner} ${x.where}`)) add(x.owner, `${x.where}:${x.line}`, say(x));
  for (const s of skills?.idle ?? []) add(s.owner, `the skill ${s.name}`, `${s.unsure ? "can't tell whether anybody uses it. Say where it is used" : 'nobody uses it. Put it to use'}, or retire it`);
  for (const c of board?.still ?? []) add(holder(c), c.identifier, `in progress, with nothing on it for ${STILL_DAYS} days. Carry on with it, or say what it waits for`);
  return [...by].sort(([a], [b]) => a.localeCompare(b)).map(([name, own]) => `@${name}\n${[...own].map(([says, on]) => `- ${[...on].filter(Boolean).join(', ')}${on.has(null) ? '' : ': '}${says}`).join('\n')}`);
}
/** Every note in the decisions list, whole. An empty list is a fault, never "nothing recorded". */
export function readDecisions(dir) {
  const files = readdirSync(dir).filter(f => /^\d{4}-\d{2}-\d{2}.*\.md$/.test(f));
  if (!files.length) throw new Error('the decisions list is empty');
  return files.map(f => readFileSync(join(dir, f), 'utf8'));
}
const readNotes = dir => readdirSync(dir).filter(f => /^\d{4}-\d{2}-\d{2}.*\.md$/.test(f)).map(f => ({ id: f.slice(0, -3), text: readFileSync(join(dir, f), 'utf8') }));

const time = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')}Z`;
const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const trim = (s) => s.length > NEAR ? `${s.slice(0, NEAR)}…` : s;
const clip = (s) => s.length > SHOWN ? `${s.slice(0, SHOWN)}… (${s.length} characters in all)` : s;

export function report({ chats, unread, board, boardError, orders = null, ordersError = 'it was not asked for', answers = null, answersError = ordersError, yeses = null, yesesError = ordersError, merged = null, waits = null, check = null, unseen = null, unproven = null, pages = null, pagesError = 'it was not asked for', skills = null, skillsError = 'it was not asked for', now, hours }) {
  const missed = chats.flatMap(c => c.asks.filter(a => !a.card && enough(a.words)).map(a => ({ ...a, chat: c }))).sort((a, b) => a.at - b.at);
  const all = chats.flatMap(c => c.asks), short = all.filter(a => !a.card && !enough(a.words)).length, named = all.filter(a => a.card).length;
  const several = chats.flatMap(c => c.asks.filter(a => a.cards?.size === 1 && a.wants > 1).map(a => ({ ...a, chat: c }))).sort((a, b) => a.at - b.at);
  // A card waiting on Warwick says so at the start of its action, though its owner is the agent who will ask.
  const onPerson = (c) => /^\s*waiting on warwick\b/i.test(c.unblockDescriptor?.action ?? '') || c.unblockDescriptor?.owner === 'board' || Boolean(c.unblockDescriptor?.owner?.userId);
  const on = (c) => c.unblockDescriptor?.action ? ` | waits on ${onPerson(c) ? 'WARWICK' : 'an agent'}: ${hides(c) ? '(private)' : trim(c.unblockDescriptor.action.replace(/\s+/g, ' ').replace(/^ ?waiting on warwick: ?/i, ''))}` : ' | who it waits on is not filled in: read the card', since = (c) => Date.parse(c.blockedTransitionAt) || 0;
  // One order written on several cards is one line. A private card's words are never compared where that would show.
  const orderLines = () => { const by = new Map(); for (const o of orders.lost.filter(x => x.order)) { const k = hides(o.card) ? o.card.identifier : plain(o.words), was = by.get(k); if (was) was.on.add(o.card.identifier); else by.set(k, { on: new Set([o.card.identifier]), says: hides(o.card) ? '(private, words left out)' : `"${clip(o.words)}"` }); } return [...by.values()].map(o => `- ${[...o.on].join(', ')}: ${o.says}`); };
  const passing = orders?.lost.filter(o => !o.order) ?? [];
  const hides = (c) => c.visibility === 'private' || PRIVATE.test(c.title);
  const card = (c, more = '') => `- ${c.identifier} ${hides(c) ? '(private)' : c.title}${more}`;
  const byOwner = (list, key) => [...new Set(list.map(x => x.by))].sort().map(by => `${by}: ${list.filter(x => x.by === by).map(x => x[key]).join(', ')}`).join('; ');
  const part = (title, list, none) => ['', `## ${title}`, ...(list.length ? list : [none])];
  const text = [
    `# Possibly forgotten, ${time(now)}`, '', `Messages Warwick typed in the last ${hours} hours: ${all.length}. A card was named after ${named}, ${short} were only a few words, and ${missed.length} are listed.`, '', 'This sees only the Claude chats kept on this PC. Anything Warwick asked elsewhere is NOT here: the Hermes agents, GPT, or a chat on another machine.',
    ...part('No card named before Warwick wrote again', missed.map(a => `- ${time(a.at)}, ${a.chat.name}: ${a.chat.hidden ? '(private chat, words left out)' : clip(a.words)}`), 'None.'),
    ...part('Looks like more than one ask, but the replies name one card', several.map(a => `- ${time(a.at)}, ${a.chat.name}, ${a.card}: ${a.chat.hidden ? '(private chat, words left out)' : clip(a.words)}`), 'None.'),
    ...(orders ? part('Unverified card quotes attributed to Warwick and not in the decisions list', [...orderLines(), ...(passing.length ? [`(${passing.length} more are questions, or quoted in passing: ${[...new Set(passing.map(o => o.card.identifier))].join(', ')})`] : []), ...(orders.inRules ? [`(${orders.inRules} more match the house rules.)`] : [])], 'None.')
      : ['', '## Unverified card quotes attributed to Warwick and not in the decisions list', `NOT checked: ${ordersError}`]),
    ...(answers ? part('Answered, but in no decision note (whoever asked records it: decisions.mjs add <file> --approval <id>)', answers.map(a => `- ${time(a.at)}, ${a.yes ? 'yes' : 'no'}, ${a.cards.join(', ') || 'on no card'}${a.by ? `, asked by ${a.by}` : ''}, approval ${a.id}: ${a.title === null ? '(words left out: private, or its card could not be told)' : clip(a.title)}`), 'None.')
      : ['', '## Answered, but in no decision note', `NOT checked: ${answersError}`]),
    ...(yeses ? part('A yes that could be lost, by who asked', [...yeses.found.map(y => `- ${y.by}: ${y.card} ${y.why}. The yes: ${y.note}`), ...(yeses.unlinked.length ? [`(${yeses.unlinked.length} more don't say which card does the job: ${yeses.unlinked.join(', ')})`] : []), ...(yeses.loose ? [`(${yeses.loose.length} standing yeses ask for something and name no card, so nothing shows whether anyone did it: put the job's card on the note's card line. ${byOwner(yeses.loose, 'note')})`] : []), ...(yeses.found.length ? [HOW_CARRIED] : [])], 'None.')
      : ['', '## A yes that could be lost', `NOT checked: ${yesesError}`]),
    ...(merged ? part('All its work has merged, and nothing said since: close it, or say what is left', merged.map(m => `- ${m.card} (${m.status.replace('_', ' ')}, ${m.holder ?? 'nobody on it'}), merged ${time(Date.parse(m.merged))}`), 'None.')
      : ['', '## All its work has merged, and nothing said since', "NOT known: the board check's last pass has no list of them."]),
    ...(waits ? part('Waits set more than a day ahead', waits.filter(w => Date.parse(w.until) - Date.parse(w.set) > DAY + 60_000).sort((a, b) => a.until.localeCompare(b.until)).map(w => `- ${w.card} waits on ${w.on}, looked at again ${time(Date.parse(w.until))}, set ${time(Date.parse(w.set))}`), 'None.')
      : ['', '## Waits set more than a day ahead', "NOT known: the board check's last pass has no list of waits."]),
    ...(check ? part('What the board check found, by who it is for', [...check.found.map(f => `- ${f.tell}: ${f.says} (since ${time(Date.parse(f.since))})`), ...(check.error ? [`ITS LAST PASS FAILED, so this may be old: ${check.error}`] : []), `(From its pass at ${time(Date.parse(check.at))}.)`])
      : ['', '## What the board check found', "NOT known: the board check's last pass has no list."]),
    ...(unseen ? part('Closed tools, skills and guards never seen in use', unseen.cards.length ? [`${unseen.cards.length}, with nothing on the card that says where it was seen in use (looked at ${time(Date.parse(unseen.at))}): ${unseen.cards.join(', ')}`] : [], 'None.')
      : ['', '## Closed tools, skills and guards never seen in use', "NOT known: the board check's last pass has no list of them."]),
    ...(unproven ? part('Older cards, closed with no proof for a finish point', unproven.cards.length ? [`${unproven.cards.length}, closed since proof lines were first asked for on 25 December, but before anybody was told (looked at ${time(Date.parse(unproven.at))}): ${byOwner(unproven.cards, 'card')}`] : [], 'None.')
      : ['', '## Older cards, closed with no proof for a finish point', "NOT known: the board check's last pass has no list of them."]),
    ...(pages ? [
      ...part("Says something needs Warwick, with no source beside it (each line ends with what its owner does)", pages.needs.map(x => `- ${x.where}:${x.line} (${x.owner}): ${PRIVATE.test(x.owner) ? '(words left out)' : clip(x.says)} To do: ${adviceFor(x)}.`), 'None.'),
      ...part('Points to a file that is gone or retired', pages.dead.map(x => `- ${x.where}:${x.line} (${x.owner}): ${x.path} ${x.why}`), 'None.'),
      ...(pages.elsewhere?.length ? part('Not checked here: the page says its paths are on another machine', pages.elsewhere.map(x => `- ${x.where}:${x.line} (${x.owner}): ${x.path} (on the ${x.elsewhere})`)) : []),
      ...(pages.unread.length ? part('Rules and notes that could not be read', pages.unread.map(x => `- ${x.where}: ${x.why}`)) : []),
    ] : ['', '## Says something needs Warwick, with no source beside it', `NOT checked: ${pagesError}`]),
    ...(skills ? [
      ...part('Skills nobody uses, by owner: put each to use, or retire it', skills.idle.map(s => `- ${s.owner}: ${s.name}, ${s.unsure ? `can't tell: ${s.used ? `last use seen ${day(s.used)}` : 'no use seen'}, but ${s.unsure}` : s.used ? `last used ${day(s.used)}` : 'never used'} (added ${day(s.added)}${s.opened ? `; its file was opened in a Claude chat ${day(s.opened)}, which may only have been a check` : ''})`), 'None.'),
      '(Looked in the Claude and Codex chats kept on this PC. Chats on the Beast, and those of ChatGPT, Gemini and Hermes, can\'t be read here, so a skill used only there is listed too.)',
      ...skills.unread.map(u => `NOT all read: ${u.kind} chats (${u.bad}: ${u.why}).`),
    ] : ['', '## Skills nobody uses', `NOT checked: ${skillsError}`]),
    ...(board ? [
      ...part(`In progress, nothing for ${STILL_DAYS} days`, board.still.map(c => card(c, ` (last moved ${time(c.moved)})`)), 'None.'),
      ...part('Blocked, the longest first', [...board.blocked].sort((a, b) => since(a) - since(b)).map(c => card(c, ` | since ${since(c) ? time(since(c)) : 'a time the board does not say'}${on(c)}`)), 'None.'),
      ...part('Waiting on a person', board.theirs.map(c => card(c, ` (${c.status.replace('_', ' ')})`)), 'None.'),
    ] : ['', '## Cards', `The board could not be read, so stopped cards are NOT in this list: ${boardError}`]),
    ...(unread.length ? part('Chats that could not be read', unread.map(u => `- ${u.name}: ${u.why}`)) : []),
    ...part('Replies that named a card (not checked that it was the right one)', chats.filter(c => c.asks.some(a => a.card)).map(c => `- ${c.name}: ${c.asks.filter(a => a.card).map(a => `${time(a.at).slice(11)} ${a.card}`).join('; ')}`), 'None.'), '',
  ].join('\n');
  return { text, asked: all.length, missed: missed.length, several: several.length };
}

/** What Buzz needs to speak as this agent: its own sign-in for GitHub, unless one is set already, and its own Buzz name. */
export const speakAs = (name, env = {}) => ({ ...env, STAPLE_GH: env.STAPLE_GH ?? `node C:/ClaudeStuff/ClaudeHP/scripts/85-gh-as.mjs ${name} gh`, STAPLE_BUZZ_IDENTITY: `C:/Paperclip/Agents/${name}/buzz-identity.txt`, STAPLE_BUZZ_DIR: 'C:/ClaudeStuff/ClaudeHP/buzz-bell' });
export async function main(argv, { root = join(homedir(), '.claude', 'projects'), out = OUT, now = Date.now(), fetchImpl = fetch, env = process.env, say = console.log, decisions = DECISIONS, rules = RULES, sync = SYNC, post = null, look = null, idle = null } = {}) {
  const { flags, words } = parseArgs(argv, ['key', 'hours', 'tell']);
  const hours = Number(flags.hours ?? 24);
  if (words.length || !(hours > 0 && hours <= 24 * 14) || (flags.tell !== undefined && !/^[A-Za-z][A-Za-z0-9-]*$/.test(flags.tell))) throw new Error('usage: forgotten.mjs --key <your board key file> [--hours 24] [--tell <your own name>]');
  const file = join(out, 'settings.json'), settings = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const { chats, unread } = await readChats({ root, since: now - hours * 3_600_000, names: settings.names });
  let board = null, boardError = null, orders = null, ordersError = null, answers = null, answersError = null, yeses = null, yesesError = null, waits = null, merged = null, check = null, unseen = null, unproven = null, toldFrom = null, agents = [];
  try {
    const last = JSON.parse(readFileSync(sync, 'utf8')), found = Object.entries(last.findings ?? {}).map(([key, f]) => ({ ...f, key }));
    ({ waits = null, mergedOpen: merged = null, unseen = null, unproven = null } = last); toldFrom = last.off?.proofSince;
    if (last.findings && found.every(f => f.says)) check = { at: last.at, error: last.error, found: found.sort((a, b) => a.tell.localeCompare(b.tell) || a.since.localeCompare(b.since)) };
  } catch { /* the list says they aren't known */ }
  try {
    const url = parseBoardUrl(env.STAPLE_URL || settings.url || ''), token = readToken({ keyFile: flags.key, env });
    const get = async (path, what) => {
      const r = await fetchImpl(`${url}/api${path}`, { redirect: 'error', signal: AbortSignal.timeout(30_000), headers: { Authorization: `Bearer ${token}` } }), said = r.ok ? await r.json() : null;
      if (!said) throw new Error(`${what} gave HTTP ${r.status}`);
      return said;
    };
    const listOf = async (path, what) => { const list = await get(path, what); if (!Array.isArray(list)) throw new Error(`${what} didn't come as a list`); return list; };
    const comments = (c) => listOf(`/issues/${encodeURIComponent(c.id)}/comments`, `the comments of ${c.identifier}`);
    const cards = await listCards({ board: url, keyFile: flags.key, env, fetchImpl });
    board = await stoppedCards(cards, { now, comments });
    try { orders = await unrecorded(cards, { since: now - hours * 3_600_000, comments, decisions: readDecisions(decisions), rules: existsSync(rules) ? readFileSync(rules, 'utf8') : '' }); } catch (e) { ordersError = e.message; }
    try {
      const company = `/companies/${encodeURIComponent(cards[0]?.companyId ?? '')}`, cardsOf = a => listOf(`/approvals/${encodeURIComponent(a.id)}/issues`, 'the cards of a question');
      agents = await listOf(`${company}/agents`, "the board's agents");
      const approvals = await listOf(`${company}/approvals`, "the board's questions");
      answers = await unnamedAnswers({ approvals, agents, cards, decisions: readDecisions(decisions), cardsOf });
      const whole = async c => (c.descriptionTruncated ? get(`/issues/${encodeURIComponent(c.id)}`, `the text of ${c.identifier}`) : c);
      try { yeses = await yesesAdrift({ notes: readNotes(decisions), approvals, agents, cards, comments, whole, cardsOf, waits, now }); } catch (e) { yesesError = e.message; }
    } catch (e) { answersError = e.message; yesesError = e.message; }
  } catch (e) { boardError = e.message; ordersError = e.message; answersError = e.message; yesesError = e.message; }
  let pages = null, pagesError;
  if (look) try { pages = look(new Set(readNotes(decisions).map(n => n.id))); } catch (e) { pagesError = e.message; }
  let skills = null, skillsError;
  if (idle) try { skills = await idle(now); } catch (e) { skillsError = e.message; }
  const r = report({ chats, unread, board, boardError, pages, pagesError, skills, skillsError, check, unseen, unproven, orders, waits, ordersError, answers, answersError, yeses, yesesError, merged, now, hours });
  mkdirSync(out, { recursive: true });
  const to = join(out, `${new Date(now).toISOString().slice(0, 16).replace(':', '')}.md`);
  writeFileSync(to, r.text);
  const counts = `${r.missed} of ${r.asked} messages with no card named, ${r.several} that look like more than one ask. ${check && !check.error ? `${check.found.length} things the board check found.` : 'WHAT THE BOARD CHECK FOUND IS NOT KNOWN.'} ${unseen ? `${unseen.cards.length} closed tools never seen in use.` : 'TOOLS NEVER SEEN IN USE ARE NOT KNOWN.'} ${orders ? `${orders.lost.filter(o => o.order).length} unverified card quotes attributed to Warwick.` : 'THE DECISIONS LIST WAS NOT CHECKED.'} ${answers ? `${answers.length} answered questions in no decision note.` : 'ANSWERED QUESTIONS WERE NOT CHECKED.'} ${yeses ? `${new Set(yeses.found.map(y => y.note)).size} yeses that could be lost, ${yeses.unlinked.length} with no card named.` : 'YESES WERE NOT CHECKED.'} ${merged ? `${merged.length} open cards whose work has all merged.` : 'MERGED WORK IS NOT KNOWN.'} ${pages ? `${pages.needs.length} lines say something needs Warwick with no source, ${pages.dead.length} point to a file that is gone or retired.${pages.elsewhere?.length ? ` ${pages.elsewhere.length} pointers to another machine not checked.` : ''}${pages.unread.length ? ` ${pages.unread.length} RULES OR NOTES NOT READ.` : ''}` : look ? 'THE RULES AND NOTES WERE NOT CHECKED.' : ''} ${skills ? `${skills.idle.length} skills nobody seems to use.${skills.unread.length ? ` ${skills.unread.map(u => u.kind).join(' AND ')} CHATS NOT ALL READ FOR SKILLS.` : ''} ` : idle ? 'SKILLS WERE NOT CHECKED. ' : ''}${board ? `${board.still.length} cards still, ${board.blocked.length} blocked, ${board.theirs.length} waiting on a person.` : 'THE BOARD WAS NOT READ.'}${unread.length ? ` ${unread.length} CHATS NOT READ.` : ''} The list: ${to}`;
  say(counts);
  if (flags.tell) {
    const send = post ?? (text => buzz(speakAs(flags.tell, env)).say(STAPLE_ROOM, text));
    send(`@Marley the daily list of what may have been forgotten is ready. ${counts}`);
    // Each agent hears which lines are its own, and what to do. The words stay in the list.
    const tell = toTell(yeses?.found ?? [], toldFrom);
    const own = ownLines({ chats, orders, answers, yeses: tell, loose: yeses?.loose, merged, check, pages, skills, board, agents });
    if (own.length) send(`What today's list has under your name, and what to do about each:\n\n${own.join('\n\n')}${tell.length ? `\n\n${HOW_CARRIED}` : ''}`);
  }
  return board && orders && answers && yeses && !unread.length && (!look || (pages && !pages.unread.length)) && (!idle || (skills && !skills.unread.length)) ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const look = notes => lookThrough({ vault: 'C:/Vault', agents: 'C:/Paperclip/Agents', notes, github: args => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 60_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }) });
  const idle = now => idleSkills({ now, folder: 'C:/Vault/Skills', folders: { Claude: [join(homedir(), '.claude', 'projects')], Codex: ['sessions', 'archived_sessions'].map(d => join(homedir(), '.codex', d)) } });
  main(process.argv.slice(2), { look, idle }).then((code) => { process.exitCode = code; }, (e) => { console.error(`forgotten: ${e.message}`); process.exitCode = 2; });
}
