#!/usr/bin/env node
// GH-405: every open issue in the repos that hold issues has exactly one card on the Staple board. Code only, no AI.
// GH-425: and that card shows by itself that work has started (from the issue's branches) and that it is being checked (a label,
// from its open PR and the ask `programme.mjs ready` posts; the server doesn't let an agent's key set "in review").
//
//   node scripts/board-sync.mjs            show what a pass would do
//   node scripts/board-sync.mjs --apply    do it, read the board again, and say whether the two now agree
//   node scripts/board-sync.mjs --report   list everything an audit of issues, cards and projects would find (GH-443); changes nothing.
//                                          --key <file> reads the board with that key instead of the running agent's
//   node scripts/board-sync.mjs --check    exit 1 if the last pass that agreed is more than 20 minutes old
//
// GH-443: a pass also looks for what an audit of issues, cards and projects would find. It gives a card nobody owns to its project's lead,
// starts a planned project whose work has started, and keeps the titles it wrote the same as their issues'. Anything else is kept in the status file,
// with who it is for and since when, and goes on the daily list (forgotten.mjs). It wakes nobody. It never closes a card on its own judgement.
//
// GH-524: it reads what each card waits for (waits.mjs), tells whoever is waited on, and tells the card's holder, once, when the card, issue or PR it waits for has finished, the agent it waits for
// has written on it, or the board records Warwick's answer. A time that passes wakes nobody. A card with nothing written on it for a day and no such line goes on the daily list. Warwick is never chased. It also rings an agent whose
// @name is in a new card comment, because a comment by itself reaches nobody. A wait that has ended stays with the holder until they write on the card,
// somebody writes a new wait, or the card is moved. What anybody else writes on it doesn't count. A holder who wrote before they were told is still told once.
//
// GH-443: a parked card (in the backlog) must say what brings it back, in the same line as any other wait. One that doesn't, one whose wait has ended, and one whose
// work has merged with nothing to say it is in use go to its holder. Three days after the merge that is so whatever else the card waits for. An issue that a merge closed, though the last thing written on it says it stays open, does too. A card for a tool, skill or guard isn't finished by its issue closing until a line says where it was seen in use.
//
// GH-526: when a card is done and `brief.mjs finish` accepted it on its issue's own points, it closes the issue, and says which card and who.
//
// GH-526: a card that closes with no line in its project's log gets one from the board's record (closed-log.mjs). STAPLE_PROJECTS_DIR: where the project pages are.
//
// GH-506: it also tells a PR's builder in Buzz when the tests on it finish, so nobody has to ask or pass it on.
//
// It replaces the github-card-sync plugin on live, which had no GitHub key for the private repos, waited for a `card` label,
// and couldn't see a card that sits under another card. It signs in with the running agent's own GitHub app and board key.
import { mkdirSync, openSync, closeSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ISSUE_REPOS, REPO, REPOS, askStart, builderOf, buzz, ciOn, github, issueRef, names, releaseOf, roomFor, standingFail } from './programme.mjs';
import { approvalDecisionAt, listCards, parseBoardUrl, readToken } from './board-read.mjs';
import { acceptedFinish, extractPointProofs, isToolWork, notSeen, parseSections, pointsFor, seenInUse, unproved } from './brief.mjs';
import { logClosings } from './closed-log.mjs';
import { NOTHING, closedAnyway, hasWords, saysStaysOpen, whyNotClosed } from './closing-rule.mjs';
import { endOf, movedAt, namedIn, sayWhen, waitsOf } from './waits.mjs';

export { endOf };

export const PROJECTS = Object.freeze({ [REPO]: 'Staple Platform', 'FusionOSv2/mabel': 'MABEL', 'FusionOSv2/cap': 'CAP' });
export const MAX_NEW = 30; // More than this in one pass means something was misread, so nothing is made.
export const STALE_MINUTES = 20;
const finished = new Set(['done', 'cancelled']), DAY = 86_400_000;
export const STAPLE_ROOM = 'bf84f33f-762c-46c3-a5e2-20716c6aaca1';

const short = repo => (repo === REPO ? 'GH-' : `${repo.split('/')[1]}#`);
export const refOf = (repo, number) => (repo === REPO ? `staple#${number}` : `${short(repo)}${number}`);

/** A card belongs to the first issue it links, in any of the repos; later links are only mentions. */
export function homeOf(description, repos = ISSUE_REPOS) {
  const m = [...String(description ?? '').matchAll(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)(?!\d)/gi)]
    .map(x => ({ repo: repos.find(r => r.toLowerCase() === x[1].toLowerCase()), number: Number(x[2]) })).find(x => x.repo);
  return m ?? null;
}

/** Every open issue gets a card, so a forgotten label can't hide one. Only these stay off the board. */
export function wantsCard(issue) {
  const l = names(issue);
  if (l.includes('wayfinder:map') || l.includes('no-card')) return false;
  return l.includes('card') || !(l.includes('decision') || l.includes('parked'));
}

/** What a pass should do (`actions`), and what only a person can settle (`problems`). Pure. */
export function planAll({ issuesByRepo, cards, repos = ISSUE_REPOS }) {
  const byId = new Map(cards.map(c => [c.id, c])), home = new Map(cards.map(c => [c.id, homeOf(c.description, repos)]));
  const same = (a, b) => a && b && a.repo === b.repo && a.number === b.number;
  // A work package under its own issue's card is part of that card, not a second one.
  const under = card => {
    const seen = new Set([card.id]);
    for (let p = byId.get(card.parentId); p && !seen.has(p.id); p = byId.get(p.parentId)) {
      seen.add(p.id);
      if (p.status !== 'cancelled' && same(home.get(p.id), home.get(card.id))) return true;
    }
    return false;
  };
  const actions = [], problems = [];
  for (const repo of repos) {
    const seen = new Set();
    for (const issue of issuesByRepo[repo] ?? []) {
      if (issue.pull_request || seen.has(issue.number)) continue;
      seen.add(issue.number);
      const at = { repo, number: issue.number }, all = cards.filter(c => same(home.get(c.id), at));
      const main = all.filter(c => c.status !== 'cancelled' && !under(c)), open = main.filter(c => !finished.has(c.status));
      const say = (kind, list) => problems.push({ kind, ...at, cards: list.map(c => c.identifier ?? c.id) });
      if (issue.state === 'closed') {
        const status = issue.state_reason === 'not_planned' ? 'cancelled' : 'done';
        for (const c of open) {
          if (c.assigneeUserId) say('held-by-person', [c]);
          else if (c.activeRun || c.executionRunId) say('agent-running', [c]);
          else actions.push({ type: 'finish', ...at, card: c.id, identifier: c.identifier, status });
        }
        continue;
      }
      if (open.length > 1) say('two-cards', open);
      else if (open.length === 1) continue;
      else if (main.length) say('finished-early', main);
      else if (!wantsCard(issue)) continue;
      // Somebody cancelled it on purpose, so it is never made again; but the issue is still open, so they disagree.
      else if (all.length) say('cancelled-early', all);
      else actions.push({ type: 'create', ...at, title: `${short(repo)}${issue.number}: ${issue.title}`, description: `https://github.com/${repo}/issues/${issue.number}\n`, project: PROJECTS[repo] });
    }
  }
  return { actions, problems };
}

const WORDS = {
  'two-cards': 'has more than one open card', 'finished-early': 'is open but its card is finished', 'cancelled-early': 'is open but its card was cancelled',
  'held-by-person': 'is closed but a person holds its open card', 'agent-running': 'is closed but an agent is still running on its card',
  missing: 'has no card', unfinished: 'is closed but its card is open',
};
export const lineFor = p => `${refOf(p.repo, p.number)} ${WORDS[p.kind]}${p.cards?.length ? ` (${p.cards.join(', ')})` : ''}`;

/** The one open card of every open issue, which is the only card a pass may move. Pure. */
export function openCards({ issuesByRepo, cards, repos = ISSUE_REPOS }) {
  const { problems } = planAll({ issuesByRepo, cards, repos }), twice = new Set(problems.filter(p => p.kind === 'two-cards').flatMap(p => p.cards));
  const byId = new Map(cards.map(c => [c.id, c]));
  return repos.flatMap(repo => (issuesByRepo[repo] ?? []).filter(i => i.state !== 'closed' && !i.pull_request).flatMap(({ number }) => {
    const all = cards.filter(c => { const h = homeOf(c.description, repos); return h?.repo === repo && h.number === number && !finished.has(c.status); });
    // The top one: a work package under the issue's own card is part of that card.
    const top = all.filter(c => { const seen = new Set([c.id]); for (let p = byId.get(c.parentId); p && !seen.has(p.id); p = byId.get(p.parentId)) { seen.add(p.id); if (all.includes(p)) return false; } return true; });
    return top.length === 1 && !twice.has(top[0].identifier ?? top[0].id) ? [{ repo, number, card: top[0] }] : [];
  }));
}

/** Every open card of every open issue, however many it has. Only for looking: a pass moves none of these. */
export const issueCards = ({ issuesByRepo, cards, repos = ISSUE_REPOS }) => cards.filter(c => !finished.has(c.status)).flatMap(card => {
  const h = homeOf(card.description, repos), i = h && (issuesByRepo[h.repo] ?? []).find(x => x.number === h.number && !x.pull_request);
  return i && i.state !== 'closed' ? [{ ...h, card }] : [];
});

/** GH-526: closes an open issue whose one card is done, when `brief.mjs finish` accepted that card on the points the issue has now. Anything else stays
 *  open, and `notes` says why where the finish check did pass. It never closes a card and never opens an issue again. */
export async function closeIssues({ board, github: gh, issuesByRepo, cards, agents, repos = ISSUE_REPOS, apply = false, log = console.log }) {
  const closed = [], notes = {};
  for (const p of planAll({ issuesByRepo, cards, repos }).problems.filter(x => x.kind === 'finished-early' && x.cards.length === 1)) {
    const ref = refOf(p.repo, p.number), issue = issuesByRepo[p.repo].find(i => i.number === p.number && !i.pull_request), card = cards.find(c => (c.identifier ?? c.id) === p.cards[0]);
    const points = parseSections(issue.body).finishPoints;
    if (!points.length || !wantsCard(issue)) continue;
    try {
      const comments = (await board.comments(card.id)).filter(c => !c.deletedAt), note = acceptedFinish({ comments, activity: await board.activity(card.id), points });
      if (!note) continue;
      // An older note may have been left on the issue's points for proofs of the card's own.
      const others = !pointsFor((card.descriptionTruncated ? await board.card(card.id) : card).description, issue.body).closes;
      const proofs = extractPointProofs(comments, points), under = cards.find(c => { const h = homeOf(c.description, repos); return h?.repo === p.repo && h.number === p.number && !finished.has(c.status); });
      const pr = Object.keys(REPOS).flatMap(from => gh.prs(from).map(x => ({ from, x }))).find(({ from, x }) => answers(x, from, p));
      const why = !note.same ? 'the card was finished on other points than the issue has now' : others ? "the card has its own points, which aren't the issue's" : !points.every(x => proofs.get(x.number).valid.length) ? 'a point no longer has its proof on the card'
        : issue.state_reason === 'reopened' ? 'somebody opened it again after it was closed' : pr ? `${refOf(pr.from, pr.x.number)} for it is still open` : under ? `${under.identifier} for it is still open` : null;
      if (why) { notes[ref] = `Left open: ${why}`; continue; }
      if (!apply) { log(`would close ${ref}: ${card.identifier} is finished`); notes[ref] = 'The next pass closes it'; continue; }
      // Look once more just before closing: somebody may have changed either since they were read.
      const now = gh.fresh(p.repo, p.number), its = await board.card(card.id);
      if (now.state !== 'open' || now.state_reason === 'reopened' || now.body !== issue.body || its.status !== 'done') continue;
      const who = agents.find(a => a.id === note.by)?.name ?? 'an agent';
      gh.close(p.repo, p.number, `Done. Card ${card.identifier} is finished, and ${points.length === 1 ? 'the finish point here has' : `all ${points.length} finish points here have`} proof on it. Finished by ${who}. (Closed by the board check.)`);
      issue.state = 'closed'; closed.push(ref); log(`closed ${ref}: ${card.identifier} is finished`);
    } catch (e) { notes[ref] = 'Left open: something about it could not be read or written this time'; log(`couldn't close ${ref}: ${String(e.message).split('\n')[0].slice(0, 160)}`); }
  }
  return { closed, notes };
}
/** GH-443: the closed issues whose card a pass leaves open: it is for a tool, skill or guard and nothing on it says it is in use, or its last note says something is still off
 *  and names no card that switches it on. A merge closes an issue without asking either. Merged isn't in use. */
export async function notInUse({ board, github: gh = null, issuesByRepo, cards, repos = ISSUE_REPOS }) {
  const notes = {}, held = new Set();
  for (const a of planAll({ issuesByRepo, cards, repos }).actions.filter(x => x.type === 'finish' && x.status === 'done')) {
    const issue = issuesByRepo[a.repo].find(i => i.number === a.number && !i.pull_request);
    const card = cards.find(c => c.id === a.card), comments = await board.comments(a.card), why = whyNotClosed({ card, ...notSeen({ issue, repo: a.repo, title: card?.title, description: card?.description, labels: card?.labels }, comments), comments, cards, elsewhere: gh && !hasWords(comments) ? wordsElsewhere({ github: gh, repo: a.repo, number: a.number }) : null });
    // With nothing written anywhere there is nothing to hold it for: it closes, and is reported after.
    if (why === null || why === NOTHING) continue;
    held.add(a.card); notes[refOf(a.repo, a.number)] = `Left open: ${why}`;
  }
  return { notes, held };
}
/** What an issue and the PRs merged for it say, newest first: for a card that has nothing written on it. */
export function wordsElsewhere({ github: gh, repo, number }) {
  const prs = Object.keys(REPOS).flatMap(from => gh.merged(from).filter(pr => answers(pr, from, { repo, number })));
  return [...gh.said(repo, number).map(c => ({ at: c.created_at, body: c.body })), ...prs.map(pr => ({ at: pr.merged_at, body: pr.body }))].filter(x => String(x.body ?? '').trim()).sort((a, b) => b.at.localeCompare(a.at)).map(x => x.body);
}
/** Is this open PR for that issue? By its title or branch, or any "Part of", "Closes" or "Fixes" in it, not only the first. */
function answers(pr, from, { repo, number }) {
  const main = issueRef(pr, from);
  if (main?.repo === repo && main.number === number) return true;
  return [...String(pr.body ?? '').matchAll(/\b(?:part of|close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+)?(?:#|\/issues\/)(\d+)(?!\d)/gi)]
    .some(([, r, n]) => Number(n) === number && (r ?? (REPOS[from].ownIssues ? from : REPO)).toLowerCase() === repo.toLowerCase());
}

/** Which issue a branch is for: gh-<n>-something, in the issue's own repo. */
export const issueOfBranch = name => Number(/^gh-(\d+)-/i.exec(name)?.[1] ?? 0) || null;

/** The server wakes a card's agent when the card leaves backlog, and keeps trying to start that agent while it is in progress.
 *  Only a wake switch that is off stops it for certain: a paused agent's wake can be kept and used when it is let go. */
export function staysAsleep(agent) {
  const h = agent?.runtimeConfig?.heartbeat ?? {};
  return (h.wakeOnDemand ?? h.wakeOnAssignment ?? h.wakeOnOnDemand ?? h.wakeOnAutomation ?? true) === false && h.selfWakeOnly !== true;
}

/** Work has started and the card doesn't say so: 'move' it, or why a person has to look, or null to leave it be. Pure. */
export function startMove({ card, agent, activity, changedAt }) {
  if (!['backlog', 'todo'].includes(card.status) || card.assigneeUserId || card.activeRun || card.executionRunId) return null;
  if ((card.blockedBy ?? []).some(b => b.status !== 'done')) return null;
  if (movedAt(activity) >= changedAt) return null;
  if (!card.assigneeAgentId) return 'nobody-on-it';
  return staysAsleep(agent) ? 'move' : 'would-wake';
}

const LAG = {
  'nobody-on-it': 'work has started, but nobody is on the card, so it can\'t say in progress',
  'would-wake': 'work has started, but moving the card could wake its agent, so it was left',
  refused: 'work has started, but the board refused the move',
  move: 'work has started, but the card doesn\'t say in progress yet',
};
export const CHECKING = 'Being checked';
Object.assign(LAG, { label: `it's being checked, but the card has no "${CHECKING}" label yet`, unlabel: `it isn't being checked now, but the card still has the "${CHECKING}" label` });
export const lagLine = x => `${refOf(x.repo, x.number)} (${x.identifier}, ${x.status === 'todo' ? 'to do' : x.status.replace('_', ' ')}): ${LAG[x.kind]}`;

/** Moves each card whose issue has a branch with work that isn't on main yet. Returns what it moved and what it left for a person. */
export async function syncStarted({ board, github: gh, issuesByRepo, cards, repos = ISSUE_REPOS, apply = false, log = console.log }) {
  const waiting = openCards({ issuesByRepo, cards, repos }).filter(x => ['backlog', 'todo'].includes(x.card.status) && !x.card.assigneeUserId), moved = [], left = [];
  let agents = null;
  for (const repo of repos) {
    const here = waiting.filter(x => x.repo === repo), branches = here.length ? gh.branches(repo) : [];
    for (const { number, card: listed } of here) {
      const work = branches.filter(b => issueOfBranch(b.name) === number).map(b => gh.ahead(repo, b.commit.sha)).filter(Boolean);
      if (!work.length) continue;
      const changedAt = Math.max(...work.map(at => Date.parse(at)));
      // Everything about the card is read again here, just before it is moved.
      const activity = await board.activity(listed.id); agents = apply || !agents ? await board.agents() : agents;
      const card = await board.card(listed.id), kind = startMove({ card, agent: agents.find(a => a.id === card.assigneeAgentId), activity, changedAt });
      if (!kind) continue;
      const at = { repo, number, identifier: card.identifier, status: card.status };
      if (kind !== 'move') { left.push({ ...at, kind }); continue; }
      log(`${apply ? '' : 'would '}move ${card.identifier} to in progress: work has started on ${refOf(repo, number)}`);
      if (!apply) { left.push({ ...at, kind }); continue; }
      // One card the board won't move must not stop the rest, or read as a broken sync.
      try { await board.start(card.id); moved.push(card.identifier); } catch (e) { if (!/HTTP 4(09|22)$/.test(e.message)) throw e; left.push({ ...at, kind: 'refused' }); }
    }
  }
  return { moved, left: left.map(lagLine).sort() };
}

/** Is this PR waiting on a checker? `asks` are the messages in the checkers' room that hold its newest commit, so a commit
 *  pushed after the ask answers no by itself, and so does a FAIL at that commit. After a PASS it is yes until the merge. */
export function beingChecked({ pr, asks, files, issue, comments, repo }) {
  if (pr.state !== 'open' || pr.draft) return false;
  const ask = askStart('', pr).slice(1);
  if (!asks.some(m => /^@\S+/.test(m) && m.replace(/^@\S+/, '').startsWith(ask))) return false;
  return standingFail({ pr, files, issue, comments, repo })?.stale !== false;
}

/** The "Being checked" label, on and off. It changes no status, wakes nobody, and keeps every other label. */
export async function syncChecking({ board, github: gh, issuesByRepo, cards, repos = ISSUE_REPOS, apply = false, log = console.log }) {
  const open = openCards({ issuesByRepo, cards, repos }), checking = new Set(), changed = [], left = [];
  try {
    for (const repo of repos) for (const pr of gh.prs(repo)) {
      const ref = issueRef(pr, repo), x = ref && open.find(o => o.repo === ref.repo && o.number === ref.number);
      if (!x || checking.has(x.card.id) || pr.draft) continue;
      const asks = gh.asks(repo, pr);
      if (asks.length && beingChecked({ pr, repo, asks, issue: issuesByRepo[ref.repo].find(i => i.number === ref.number), ...gh.checks(repo, pr) })) checking.add(x.card.id);
    }
  } catch (e) {
    // "Couldn't look" is never "nobody asked", so no label is touched; the rest of the pass still counts.
    log(`Couldn't tell what is being checked, so no label was changed: ${String(e.message).split('\n')[0].slice(0, 160)}`);
    return { labelled: [], left: [], couldNotLook: true };
  }
  const has = c => (c.labels ?? []).some(l => l.name === CHECKING), where = new Map(open.map(x => [x.card.id, x]));
  let label = null;
  for (const listed of cards.filter(c => has(c) !== checking.has(c.id))) {
    const on = checking.has(listed.id), at = where.get(listed.id) ?? { ...homeOf(listed.description, repos) };
    if (!at.repo) continue;
    const card = await board.card(listed.id);
    if (has(card) === on || card.assigneeUserId || card.status === 'blocked') continue;
    // Somebody put it back since the work last changed, so it isn't shown as being checked over their head.
    if (on && ['backlog', 'todo'].includes(card.status)) {
      const pr = gh.prs(at.repo).find(p => issueRef(p, at.repo)?.number === at.number), when = pr && gh.ahead(at.repo, pr.head.sha);
      if (!when || movedAt(await board.activity(card.id)) >= Date.parse(when)) continue;
    }
    log(`${apply ? '' : 'would '}${on ? 'add' : 'take off'} "${CHECKING}": ${card.identifier}, ${refOf(at.repo, at.number)}`);
    if (!apply) { left.push({ repo: at.repo, number: at.number, identifier: card.identifier, status: card.status, kind: on ? 'label' : 'unlabel' }); continue; }
    if (on) label ??= (await board.labels()).find(l => l.name === CHECKING) ?? await board.makeLabel(CHECKING);
    const others = card.labels.filter(l => l.name !== CHECKING).map(l => l.id);
    await board.label(card.id, on ? [...others, label.id] : others);
    changed.push(`${on ? '+' : '-'}${card.identifier}`);
  }
  return { labelled: changed, left: left.map(lagLine).sort() };
}

/** How the tests on a commit ended: 'green', 'red', or null while they run, or when none ran. Where a gate decides, nothing has ended
 *  until the gate has: it is only listed once the other jobs are done. */
export function testsEnded(repo, ci) {
  const ran = ci.runs.filter(r => ['PASS', 'FAIL'].includes(r.status));
  if (!REPOS[repo].ci || !ran.length || ci.runs.some(r => !['PASS', 'FAIL', 'SKIPPED'].includes(r.status))) return null;
  if (REPOS[repo].ci === 'gate' && !/gate$/.test(ci.name ?? '')) return null;
  return ci.status === 'PASS' ? 'green' : 'red';
}
/** Whose own GitHub app opened the PR, for one that names no builder: a missing line is theirs to add. Null for a person's sign-in. */
const openedBy = pr => { const who = /^([a-z]+)-wa\[bot\]$/.exec(pr.user?.login ?? '')?.[1]; return who ? who[0].toUpperCase() + who.slice(1) : null; };
export function testsText({ pr, ci, ended }) {
  const clean = s => String(s ?? '').replace(/[@\r\n]/g, ' ').trim().slice(0, 80), red = ci.runs.filter(r => r.status === 'FAIL');
  // The gate only repeats what the others said, so it is named only when nothing else is red.
  const jobs = red.filter(r => !/gate$/.test(r.name)), list = jobs.length ? jobs : red.length ? red : [{ name: ci.name, conclusion: ci.conclusion, url: ci.url }];
  return `@${builderOf(pr) ?? openedBy(pr) ?? 'Marley'} tests finished on ${pr.html_url} at \`${pr.head.sha}\`: ${ended === 'green' ? 'all green.' : `red.\n${list.map(r => `- ${clean(r.name)}${r.conclusion && r.conclusion !== 'failure' ? ` (${clean(r.conclusion).replace('_', ' ')})` : ''}: ${r.url}`).join('\n')}`}`;
}

/** GH-506: tells each open PR's builder once how the tests on its newest commit ended, and again only if a re-run ends the other way.
 *  `told` is what was said before, by PR; with none, this is the first pass here, so what has already ended is noted and not told.
 *  A PR from somebody else's copy of the repo is left alone: anybody can open one, and name whom they like in it. */
export function tellBuilders({ github: gh, say, told, apply = false, log = console.log, repos = Object.keys(REPOS).filter(r => REPOS[r].ci) }) {
  const now = {}, problems = [];
  for (const repo of repos) try {
    for (const pr of gh.prs(repo)) {
      const key = `${repo}#${pr.number}`;
      if (told?.[key]) now[key] = told[key];
      if (pr.head.repo?.full_name?.toLowerCase() !== repo.toLowerCase()) continue;
      const ci = gh.tests(repo, pr.head.sha), ended = testsEnded(repo, ci), said = `${pr.head.sha} ${ended}`;
      if (!ended || said === told?.[key]) continue;
      if (told) {
        const text = testsText({ pr, ci, ended });
        log(`${apply ? '' : 'would '}tell ${text.split('\n')[0]}`);
        if (apply) say(text);
      }
      now[key] = said;
    }
  } catch (e) {
    // What couldn't be read or said is tried again next pass, and never holds up the cards.
    for (const [k, v] of Object.entries(told ?? {})) if (k.startsWith(`${repo}#`)) now[k] ??= v;
    problems.push(`${repo}: ${String(e.message).split('\n')[0].slice(0, 160)}`);
    log(`Couldn't tell a builder about tests in ${problems.at(-1)}`);
  }
  // A first pass that couldn't look everywhere has noted nothing, or the next would tell what had ended long before.
  return { told: !told && problems.length ? undefined : now, problems };
}

/** What is still out of step after a pass. An agent finishing its run is normal, so that alone is never an alarm. */
export function outOfStep(plan) {
  return [...plan.problems.filter(p => p.kind !== 'agent-running'),
    ...plan.actions.map(a => (a.type === 'create' ? { kind: 'missing', repo: a.repo, number: a.number } : { kind: 'unfinished', repo: a.repo, number: a.number, cards: [a.identifier ?? a.card] }))].map(lineFor).sort();
}

export const QUIET_HOURS = 24;
const statusWords = s => (s === 'todo' ? 'to do' : s.replace('_', ' '));
/** What the card's own holder wrote on it, for one whose key can't fill the board's field in: "Unblock owner: Silas. Waiting on Warwick: which
 *  day?". Nobody else's comment counts, nor one from an earlier time it was blocked (an hour's grace, for saying so and then moving it). */
export const holderSays = (c, comments) => (comments ?? []).some(x => !x.deletedAt && /^\W*unblock owner:\W*\w[^\n]*?\bwaiting on [^:\n]*\w[^:\n]*:\W*\w/i.test(x.body ?? '')
  && Boolean(x.authorAgentId ? x.authorAgentId === c.assigneeAgentId : x.authorUserId && x.authorUserId === c.assigneeUserId)
  && !(Date.parse(x.createdAt) < Date.parse(c.blockedTransitionAt) - 3_600_000));
/** A blocked card says on whom when it names who can unblock it and what they must do, in the board's field or its holder's comment, or waits on
 *  a card that isn't finished. */
export const saysOnWhom = c => Boolean(c.holderSays || (c.unblockDescriptor?.owner && String(c.unblockDescriptor.action ?? '').trim()) || (c.blockedBy ?? []).some(b => !finished.has(b.status)) || c.live?.some(w => w.until !== null) || c.ended?.length);

/** What a project's state should be, going by its cards: null when it is right, else why it is wrong. */
export function projectState(project, cards) {
  const live = cards.filter(c => !finished.has(c.status)), begun = cards.some(c => !['backlog', 'todo', 'cancelled'].includes(c.status));
  if (['completed', 'cancelled'].includes(project.status)) return live.length ? `says ${project.status}, but ${live.length} of its cards are still open` : null;
  if (project.status === 'in_progress') {
    if (cards.length && !live.length) return 'says in progress, but every card on it is finished';
    return live.length && live.every(c => c.status === 'backlog') ? 'says in progress, but every open card on it is in the backlog' : null;
  }
  // One finished card and the rest in the backlog is planned as much as begun, so it is left as it says.
  if (!begun || (live.length && live.every(c => c.status === 'backlog'))) return null;
  return live.length ? `says ${project.status}, but work on it has started` : `says ${project.status}, but every card on it is finished`;
}
/** The one wrong state with only one right answer. */
const shouldStart = (p, cards) => p.status === 'planned' && !p.archivedAt && cards.some(c => !finished.has(c.status)) && Boolean(projectState(p, cards));

/** A card nobody owns goes to its project's lead: 'give' it, or why not. A backlog card wakes nobody; any other is only given to an
 *  agent whose wake switch is off. The board doesn't let an agent give work to a paused seat, so that isn't tried. */
export function ownerFor({ card, project, agents, refused = {} }) {
  const lead = agents.find(a => a.id === project?.leadAgentId);
  if (!lead) return { kind: 'no-lead' };
  if (lead.status === 'paused') return { kind: 'paused', lead };
  if (refused[card.id] === lead.id) return { kind: 'refused', lead };
  return { kind: card.status === 'backlog' || staysAsleep(lead) ? 'give' : 'would-wake', lead };
}
const NO_OWNER = { give: l => `. A pass gives it to its project's lead, ${l.name}`, paused: l => `, and the seat of its project's lead, ${l.name}, is paused`, refused: l => `, and the board refused to give it to its project's lead, ${l.name}`, 'would-wake': l => `, and giving it to its project's lead could wake ${l.name}`, 'no-lead': () => ', and its project has no lead' };
/** The title a pass gave this card, put right to what its issue is called now; null when it is right, or somebody chose their own. */
export function titleFor(card, issue, repo) {
  const start = `${short(repo)}${issue.number}: `, title = start + issue.title.trim();
  return card.title?.startsWith(start) && card.title.trim() !== title ? title : null;
}
const LEAD = 'Marley'; // Who a finding is for when it has nobody else to go to.

/** Everything an audit of issues, cards and projects would find. Pure, and no model reads anything. Each finding says which check, what,
 *  and who it is for: the card's owner, else the project's lead. A card a person holds is for the project's lead too. */
export function audit({ issuesByRepo, cards, projects, agents, refused = {}, notes = {}, repos = ISSUE_REPOS, now = Date.now(), questions = [], releases = [] }) {
  const name = id => agents.find(a => a.id === id)?.name ?? null, project = new Map(projects.map(p => [p.id, p])), found = [];
  const owner = c => name(c.assigneeAgentId), owned = c => Boolean(c.assigneeAgentId || c.assigneeUserId), lead = p => name(p?.leadAgentId);
  const live = cards.filter(c => !finished.has(c.status)), teller = c => (c && owner(c)) ?? lead(project.get(c?.projectId)) ?? LEAD;
  const add = (check, about, says, tell, more = {}) => found.push({ key: `${check} ${about}`, check, says, tell, ...more });
  const card = (check, c, says, tell = teller(c), about = c.identifier, more = {}) => add(check, about, `${c.identifier} (${statusWords(c.status)}${owned(c) ? `, ${owner(c) ?? 'a person'}` : ''}) ${says}`, tell, more);
  // Issues against cards: what a pass already works out. An agent finishing its run is normal, so that alone is never a finding.
  const plan = planAll({ issuesByRepo, cards, repos }), told = new Set(plan.problems.filter(p => p.kind === 'agent-running').flatMap(p => p.cards));
  for (const p of [...plan.problems.filter(x => x.kind !== 'agent-running'), ...plan.actions.map(a => ({ kind: a.type === 'create' ? 'missing' : 'unfinished', repo: a.repo, number: a.number, ...(a.type === 'finish' ? { cards: [a.identifier] } : {}) }))]) {
    for (const id of p.cards ?? []) told.add(id);
    add('issue', refOf(p.repo, p.number), `${lineFor(p)}${notes[refOf(p.repo, p.number)] ? `. ${notes[refOf(p.repo, p.number)]}` : ''}`, p.cards ? teller(cards.find(c => p.cards.includes(c.identifier))) : lead(projects.find(x => x.name === PROJECTS[p.repo])) ?? LEAD);
  }
  for (const c of live) {
    const h = homeOf(c.description, repos), i = h && (issuesByRepo[h.repo] ?? []).find(x => x.number === h.number && !x.pull_request), its = project.get(c.projectId);
    // A pass leaves a card under its issue's own card alone, so a closed issue could keep one open and nobody would hear.
    if (i?.state === 'closed' && !told.has(c.identifier)) card('issue', c, `is open, but its issue ${refOf(h.repo, h.number)} is closed`);
    if (h && !i) card('issue', c, `links ${refOf(h.repo, h.number)}, which isn't an issue there`);
    // A pass puts an old title right, so it is only for somebody to look at when the board refused that.
    const title = i && titleFor(c, i, h.repo), no = title && refused[`title ${c.id}`] === title;
    if (title) card('title', c, `still has the old title of its issue, ${refOf(h.repo, h.number)}${no ? ', and the board refused to change it' : '. A pass puts it right'}`, no ? LEAD : undefined);
    if (!owned(c)) { const o = ownerFor({ card: c, project: its, agents, refused }); card('owner', c, `has no owner${NO_OWNER[o.kind](o.lead)}`, o.kind === 'give' ? o.lead.name : LEAD); }
    if (!its) card('project', c, 'is in no project');
    else if (h && h.repo !== REPO && its.name !== PROJECTS[h.repo]) card('project', c, `is in ${its.name}, but its issue is ${PROJECTS[h.repo]}'s`);
    if (c.parked) card('parked', c, 'is parked, but doesn\'t say why, or what brings it back');
    if (c.unused) card('merged', c, `is parked, but work for it merged on ${c.unused.slice(0, 10)}, and nothing on it says where that is in use. Switch it on, or say what it waits for`);
    if (c.notInUse) card('merged', c, `is merged but not in use: it is parked, its work merged on ${c.notInUse.slice(0, 10)}, and no line on it says where that was seen working. A wait doesn't answer this. Once it is in use, write "In use: <where, and what you saw>" on it`);
    if (c.proven) card('proven', c, 'has proof for every one of its points, but is still open');
    if (c.mergedAt) card('merged', c, `says ${statusWords(c.status)}, but work for it merged on ${c.mergedAt.slice(0, 10)}. Move it to where the work is, or back again if nothing more is planned yet`);
    for (const e of c.ended ?? []) card('ended', c, e.says, undefined, `${c.identifier} ${e.key}`, e.happened ? { happened: true, ...(e.rung ? { rung: true } : {}) } : {});
    if (c.notAsked) card('asked', c, 'waits on Warwick, but has no open question in the Staple App. Ask it there once, or, if Warwick only has to do something, say so with `brief.mjs wait --on Warwick --until 24h`');
    const lost = c.assigneeUserId ? [] : (c.live ?? []).flatMap(w => w.on.filter(o => o.kind === 'unknown' || o.gone).map(o => o.name));
    if (lost.length) card('lost', c, `waits on "${lost.join('", "').replace(/[@\r\n]/g, ' ')}", which is no agent, card, issue or PR I know, so nobody was told`);
    // Not lastActivityAt: the board's own retries every few hours count towards it, so no card would ever look quiet.
    const quiet = now - Date.parse(c.updatedAt), waits = c.live?.length || c.ended?.length || (c.blockedBy ?? []).some(b => !finished.has(b.status));
    if (['in_progress', 'in_review', 'blocked', 'todo'].includes(c.status) && quiet > QUIET_HOURS * 3_600_000 && !waits && c.assigneeAgentId && !(c.status === 'blocked' && !saysOnWhom(c))) card('quiet', c, `has had no change or comment for ${quiet < 2 * DAY ? 'a day' : `${Math.floor(quiet / DAY)} days`}, and doesn't say what it waits for and until when`);
    if (c.status === 'blocked' && !saysOnWhom(c)) card('blocked', c, `doesn't say what it waits for. Name yourself as its unblock owner (the board lets an agent name nobody else) and give the action, such as "Waiting on Warwick:" and the question. If your key can't, start a comment on the card with "Unblock owner: ${owner(c) ?? 'your name'}. Waiting on Warwick:" and the question`);
  }
  for (const p of projects.filter(x => !x.archivedAt)) {
    const its = cards.filter(c => c.projectId === p.id), active = its.some(c => !finished.has(c.status)) || (['planned', 'in_progress'].includes(p.status) && its.length > 0), wrong = projectState(p, its);
    const say = (check, says, tell = lead(p) ?? LEAD) => add(check, p.name, `${p.name} ${says}`, tell);
    if (wrong) say('state', wrong + (refused[p.id] ? ', and the board refused to change it' : ''), refused[p.id] ? LEAD : undefined);
    if (active && !lead(p) && !p.leadUserId) say('lead', 'has no lead');
    if (active && !p.goalId && !p.goalIds?.length) say('goal', 'has no goal');
  }
  for (const q of questions ?? []) add('question', q.id, `Question ${q.id} is still open for Warwick, but ${q.cards.join(' and ')} ${q.cards.length > 1 ? 'are' : 'is'} finished. Take it back, or say why it still matters`, name(q.by) ?? LEAD);
  for (const m of releases) if (m.state === 'open' && releaseOf(m)?.live) add('release', m.title, `${m.title} is live, but its milestone is still open${m.open_issues ? ` with ${m.open_issues} open issue${m.open_issues > 1 ? 's' : ''}` : ''}`, LEAD);
  const issues = repos.flatMap(r => issuesByRepo[r] ?? []).filter(i => !i.pull_request), open = issues.filter(i => i.state !== 'closed'), carded = new Set(cards.map(c => homeOf(c.description, repos)).filter(Boolean).map(h => refOf(h.repo, h.number)));
  return { found, ...(questions ? {} : { unasked: true }), compared: { cards: cards.length, live: live.length, issues: issues.length, open: open.length, projects: projects.length },
    offBoard: repos.flatMap(r => (issuesByRepo[r] ?? []).filter(i => i.state !== 'closed' && !i.pull_request && !wantsCard(i)).map(i => refOf(r, i.number))).filter(x => !carded.has(x)) };
}

/** Questions still open for Warwick whose every card is finished. One on no card, or on a card this key can't see, says nothing. Null when the board won't list them. */
export async function deadQuestions(board, cards) {
  const found = [];
  let open;
  try { open = await board.questions?.(); } catch (e) { if (!/HTTP 40[34]$/.test(e.message)) throw e; }
  if (!open) return null;
  for (const a of open) {
    const on = (await board.questionCards(a.id)).map(x => cards.find(c => c.id === x.id));
    if (on.length && on.every(c => c && finished.has(c.status))) found.push({ id: a.id.slice(0, 8), by: a.requestedByAgentId, cards: on.map(c => c.identifier) });
  }
  return found;
}
/** Card numbers below the newest that the list leaves out and the board won't show this key. */
export async function unreadable(board, cards) {
  const [, letters] = /^([A-Z]+)-\d+$/.exec(cards[0]?.identifier ?? '') ?? [], have = new Set(cards.map(c => c.identifier)), out = [];
  if (letters) for (let n = Math.max(...cards.map(c => Number(c.identifier.split('-')[1]))) - 1; n > 0; n--) {
    const id = `${letters}-${n}`;
    if (!have.has(id)) try { await board.card(id); } catch (e) { if (!/HTTP 40[34]$/.test(e.message)) throw e; out.unshift(id); }
  }
  return out;
}

/** Does the board, or GitHub, say there is no such card, issue or PR? One that can't be looked at isn't gone. */
async function isGone(on, { board, github: gh, issuesByRepo, cards }) {
  const none = e => /HTTP 404|Not Found/i.test(`${e?.stderr ?? ''} ${e?.message ?? ''}`);
  if (on.kind === 'card') return !cards.some(c => c.identifier === on.name) && board.card(on.name).then(c => !c?.id, none);
  if (on.kind !== 'github' || !gh?.item || issuesByRepo[on.repo]?.some(i => i.number === on.number)) return false;
  try { gh.item(on.repo, on.number); return false; } catch (e) { return none(e); }
}

/** GH-524: what a card waits for now (`live`), and which waits have ended with nobody having picked it up (`ended`). `told`: the ended waits a holder has already been told of,
 *  each as "<card> <key>"; with none, this is the first pass that keeps them. `over`: every wait that has ended, for the next pass. */
export async function waitState({ card, comments, board, github, issuesByRepo, cards, agents, now, told }) {
  const field = card.status === 'blocked' && Boolean(card.unblockDescriptor?.action);
  const activity = field ? await board.activity(card.id) : [], waiting = waitsOf({ card, comments, activity, agents, now }), live = [], ended = [], over = [];
  const waits = (waiting?.waits ?? []).map(w => ({ ...w, by: waiting.by, at: waiting.at }));
  // The board's own "blocked by" is a wait too, and needs no time: it ends when the last of those cards is finished.
  const blockers = ['blocked', 'backlog'].includes(card.status) ? (card.blockedBy ?? []).map(b => b.identifier).filter(Boolean).sort() : [];
  if (blockers.length) waits.push({ on: blockers.map(name => ({ kind: 'card', name })), until: null, blockers: true, key: `blocked by ${blockers.join('+')}`, by: null, at: Date.parse(card.blockedTransitionAt) || 0 });
  // Approvals this key may not see say nothing: such a question is neither missing nor answered. They are read once, and only for a card that waits on Warwick.
  let read; const approvals = () => (read ??= board.approvals(card.id).catch(e => { if (!/HTTP 40[34]$/.test(e.message)) throw e; return null; }));
  // A board approval decided after the wait was written ends it, unless another question on the card is still open.
  const answered = async since => {
    const all = await approvals() ?? [];
    if (all.some(a => a.status === 'pending')) return null;
    const decisions = all.map(approval => ({ at: approvalDecisionAt(approval), status: approval.status })).filter(d => d.at !== null && d.at > since);
    if (!decisions.length) return null;
    const at = Math.max(...decisions.map(d => d.at));
    const answers = new Set(decisions.filter(d => d.at === at).map(d => d.status === 'approved' ? 'yes' : 'no'));
    const outcome = answers.size === 1 ? `a ${[...answers][0]} on the approval` : 'both a yes and a no on its approvals';
    return { at, how: `and the board records ${outcome}. Read the decision there. Don't ask again` };
  };
  for (const w of waits) {
    // With no time on it, "Waiting on Warwick" has no end of its own. Moving the card back into active work after it was written is one.
    if (w.until === null && !w.blockers && !['blocked', 'backlog'].includes(card.status) && movedAt(await board.activity(card.id)) > w.at) continue;
    const done = await Promise.all(w.on.map(async on => ({ on, end: on.kind === 'warwick' ? await answered(w.at) : endOf(on, { cards, issuesByRepo, github, card, comments, since: w.at }) }))), all = done.every(d => d.end), late = w.until !== null && w.until <= now;
    if (!all && !late) { live.push({ ...w, on: await Promise.all(w.on.map(async on => (await isGone(on, { board, github, issuesByRepo, cards }) ? { ...on, gone: true } : on))) }); continue; }
    // The holder who wrote on it, or anybody who moved it, after the wait ended has picked it up. A remark by anybody else, or by a script, has not. One the holder
    // wrote before they were told may not be about the wait at all, so they are still told, once.
    over.push(`${card.identifier} ${w.key}`);
    const holders = c => Boolean(c.authorAgentId ? c.authorAgentId === card.assigneeAgentId : c.authorUserId && c.authorUserId === card.assigneeUserId);
    const at = Math.max(w.at, all ? Math.max(...done.map(d => d.end.at)) : w.until);
    if (((!told || told.includes(over.at(-1))) && comments.some(c => !c.deletedAt && holders(c) && Date.parse(c.createdAt) > at)) || movedAt(field ? activity : await board.activity(card.id)) > at) continue;
    const names = w.on.map(o => o.name).join(' and ').replace(/[@\r\n]/g, ' '), wrote = w.on.filter(o => o.kind === 'agent' && endOf(o, { card, comments, since: w.at })).map(o => o.name);
    // What ended it may be a comment that calls the holder by name. That rings them already (tellWaits), and nobody is rung twice for one comment.
    const last = all && comments.find(c => !c.deletedAt && Date.parse(c.createdAt) === at && done.some(d => d.on.kind === 'agent' && d.on.id === c.authorAgentId)), rung = Boolean(last && namedIn(last.body, agents).some(a => a.id === card.assigneeAgentId));
    ended.push({ key: w.key, happened: all, ...(rung ? { rung } : {}), says: all ? `was waiting for ${done.map(d => `${d.on.name}, ${['agent', 'warwick'].includes(d.on.kind) ? d.end.how : `which is ${d.end.how}`}`).join(', and ')}. Carry on with it, or say what it waits for now` : `was waiting on ${names}. It was to be looked at again on ${sayWhen(w.until)}, and ${wrote.length ? `${wrote.join(' and ')} ${wrote.length > 1 ? 'have' : 'has'} written on it since` : 'nothing has happened'}. Carry on with it, or say what it waits for now` });
  }
  // With a date on it, the holder looks again then, so it needs no question: Warwick may only have to do something.
  const warwick = live.some(w => w.until === null && w.on.some(o => o.kind === 'warwick'));
  const asked = warwick ? await approvals() : null;
  return { live, ended, over, ...(asked && !asked.some(a => a.status === 'pending') ? { notAsked: true } : {}) };
}

/** Every dated wait that stands now, for the daily list: which card, on what, when it was set and until when. */
export const datedWaits = cards => cards.flatMap(c => (c.live ?? []).filter(w => w.until !== null).map(w => ({ card: c.identifier, on: w.on.map(o => o.name).join(' and '), set: new Date(w.at).toISOString(), until: new Date(w.until).toISOString() })));

/** GH-524: one Buzz message that tells each agent, once, which cards now wait on them, and who wrote to them on a card. A wait on a card tells that
 *  card's holder, on an issue its card's holder, on a PR its builder. `told` is every wait already told; `since` is up to when comments were read,
 *  and with none this is the first pass here, so comments already there are left alone. What can't be said is tried again next pass. */
export async function tellWaits({ board, github: gh, issuesByRepo, cards, all = cards, agents, told = {}, since, now, say, apply = false, repos = ISSUE_REPOS, log = console.log }) {
  const name = id => agents.find(a => a.id === id)?.name ?? null, next = {}, lines = new Map();
  const tell = (who, line) => { const l = lines.get(who) ?? new Set(); l.add(line); lines.set(who, l); };
  const holder = on => {
    if (on.kind === 'agent') return on.name;
    if (on.kind === 'card') return name(all.find(c => c.identifier === on.name)?.assigneeAgentId);
    if (on.kind !== 'github') return null;
    const its = openCards({ issuesByRepo, cards: all, repos }).find(x => x.repo === on.repo && x.number === on.number);
    if (its) return name(its.card.assigneeAgentId);
    try { const pr = gh?.item(on.repo, on.number); return pr?.pull_request ? agents.find(a => a.name === (builderOf(pr) ?? openedBy(pr)))?.name ?? null : null; } catch { return null; }
  };
  for (const c of cards) for (const w of c.live ?? []) for (const on of w.on) {
    const key = `${c.identifier} ${on.name} ${w.key}`;
    if (told[key]) { next[key] = told[key]; continue; }
    const who = holder(on);
    if (!who) continue;
    next[key] = new Date(now).toISOString();
    // They wrote it themselves, or both cards are theirs.
    if (who === name(w.by) || (w.blockers && who === name(c.assigneeAgentId))) continue;
    tell(who, `${c.identifier} (${name(c.assigneeAgentId) ?? 'no agent on it'}) waits ${on.kind === 'agent' ? 'on you' : `for ${on.name}, which is yours`}${w.until === null ? ", until it's finished" : `. Looked at again on ${sayWhen(w.until)} if nothing has happened`}`);
  }
  if (since) for (const c of all.filter(x => Date.parse(x.updatedAt) > since)) for (const m of await board.comments(c.id)) {
    const at = Date.parse(m.createdAt);
    if (m.deletedAt || at <= since || at > now) continue;
    for (const a of namedIn(m.body, agents)) if (a.id !== m.authorAgentId) tell(a.name, `${name(m.authorAgentId) ?? (m.authorUserId ? 'Somebody' : 'The board')} wrote to you on ${c.identifier}`);
  }
  const text = [...lines].sort().map(([who, l]) => `@${who}\n${[...l].map(x => `- ${x}`).join('\n')}`).join('\n\n');
  if (text) { log(`${apply ? '' : 'would '}tell in Buzz:\n${text}`); if (apply) say(text); }
  return { told: next, since: now };
}

/** What the list of cards doesn't say, read only for the cards that need it: what a blocked card waits on, whether every point has a
 *  proof line, and whether work for a card that hasn't started has already merged. */
export async function lookCloser({ board, github: gh, issuesByRepo, cards, agents = [], repos = ISSUE_REPOS, now = Date.now(), told }) {
  const said = new Map(), read = async id => { if (!said.has(id)) said.set(id, await board.comments(id)); return said.get(id); };
  const more = new Map(), add = (c, x) => more.set(c.id, { ...more.get(c.id), ...x });
  for (const c of cards.filter(x => !finished.has(x.status))) {
    const h = homeOf(c.description, repos), issue = h && issuesByRepo[h.repo]?.find(i => i.number === h.number);
    let whole = null;
    if (['blocked', 'backlog'].includes(c.status) || c.descriptionTruncated) whole = await board.card(c.id);
    if (c.status === 'blocked') {
      const waits = { unblockDescriptor: whole.unblockDescriptor, blockedBy: whole.blockedBy };
      add(c, saysOnWhom(waits) ? waits : { ...waits, holderSays: holderSays({ ...c, blockedTransitionAt: whole.blockedTransitionAt }, await read(c.id)) });
    }
    const waits = await waitState({ card: { ...c, ...whole }, comments: await read(c.id), board, github: gh, issuesByRepo, cards, agents, now, told });
    add(c, waits);
    // A day's grace from when it was put there, as for every other card nobody has written on.
    if (c.status === 'backlog' && !waits.live.length && !waits.ended.length && now - Math.max(Date.parse(whole.createdAt) || now, movedAt(await board.activity(c.id))) > QUIET_HOURS * 3_600_000) add(c, { parked: true });
    const { points } = pointsFor((whole ?? c).description, issue?.body);
    if (!points.length) continue;
    const proofs = extractPointProofs(await read(c.id), points);
    if (points.every(p => proofs.get(p.number).valid.length)) add(c, { proven: true });
  }
  if (gh) for (const repo of repos) {
    // Every open card of the issue, not only where there is one: two cards on an issue once hid that its work had merged.
    const here = issueCards({ issuesByRepo, cards, repos }).filter(x => x.repo === repo && ['backlog', 'todo'].includes(x.card.status));
    if (!here.length) continue;
    const merged = new Map(), stillOpen = new Set();
    for (const from of repos) for (const pr of gh.merged(from)) { const ref = issueRef(pr, from); if (ref?.repo === repo && pr.merged_at > (merged.get(ref.number) ?? '')) merged.set(ref.number, pr.merged_at); }
    // With another PR for it still open, more work is on its way: that is for syncStarted to show, not a card somebody forgot.
    for (const from of repos) for (const pr of gh.prs(from)) { const ref = issueRef(pr, from); if (ref?.repo === repo) stillOpen.add(ref.number); }
    // Somebody who moved the card after the merge has already said where it stands.
    for (const { number, card } of here) if (merged.has(number) && !stillOpen.has(number) && movedAt(await board.activity(card.id)) < Date.parse(merged.get(number))) add(card, { mergedAt: merged.get(number), parked: false });
    // Parked after the merge, with no word of what it waits for: built, and perhaps never switched on.
    for (const { number, card } of here) { const m = more.get(card.id); if (m?.parked && merged.has(number) && !stillOpen.has(number) && !seenInUse(await read(card.id))) add(card, { unused: merged.get(number), parked: false }); }
    // One that names a wait has three days. Then it is said even so: a finished job once sat unused for nine days because its card named one.
    for (const { number, card } of here) {
      const m = more.get(card.id), at = merged.get(number);
      if (card.status !== 'backlog' || !at || stillOpen.has(number) || m?.mergedAt || m?.unused || m?.parked || now - Date.parse(at) < UNUSED_GRACE || seenInUse(await read(card.id))) continue;
      add(card, { notInUse: at });
    }
  }
  // Every PR for it has merged, and nobody has written on it since: finished and not closed, or a part nobody has said is left. Only for the daily list.
  if (gh) for (const { repo, number, card } of openCards({ issuesByRepo, cards, repos })) {
    if (more.get(card.id)?.mergedAt || more.get(card.id)?.unused) continue;
    const mine = list => repos.flatMap(from => list(from).filter(pr => answers(pr, from, { repo, number }))), last = mine(gh.merged).map(pr => pr.merged_at).sort().at(-1);
    if (!last || now - Date.parse(last) < MERGED_GRACE || mine(gh.prs).length) continue;
    if (![await read(card.id)].flat().some(c => !c.deletedAt && Date.parse(c.createdAt) > Date.parse(last))) add(card, { allMerged: last });
  }
  return cards.map(c => ({ ...c, ...more.get(c.id) }));
}
/** An issue that closed although the last thing written on it says it stays open: a merge closes what its PR names, whatever anybody wrote. Each closing is read until it is
 *  answered, by opening the issue again or by a word on it since. The first pass looks a day back. `before`: { since, fine } from the last pass. */
export function closedAnyhow({ github: gh, issuesByRepo, cards, agents = [], repos = ISSUE_REPOS, before = null, now = Date.now() }) {
  const since = before?.since ?? new Date(now - DAY).toISOString(), fine = {}, found = [];
  for (const repo of repos) for (const i of issuesByRepo[repo] ?? []) {
    const name = `${repo}#${i.number}`;
    if (i.state !== 'closed' || i.pull_request || !(Date.parse(i.closed_at) >= Date.parse(since))) continue;
    if (before?.fine?.[name] === i.closed_at) { fine[name] = i.closed_at; continue; }
    const last = gh.said(repo, i.number).filter(c => String(c.body ?? '').trim()).sort((a, b) => a.created_at.localeCompare(b.created_at)).at(-1), stays = last && Date.parse(last.created_at) <= Date.parse(i.closed_at) + 5_000 ? saysStaysOpen(last.body, i.number) : null;
    if (!stays) { fine[name] = i.closed_at; continue; }
    const card = cards.find(c => { const h = homeOf(c.description, repos); return h?.repo === repo && h.number === i.number; }), who = agents.find(a => a.id === card?.assigneeAgentId)?.name ?? LEAD;
    found.push({ key: `stays ${name}`, check: 'stays', tell: who, says: `${name.split('/')[1]} closed on ${sayWhen(Date.parse(i.closed_at))}, but the last thing written on it says it stays open. Open it again, or say on it that it is finished` });
  }
  return { state: { since, fine }, found };
}
const UNSEEN_EVERY = 6 * 3_600_000, MERGED_GRACE = 2 * 3_600_000, UNUSED_GRACE = 3 * DAY;
/** Those cards, for the daily list, the longest first. */
export const mergedOpen = (cards, agents = []) => cards.filter(c => c.allMerged).map(c => ({ card: c.identifier, status: c.status, holder: agents.find(a => a.id === c.assigneeAgentId)?.name ?? null, merged: c.allMerged })).sort((a, b) => a.merged.localeCompare(b.merged));

/** Puts right only what has one right answer: a card nobody owns goes to its project's lead, a planned project whose work has started
 *  is in progress, and a title a pass wrote says what its issue is called now. What the board refuses is remembered, so it isn't tried again every pass. Changes `cards` and `projects` to match. */
export async function putRight({ board, cards, projects, agents, issuesByRepo = {}, repos = ISSUE_REPOS, refused = {}, log = console.log }) {
  const fixed = [], no = {}, attempt = async (id, value, line, act) => {
    try { await act(); fixed.push(line); log(line); return true; } catch (e) { if (!/HTTP 4(03|09|22)$/.test(e.message)) throw e; no[id] = value; return false; }
  };
  for (const c of cards.filter(x => !finished.has(x.status) && !x.assigneeAgentId && !x.assigneeUserId)) {
    const { kind, lead } = ownerFor({ card: c, project: projects.find(p => p.id === c.projectId), agents, refused });
    if (kind === 'refused') no[c.id] = lead.id;
    if (kind !== 'give') continue;
    // Look once more just before: someone may have taken it, or moved it to where it could wake its owner.
    const { assigneeAgentId, assigneeUserId, status, projectId } = await board.card(c.id), same = status === c.status && projectId === c.projectId;
    Object.assign(c, { assigneeAgentId, assigneeUserId, status, projectId });
    if (assigneeAgentId || assigneeUserId || !same) continue;
    if (await attempt(c.id, lead.id, `${c.identifier} had no owner, so it went to ${lead.name}`, () => board.give(c.id, lead.id))) c.assigneeAgentId = lead.id;
  }
  for (const p of projects) {
    if (!shouldStart(p, cards.filter(c => c.projectId === p.id))) continue;
    if (refused[p.id]) no[p.id] = refused[p.id];
    else if (await attempt(p.id, 'in_progress', `${p.name} said planned, but its work has started, so it says in progress`, () => board.startProject(p.id))) p.status = 'in_progress';
  }
  for (const c of cards.filter(x => !finished.has(x.status))) {
    const h = homeOf(c.description, repos), i = h && issuesByRepo[h.repo]?.find(x => x.number === h.number && !x.pull_request), title = i && titleFor(c, i, h.repo), id = `title ${c.id}`;
    if (!title) continue;
    if (refused[id] === title) { no[id] = title; continue; }
    // Somebody may have given it a title of their own since the list was read.
    if ((await board.card(c.id)).title !== c.title) continue;
    if (await attempt(id, title, `${c.identifier} had the old title of ${refOf(h.repo, h.number)}, so it has the new one`, () => board.retitle(c.id, title))) c.title = title;
  }
  return { fixed, refused: no };
}

const CHECKS = { issue: 'Issues and cards that disagree', title: 'Cards with an old title', owner: 'Open cards with no owner', project: 'Open cards in no project, or the wrong one', parked: 'Parked, without saying why or what brings it back', merged: 'Not started, or parked, but work for it has merged', off: 'Closed, but something is still off, or not seen in use', proof: 'Closed, with no proof for a finish point', unseen: 'Closed tools, skills and guards with no line that says where they were seen in use', stays: 'Issues that closed, but were to stay open', ended: 'Waits that have ended', asked: 'Waiting on Warwick, with no question in the Staple App', lost: 'Waiting on a name nobody knows', quiet: 'Nothing written for a day, and no wait given', blocked: 'Blocked, without saying on whom', proven: 'Finished, but not closed', state: 'Projects in the wrong state', lead: 'Projects with no lead', goal: 'Projects with no goal', question: 'Questions for Warwick whose cards are all finished', release: 'Releases that are live with their milestone still open' };
export function reportText({ found, compared: n, offBoard, unreadable: hidden = [], unasked = false }) {
  const lines = [`Compared ${n.cards} cards (${n.live} open), ${n.issues} issues (${n.open} open) and ${n.projects} projects.`];
  for (const [check, title] of Object.entries(CHECKS)) { const f = found.filter(x => x.check === check); lines.push('', `${title}: ${f.length || 'none'}`, ...f.map(x => `- ${x.says}`)); }
  if (unasked) lines.push('', "Questions for Warwick couldn't be listed, so those on finished cards are NOT looked at here.");
  if (hidden.length) lines.push('', `Card numbers this key can't read, so nothing here is about them: ${hidden.join(', ')}`);
  if (offBoard.length) lines.push('', `Open issues kept off the board on purpose (map, decision, parked or no-card label): ${offBoard.join(', ')}`);
  // The old ones are said apart, so neither number hides the other.
  const old = found.filter(f => f.check === 'unseen').length, right = found.length - old;
  return [...lines, '', `${right ? `${right} to put right.` : 'GitHub and the board agree.'}${old ? ` ${old} closed tools, skills and guards have not been seen in use.` : ''}`].join('\n');
}

/** Wakes an agent in Buzz only when what its card waited for has really happened, or it closed a card with no proof (GH-614), once. Everything else found is kept for the daily list (Warwick, 31 Dec 2026:
 *  "The whole point of buzz is to wake agents as required"). Also speaks on the third failure in a row, and when it works again. */
export function nextStatus(before, { now, error = null, lines = [], found = lines.map(l => ({ key: l, says: l, tell: LEAD })), made = [], finished: done = [], closed = [], moved = [], labelled = [], fixed = [], refused, left, onMain, testsTold, waitsTold, namesRead, waits: waitsNow, mergedOpen: mergedNow, logs, off, stays, unseen, unproven, endedTold }) {
  const failures = error ? (before?.failures ?? 0) + 1 : 0, was = before?.findings ?? {}, failing = before?.told === 'failing';
  const status = { at: now, agreedAt: !error && !found.length ? now : before?.agreedAt ?? null, failures, error, outOfStep: error ? before?.outOfStep ?? [] : found.map(f => f.says).sort(), findings: error ? was : {}, made, finished: done, closed, moved, labelled, fixed,
    refused: refused ?? before?.refused ?? {}, left: left ?? before?.left ?? [], onMain: onMain ?? before?.onMain ?? [], testsTold: testsTold ?? before?.testsTold, waitsTold: waitsTold ?? before?.waitsTold, namesRead: namesRead ?? before?.namesRead, waits: waitsNow ?? before?.waits, mergedOpen: mergedNow ?? before?.mergedOpen, logs: logs ?? before?.logs, stays: stays ?? before?.stays, off: off ?? before?.off, unseen: unseen ?? before?.unseen, unproven: unproven ?? before?.unproven, endedTold: endedTold ?? before?.endedTold, told: error && (failing || failures >= 3) ? 'failing' : '' };
  if (error) return { status, post: status.told && !failing ? `Card sync has failed ${failures} times in a row, so the board may be behind GitHub. ${error}` : null };
  const news = [], parts = [];
  for (const f of found) {
    const old = was[f.key], heard = old && old.told !== false;
    if (f.happened && !heard && !f.rung) news.push(f);
    status.findings[f.key] = { since: old?.since ?? now, says: f.says, tell: f.tell, told: Boolean(f.happened || heard) };
  }
  if (failing) parts.push('Card sync is working again.');
  for (const [head, list] of [['What your card waited for has happened:', news.filter(f => f.check !== 'proof')], ['You closed these with no proof:', news.filter(f => f.check === 'proof')]])
    if (list.length) parts.push(head, ...[...new Set(list.map(f => f.tell))].map(who => `@${who}\n${list.filter(f => f.tell === who).map(f => `- ${f.says}`).join('\n')}`));
  return { status, post: parts.join('\n\n') || null };
}

/** One board, with the few calls a pass needs. The key is only ever in the header. */
export function boardClient({ base, company, token, fetchImpl = fetch }) {
  const call = async (method, path, body) => {
    const r = await fetchImpl(`${base}/api${path}`, { method, redirect: 'error', signal: AbortSignal.timeout(30_000), headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!r.ok) throw new Error(`board ${method} ${path.split('?')[0]}: HTTP ${r.status}`);
    return r.json();
  };
  return {
    async cards() {
      const cards = await listCards({ board: base, company, env: { STAPLE_BOARD_KEY: token }, fetchImpl });
      // The list cuts long descriptions short, so a card whose link was cut off is read whole.
      for (const c of cards) if (c.descriptionTruncated && !homeOf(c.description)) c.description = (await call('GET', `/issues/${c.id}`)).description;
      return cards;
    },
    projects: () => call('GET', `/companies/${company}/projects`),
    card: id => call('GET', `/issues/${id}`),
    create: body => call('POST', `/companies/${company}/issues`, body),
    finish: (id, status) => call('PATCH', `/issues/${id}`, { status }),
    give: (id, assigneeAgentId) => call('PATCH', `/issues/${id}`, { assigneeAgentId }),
    retitle: (id, title) => call('PATCH', `/issues/${id}`, { title }),
    comments: id => call('GET', `/issues/${id}/comments`),
    startProject: id => call('PATCH', `/projects/${id}`, { status: 'in_progress' }),
    start: id => call('PATCH', `/issues/${id}`, { status: 'in_progress' }),
    activity: id => call('GET', `/issues/${id}/activity`),
    approvals: id => call('GET', `/issues/${id}/approvals`),
    questions: () => call('GET', `/companies/${company}/approvals?status=pending`),
    questionCards: id => call('GET', `/approvals/${id}/issues`),
    agents: () => call('GET', `/companies/${company}/agents`),
    labels: () => call('GET', `/companies/${company}/labels`),
    makeLabel: name => call('POST', `/companies/${company}/labels`, { name, color: '#7c3aed' }),
    label: (id, labelIds) => call('PATCH', `/issues/${id}`, { labelIds }),
  };
}

/** Reads everything and changes nothing. */
export async function report({ board, github: gh = null, readIssues, refused = {}, repos = ISSUE_REPOS, now, told }) {
  const issuesByRepo = Object.fromEntries(repos.map(r => [r, readIssues(r)])), empty = repos.filter(r => !issuesByRepo[r].length);
  if (empty.length) throw new Error(`GitHub listed no issues at all for ${empty.join(', ')}`);
  const cards = await board.cards(), projects = await board.projects(), agents = await board.agents();
  if (!cards.length || !projects.length) throw new Error(`the board listed no ${cards.length ? 'projects' : 'cards'} at all`);
  const { notes: left } = await notInUse({ board, github: gh, issuesByRepo, cards, repos }), { notes: open } = gh ? await closeIssues({ board, github: gh, issuesByRepo, cards, agents, repos, log: () => {} }) : {}, notes = { ...left, ...open };
  const r = audit({ issuesByRepo, notes, cards: await lookCloser({ board, github: gh, issuesByRepo, cards, agents, repos, told, ...(now ? { now } : {}) }), projects, agents, refused, repos, questions: await deadQuestions(board, cards), releases: gh?.milestones?.(REPO) ?? [], ...(now ? { now } : {}) });
  return { ...r, found: [...r.found, ...await neverSeen({ board, cards, agents, issuesByRepo })], unreadable: await unreadable(board, cards) };
}

export async function pass({ board, readIssues, github: gh = null, repos = ISSUE_REPOS, apply = false, refused = {}, now, told, log = console.log }) {
  const issuesByRepo = Object.fromEntries(repos.map(r => [r, readIssues(r)]));
  const empty = repos.filter(r => !issuesByRepo[r].length);
  if (empty.length) throw new Error(`GitHub listed no issues at all for ${empty.join(', ')}`);
  const cards = await board.cards();
  if (!cards.length) throw new Error('the board listed no cards at all');
  const plan = planAll({ issuesByRepo, cards, repos }), { held } = await notInUse({ board, github: gh, issuesByRepo, cards, repos }), create = plan.actions.filter(a => a.type === 'create'), finish = plan.actions.filter(a => a.type === 'finish' && !held.has(a.card));
  for (const a of [...create, ...finish]) log(`${apply ? '' : 'would '}${a.type === 'create' ? `make a card for ${refOf(a.repo, a.number)} in ${a.project}` : `finish ${a.identifier} (${a.status}): ${refOf(a.repo, a.number)} is closed`}`);
  const started = async cards => {
    if (!gh) return { moved: [], labelled: [], left: [] };
    const all = { board, github: gh, issuesByRepo, cards, repos, apply, log }, a = await syncStarted(all), b = await syncChecking(all);
    return { moved: a.moved, labelled: b.labelled, left: [...a.left, ...b.left].sort() };
  };
  // Last, so that nothing it can't read holds up the cards themselves.
  const audited = async (cards, projects, agents, refused) => {
    const { closed, notes: open } = gh ? await closeIssues({ board, github: gh, issuesByRepo, cards, agents, repos, apply, log }) : {}, notes = { ...(await notInUse({ board, github: gh, issuesByRepo, cards, repos })).notes, ...open };
    const closer = await lookCloser({ board, github: gh, issuesByRepo, cards, agents, repos, told, ...(now ? { now } : {}) });
    return { closed, endedTold: closer.flatMap(c => c.over ?? []), lines: outOfStep(planAll({ issuesByRepo, cards, repos })), found: audit({ issuesByRepo, notes, cards: closer, projects, agents, refused, repos, questions: await deadQuestions(board, cards), releases: gh?.milestones?.(REPO) ?? [], ...(now ? { now } : {}) }).found, closer, agents, issuesByRepo, cards, projects };
  };
  if (!apply) return { made: [], finished: [], ...await started(cards), ...await audited(cards, await board.projects(), await board.agents(), refused) };
  if (create.length > MAX_NEW) throw new Error(`${create.length} new cards in one pass is more than ${MAX_NEW}, so none were made`);
  const projects = await board.projects(), agents = await board.agents(), made = [], done = [];
  for (const a of create) {
    const projectId = projects.find(p => p.name === a.project)?.id;
    if (!projectId) throw new Error(`the board has no project called ${a.project}`);
    // Read again just before making a card: the first list may have missed one that already exists.
    const fresh = await board.cards();
    if (!planAll({ issuesByRepo, cards: fresh, repos }).actions.some(x => x.type === 'create' && x.repo === a.repo && x.number === a.number)) continue;
    made.push((await board.create({ title: a.title, description: a.description, status: 'backlog', projectId, assigneeAgentId: null, assigneeUserId: null })).identifier);
  }
  for (const a of finish) {
    // Look once more just before closing: someone may have picked it up since the list was read.
    const c = await board.card(a.card);
    if (finished.has(c.status) || c.assigneeUserId || c.activeRun || c.executionRunId) continue;
    await board.finish(a.card, a.status);
    done.push(a.identifier);
  }
  const after = await board.cards(), right = await putRight({ board, cards: after, projects, agents, issuesByRepo, repos, refused, log }), work = await started(after);
  for (const c of after) if (work.moved.includes(c.identifier)) c.status = 'in_progress';
  return { made, finished: done, ...right, ...work, ...await audited(after, projects, agents, right.refused) };
}

/** When the newest work on a branch that isn't on main was done, or null when main has it all. */
export const aheadAt = compared => (compared.ahead_by > 0 ? compared.commits.at(-1)?.commit.committer.date ?? null : null);

/** Reads branches and pull requests. A commit that is on main stays on main, so it's never asked about twice; only branches that still exist are kept. */
export function branchReader(open, known = [], room = null) {
  const before = new Set(known), seen = new Set(), prs = new Map(), merged = new Map(), items = new Map();
  return {
    prs(repo) { if (!prs.has(repo)) prs.set(repo, open(repo).list('pulls?state=open')); return prs.get(repo); },
    merged(repo) { if (!merged.has(repo)) merged.set(repo, open(repo).list('pulls?state=closed').filter(p => p.merged_at)); return merged.get(repo); },
    asks: (repo, pr) => room.find(roomFor(repo), Math.floor(Date.parse(pr.created_at) / 1000), pr.head.sha).messages,
    checks: (repo, pr) => ({ files: open(repo).list(`pulls/${pr.number}/files`).map(f => f.filename), comments: open(repo).list(`issues/${pr.number}/comments`) }),
    tests: (repo, sha) => ciOn(open(repo), sha),
    /** An issue or a PR, by its number. */
    item(repo, n) { const k = `${repo}#${n}`; if (!items.has(k)) items.set(k, open(repo).get(`issues/${n}`)); return items.get(k); },
    milestones: repo => open(repo).list('milestones?state=open'),
    /** What was written on an issue. */
    said: (repo, n) => open(repo).list(`issues/${n}/comments`),
    /** An issue as it is this moment, never one read earlier in the pass. */
    fresh: (repo, n) => open(repo).get(`issues/${n}`),
    /** Says why, once, then closes. */
    close(repo, n, text) {
      const g = open(repo), at = `repos/${repo}/issues/${n}`;
      if (!g.list(`issues/${n}/comments`).some(c => c.body === text)) g.write(['api', '-X', 'POST', `${at}/comments`, '-f', `body=${text}`]);
      g.write(['api', '-X', 'PATCH', at, '-f', 'state=closed', '-f', 'state_reason=completed']);
    },
    branches: repo => open(repo).list('branches'),
    ahead(repo, sha) {
      if (before.has(sha)) { seen.add(sha); return null; }
      const at = aheadAt(open(repo).get(`compare/HEAD...${sha}`));
      if (!at) seen.add(sha);
      return at;
    },
    onMain: () => [...seen].sort(),
  };
}

const readJson = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
export function writeStatus(file, status) { writeFileSync(`${file}.new`, JSON.stringify(status, null, 2)); renameSync(`${file}.new`, file); }

/** One pass at a time. A lock left by a pass that died is taken over after ten minutes. */
export function takeLock(file, now = Date.now()) {
  for (let i = 0; i < 2; i++) {
    try { closeSync(openSync(file, 'wx')); return true; } catch (e) { if (e.code !== 'EEXIST') throw e; }
    try { if (now - statSync(file).mtimeMs < 600_000) return false; rmSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  return false;
}

export function checkStatus(status, now = Date.now()) {
  if (!status?.at) return 'Card sync has never run here.';
  if (now - Date.parse(status.at) > STALE_MINUTES * 60_000) return `Card sync last ran at ${status.at}.`;
  if (status.failures) return `Card sync is failing: ${status.error}`;
  if (status.logs && !(now - Date.parse(status.logs.at) <= STALE_MINUTES * 60_000)) return `Closed cards were last all in their projects' logs at ${status.logs.at ?? 'no time yet'}.${status.outOfStep.length ? `\nOut of step:\n${status.outOfStep.join('\n')}` : ''}`;
  if (status.outOfStep.length) return `Out of step:\n${status.outOfStep.join('\n')}`;
  return null;
}

const issueIn = issuesByRepo => c => { const h = homeOf(c.description); return h ? issuesByRepo[h.repo]?.find(i => i.number === h.number) ?? null : null; };
/** The finish points of a closed card with no proof. The card is read whole first, because the list cuts long ones short. */
const missingOn = async ({ board, issuesByRepo }, c, comments) => unproved({ description: c.descriptionTruncated ? (await board.card(c.id)).description : c.description, issueBody: issueIn(issuesByRepo)(c)?.body, comments });
/** closedAnyway, with what only this script knows: a card's issue, who holds it and which agent closed it. One that a person closed, or nobody the board names, goes to its holder. */
export const handClosed = ({ board, github: gh = null, cards, agents, issuesByRepo, before, now }) => closedAnyway({ board, cards, before, now, holder: c => agents.find(a => a.id === c.assigneeAgentId)?.name ?? null,
  missing: (c, comments) => missingOn({ board, issuesByRepo }, c, comments),
  closer: async c => { const by = (await board.activity(c.id)).filter(a => a.details?.status === 'done').sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]?.actorId; return agents.find(a => a.id === by)?.name ?? agents.find(a => a.id === c.assigneeAgentId)?.name ?? null; },
  elsewhere: c => { const h = homeOf(c.description); return !gh ? null : h ? wordsElsewhere({ github: gh, ...h }) : []; },
  seen: (c, comments) => notSeen({ issue: issueIn(issuesByRepo)(c), repo: homeOf(c.description)?.repo, title: c.title, description: c.description, labels: c.labels }, comments) });

/** Every closed card for a tool, skill or guard with no line that says where it was seen in use, however long ago it closed. The report lists each, and the daily list has
 *  one line with them all. A pass tells nobody about old ones. A private card is left out. */
export async function neverSeen({ board, cards, agents, issuesByRepo }) {
  const issueOf = issueIn(issuesByRepo), found = [];
  for (const c of cards.filter(x => x.status === 'done' && x.visibility !== 'private' && isToolWork({ issue: issueOf(x), title: x.title, description: x.description, labels: x.labels }))) {
    if (seenInUse([await board.comments(c.id)].flat())) continue;
    found.push({ key: `unseen ${c.identifier}`, check: 'unseen', tell: agents.find(a => a.id === c.assigneeAgentId)?.name ?? LEAD, says: `${c.identifier} closed${c.completedAt ? ` on ${c.completedAt.slice(0, 10)}` : ''}, and nothing on it says where it was seen in use` });
  }
  return found;
}
/** When brief.mjs first asked for proof lines (PR 436). A card closed before it was never asked for one. */
const PROOF_ASKED = Date.parse('2026-12-25T14:14:34Z');
/** GH-614: cards closed since proof lines began, but before anyone was told about missing ones, which still have a finish point with none, and who holds each. Only for the daily list. */
export async function neverProved({ board, cards, agents, issuesByRepo, until }) {
  const found = [];
  for (const c of cards.filter(x => x.status === 'done' && !(Date.parse(x.completedAt ?? '') < PROOF_ASKED) && !(Date.parse(x.completedAt ?? '') >= Date.parse(until)))) if ((await missingOn({ board, issuesByRepo }, c, await board.comments(c.id)))?.length) found.push({ card: c.identifier, by: agents.find(a => a.id === c.assigneeAgentId)?.name ?? 'no owner' });
  return found;
}

async function main(argv) {
  const agent = process.env.STAPLE_SYNC_AGENT ?? 'Marley', home = `C:/Paperclip/Agents/${agent}`;
  const file = process.env.STAPLE_SYNC_STATUS ?? 'C:/ClaudeStuff/ClaudeHP/logs/board-sync/status.json';
  const key = argv.includes('--key') ? argv.splice(argv.indexOf('--key'), 2)[1] : `${home}/claim-response.json`;
  if (!key || argv.length > 1 || argv.some(a => !['--apply', '--check', '--report'].includes(a))) throw new Error('usage: board-sync.mjs [--apply | --check | --report] [--key <file>]');
  if (argv.includes('--check')) {
    const status = readJson(file), bad = checkStatus(status); console.log(bad ?? 'GitHub and the board agree.');
    // A card that lags is for a person to look at, not a fault in the sync, so it never fails the check.
    if (status?.left?.length) console.log(`Cards that don't show where the work is:\n${status.left.join('\n')}`);
    return bad ? 1 : 0;
  }
  const apply = argv.includes('--apply'), env = { ...process.env, STAPLE_GH: `node C:/ClaudeStuff/ClaudeHP/scripts/85-gh-as.mjs ${agent} gh`, STAPLE_GH_READ: '',
    STAPLE_BUZZ_IDENTITY: `${home}/buzz-identity.txt`, STAPLE_BUZZ_DIR: 'C:/ClaudeStuff/ClaudeHP/buzz-bell' };
  const client = () => boardClient({ base: parseBoardUrl(process.env.STAPLE_URL ?? 'https://warwick-engine.tailbc1fe3.ts.net:3100'), company: process.env.STAPLE_COMPANY_ID ?? 'e77fd69d-582d-4f49-9d45-6561b1b704a6', token: readToken({ keyFile: key }) });
  const readIssues = repo => github(env, undefined, repo).list('issues?state=all').filter(i => !i.pull_request);
  if (argv.includes('--report')) {
    const last = readJson(file), board = client(), issues = {}, gh = branchReader(repo => github(env, undefined, repo)), r = await report({ board, github: gh, readIssues: repo => (issues[repo] = readIssues(repo)), refused: last?.refused, told: last?.endedTold });
    // What only a pass can know: which closed cards broke the closing rule since it began looking.
    if (last?.off) r.found.push(...(await handClosed({ board, github: gh, cards: await board.cards(), agents: await board.agents(), issuesByRepo: issues, before: last.off, now: Date.now() })).found);
    // One that is on that list is not said twice.
    r.found = r.found.filter(f => f.check !== 'unseen' || !r.found.some(x => x.key === f.key.replace('unseen', 'off')));
    if (last?.stays) r.found.push(...closedAnyhow({ github: gh, issuesByRepo: issues, cards: await board.cards(), agents: await board.agents(), before: last.stays }).found);
    console.log(reportText(r)); return r.found.length ? 1 : 0;
  }
  mkdirSync(dirname(file), { recursive: true });
  if (apply && !takeLock(`${file}.lock`)) { console.log('Another pass is running.'); return 0; }
  try {
    const now = new Date().toISOString();
    let result, gh, board;
    try {
      gh = branchReader(repo => github(env, undefined, repo), readJson(file)?.onMain, buzz(env));
      board = client();
      result = { ...await pass({ board, github: gh, apply, readIssues, refused: readJson(file)?.refused, told: readJson(file)?.endedTold }), onMain: gh.onMain() };
    } catch (e) { result = { error: String(e.message).split('\n')[0].slice(0, 200) }; }
    console.log(result.error ? `FAILED: ${result.error}` : result.found.length ? `Out of step:\n${result.found.map(f => f.says).join('\n')}` : 'GitHub and the board agree.');
    if (result.left?.length) console.log(`Cards that don't show where the work is:\n${result.left.join('\n')}`);
    const before = readJson(file);
    if (gh) result.testsTold = tellBuilders({ github: gh, told: before?.testsTold, apply, say: text => buzz(env).say(STAPLE_ROOM, text) }).told;
    if (!result.error) Object.assign(result, { waits: datedWaits(result.closer), mergedOpen: mergedOpen(result.closer, result.agents) });
    // Its own step, so a Buzz that is down, or a card that can't be read, holds up nothing else. What wasn't said is said next pass.
    if (!result.error) try {
      const { told, since } = await tellWaits({ board, github: gh, issuesByRepo: result.issuesByRepo, cards: result.closer, agents: result.agents, told: before?.waitsTold, since: before?.namesRead, now: Date.parse(now), apply, say: text => buzz(env).say(STAPLE_ROOM, text) });
      Object.assign(result, { waitsTold: told, namesRead: since });
    } catch (e) { console.log(`Couldn't tell anyone what waits on them: ${String(e.message).split('\n')[0].slice(0, 160)}`); }
    // And the cards closed by hand, which no script could stop.
    if (!result.error) try {
      const { state, found } = await handClosed({ board, github: gh, ...result, before: before?.off, now: Date.parse(now) });
      Object.assign(result, { off: state, found: [...result.found, ...found] });
    } catch (e) { result.found = [...result.found, { key: 'off', check: 'off', tell: LEAD, says: `Cards closed by hand couldn't be looked at: ${String(e.message).split('\n')[0].slice(0, 160)}` }]; }
    if (!result.error) try {
      const { state, found } = closedAnyhow({ github: gh, ...result, before: before?.stays, now: Date.parse(now) });
      Object.assign(result, { stays: state, found: [...result.found, ...found] });
    } catch (e) { result.found = [...result.found, { key: 'stays', check: 'stays', tell: LEAD, says: `Issues that closed couldn't be looked at: ${String(e.message).split('\n')[0].slice(0, 160)}` }]; }
    // The closed tools nobody has seen in use, for the daily list. That reads every such card, so it is looked at every few hours, not every pass. If it fails, the last list stands, with its time.
    if (!result.error && !(Date.parse(now) - Date.parse(before?.unseen?.at) < UNSEEN_EVERY)) try {
      result.unseen = { at: now, cards: (await neverSeen({ board, ...result })).map(f => f.key.replace('unseen ', '')).filter(id => !result.found.some(x => x.key === `off ${id}`)) };
    } catch (e) { console.log(`Couldn't look for closed tools nobody has seen in use: ${String(e.message).split('\n')[0].slice(0, 160)}`); }
    if (result.off && !(Date.parse(now) - Date.parse(before?.unproven?.at) < UNSEEN_EVERY)) try {
      result.unproven = { at: now, cards: await neverProved({ board, ...result, until: result.off.proofSince }) };
    } catch (e) { console.log(`Couldn't look for older cards closed with no proof: ${String(e.message).split('\n')[0].slice(0, 160)}`); }
    // Its own step too: a log that can't be written is one more thing to report, and holds up nothing else.
    if (!result.error) try {
      const issueOf = issueIn(result.issuesByRepo);
      const { logs, found } = await logClosings({ board, cards: result.cards, projects: result.projects, agents: result.agents, issueOf, before: before?.logs, now: Date.parse(now), projectsDir: process.env.STAPLE_PROJECTS_DIR ?? 'C:/Vault/Projects', apply, log: console.log });
      Object.assign(result, { logs, found: [...result.found, ...found] });
    } catch (e) { result.found = [...result.found, { key: 'log', check: 'log', tell: LEAD, says: `Closed cards couldn't be logged: ${String(e.message).split('\n')[0].slice(0, 160)}. The last pass with nothing left over was at ${before?.logs?.at ? sayWhen(Date.parse(before.logs.at)) : 'no time yet'}` }]; }
    if (!apply) return result.error ? 1 : 0;
    const { status, post } = nextStatus(before, { now, ...result });
    // If Buzz is down, say it again next pass rather than lose it.
    if (post) try { buzz(env).say(STAPLE_ROOM, post); } catch (e) { Object.assign(status, { told: before?.told ?? '', findings: before?.findings ?? {}, endedTold: before?.endedTold }); status.buzzError = String(e.message).slice(0, 200); }
    writeStatus(file, status);
    return result.error || result.found.length ? 1 : 0;
  } finally { if (apply) rmSync(`${file}.lock`, { force: true }); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = await main(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exitCode = 1; }
}
