#!/usr/bin/env node
// GH-497: "where are we?" One true answer, joined from the board, GitHub, live and the questions waiting. Code only, no AI.
//
//   node scripts/sitrep.mjs --as <you> [--since 2026-12-27T09:00Z] [--cockpit <its folder>]
//
// `--as` finds your own board key in your own folder; `--key <file>` names the file instead. Only ever use your own name.
// `--as` also reads GitHub as you, through your own GitHub app, and as plain `gh` for a repo your app isn't on.
// Since yesterday morning, unless told otherwise. It only reads. It uses the cockpit's own readers, from the cockpit's folder on
// the HP, with your own board key, so the two always agree. Put what it prints into plain words for Warwick, and keep every
// "unknown". It can hold private titles: never paste it into GitHub, an issue or Buzz.
//
// "Merged" is GitHub's word, "live" is the running app's own commit, and "proven" is a finished card with a proof line that
// brief.mjs accepts for every point. None of them is ever worked out from another.
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from './ask-warwick.mjs';
import { approvalDecisionAt, ownKey, parseBoardUrl, readToken } from './board-read.mjs';
import { holderSays } from './board-sync.mjs';
import { extractGitHubIssueRef, extractPointProofs, pointsFor } from './brief.mjs';
import { GH_AS, inApp, REPO, REPOS } from './programme.mjs';

export const COCKPIT = 'C:/Paperclip/Agents/Keel/work/cockpit', MAP = 6;
const HOUR = 3_600_000, PAGE = 1000, CAP_CARD = 'A CAP card';
const USAGE = 'usage: sitrep.mjs --as <you> (or --key <your board key file>) [--since <date and time>] [--cockpit <its folder>]';
/** CAP keeps to a number and a link on the board, and Commercial has its own board, so neither repo is read here. Said in the answer. */
const UNREAD_REPOS = ['FusionOSv2/cap', 'FusionOSv2/commercial'];
/** An asker can report that their question was answered elsewhere or is no longer needed. */
const SETTLED = /^[\s*_]*(?:(?:already answered|no longer needed)[\s*_]*:|overtaken[\s*_]*[:,.])[\s*_]*/i;
/** Read straight from the repo, so a merge puts it in use. Everything else outside the app (JARVIS, Honey Badger) is installed by hand. */
const FROM_REPO = /^(?:scripts|docs|skills|\.github)\/|\.md$|\.test\.[cm]?[jt]sx?$/;
/** Commercial has its own board. An agent with a seat there keeps that key here, in its own folder. */
const COMMERCIAL = { prefix: 'COM', names: ['commercial/claim-response.json', 'commercial/com-key.json'] };
/** A Commercial card nothing is read from while its test is being marked (Marley, 30 Dec 2026). */
const CLOSED_CARDS = new Set(['COM-38']);
const ORDER = /^- \*\*((?:First|Second|Third|Fourth|Fifth|Sixth|Seventh|Eighth|Ninth|Tenth) in the order\b.*?)\*\*\s*(.*)$/;

// Only a standalone observation is passive; mixed instructions still need attention.
const passiveProof = (s) => {
  const wait = flat(s).replace(/^unblock owner:\s*[^.;]+\s*[.;]\s*/i, '').replace(/^waiting on warwick(?: until [^:]+)?:\s*/i, '');
  if (/^(?:to be |will be |is )?(?:proved|proven|verified)(?: when| once) warwick (?:next |subsequently )?(?:uses|tries) (?:it|this)(?:\s*[.!])?$/i.test(wait)) return true;
  // Ordinary use is passive only when the rest is limited to preparation, no-chase and follow-up.
  if (/^[^.?!]+\bin ordinary use[.]?(?:\s*it needs app version there first[.])?(?:\s*nobody chases warwick for it[.])?(?:\s*marley tells keel when one comes in[.])?(?:\s*looked at again on [^.?!]+[.])?$/i.test(wait) && !/\b(?:must|should|please|needs to|asked to|required to|asks? warwick to|warwick (?:opens|presses|signs|approves|installs|turns|connects))\b/i.test(wait)) return true;
  // A natural-use wait can say explicitly that nobody is asking Warwick to try it.
  // Limit the surrounding sentences so an additional instruction is never hidden.
  return /^warwick (?:using|uses) [^.?!]+[.]\s*(?:everything built for it is live and checked[.]\s*)?nobody asks warwick to try it[.](?:\s*looked at again on [^.?!]+ if nothing has happened[.])?$/i.test(wait);
};
const flat = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const clip = (s, n = 220) => { const t = flat(s); return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t; };
const clock = (t, how) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hourCycle: 'h23', hour: '2-digit', minute: '2-digit', ...how }).format(new Date(t)).replace(',', '');
const when = (t) => clock(t, { day: 'numeric', month: 'short' });
const askerNoteFacts = (note, name, quiet) => [
  `marked settled in a note by ${name ?? 'the asker'}`,
  quiet ? null : `"${clip(note.body)}"`,
  when(note.createdAt),
];
const day = (t) => clock(t, { year: 'numeric', month: 'short', day: 'numeric', hour: undefined, minute: undefined });
const list = (v, what) => { if (!Array.isArray(v)) throw new Error(`${what} gave no list`); return v; };

const run = (file, args) => new Promise((yes, no) => {
  execFile(file, args, { windowsHide: true, timeout: 60_000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: '1' } }, (e, out) => (e ? no(new Error('GitHub didn\'t answer')) : yes(out)));
});

/** Reads GitHub as `me`, through the agents' own GitHub apps (85-gh-as.mjs), and as plain `gh` where that agent has none for the repo. Eight
 *  at a time, as each read is a program or two of its own. */
export function ghFor(me = null, { exec = run, helper = GH_AS, there = existsSync } = {}) {
  const queue = [], plain = new Map(); let busy = 0;
  const turn = async (job) => {
    if (busy >= 8) await new Promise(go => queue.push(go)); else busy++;
    try { return await job(); } finally { const go = queue.shift(); if (go) go(); else busy--; }
  };
  return (args) => turn(async () => {
    const at = args.indexOf('--repo'), repo = at < 0 ? /^repos\/([^/]+\/[^/]+)\//.exec(args[1] ?? '')?.[1] : args[at + 1];
    if (!me || !repo || plain.get(repo) || !there(helper)) return exec('gh', args);
    try { return await exec(process.execPath, [helper, me, '--repo', repo, 'gh', ...args]); } catch {
      const out = await exec('gh', args);
      plain.set(repo, true);   // only once plain gh has answered: if neither can, each read says so itself
      return out;
    }
  });
}

/** GETs only. What goes wrong is said without the address or the key. */
export function boardGet({ url, token, fetchImpl = fetch }) {
  return async (path) => {
    let r;
    try { r = await fetchImpl(`${url}/api${path}`, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(30_000), headers: { Authorization: `Bearer ${token}` } }); } catch { throw new Error('the board didn\'t answer'); }
    if (!r.ok) throw new Error(`the board answered ${r.status}`);
    return r.json().catch(() => { throw new Error('the board gave an answer that makes no sense'); });
  };
}

/** An asker note can settle the waiting list entry only. A later note reopens that entry unless it also marks it settled. */
export function settledBy(askerId, notes) {
  const said = notes.filter(n => !n.deletedAt && flat(n.body)).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)), last = said[0];
  if (!last) return { note: null, settled: false };
  const word = askerId && said.find(n => n.authorAgentId === askerId && SETTLED.test(n.body)), settled = Boolean(word) && said.slice(0, said.indexOf(word)).every(n => SETTLED.test(n.body));
  return { note: settled ? word : last, settled };
}

/** Who a blocked card waits on and why: the board's own field, then its holder's comment (board-sync.mjs), then the cards it waits for. */
export function waitsOn(card, comments, nameOf) {
  const d = card.unblockDescriptor, o = d?.owner;
  if (o && flat(d.action)) return { who: o === 'board' || o.userId ? 'Warwick' : nameOf(o.agentId ?? o) ?? 'somebody the board doesn\'t name', why: flat(d.action) };
  const said = comments.filter(c => holderSays(card, [c])).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
  if (said) return { who: null, why: flat(/unblock owner:[^\n]*/i.exec(said.body)[0].replace(/\*\*/g, '')) };
  const on = (card.blockedBy ?? []).filter(b => !['done', 'cancelled'].includes(b.status));
  return on.length ? { who: null, why: `waits for ${on.map(b => b.identifier).join(', ')}` } : null;
}

/** STA-436: Commercial questions and blocked cards, read with the asking agent's own seat. */
export async function commercialQuestions({ get, prefix, origin }) {
  const { companyId } = await get('/agents/me') ?? {};
  if (!companyId) throw new Error('the board didn\'t say whose key this is');
  const co = `/companies/${encodeURIComponent(companyId)}`, page = (kind, id) => `${origin}/${prefix}/${kind}/${encodeURIComponent(id)}`;
  const [people, pending, asked] = await Promise.all([get(`${co}/agents`), get(`${co}/approvals?status=pending`), get(`${co}/owner-questions`)]);
  const blocked = [];
  for (let offset = 0;; offset += PAGE) {
    const batch = list(await get(`${co}/issues?status=blocked&limit=${PAGE}&offset=${offset}`), 'the board');
    blocked.push(...batch);
    if (batch.length < PAGE) break;
  }
  const names = new Map(list(people, 'the board').map(a => [a.id, a.name])), cap = (...words) => /\bcap\b/i.test(words.join(' '));
  const owed = [], settled = [], blockedOwed = [], passive = []; let closed = 0;
  for (const c of list(blocked, 'the board')) {
    if (CLOSED_CARDS.has(c.identifier)) { closed++; continue; }
    if (/\bcap\b/i.test(`${c.title ?? ''} ${c.projectName ?? ''}`)) continue;
    const whole = await get(`/issues/${encodeURIComponent(c.id)}`);
    const comments = list(await get(`/issues/${encodeURIComponent(c.id)}/comments`), 'the board');
    const on = waitsOn({ ...c, ...whole }, comments, id => names.get(id));
    if (on && passiveProof(on.why)) passive.push({ text: `Commercial: ${clip(c.title)}`, link: page('issues', c.identifier), facts: [c.identifier, clip(on.why)] });
    if (on && !passiveProof(on.why) && (on.who === 'Warwick' || /\bwaiting on warwick\b/i.test(on.why))) blockedOwed.push({ card: c.identifier, text: `Commercial: ${clip(c.title)}`, link: page('issues', c.identifier), facts: [c.identifier, clip(on.why)] });
  }
  await Promise.all(list(pending, 'the board').map(async (a) => {
    // Which card it is on comes first: nothing from a closed card is read or shown.
    const cards = list(await get(`/approvals/${encodeURIComponent(a.id)}/issues`), 'the board');
    if (cards.some(c => CLOSED_CARDS.has(c.identifier))) { closed++; return; }
    const title = flat(a.payload?.title ?? a.payload?.name ?? a.type), quiet = cap(title, ...cards.map(c => c.title));
    const line = { text: `Commercial: ${quiet ? 'a CAP question' : clip(title)}`, link: page('approvals', a.id), facts: [cards[0]?.identifier, names.get(a.requestedByAgentId) && `asked by ${names.get(a.requestedByAgentId)}`, `since ${when(a.createdAt)}`] };
    let notes;
    try { notes = list(await get(`/approvals/${encodeURIComponent(a.id)}/comments`), 'the board'); } catch { owed.push({ ...line, facts: [...line.facts, 'its later notes couldn\'t be read'] }); return; }
    const { note, settled: over } = settledBy(a.requestedByAgentId, notes);
    if (over) settled.push({ ...line, facts: [cards[0]?.identifier, ...askerNoteFacts(note, names.get(note.authorAgentId), quiet)] });
    else owed.push(note ? { ...line, facts: [...line.facts, `has a later note, ${when(note.createdAt)}: look`] } : line);
  }));
  for (const q of list(asked?.questions, 'the board').filter(q => q.state === 'open')) {
    if (CLOSED_CARDS.has(q.card)) { closed++; continue; }
    owed.push({ text: `Commercial: ${cap(q.question, q.cardTitle) ? 'a CAP question' : clip(q.question)}`, link: page('issues', q.card), facts: [q.card, q.askedBy?.name && `asked by ${q.askedBy.name}`, `since ${when(q.askedAt)}`] });
  }
  // Keep the card's own words, but fold it into an existing open question on that card.
  for (const card of blockedOwed) {
    const question = owed.find(line => line.facts.includes(card.card));
    if (question) question.facts.push(`blocked card also says: ${card.facts[1]} (${card.link})`);
    else { const { card: _card, ...line } = card; owed.push(line); }
  }
  return { owed, settled, passive, closed };
}

/** Every answer, each part read on its own, so one that fails is named and the rest still stand. */
export async function sitrep({ cockpit, settings, keyFile, get, gh = ghFor(), commercial = null, since = null, now = Date.now }) {
  const { boardReader, githubReader, panel, londonMidnight } = cockpit, started = now();
  const from = since ?? +londonMidnight(+londonMidnight(started) - HOUR);   // the start of yesterday, in London
  const page = (id) => `${new URL(settings.board.url).origin}/${settings.board.prefix}/issues/${id}`;
  const json = async (args) => { const out = await gh(args); try { return JSON.parse(out); } catch { throw new Error('GitHub gave an answer that makes no sense'); } };
  const fromCockpit = async (read, timeoutMs) => { const p = await panel({ read, timeoutMs, now }).get(); if (p.state !== 'ok') throw new Error(flat(p.why).replace(/\.$/, '') || 'it couldn\'t be read'); return p.data; };
  const part = async (title, read) => {
    const unknown = [];
    try { const lines = await read(unknown); return { title, at: now(), lines, unknown, count: unknown.count, total: unknown.total }; } catch (e) { return { title, at: now(), lines: null, unknown: [e.message] }; }
  };

  // What every board part needs. Kept as a promise, so each of them says so itself when it can't be read.
  const common = (async () => {
    const { companyId, name } = await get('/agents/me') ?? {};
    if (!companyId) throw new Error('the board didn\'t say whose key this is');
    const co = `/companies/${encodeURIComponent(companyId)}`;
    const [people, projects] = await Promise.all([get(`${co}/agents`), get(`${co}/projects?includeArchived=true`)]);
    const cap = new Set(list(projects, 'the board').filter(p => /^cap$/i.test(flat(p.name))).map(p => p.id));
    if (!cap.size) throw new Error('the board\'s CAP project can\'t be found, so nothing can tell which cards to keep short');
    const names = new Map(list(people, 'the board').map(a => [a.id, a.name]));
    const cards = async (status) => {
      const all = new Map();
      for (let offset = 0; ; offset += PAGE) {
        const got = list(await get(`${co}/issues?${status ? `status=${status}&` : ''}limit=${PAGE}&offset=${offset}`), 'the board'), before = all.size;
        for (const c of got) all.set(c.id, c);
        if (got.length < PAGE) return [...all.values()];
        if (all.size === before) throw new Error('the board gave the same page twice');
      }
    };
    // The cockpit's own test (its board.mjs): CAP's project, a title like "cap#6", or the word on a card in no project.
    const isCap = (c, ...words) => /^\s*cap#\d/i.test(c.title) || (c.projectId ? cap.has(c.projectId) : /\bcap\b/i.test([c.title, ...words].join(' ')));
    return { name, cards, isCap, nameOf: (id) => names.get(id) ?? null };
  })();
  common.catch(() => {});
  const board = boardReader({ ...settings.board, keyFile }), waiting = fromCockpit(board.needsYou, 60_000);
  waiting.catch(() => {});

  // A card in review waits on its named reviewer, or on whoever its own words say, and always on Warwick when it is with Warwick.
  const reviews = (async () => {
    const { cards, isCap, nameOf } = await common;
    return Promise.all((await cards('in_review')).map(async (c) => {
      let on = null, unread = false;
      try {
        const [whole, comments] = await Promise.all([get(`/issues/${encodeURIComponent(c.id)}`), get(`/issues/${encodeURIComponent(c.id)}/comments`)]), { status, currentParticipant: p } = whole.executionState ?? {};
        on = status === 'pending' && p ? { who: p.userId ? 'Warwick' : nameOf(p.agentId) ?? 'somebody the board doesn\'t name', why: 'to review it' } : waitsOn({ ...c, ...whole }, list(comments, 'the board'), nameOf);
      } catch { unread = true; }
      return { c, on, unread, cap: isCap(c, on?.why), his: Boolean(c.assigneeUserId) || on?.who === 'Warwick' || /\bwaiting on warwick\b/i.test(on?.why ?? '') };
    }));
  })();
  reviews.catch(() => {});

  // The cockpit removes `ask` when it deduplicates entries; read the board's full wait once.
  const blockedReads = (async () => {
    const { cards, nameOf } = await common;
    return Promise.all((await cards('blocked')).map(async c => {
      try {
        const whole = { ...c, ...await get(`/issues/${encodeURIComponent(c.id)}`) };
        const on = waitsOn(whole, list(await get(`/issues/${encodeURIComponent(c.id)}/comments`), 'the board'), nameOf);
        return { c, on };
      } catch { return { c, unread: true }; }
    }));
  })();
  blockedReads.catch(() => {});
  const commercialRead = commercial ? commercialQuestions(commercial).catch((e) => ({ failed: e.message })) : Promise.resolve(null);
  const answered = { title: 'Answered on the board or marked settled by the asker', lines: [], unknown: [] };
  const owed = await part('Waiting on Warwick', async (unknown) => {
    const { items: listed, notRead } = await waiting, { nameOf } = await common;
    const theirs = await commercialRead;
    // The cockpit's own reader never reads that board, and says so. That line stays unless it has just been read here.
    unknown.push(...notRead.filter(u => !theirs || !/^The Commercial board can't be read/.test(u)));
    if (theirs?.failed) unknown.push(`Commercial's questions: ${theirs.failed}`);
    else if (theirs) unknown.push(`Commercial: its questions and blocked cards were read, ${theirs.owed.length} waiting for Warwick${theirs.closed ? `, and ${theirs.closed} more on a card that is closed to this report` : ''}. Its blocked cards were read.`);
    const inReview = await reviews.catch((e) => { unknown.push(`Cards in review: ${e.message}`); return []; });
    const passiveCards = new Set((await blockedReads).filter(({ on }) => passiveProof(on?.why)).map(({ c }) => c.identifier));
    const items = [...listed.filter(i => i.kind !== 'blocked' || !(passiveCards.has(i.card) || passiveProof(i.ask ?? i.why))), ...inReview.filter(r => r.his && !passiveProof(r.on?.why)).map(({ c, on, cap }) => ({ id: c.id, kind: 'review', title: cap ? 'A CAP card needs you' : c.title, why: cap ? null : on?.why, who: nameOf(c.assigneeAgentId), card: c.identifier, link: page(c.identifier) }))];
    const asked = new Map(items.filter(i => i.kind === 'approval').map(i => [i.id, i])), folded = new Map(), fold = (id, fact) => folded.set(id, [...(folded.get(id) ?? []), fact]);
    const lines = await Promise.all(items.map(async (i) => {
      const quiet = i.title === 'A CAP card needs you', base = { text: `${clip(i.title)}${i.about ? ` (${clip(i.about, 120)})` : ''}`, link: i.link, facts: [i.card, i.who && `asked by ${i.who}`, i.since && `since ${when(i.since)}`] };
      if (i.also?.length) base.facts.push(`also on ${i.also.map(a => a.card).join(', ')}`);
      if (i.kind === 'blocked') base.facts.unshift('blocked card');
      if (i.kind === 'review') return { ...base, facts: [`${i.card} is in review`, i.who && `held by ${i.who}`, i.why ? clip(i.why) : 'waits on Warwick'] };
      if (i.kind === 'blocked') {
        // The card may name the question it waits for. Check its approval record for a decision.
        let on;
        try { on = list(await get(`/issues/${encodeURIComponent(i.id)}/approvals`), 'the board'); } catch { return { ...base, facts: [...base.facts, 'whether a decision was recorded couldn\'t be read'] }; }
        const text = `${i.title} ${i.why ?? ''}`, named = on.filter(a => text.includes(a.id.slice(0, 8))), byPerson = a => approvalDecisionAt(a) !== null;
        // A yes can still need Warwick's own hands. While its card is blocked on Warwick it stays owed; only a no leaves nothing to do.
        const yes = named.filter(a => byPerson(a) && a.status === 'approved').sort((a, b) => Date.parse(b.decidedAt) - Date.parse(a.decidedAt))[0];
        if (yes && named.every(byPerson)) {
          base.facts.push(`the board records a yes (approved), ${when(yes.decidedAt)}, and the card still waits on Warwick`);
          if (quiet) return base;
          if (i.why) base.facts.push(`the card says: "${clip(i.why)}"`);
          try {
            const said = list(await get(`/issues/${encodeURIComponent(i.id)}/comments`), 'the board').filter(n => !n.deletedAt && flat(n.body) && Date.parse(n.createdAt) > Date.parse(yes.decidedAt)).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
            if (said) base.facts.push(`since then${nameOf(said.authorAgentId) ? `, ${nameOf(said.authorAgentId)}` : ''}, ${when(said.createdAt)}: "${clip(said.body)}"`);
          } catch { base.facts.push('what was said since couldn\'t be read'); }
          return base;
        }
        if (named.length && named.every(byPerson)) { answered.lines.push({ text: base.text, link: i.link, facts: [i.card, ...named.map(a => `the board records a no (rejected), ${when(a.decidedAt)}`), 'the card still says it waits on Warwick'] }); return null; }
        if (named.length && named.every(a => asked.has(a.id))) return { ...base, into: named.map(a => a.id), words: `${i.card} is blocked on this`, alone: 'the asker marked the question it names as settled, and the card still waits on Warwick' };
        // On the same card it is most likely the same ask, so it shares that line, with its own words kept in case it isn't.
        const cards = [i.card, ...(i.also ?? []).map(a => a.card)], beside = [...asked.values()].find(a => on.some(o => o.id === a.id)) ?? [...asked.values()].find(a => a.card && cards.includes(a.card));
        const later = on.filter(a => byPerson(a) && approvalDecisionAt(a) > Date.parse(i.since)).sort((a, b) => approvalDecisionAt(b) - approvalDecisionAt(a))[0];
        if (later) base.facts.push(`the board records a ${later.status === 'approved' ? 'yes' : 'no'} on a question on this card, ${when(later.decidedAt)}: look`);
        return beside && !quiet ? { ...base, into: [beside.id], words: `also waiting, from ${cards.join(' and ')}: "${clip(text)}"${later ? ` (${base.facts.at(-1)})` : ''} (${i.link})` } : base;
      }
      if (i.kind !== 'approval') return base;
      base.id = i.id;
      let asker, notes;
      try { [asker, notes] = await Promise.all([get(`/approvals/${encodeURIComponent(i.id)}`), get(`/approvals/${encodeURIComponent(i.id)}/comments`)]); list(notes, 'the board'); } catch { return { ...base, facts: [...base.facts, 'its later notes couldn\'t be read'] }; }
      const { note, settled } = settledBy(asker?.requestedByAgentId, notes);
      if (settled) { answered.lines.push({ ...base, facts: [i.card, ...askerNoteFacts(note, nameOf(note.authorAgentId), quiet)] }); return null; }
      return note ? { ...base, facts: [...base.facts, `has a later note, ${when(note.createdAt)}: look`] } : base;
    }));
    // Only into a question still owed: beside one that is answered, a card keeps its own line.
    const owes = lines.filter(Boolean), open = new Set(owes.map(l => l.id).filter(Boolean)), shares = l => l.into?.every(id => open.has(id));
    for (const l of owes) if (shares(l)) l.into.forEach(id => fold(id, l.words)); else if (l.alone) l.facts.push(l.alone);
    // A card blocked only on questions that are in this list is one thing to do, not two.
    for (const l of owes) if (folded.has(l.id)) l.facts.push(...folded.get(l.id));
    answered.lines.push(...theirs?.settled ?? []);
    return [...owes.filter(l => !shares(l)), ...theirs?.owed ?? []];
  });
  answered.at = owed.at;
  if (!owed.lines) { answered.lines = null; answered.unknown = [...owed.unknown]; }

  // The app's own word for what is running. It is read apart from GitHub, so either can fail without hiding the other.
  const health = get('/health').then(h => { if (!/^[0-9a-f]{40}$/.test(h?.commit ?? '')) throw new Error('the live app didn\'t say which version it is'); return h; });
  health.catch(() => {});
  const running = part('Live now', async (unknown) => { unknown.total = false; const h = await health; return [{ text: `Staple version ${flat(h.version)}`, link: new URL('/api/health', settings.board.url).href, facts: [] }]; });

  const merged = part('Delivered: merged', async (unknown) => {
    const repos = Object.keys(REPOS).filter(r => !UNREAD_REPOS.includes(r)), full = new Map(repos.map(r => [r.split('/')[1], r]));
    // The cockpit's reader starts at midnight on the day it is given, so it is given the first day asked about.
    const [got, live] = await Promise.all([fromCockpit(githubReader({ repos }, { gh, now: () => from }), 120_000), health.catch(() => null)]);
    unknown.push(...got.notRead, `${UNREAD_REPOS.map(r => r.split('/')[1]).join(' and ')}: not read here.`);
    const inUse = async (p) => {
      if (full.get(p.repo) !== REPO) return 'live: unknown (it doesn\'t report a version)';
      try {
        const pr = await json(['pr', 'view', String(p.number), '--repo', REPO, '--json', 'files,changedFiles,mergeCommit']), files = list(pr.files, 'GitHub').map(f => f.path);
        if (!files.some(inApp)) return files.length !== pr.changedFiles ? 'live: unknown (too many files to tell)' : files.every(f => FROM_REPO.test(f)) ? 'not part of the app: in use once merged' : 'live: unknown (not part of the app, and installed separately)';
        if (!live) return 'live: unknown';
        const { status } = await json(['api', `repos/${REPO}/compare/${pr.mergeCommit.oid}...${live.commit}`, '--jq', '{status}']);
        return ['ahead', 'identical'].includes(status) ? 'LIVE' : ['behind', 'diverged'].includes(status) ? 'NOT live yet' : 'live: unknown';
      } catch { return 'live: unknown (GitHub didn\'t say)'; }
    };
    const lines = await Promise.all(got.merged.filter(p => Date.parse(p.at) >= from).map(async p => ({ text: `${p.repo}#${p.number} ${clip(p.title)}`, link: p.link, facts: [`merged ${when(p.at)}`, await inUse(p)] })));
    const each = Map.groupBy(lines, l => l.text.split('#')[0]);
    unknown.count = [...each].sort((a, b) => b[1].length - a[1].length).map(([repo, l]) => `${repo} ${l.length}`).join(', ');
    return lines;
  });

  const finished = part('Delivered: finished cards', async () => {
    const { cards, isCap, nameOf } = await common;
    const done = (await cards('done')).filter(c => Date.parse(c.completedAt ?? c.updatedAt) >= from).sort((a, b) => Date.parse(b.completedAt ?? b.updatedAt) - Date.parse(a.completedAt ?? a.updatedAt));
    return Promise.all(done.map(async (c) => {
      const line = (word) => ({ text: `${c.identifier} ${isCap(c) ? CAP_CARD : clip(c.title)}`, link: page(c.identifier), facts: [`finished ${when(c.completedAt ?? c.updatedAt)}`, nameOf(c.assigneeAgentId), word] });
      try {
        const [whole, comments] = await Promise.all([get(`/issues/${encodeURIComponent(c.id)}`), get(`/issues/${encodeURIComponent(c.id)}/comments`)]);
        const ref = extractGitHubIssueRef(whole.description), repo = ref?.fullRepo;
        const issue = ref && !UNREAD_REPOS.some(r => r.toLowerCase() === repo.toLowerCase()) ? (await json(['issue', 'view', String(ref.number), '--repo', repo, '--json', 'body'])).body : null;
        const { points, differ } = pointsFor(whole.description, issue), whose = differ ? ` (counted on the card's own points; ${repo}#${ref.number} has different ones, not counted here)` : '';
        if (!points.length) return line('finished, proof not shown (it has no numbered finish points)');
        const proofs = extractPointProofs(list(comments, 'the board'), points), short = points.filter(p => !proofs.get(p.number).valid.length);
        return line(`${short.length ? `finished, proof not shown for ${short.length} of ${points.length} points` : `PROVEN: a proof line for ${points.length === 1 ? 'its one point' : `each of its ${points.length} points`}`}${whose}`);
      } catch { return line('finished, proof unknown (it couldn\'t be read)'); }
    }));
  });

  const passive = part('Proved when Warwick next uses it', async (unknown) => {
    const { isCap } = await common, { items, notRead } = await waiting, seen = new Set(), lines = [];
    const add = (id, line) => { if (!seen.has(id)) { seen.add(id); lines.push(line); } };
    for (const i of items.filter(i => i.kind === 'blocked' && passiveProof(i.ask ?? i.why))) add(i.card, { text: `${i.card} ${i.title}`, link: i.link, facts: [clip(i.ask ?? i.why)] });
    for (const { c, on, unread } of await blockedReads) {
      if (unread) { unknown.push(`${c.identifier}: wait could not be read`); continue; }
      if (passiveProof(on?.why)) add(c.identifier, { text: `${c.identifier} ${isCap(c, on.why) ? CAP_CARD : clip(c.title)}`, link: page(c.identifier), facts: [isCap(c, on.why) ? null : clip(on.why)] });
    }
    for (const { c, on, cap } of await reviews) if (passiveProof(on?.why)) add(c.identifier, { text: `${c.identifier} ${cap ? CAP_CARD : clip(c.title)}`, link: page(c.identifier), facts: [cap ? null : clip(on.why)] });
    const theirs = await commercialRead;
    if (theirs?.failed) unknown.push(`Commercial: ${theirs.failed}`);
    else if (theirs) for (const line of theirs.passive) add(line.facts[0], line);
    else unknown.push(...notRead.filter(u => /^The Commercial board can't be read/.test(u)));
    return lines;
  });

  const blocked = part('Blocked on somebody else', async () => {
    const { cards, isCap, nameOf } = await common, { items } = await waiting, asks = new Set(items.filter(i => i.kind === 'approval').flatMap(i => [i.card, ...(i.also ?? []).map(a => a.card)]));
    const passiveCards = new Set((await blockedReads).filter(({ on }) => passiveProof(on?.why)).map(({ c }) => c.identifier));
    const above = new Set(items.filter(i => i.kind === 'blocked' && !passiveCards.has(i.card) && !passiveProof(i.ask ?? i.why)).flatMap(i => [i.card, ...(i.also ?? []).map(a => a.card)]));
    return Promise.all((await cards('blocked')).filter(c => !above.has(c.identifier)).map(async (c) => {
      const line = (cap, ...facts) => ({ text: `${c.identifier} ${cap ? CAP_CARD : clip(c.title)}`, link: page(c.identifier), facts: [nameOf(c.assigneeAgentId) && `held by ${nameOf(c.assigneeAgentId)}`, ...facts] });
      try {
        const whole = { ...c, ...await get(`/issues/${encodeURIComponent(c.id)}`) }, on = waitsOn(whole, list(await get(`/issues/${encodeURIComponent(c.id)}/comments`), 'the board'), nameOf);
        const cap = isCap(c, on?.why);
        if (passiveProof(on?.why)) return null;
        return line(cap, on ? [on.who && `waits on ${on.who}`, !cap && clip(on.why)].filter(Boolean).join(': ') || 'waits on somebody' : asks.has(c.identifier) ? null : 'DOESN\'T SAY on whom', asks.has(c.identifier) && 'a question on it waits on Warwick, above');
      } catch { return line(isCap(c), 'on whom: unknown (it couldn\'t be read)'); }
    })).then(lines => lines.filter(Boolean));
  });

  const reviewed = part('In review, and who each waits on', async () => {
    const { nameOf } = await common, asks = new Set((await waiting.catch(() => ({ items: [] }))).items.filter(i => i.kind === 'approval').map(i => i.card));
    return (await reviews).filter(r => !r.his && !passiveProof(r.on?.why)).map(({ c, on, unread, cap }) => {
      const word = on ? [on.who && `waits on ${on.who}`, !cap && clip(on.why)].filter(Boolean).join(': ') || 'waits on somebody' : unread ? 'on whom: unknown (it couldn\'t be read)' : asks.has(c.identifier) ? 'a question on it waits on Warwick, above' : 'DOESN\'T SAY on whom';
      return { text: `${c.identifier} ${cap ? CAP_CARD : clip(c.title)}`, link: page(c.identifier), facts: [nameOf(c.assigneeAgentId) && `held by ${nameOf(c.assigneeAgentId)}`, word] };
    });
  });

  const people = part('Who is on what', async () => {
    const { cards, isCap, nameOf } = await common, [{ agents }, going] = await Promise.all([fromCockpit(board.happening, 60_000), cards('in_progress')]);
    const holder = c => nameOf(c.assigneeAgentId) ?? (c.assigneeUserId ? 'Warwick' : c.assigneeAgentId ? 'Somebody the board doesn\'t name' : 'Nobody'), state = new Map(agents.map(a => [a.name, a.state]));
    // Every card in progress is named, each person's together, and whoever moved one last comes first.
    const groups = [...Map.groupBy(going.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)), holder)];
    const lines = groups.flatMap(([name, theirs]) => theirs.map((c, n) => ({ text: `${name}${n ? ', also' : ''}: ${c.identifier} ${isCap(c) ? CAP_CARD : clip(c.title)}`, link: page(c.identifier), facts: [!n && (state.get(name) === 'quiet' ? 'quiet for over an hour' : state.get(name)), `moved ${when(c.updatedAt)}`] })));
    const busy = new Set(groups.map(([name]) => name)), none = agents.filter(a => !busy.has(a.name)).map(a => a.name);
    return none.length ? [...lines, { text: `No card in progress: ${none.join(', ')}`, link: page('').replace(/\/$/, ''), facts: [] }] : lines;
  });

  // So no card can vanish: what the parts above don't name is counted here, whatever its status, one nobody has met yet included.
  const rest = part('Every other card, only counted', async (unknown) => {
    const { cards } = await common, left = (await cards(null)).filter(c => !['blocked', 'in_review', 'in_progress'].includes(c.status) && !(c.status === 'done' && Date.parse(c.completedAt ?? c.updatedAt) >= from));
    unknown.total = left.length;
    return [...Map.groupBy(left, c => c.status)].sort((a, b) => b[1].length - a[1].length).map(([status, l]) => {
      const his = ['done', 'cancelled'].includes(status) ? [] : l.filter(c => c.assigneeUserId).map(c => c.identifier);
      return { text: `${l.length} ${flat(status).replaceAll('_', ' ')}${status === 'done' ? ' before this began' : ''}`, link: page('').replace(/\/$/, ''), facts: [his.length && `with Warwick: ${his.join(', ')}`] };
    });
  });

  const next = part('What comes next, in the order on the map', async () => {
    const { body, url } = await json(['issue', 'view', String(MAP), '--repo', REPO, '--json', 'body,url']);
    const lines = String(body ?? '').replace(/\r/g, '').split('\n').map(l => ORDER.exec(l)).filter(Boolean).map(([, head, rest]) => ({ text: `${flat(head).replace(/\.$/, '')}. ${clip(rest, 260)}`, link: url, facts: [] }));
    if (!lines.length) throw new Error('the map has no lines that give the order');
    return lines;
  });

  return { from, started, as: await common.then(c => flat(c.name) || null, () => null), parts: [owed, answered, ...await Promise.all([running, merged, finished, passive, blocked, reviewed, people, next, rest])] };
}

/** Plain lines. A part that couldn't be read says so in its own place, and one read over an hour ago is called stale. */
export function print({ from, started, parts, as = null }, now = Date.now()) {
  const out = [`WHERE WE ARE: since ${when(from)}, read ${when(started)} (London time)${as ? `, as ${as}` : ''}`, `Ask again after ${clock(started + HOUR)}: by then this is stale.`];
  for (const p of parts) {
    const stale = now - p.at > HOUR ? ', STALE: read over an hour ago' : '', read = `read ${clock(p.at)}`;
    out.push('', `${p.title.toUpperCase()}${p.lines && p.total !== false ? ` (${p.total ?? p.lines.filter(l => !/^No card in progress:/.test(l.text)).length}${p.count ? `: ${p.count}` : ''})` : ''}${stale}`);
    if (!p.lines) { out.push(`- UNKNOWN: this couldn't be read, so nothing here means nothing is known (${p.unknown.join('; ')}) | ${read}`); continue; }
    if (!p.lines.length) out.push(`- None. | ${read}`);
    for (const l of p.lines) out.push(`- ${[l.text, ...l.facts.filter(Boolean), l.link, read].join(' | ')}`);
    for (const u of p.unknown) out.push(`- NOT KNOWN: ${flat(u)} | ${read}`);
  }
  return out.join('\n');
}

export async function main(argv, { say = console.log, now = Date.now, load = async (dir) => Object.assign({}, ...await Promise.all(['src/sources/board.mjs', 'src/sources/github.mjs', 'src/panel.mjs'].map(f => import(pathToFileURL(join(dir, f)))))), ...deps } = {}) {
  let flags, words;
  try { ({ flags, words } = parseArgs(argv, ['as', 'key', 'since', 'cockpit'])); } catch { throw new Error(USAGE); }
  if (words.length || Boolean(flags.as) === Boolean(flags.key)) throw new Error(USAGE);
  const since = flags.since ? Date.parse(flags.since) : null;
  if (Number.isNaN(since) || since > now()) throw new Error(`--since must be a date and time that has passed, such as 2026-12-27T09:00Z. ${USAGE}`);
  const dir = flags.cockpit ?? process.env.STAPLE_COCKPIT ?? COCKPIT;
  let settings, cockpit;
  try { settings = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')); cockpit = await load(dir); } catch { throw new Error('the cockpit\'s readers can\'t be loaded, so there is no sitrep. This runs on the HP, where the cockpit is.'); }
  const url = parseBoardUrl(settings.board.url), { prefix } = settings.board, keyFile = flags.key ?? (await ownKey({ me: flags.as, url, prefix })).keyFile, get = boardGet({ url, token: readToken({ keyFile }) });
  // No seat there is no fault: the answer then says the Commercial board wasn't read.
  const seat = flags.as && await ownKey({ me: flags.as, url, ...COMMERCIAL }).catch(() => null);
  const commercial = seat ? { get: boardGet({ url, token: readToken(seat) }), prefix: COMMERCIAL.prefix, origin: new URL(url).origin } : null;
  say(print(await sitrep({ gh: ghFor(flags.as), commercial, cockpit, settings: { board: { url, prefix } }, keyFile, get, since, now, ...deps }), now()));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((e) => { console.error(`sitrep: ${e.message}`); process.exitCode = 1; });
}
