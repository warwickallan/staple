// "Already known" in a job's brief (GH-517): what Warwick has already decided, and what we have already found, about the card in hand.
// It asks Staple's Brain through the Brain's own asking tool, with the reader's own key. It only reads, and no model is called.
//
// It is for Staple's own open cards, read by Staple's own agents. For a private card, another company's or CAP's, nothing is asked and
// nothing is said. A Brain that is off or slow is named as not read, and never holds a brief up by more than a few seconds.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_BRAIN = 'C:/Paperclip/Projects/brain';
// A brief at start-up has nine seconds for everything (card-brief.mjs), so the asking gets what the board and GitHub left of `inAll`.
// Somebody who asks for a brief by hand has no such limit, so there the Brain gets the time it needs: it answers in 1 to 7 seconds, and was given up on after 4.5.
export const KNOWN_LIMITS = Object.freeze({ inAll: 6_500, ask: 4_500, askByHand: 20_000, least: 1_000, spare: 900, outcome: 600, line: 230, margin: 2_500, words: 1_500, short: 170, shown: 3 });
/** How many items to show: every one, or no part at all. A number shows that many. */
export const ALREADY_KNOWN_LINES = Object.freeze({ all: Infinity, none: -1 });
const flat = v => String(v ?? '').replace(/\s+/g, ' ').trim();

/** Whether Staple's Brain may be asked about this card. Anything that can't be told counts as no.
 * `openAbove`: every card this one sits under was read, and may be asked about too. Most cards made from another are open, and so is what they came from. */
export function mayAsk({ card, project, projectUnread = false, linkedRepo = null, openAbove = false, me }) {
  if (!/^STA-\d+$/.test(card?.identifier ?? '') || !card.companyId || card.companyId !== me?.companyId) return false;
  if (card.visibility !== 'open' || card.privacyRootIssueId || (card.privacyParentIssueId && openAbove !== true) || projectUnread) return false;
  // CAP keeps to its own rules: its project, its repo, a title like "cap#6", or the word on a card in no project (as in sitrep.mjs).
  return !(/^cap$/i.test(flat(project?.name)) || /\/cap$/i.test(linkedRepo ?? '') || /^\s*cap#\d/i.test(card.title ?? '') || (!card.projectId && /\bcap\b/i.test(`${card.title} ${card.description ?? ''}`)));
}

/** Whether every card above this one may be asked about, read one at a time with `read(id)`. One that is private, CAP's, another company's or can't be read makes it no. */
export async function allOpenAbove({ card, me, read, repoOf = () => null, most = 5 }) {
  try {
    for (let id = card?.privacyParentIssueId, n = 0; id; n++) {
      if (n >= most) return false;
      const up = await read(id);
      if (up?.id !== id || !mayAsk({ card: up, project: up.project, projectUnread: Boolean(up.projectId && !up.project), linkedRepo: repoOf(up), openAbove: true, me })) return false;
      id = up.privacyParentIssueId;
    }
    return true;
  } catch { return false; }
}

/** The question: the card's title without its issue number, then the outcome. */
export const questionFor = (title, outcome) => [flat(title).replace(/^GH-\d+:\s*/i, ''), flat(outcome).slice(0, KNOWN_LIMITS.outcome)].filter(Boolean).join(' ').replace(/^[-\s]+/, '');

/** Asks the tool in the Brain's folder. It runs beside the brief, so nothing it gets stuck on can hold the brief. */
export function askBrain({ question, who, ms, env, run = execFile, fileExists = existsSync }) {
  const tool = join(env.STAPLE_BRAIN_DIR?.trim() || DEFAULT_BRAIN, 'src/bin/ask-staple.mjs');
  if (!fileExists(tool)) return Promise.reject(new Error("this machine has no copy of the Brain's asking tool. STAPLE_BRAIN_DIR says where it is"));
  // The tool needs its own key file and nothing else of ours.
  const { STAPLE_BOARD_KEY: _a, PAPERCLIP_API_KEY: _b, STAPLE_GH_TOKEN: _c, ...rest } = env;
  return new Promise((resolve, reject) => {
    run(process.execPath, [tool, '--as', who, '--known', '--within', String(ms / 1000), question], { env: rest, timeout: ms + KNOWN_LIMITS.spare, killSignal: 'SIGKILL', windowsHide: true, maxBuffer: 1_000_000 }, (err, stdout) => {
      if (err) return reject(new Error(err.killed ? "Staple's Brain didn't answer in time" : "Staple's Brain couldn't be asked: its tool gave an error"));
      try { resolve(JSON.parse(stdout)); } catch { reject(new Error("Staple's Brain gave an answer that couldn't be read")); }
    });
  });
}

/**
 * Warwick's decisions nearest the job by their words alone, for when the Brain is off, slow or can't compare them (staple#435). They are files on this
 * PC, so this needs no Brain, key or model. It uses the Brain's own reading of the list, so what was replaced or has ended is never shown as holding.
 */
export async function decisionsByWords({ question, env, now = Date.now(), load = f => import(pathToFileURL(join(env.STAPLE_BRAIN_DIR?.trim() || DEFAULT_BRAIN, 'src/core', f)).href) }) {
  const D = await load('decisionRegister.mjs'), { sortDecisions } = await load('whatHolds.mjs'), dir = await D.folderHere(env.DECISIONS_DIR, 'Decisions');
  if (!dir) throw new Error('no list here');
  const { notes } = await D.readRegister(dir, { now });
  if (!notes.length) throw new Error('nothing in the list');
  return sortDecisions(notes, D.nearestFirst({ items: D.textsOf(notes), question }).ids).now.slice(0, KNOWN_LIMITS.shown).map(n => {
    const provenanceMark = (D.decisionProvenanceMark ?? D.quotedMark)?.(n);
    return { answer: n.answer, state: D.stateOf(n), date: n.date.slice(0, 10), title: n.question, says: n.words, covers: n.covers, not: n.not, for: n.for, partly: (n.partly ?? []).map(D.partLine), source: n.id,
      ...(provenanceMark ? { provenanceMark } : {}) };
  });
}

/** { now, found, history, unread, more } for the brief, or null when this card isn't one to ask about. It never throws.
 * `byWords`: `now` was found by its words alone. `asked`: whether the Brain answered, and in how long. `within`: how long the whole brief may take. */
export async function alreadyKnownAbout({ outcome, env = process.env, ask = askBrain, words = decisionsByWords, spentMs = 0, patient = false, within = null, ...about }) {
  if (!mayAsk(about)) return null;
  const who = String(about.me.name ?? ''), question = questionFor(about.card.title, outcome), inAll = within ? within - KNOWN_LIMITS.margin : KNOWN_LIMITS.inAll;
  const ms = patient && !within ? KNOWN_LIMITS.askByHand : Math.min(patient || within ? KNOWN_LIMITS.askByHand : KNOWN_LIMITS.ask, inAll - Math.max(0, spentMs));
  const more = `node ${(env.STAPLE_BRAIN_DIR?.trim() || DEFAULT_BRAIN).replace(/\\/g, '/')}/src/bin/ask-staple.mjs --as ${who} "<your question>"`;
  // Not "nothing is known": it wasn't asked. The command has the question in it, so asking by hand is one paste.
  const empty = { now: [], found: [], history: [], more: more.replace('<your question>', () => questionFor(about.card.title).replace(/["`$\\]/g, '') || '<your question>'), failed: true };
  if (!question || !/^[A-Za-z][A-Za-z0-9-]*$/.test(who)) return { ...empty, unread: ["Staple's Brain: this seat's name or this card's title can't be used to ask it"] };
  const began = Date.now(), asked = answered => ({ asked: { answered, ms: Date.now() - began } });
  // The decisions are never left out because the Brain was slow: then they are found by their words.
  const fallBack = async (known, timing) => {
    let timer;
    try {
      const now = await Promise.race([words({ question, env }), new Promise((_, no) => { timer = setTimeout(() => no(new Error('late')), KNOWN_LIMITS.words); })]);
      return { ...known, now, byWords: true, ...timing };
    } catch { return { ...known, unread: [...known.unread, "Warwick's decisions, by their words either: the list couldn't be read from here"], gap: true, ...timing }; } finally { clearTimeout(timer); }
  };
  if (ms < KNOWN_LIMITS.least) return fallBack({ ...empty, unread: ["Staple's Brain: the board and GitHub took too long to leave time for it"] }, { asked: { answered: false, ms: 0 } });
  try {
    const r = await ask({ question, who, ms, env }), list = v => (Array.isArray(v) ? v.filter(x => x && typeof x === 'object') : null);
    const got = { now: list(r?.now), found: list(r?.found), history: list(r?.history), unread: Array.isArray(r?.unread) ? r.unread.map(flat).filter(Boolean) : null };
    if (Object.values(got).includes(null)) return fallBack({ ...empty, unread: ["Staple's Brain gave an answer that couldn't be read"] }, asked(false));
    // The tool answers for itself even when the Brain didn't, and says so in what wasn't read.
    const replied = !got.unread.some(u => /can't be reached|refused:|\bno key\b|\bkey file\b|is not a key|was not from/.test(u));
    // It can answer and still not have compared the decisions, or not have had the list.
    return !got.now.length && got.unread.some(u => /^Warwick's decisions/.test(u)) ? fallBack({ ...got, more: empty.more, gap: true }, asked(replied)) : { ...got, more, ...asked(replied) };
  } catch (e) { return fallBack({ ...empty, unread: [flat(e?.message) || "Staple's Brain couldn't be asked"] }, asked(false)); }
}

const BY_WORDS = "Warwick's decisions that hold, found by their words alone, so they may not be about this and one that says it another way may be missing:";
const decisionQuote = (text, max, { provenanceMark }) => {
  const mark = typeof provenanceMark === 'string' ? flat(provenanceMark) : '';
  return { quote: text, max, ...(mark ? { suffix: `(${mark})` } : {}) };
};
/** The least a start may show of it, for when the rest has no room: the nearest decisions, a line each, then what to run. */
export function shortKnown({ now, more, failed, gap, byWords }, items = KNOWN_LIMITS.shown) {
  if (!now.length && !failed && !gap) return ["7. Warwick's decisions: the list was read, and none in it is plainly about this job."];
  const shown = now.slice(0, items);
  const heading = !now.length ? `Warwick's decisions: ${byWords ? 'none shares a word with this job, and they were searched by words alone.' : 'NOT READ.'}` : byWords ? BY_WORDS : "Warwick's decisions that hold, nearest first (open one before you rely on it):";
  return [`7. ${heading}`,
    ...shown.map(x => decisionQuote(`${x.date} ${flat(x.answer).toUpperCase()} (${flat(x.state)}): ${flat(x.title)}`.slice(0, KNOWN_LIMITS.short) + ` | ${flat(x.source)}`, KNOWN_LIMITS.short + 90, x)),
    ...(shown.length < now.length ? [`   [cut to fit: ${now.length - shown.length} more not shown]`] : []), `   Before you start, ask it yourself: ${more}`];
}

/** The part as lines. What came from elsewhere is `{ quote, max }`, for brief.mjs to quote as it does everything else. `items`: how many to show, best first. */
export function knownLines({ now, found, history, unread, more, failed, gap, byWords }, items = ALREADY_KNOWN_LINES.all) {
  const lines = ['7. Already known about this (sources, not a yes; open one before you rely on it):'], total = now.length + found.length + history.length;
  let left = items;
  const quote = (text, max = KNOWN_LIMITS.line) => ({ quote: flat(text), max });
  const put = (heading, list, each) => { const shown = list.slice(0, Math.max(0, left)); left -= shown.length; if (shown.length) lines.push(`   ${heading}`, ...shown.flatMap(each)); };
  const parts = x => (x.partly ?? []).map(p => quote(`HISTORY, ${p}`));
  put(byWords ? BY_WORDS : "Warwick's decisions that hold, nearest first:", now, x => [
    quote(`${x.date} ${flat(x.answer).toUpperCase()} (${flat(x.state)}): ${flat(x.title)}`), decisionQuote(`Warwick said: "${flat(x.says)}"`, KNOWN_LIMITS.line, x), quote(`Covers: ${flat(x.covers)}${x.not ? ` | Not: ${flat(x.not)}` : ''}`, 420),
    ...(x.for && !/^everyone$/i.test(flat(x.for)) ? [quote(`For: ${flat(x.for)}`)] : []), ...parts(x), quote(`Source: ${flat(x.source)}`)]);
  put('Reports, lessons and earlier jobs:', found, x => [quote(`${x.date ?? 'no date'}, ${flat(x.kind)}: ${flat(x.title)}`), quote(x.says), ...parts(x), ...(x.newer ? [quote(`There is a newer report on the same card, from ${x.newer}`)] : []), quote(`Source: ${flat(x.source)}`, 400)]);
  put('Replaced or ended: history, not an answer:', history, x => [decisionQuote(`${x.date ?? 'no date'} (${flat(x.state)}): ${flat(x.title)} | Source: ${flat(x.source)}`, 400, x)]);
  if (!total) lines.push(unread.length ? '   Nothing found in what could be read.' : "   Nothing close to this job was found. Open cards aren't searched.");
  if (total > items) lines.push(`   [cut to fit: ${total - Math.max(0, items)} more not shown]`);
  if (unread.length) lines.push('   NOT READ:', ...unread.map(u => quote(u, 300)));
  lines.push(`   ${failed || gap ? 'Ask it yourself before you start' : 'Ask more'}: ${more}`);
  return lines;
}
