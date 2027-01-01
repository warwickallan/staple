// GH-443 point 1: "off", "not live" or "waits for" in a card's closing note means something is still to switch on. Then the card can't close, by a person's finish or by
// a merge, unless the note names the card that switches it on. Three finished jobs sat switched off for days, because their cards were closed and nobody had the rest.
//
// The way to say it is one line on the card:   Switched on by: STA-12        or, when there is nothing to switch on:   Switched on by: nobody needed, <why>
// Code only, and it imports nothing, so every script that closes a card can use it. It reads words, so it can take a harmless sentence for a warning: that line answers it.

const VERB = "(?:is|are|it's|they're|stays?|remains?|left|kept|merged|shipped|built)", HOW = '(?: (?:still|now|all|both|currently|deliberately|also))*';
const OFF = new RegExp(`\\b${VERB}${HOW} (?:switched |turned )?off\\b(?!-|\\s+(?:github|buzz|limits|by \\d|to |the (?!until)|our|your|this|that|main|cards?\\b))|\\b(?:switched|turned) off\\b|\\bstill off\\b`, 'i');
const NOT_ON = /\b(?:not|isn't|aren't|hasn't|haven't|never)(?: (?:yet|been|gone))* (?:live|on live|switched on|turned on|in use|installed|enabled|on yet)\b(?!-)/i;
const GO_LIVE = /\b(?:left|still|needs?|before|asked?|outstanding)\b[^.]*\bgo-live\b|\bgo-live\b[^.]*\b(?:left|still|needed|asked|outstanding)\b/i;
const WAITS = /\b(?:waits|(?:is|are|it's|still) waiting|has to wait) (?:for|on)\b|^\W*(?:not stuck, )?waiting (?:for|on)\b/i;
// Waiting for the check, the tests or the merge ends with the merge itself, which is what closes the card.
const OWN_END = /\b(?:check(?:er|s)?|review|merges?|merged|tests?|CI|verdict|PASS|gate|gravity|veritas|carbon)\b/i;
// "when it is switched off", "can be turned off": what a thing does, not how it was left.
const LISTS = /\b(?:what|which|items?|cards?|things?)\b[^.;:]*$/i;   // "what waits on Warwick" is a list's name
const IF = /\b(?:when|if|while|whether|unless|even|with|can|could|be|being|was|were|once|test(?:s|ed)?|refuses?|refused)\b[^.;:]*$/i;
// GH-620: "Through the same code, not live:" says how a thing was tried, not that it is off. Only as a whole sentence or heading, and never with "yet" or a word for how it was left.
const HOW_TRIED = /^\W*(?:(?:I |we )?(?:tested|tried|checked|proved|ran|run|seen|saw)\b[^,;:.]{0,60}\s)?(?:through|using|with|on|against)\s+(?:the|a|an|our|my)\s+(?:same code|(?:test|practice|made-up)\s+(?:copy|board|cards?|data))\s*,\s*not (?:on )?live(?=\s*(?:[:.!)]|$))/i;
// "Left off, all 5 that should be": a list's result, not a switch.
const LEFT_OUT = /^\W*left off, (?:all|both|every|each)\b[^.;:]*\bshould(?: be)?\b/i;
const ANSWER = /^[\s*_-]*switched on by\s*[*_]*:[*_]*\s*(\S.*)$/i, CARD = /\b[A-Z][A-Z0-9]{1,5}-\d+\b/g;

/** What a piece of text says is still off, sentence by sentence, with the cards that sentence's line names. Quoted lines and code don't count. */
export function saysOff(text) {
  const plain = String(text ?? '').replace(/```[\s\S]*?(?:```|$)/g, ' ').replace(/`[^`\n]*`/g, ' ').replace(/^\s*>.*$/gm, ' ').replace(/[’]/g, "'").replace(/\*\*/g, '').replace(/"[^"\n]*"/g, ' ');
  return plain.split(/\r?\n/).filter(l => !ANSWER.test(l)).flatMap(line => line.split(/(?<=[.;!?])\s+|\s+\|\s+/).flatMap(whole => {
    const s = whole.replace(HOW_TRIED, '').replace(LEFT_OUT, '');
    const hit = [OFF, NOT_ON, GO_LIVE, WAITS].map(re => re.exec(s)).find(Boolean);
    const before = hit ? s.slice(0, hit.index) : '', waits = hit && WAITS.test(hit[0]);
    if (!hit || IF.test(before) || (waits && (LISTS.test(before) || OWN_END.test(s)))) return [];
    return [{ says: whole.trim().slice(0, 160), cards: line.match(CARD) ?? [], ...(waits && { waits: true }) }];
  }));
}
/** The newest "Switched on by:" line: { cards } it names, or { none: true } with a reason given; null with no such line. */
export function switchedOnBy(texts) {
  for (const t of texts) for (const l of String(t ?? '').split(/\r?\n/).reverse()) {
    const said = ANSWER.exec(l)?.[1];
    if (!said) continue;
    const cards = said.match(CARD);
    if (cards) return { cards };
    if (/^nobody needed\W+\w.*\w{3}/i.test(said)) return { none: true };
  }
  return null;
}
/** What is still off with no card named for it, or null. `texts` and `answers` (where the "Switched on by:" line may be) newest first; `counts(id)`: whether that card can be the one that switches it on. */
export function leftOff({ id, texts, answers = texts, counts = () => true }) {
  const by = switchedOnBy(answers), good = cards => cards.some(c => c !== id && counts(c));
  if (by && (by.none || good(by.cards))) return null;
  // A wait is over once somebody has written after it, so only the newest text's own waits count. "Not live" stays true until somebody says otherwise.
  return texts.flatMap((t, i) => saysOff(t).filter(x => i === 0 || !x.waits)).find(x => !good(x.cards))?.says ?? null;
}

const STAYS = /\b(?:stays?|staying|remains?|(?:keep|keeps|keeping|kept|leave|leaves|leaving|left)(?: (?:it|this|this one|the issue))?) open\b(?![^.;]*\buntil\b[^.;]*\bmerge)/i;
/** The sentence that says this issue stays open, or null: one that names another issue is about that one. "Open until it merges" is over with the merge, and a quoted line or code is somebody else's. */
export const saysStaysOpen = (text, number) => String(text ?? '').replace(/```[\s\S]*?(?:```|$)/g, ' ').replace(/`[^`\n]*`/g, ' ').replace(/^\s*>.*$/gm, ' ').replace(/\*\*/g, '').split(/\r?\n|(?<=[.;!?])\s+/).find(s => STAYS.test(s) && !(s.match(/#\d+\b|\bGH-\d+\b/g) ?? []).some(n => Number(/\d+/.exec(n)[0]) !== number))?.trim().slice(0, 160) ?? null;

const at = c => Date.parse(c.createdAt) || 0;
/** Has anybody written on it? One comment by itself counts the same as a list of one: a script here once counted those cards as empty. */
export const hasWords = comments => [comments ?? []].flat().some(c => !c.deletedAt && String(c.body ?? '').trim());
/** The texts a card closes on: the last thing written before it closed, and whatever came within ten minutes of that, newest first. Still open: the last thing written. */
export function closingTexts(comments, closedAt = Infinity, near = 600_000) {
  const said = [comments ?? []].flat().filter(c => !c.deletedAt && String(c.body ?? '').trim()).sort((a, b) => at(b) - at(a)), upTo = said.filter(c => at(c) <= closedAt + 600_000), last = upTo.find(c => at(c) <= closedAt + 5_000);
  return upTo.filter(c => last && at(c) >= at(last) - near).map(c => c.body);
}
export const SAY_WHO = 'Write on it "Switched on by: <the card that does it>", or "Switched on by: nobody needed, <why>"';
/** Why a card can't close, or shouldn't have, or null when it may. The same rule as `brief.mjs finish`, for whatever closes a card without it.
 *  `elsewhere`: what its issue and PRs say, for a card with nothing on it. `unused`: it is for a tool, skill or guard, and no line on it says where that was seen in use.
 *  `notOnLive` (GH-604): it changes the app, and no line on it says what was seen working on live. */
export function whyNotClosed({ card, unused = false, notOnLive = false, comments, cards = null, closedAt, elsewhere = null }) {
  if (unused) return 'it is a tool, skill or guard, and nothing on the card says where it was seen in use. Write on it "In use: <where, and what you saw>", with something that can be opened';
  if (notOnLive) return 'it changes the app, and nothing on the card says what was seen working on live. Write on it "Seen on live: <where, and what you saw>", with something that can be opened';
  // One card in three has nothing written on it: what was done is on its issue and its PRs, so those are read instead.
  const own = closingTexts(comments, Infinity, Infinity), empty = !own.length && elsewhere !== null;
  if (empty && !elsewhere.length) return NOTHING;
  const off = leftOff({ id: card.identifier, texts: empty ? elsewhere : closingTexts(comments, closedAt), answers: empty ? elsewhere : own, counts: live(cards) });
  return off === null ? null : `the last note ${empty ? 'about it, on its issue or PR,' : 'on the card'} says something is still off, and names no card that switches it on. ${SAY_WHO}`;
}
export const NOTHING = 'nothing is written on it, on its issue or on its PRs. Say on it what was done, and where that was seen';
/** A card on another board can't be looked up here, so its number is taken as given. */
export const live = cards => id => { const c = cards?.find(x => x.identifier === id); return c ? c.status !== 'cancelled' : !cards || !cards.some(x => x.identifier?.split('-')[0] === id.split('-')[0]); };

const MINUTE = 60_000, noProof = points => `its finish point${points.length > 1 ? 's' : ''} ${points.join(', ').replace(/, (\d+)$/, ' and $1')} ${points.length > 1 ? 'have' : 'has'} no proof`;
/** Cards closed by hand, which nothing can stop: each is looked at once, ten minutes after it closed, and one that broke the rule stays a finding until the line is on it
 *  or it is opened again. `before`: { since, seen, open } from the last pass. The first pass notes the time and looks at nothing older. A private card is left out.
 *  GH-614: whoever closed a card is told once which of its finish points have no proof, private or not, because that gives only its number. `missing(c, comments)` gives those
 *  points, and `proofSince` is when that began: a card closed before it tells nobody. */
export async function closedAnyway({ board, cards, seen = () => ({}), elsewhere = () => null, holder = () => null, missing = () => null, closer = holder, before = null, now }) {
  const since = before?.since ?? new Date(now).toISOString(), proofSince = before?.proofSince ?? new Date(now).toISOString(), was = before ?? { seen: {}, open: [] }, state = { since, proofSince, seen: {}, open: [] }, found = [];
  for (const c of cards) {
    const closed = Date.parse(c.completedAt ?? ''), again = was.open.includes(c.id);
    if (c.status !== 'done' || !(closed >= Date.parse(since))) continue;
    if (!again && was.seen[c.id] === c.completedAt) { state.seen[c.id] = c.completedAt; continue; }
    if (!again && now - closed < 10 * MINUTE) continue;
    const comments = await board.comments(c.id), points = closed >= Date.parse(proofSince) ? await missing(c, comments) : null;
    const why = c.visibility === 'private' ? null : whyNotClosed({ card: c, comments, elsewhere: hasWords(comments) ? null : await elsewhere(c), ...seen(c, comments), cards, closedAt: closed });
    state.seen[c.id] = c.completedAt;
    if (why === null && !points?.length) continue;
    state.open.push(c.id);
    if (points?.length) found.push({ key: `proof ${c.identifier}`, check: 'proof', happened: true, tell: await closer(c) ?? 'Marley', says: `${c.identifier} is closed, but ${noProof(points)}. Write "Proof ${points[0]}: <what you opened or ran, what you saw, and a link>" on it, or open it again` });
    if (why !== null) found.push({ key: `off ${c.identifier}`, check: 'off', tell: holder(c) ?? 'Marley', says: `${c.identifier} is closed, but ${why}. Or open it again` });
  }
  return { state, found };
}
