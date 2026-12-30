// GH-526 point 5: a card that closes with no line in its project's log gets one from the board's own record. Code only, no AI. board-sync.mjs runs it on every pass.
//
// It compares the cards themselves, never the activity list, which is written apart from the change and can miss one. A closing is known by the card's status version and
// the time it closed, both in the card's own row. Neither is enough alone: the version also goes up when a closed card changes hands, and the time moves when it is marked
// done twice. So it is a new closing only when both are new. The line carries them, so the log itself says which closings it has: a pass that died, ran twice or lost its
// status file can't write one again. A line somebody else wrote is never touched. What couldn't be written is reported and tried on the next pass.
import { readFileSync } from 'node:fs';
import { addLogLine, extractPointProofs, extractProofRefs, findCardLogEntry, isToolWork, parseSections, pointsFor, resolveProjectLog, seenInUse } from './brief.mjs';
import { sayWhen } from './waits.mjs';

const MINUTE = 60_000, DAY = 86_400_000;
export const GRACE = 10 * MINUTE;   // whoever closed the card may be about to log it themselves, and would say it better
const at = x => Date.parse(x?.createdAt ?? '') || 0;
const AUTO = /^(?:Finish check passed: |\*\*Closed on one proof\*\*)/;
const LEFT = /^\W*(?:still (?:open|to do|left|needed)|left|to do|not (?:yet )?(?:tested|proven|proved|seen|done|covered)(?: yet)?|known limit)\b[^:\n]{0,60}:\s*(\S.*)$/i;

/** One field of a log line: one line, no "|", no markdown marks, cut at a word. */
export function field(text, most) {
  const s = String(text ?? '').replace(/<!--[^]*?-->/g, ' ').replace(/\*\*|`/g, '').replace(/\|/g, '/').replace(/\s+/g, ' ').trim();
  return s.length <= most ? s : `${s.slice(0, most).replace(/\s+\S*$/, '')}...`;
}

/** What a log says of a card: every line for it, and among them those this script wrote, by closing. */
export function linesFor(logText, identifier) {
  const all = String(logText).split(/\r?\n/).filter(l => findCardLogEntry(l, identifier));
  return { all: all.length, ours: all.map(l => /\(closing (\d+), ([\d:.TZ-]+)\)\s*$/.exec(l)).filter(Boolean).map(m => ({ version: Number(m[1]), at: m[2] })) };
}
/** Does the log already have this closing? Our own line for it, or, for a card's first closing, any line somebody wrote. `last`: the closing dealt with before, and how many lines there were then. */
export function hasClosing(logText, card, last = null) {
  const { all, ours } = linesFor(logText, card.identifier);
  return ours.some(o => sameClosing(o, card)) || all - ours.length > (last ? last.lines : 0);
}
const sameClosing = (c, card) => c.version === card.statusVersion || c.at === card.completedAt;

/** The line for a closing: what was wanted, that it closed and what its finish note says, the proof, what is left. Only the record's own words, never a sentence made up. */
export function closingLine({ card, comments, issue = null, agents, now, after = null }) {
  const said = comments.filter(c => !c.deletedAt && String(c.body ?? '').trim() && at(c) > (Date.parse(after ?? '') || 0)).sort((a, b) => at(b) - at(a));
  const sec = parseSections(card.description), its = issue ? parseSections(issue.body) : null, { points } = pointsFor(card.description, issue?.body);
  const proofs = points.length ? [...extractPointProofs(said, points).values()].map(b => b.valid) : [];
  const note = said.find(c => AUTO.test(c.body)), one = note?.body.startsWith('**Closed on one proof**') ? note.body.split('\n').filter(l => l.startsWith('> ')).map(l => l.slice(2)).join(' ') : null;
  const by = note && nameOf(note, agents);
  // What came with the closing itself, as when somebody closes a card and says why.
  const beside = said.find(c => !AUTO.test(c.body) && Math.abs(at(c) - Date.parse(card.completedAt)) <= 10_000), words = beside && `Written with the closing (${nameOf(beside, agents)}): "${field(beside.body, 240).replace(/"/g, "'")}"`;
  const done = note ? `Closed. ${one ? `Its finish note (${by}): ${field(one, 240)}` : `${field(note.body, 400).replace(/ \(points [0-9a-f]+\).*$/, '')} (${by}, ${sayWhen(at(note))})`}` : `Closed, with no finish note on the card${words ? `. ${words}` : ''}`;
  const finish = said.find(c => !AUTO.test(c.body) && /^\W*proof\W/im.test(c.body)), left = (finish?.body ?? '').split(/\r?\n/).map(l => LEFT.exec(l.replace(/\*\*/g, ''))?.[1]).filter(Boolean);
  const open = [...(left.length ? [field(left.join(' '), 300)] : []), ...(issue?.state === 'open' ? [`its issue #${issue.number} is still open`] : []), ...(isToolWork({ issue, title: card.title, description: card.description, labels: card.labels }) && !seenInUse(comments) ? ['the card does not say where it was seen in use'] : [])];
  const refs = extractProofRefs({ card }, [...proofs.map(v => ({ proofs: v })), { proofs: one ? [{ text: one }] : [] }]).replace(/\|/g, '%7C');
  return `- ${card.completedAt.slice(0, 10)} | ${field(wantedOf(its?.outcome ?? sec.outcome) || card.title, 240)} | ${done} | Proof: ${refs} | Still open: ${open.join('; ') || 'not said on the card'} | Written by the board check from the board's record, ${sayWhen(now)} (closing ${card.statusVersion}, ${card.completedAt})`;
}

const nameOf = (c, agents) => agents.find(a => a.id === c.authorAgentId)?.name ?? (c.authorUserId ? 'a person' : 'an agent whose name could not be read');

/** An outcome's opening paragraph, without the reasons that follow it. */
const wantedOf = outcome => String(outcome ?? '').trim().split(/\n\s*\n|\n?\s*\*\*Why/)[0].trim();

const WHY = { 'no-log': 'no log was found for it among the project pages', ambiguous: 'more than one project page claims it', 'no-project': 'a card in no project has no log', 'dir-missing': "the folder of project pages couldn't be opened", unset: "the folder of project pages couldn't be opened" };

/**
 * One pass over the closed cards. `before`: { since, seen, at } from the last pass; the first goes back one day. `seen` holds the last closing dealt with for each card, and
 * only saves looking again: without it, the logs themselves still say what they have. `at` is when a pass last got to the end with everything written. A private card is
 * left out, and nothing is said about it.
 */
export async function logClosings({ board, cards, projects, issueOf = () => null, agents, before = null, now, projectsDir, apply = false, log = () => {}, fs = {} }) {
  const since = before?.since ?? new Date(now - DAY).toISOString(), was = before?.seen ?? {}, seen = {}, wrote = [], failed = new Map(), logs = new Map();
  const cannot = (card, project, why) => { const k = `${project?.name ?? ''}: ${why}`; if (!failed.has(k)) failed.set(k, { project, why, cards: [] }); failed.get(k).cards.push(card.identifier); };
  // Each line goes in at the top, so the oldest closing is written first and the newest ends up above it.
  for (const card of [...cards].sort((a, b) => (Date.parse(a.completedAt ?? '') || 0) - (Date.parse(b.completedAt ?? '') || 0))) {
    if (card.status !== 'done' || card.visibility === 'private' || !card.completedAt || Date.parse(card.completedAt) < Date.parse(since)) { if (was[card.id]) seen[card.id] = was[card.id]; continue; }
    const last = was[card.id] ?? null, keep = lines => { seen[card.id] = { version: card.statusVersion, at: card.completedAt, lines }; };
    if (last && sameClosing(last, card)) { keep(last.lines); continue; }
    if (last) seen[card.id] = last;   // until this closing is dealt with
    if (now - Date.parse(card.completedAt) < GRACE) continue;
    const project = projects.find(p => p.id === card.projectId) ?? null;
    if (!logs.has(card.projectId)) logs.set(card.projectId, resolveProjectLog(project, { projectsDir, ...fs }));
    const found = logs.get(card.projectId);
    if (found.status === 'none') { keep(0); continue; }
    if (found.status !== 'found') { cannot(card, project, WHY[found.status] ?? 'its log could not be found'); continue; }
    try {
      const has = text => { const { all, ours } = linesFor(text, card.identifier); lines = all - ours.length; return hasClosing(text, card, last); };
      let lines = 0;
      if (!has((fs.readFile ?? readFileSync)(found.logPath, 'utf8'))) {
        const line = closingLine({ card, comments: await board.comments(card.id), issue: issueOf(card), agents, now, after: last?.at });
        if (!apply) { log(`would log ${card.identifier}: ${line}`); continue; }
        // Looked at again once nobody else can write it: somebody may have just logged it.
        if (addLogLine(found.logPath, text => (has(text) ? null : line), fs)) { wrote.push(card.identifier); log(`logged ${card.identifier} in the log of ${project.name}`); }
      }
      keep(lines);
    } catch (e) { cannot(card, project, e.code === 'EEXIST' ? 'somebody else is writing it' : e.code ? `it could not be written (${e.code})` : String(e.message).split('\n')[0].slice(0, 120)); }
  }
  const findings = [...failed].map(([key, f]) => ({ key: `log ${key}`, check: 'log', tell: 'Marley', says: `${f.cards.join(', ')} closed with no line in the log of ${f.project?.name ?? 'any project'}: ${f.why}. Each pass tries again${before?.at ? `. The last pass with nothing left over was at ${sayWhen(Date.parse(before.at))}` : ''}` }));
  return { logs: { since, seen, at: failed.size ? before?.at ?? null : new Date(now).toISOString() }, wrote, found: findings };
}
