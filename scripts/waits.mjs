// GH-524: what a card is waiting for, read from one line on it, so a waiting job is picked up when its wait ends. Code only, no AI.
//
//   Waiting on <who, card, issue or PR>: <what for>. Looked at again on <30 December 2026, 18:00Z> if nothing has happened.
//
// The time is when to look again. It never says how long the work takes, so it comes last (Warwick, 29 Dec 2026). "Waiting on <who> until <when>: <why>", the older way, is read too, and "Waiting for" is the same as "Waiting on".
// If it happens sooner, the wait ends then.
//
// `brief.mjs wait` writes that line, a person can type it, and board-sync.mjs reads it every pass. It stands in a comment, or in the
// board's own field on a blocked card; the newest one counts, so the command writes any other wait that still stands again beside the new one. A question to Warwick that is open in the Staple App needs no time. Nobody chases Warwick.
import { REPO, parseTarget } from './programme.mjs';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const WHEN = `\\d{4}-\\d{2}-\\d{2}(?:(?:T|,? )\\d{1,2}:\\d{2}(?::\\d{2}(?:\\.\\d+)?)? ?Z)?|\\d{1,2} [A-Za-z]{3,9}(?: \\d{4})?(?:,? \\d{1,2}:\\d{2} ?Z)?`;
// A quoted line (">") is somebody else's, or an old one, so it never counts.
const START = '^[\\s*_-]*(?:unblock owner:[^\\n]{1,60}?\\.\\s*)?waiting (?:on|for)\\s+';
const DATED = new RegExp(`${START}([^\\n]+?)\\s+until\\s+(${WHEN})\\s*[*_]*:[*_]*\\s*\\S`, 'i'), WARWICK = new RegExp(`${START}Warwick\\b`, 'i');
const AGAIN = new RegExp(`${START}([^\\n]+?)\\s*[*_]*:[*_]*\\s+\\S[^\\n]*\\blooked at again (?:on|at) (${WHEN})(?![\\w:])`, 'i');
// "Waiting on Warwick, with no question: STA-1 (Fern), STA-2 (Moss)" is a list of other cards' waits, not this card's.
const OTHERS = /:[\s*_]*[A-Z][A-Z0-9]{1,5}-\d+\b[^\n]*\b[A-Z][A-Z0-9]{1,5}-\d+\b/;
const HALF_YEAR = 182 * 86_400_000;

/** A date as people write it, in UTC. With no year, the one that puts it nearest to `now`; with no time, the end of that day. Null if it isn't a real date. */
export function readWhen(text, now = Date.now()) {
  const s = String(text ?? '').trim(), iso = /^(\d{4})-(\d{2})-(\d{2})(?:(?:T|,? )(\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)? ?Z)?$/i.exec(s);
  const said = !iso && /^(\d{1,2}) ([a-z]{3,9})(?: (\d{4}))?(?:,? (\d{1,2}):(\d{2}) ?Z)?$/i.exec(s);
  if (!iso && !said) return null;
  const month = iso ? Number(iso[2]) - 1 : MONTHS.findIndex(m => m.toLowerCase().startsWith(said[2].toLowerCase())), day = Number(iso ? iso[3] : said[1]);
  const [hour, minute] = (iso ? iso.slice(4, 6) : said.slice(4, 6)).map(x => (x === undefined ? null : Number(x)));
  if (month < 0 || minute > 59) return null;
  const at = year => { const d = new Date(Date.UTC(year, month, day, hour ?? 23, minute ?? 59)); return d.getUTCMonth() === month && d.getUTCDate() === day ? d.getTime() : null; };
  if (iso || said[3]) return at(Number(iso ? iso[1] : said[3]));
  const year = new Date(now).getUTCFullYear();
  return [year, year + 1, year - 1].map(at).find(t => t !== null && Math.abs(t - now) <= HALF_YEAR) ?? null;
}
export const sayWhen = ms => { const d = new Date(ms); return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${d.toISOString().slice(11, 16)}Z`; };

const refOf = (repo, number) => `${repo.split('/')[1]}#${number}`;
/** Who or what a wait names, split into its parts: Warwick, one of our agents, a card, an issue or PR, or words that name none of them. */
export function readOn(text, agents) {
  const longest = [...agents].sort((a, b) => b.name.length - a.name.length);
  return String(text ?? '').split(/,|&|\band\b/i).map(x => x.replace(/[*_`()[\]]/g, ' ').trim().replace(/^@/, '')).filter(Boolean).map(name => {
    const url = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d+)/i.exec(name), gh = /^GH-(\d+)$/i.exec(name);
    const target = url ? parseTarget(`${url[1]}#${url[2]}`) : gh ? { repo: REPO, number: Number(gh[1]) } : name.includes('#') ? parseTarget(name) : null;
    if (target) return { kind: 'github', name: refOf(target.repo, target.number), ...target };
    if (/^[A-Z][A-Z0-9]*-\d+$/i.test(name)) return { kind: 'card', name: name.toUpperCase() };
    const begins = who => new RegExp(`^${who.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'i').test(name);
    if (begins('Warwick')) return { kind: 'warwick', name: 'Warwick' };
    const agent = longest.find(a => begins(a.name));
    return agent ? { kind: 'agent', name: agent.name, id: agent.id } : { kind: 'unknown', name: name.slice(0, 40) };
  });
}

/** Every wait written in one piece of text. `key` is the same however the same wait is written. */
export function readWaits(text, agents, now) {
  return String(text ?? '').split(/\r?\n/).flatMap(line => {
    const m = AGAIN.exec(line) ?? DATED.exec(line), until = m ? readWhen(m[2], now) : null;
    if (until !== null) { const on = readOn(m[1], agents); return on.length ? [{ on, until, line: line.trim(), key: `${on.map(o => o.name).join('+')} ${new Date(until).toISOString()}` }] : []; }
    return WARWICK.test(line) && !OTHERS.test(line) ? [{ on: [{ kind: 'warwick', name: 'Warwick' }], until: null, line: line.trim(), key: 'Warwick' }] : [];
  });
}

const newest = list => list.reduce((a, b) => (b.at > (a?.at ?? -1) ? b : a), null);
/** The waits that count on a card now: the newest comment with one, or the board's field on a blocked card if that was set later. */
export function waitsOf({ card, comments, activity = [], agents, now }) {
  const said = newest(comments.filter(c => !c.deletedAt).map(c => ({ at: Date.parse(c.createdAt), by: c.authorAgentId ?? null, waits: readWaits(c.body, agents, now) })).filter(x => x.waits.length));
  const action = card.status === 'blocked' ? String(card.unblockDescriptor?.action ?? '').trim() : '';
  if (!action) return said;
  const set = newest(activity.filter(a => a.details?.changes?.unblockDescriptor).map(a => ({ at: Date.parse(a.createdAt), by: a.agentId ?? null })));
  const field = { at: set?.at ?? (Date.parse(card.blockedTransitionAt) || 0), by: set?.by ?? null, waits: readWaits(action, agents, now) };
  // A field set later with no wait in it still replaces an older comment's wait.
  return said && said.at > field.at ? said : field.waits.length ? field : null;
}

/** When somebody last moved this card from one status to another. Making the card isn't a move. */
export const movedAt = activity => activity.filter(a => a.details?.status && a.details._previous?.status && a.details.status !== a.details._previous.status)
  .map(a => Date.parse(a.createdAt)).reduce((a, b) => Math.max(a, b), 0);

const finished = new Set(['done', 'cancelled']);
/** When the card, issue or PR a wait names was finished, as { at, how }, or null while it isn't. An agent's part ends when they write on the card
 *  after the wait was set, unless the card is their own. One that can't be read isn't finished: the wait's own
 *  time still ends it. */
export function endOf(on, { cards = [], issuesByRepo = {}, github: gh, log = console.log, card, comments = [], since }) {
  if (on.kind === 'agent') {
    const wrote = on.id === card?.assigneeAgentId ? [] : comments.filter(c => !c.deletedAt && c.authorAgentId === on.id && Date.parse(c.createdAt) > since).map(c => Date.parse(c.createdAt));
    return wrote.length ? { at: Math.max(...wrote), how: 'who has written on it since' } : null;
  }
  if (on.kind === 'card') {
    const c = cards.find(x => x.identifier === on.name);
    return c && finished.has(c.status) ? { at: Date.parse(c.completedAt ?? c.cancelledAt ?? c.updatedAt), how: c.status } : null;
  }
  if (on.kind !== 'github') return null;
  let i = issuesByRepo[on.repo]?.find(x => x.number === on.number);
  try { i ??= gh?.item(on.repo, on.number); } catch (e) { log(`Couldn't read ${on.name}, which a card waits for: ${String(e.message).split('\n')[0].slice(0, 120)}`); }
  return i?.state === 'closed' ? { at: Date.parse(i.closed_at) || 0, how: i.pull_request ? (i.pull_request.merged_at ? 'merged' : 'closed without merging') : 'closed' } : null;
}

/** Which of our agents a comment calls by name ("@Silas"), leaving out what is quoted or in code, and "@scope/package". */
export function namedIn(text, agents) {
  let rest = String(text ?? '').replace(/```[\s\S]*?(?:```|$)/g, ' ').replace(/`[^`\n]*`/g, ' ').replace(/^\s*>.*$/gm, ' ');
  const found = [];
  for (const a of [...agents].sort((x, y) => y.name.length - x.name.length)) {
    const re = new RegExp(`(?<![\\w@/.])@${a.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w/-])`, 'gi');
    if (rest.search(re) >= 0) { found.push(a); rest = rest.replace(re, ' '); }
  }
  return found;
}
