// "Already known" in a job's brief (GH-517): what Warwick has already decided, and what we have already found, about the card in hand.
// It asks Staple's Brain through the Brain's own asking tool, with the reader's own key. It only reads, and no model is called.
//
// It is for Staple's own open cards, read by Staple's own agents. For a private card, another company's or CAP's, nothing is asked and
// nothing is said. A Brain that is off or slow is named as not read, and never holds a brief up by more than a few seconds.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const DEFAULT_BRAIN = 'C:/Paperclip/Projects/brain';
// A brief at start-up has nine seconds for everything (card-brief.mjs), so the asking gets what the board and GitHub left of `inAll`.
// Somebody who asks for a brief by hand has no such limit, so there the Brain gets the time it needs: it answers in 1 to 7 seconds, and was given up on after 4.5.
export const KNOWN_LIMITS = Object.freeze({ inAll: 6_500, ask: 4_500, askByHand: 20_000, least: 1_000, spare: 900, outcome: 600, line: 230 });
/** How many items to show: every one, or no part at all. A number shows that many. */
export const ALREADY_KNOWN_LINES = Object.freeze({ all: Infinity, none: -1 });
const flat = v => String(v ?? '').replace(/\s+/g, ' ').trim();

/** Whether Staple's Brain may be asked about this card. Anything that can't be told counts as no. */
export function mayAsk({ card, project, projectUnread = false, linkedRepo = null, me }) {
  if (!/^STA-\d+$/.test(card?.identifier ?? '') || !card.companyId || card.companyId !== me?.companyId) return false;
  if (card.visibility !== 'open' || card.privacyRootIssueId || card.privacyParentIssueId || projectUnread) return false;
  // CAP keeps to its own rules: its project, its repo, a title like "cap#6", or the word on a card in no project (as in sitrep.mjs).
  return !(/^cap$/i.test(flat(project?.name)) || /\/cap$/i.test(linkedRepo ?? '') || /^\s*cap#\d/i.test(card.title ?? '') || (!card.projectId && /\bcap\b/i.test(`${card.title} ${card.description ?? ''}`)));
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

/** { now, found, history, unread, more } for the brief, or null when this card isn't one to ask about. It never throws. */
export async function alreadyKnownAbout({ outcome, env = process.env, ask = askBrain, spentMs = 0, patient = false, ...about }) {
  if (!mayAsk(about)) return null;
  const who = String(about.me.name ?? ''), question = questionFor(about.card.title, outcome), ms = patient ? KNOWN_LIMITS.askByHand : Math.min(KNOWN_LIMITS.ask, KNOWN_LIMITS.inAll - Math.max(0, spentMs));
  const more = `node ${(env.STAPLE_BRAIN_DIR?.trim() || DEFAULT_BRAIN).replace(/\\/g, '/')}/src/bin/ask-staple.mjs --as ${who} "<your question>"`;
  // Not "nothing is known": it wasn't asked. The command has the question in it, so asking by hand is one paste.
  const empty = { now: [], found: [], history: [], more: more.replace('<your question>', () => questionFor(about.card.title).replace(/["`$\\]/g, '') || '<your question>'), failed: true };
  if (!question || !/^[A-Za-z][A-Za-z0-9-]*$/.test(who)) return { ...empty, unread: ["Staple's Brain: this seat's name or this card's title can't be used to ask it"] };
  if (ms < KNOWN_LIMITS.least) return { ...empty, unread: ["Staple's Brain: the board and GitHub took too long to leave time for it"] };
  try {
    const r = await ask({ question, who, ms, env }), list = v => (Array.isArray(v) ? v.filter(x => x && typeof x === 'object') : null);
    const got = { now: list(r?.now), found: list(r?.found), history: list(r?.history), unread: Array.isArray(r?.unread) ? r.unread.map(flat).filter(Boolean) : null };
    return Object.values(got).includes(null) ? { ...empty, unread: ["Staple's Brain gave an answer that couldn't be read"] } : { ...got, more };
  } catch (e) { return { ...empty, unread: [flat(e?.message) || "Staple's Brain couldn't be asked"] }; }
}

/** The part as lines. What came from elsewhere is `{ quote, max }`, for brief.mjs to quote as it does everything else. `items`: how many to show, best first. */
export function knownLines({ now, found, history, unread, more, failed }, items = ALREADY_KNOWN_LINES.all) {
  const lines = ['7. Already known about this (sources, not a yes; open one before you rely on it):'], total = now.length + found.length + history.length;
  let left = items;
  const quote = (text, max = KNOWN_LIMITS.line) => ({ quote: flat(text), max });
  const put = (heading, list, each) => { const shown = list.slice(0, Math.max(0, left)); left -= shown.length; if (shown.length) lines.push(`   ${heading}`, ...shown.flatMap(each)); };
  const parts = x => (x.partly ?? []).map(p => quote(`HISTORY, ${p}`));
  put("Warwick's decisions that hold, nearest first:", now, x => [
    quote(`${x.date} ${flat(x.answer).toUpperCase()} (${flat(x.state)}): ${flat(x.title)}`), quote(`Warwick said: "${flat(x.says)}"`), quote(`Covers: ${flat(x.covers)}${x.not ? ` | Not: ${flat(x.not)}` : ''}`, 420),
    ...(x.for && !/^everyone$/i.test(flat(x.for)) ? [quote(`For: ${flat(x.for)}`)] : []), ...parts(x), quote(`Source: ${flat(x.source)}`)]);
  put('Reports, lessons and earlier jobs:', found, x => [quote(`${x.date ?? 'no date'}, ${flat(x.kind)}: ${flat(x.title)}`), quote(x.says), ...parts(x), ...(x.newer ? [quote(`There is a newer report on the same card, from ${x.newer}`)] : []), quote(`Source: ${flat(x.source)}`, 400)]);
  put('Replaced or ended: history, not an answer:', history, x => [quote(`${x.date ?? 'no date'} (${flat(x.state)}): ${flat(x.title)} | Source: ${flat(x.source)}`, 400)]);
  if (!total) lines.push(unread.length ? '   Nothing found in what could be read.' : "   Nothing close to this job was found. Open cards aren't searched.");
  if (total > items) lines.push(`   [cut to fit: ${total - Math.max(0, items)} more not shown]`);
  if (unread.length) lines.push('   NOT READ:', ...unread.map(u => quote(u, 300)));
  lines.push(`   ${failed ? 'Ask it yourself before you start' : 'Ask more'}: ${more}`);
  return lines;
}
