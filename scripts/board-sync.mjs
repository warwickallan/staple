#!/usr/bin/env node
// GH-405: every open issue in the repos that hold issues has exactly one card on the Staple board. Code only, no AI.
// GH-425: and that card shows by itself that work has started (from the issue's branches) and that it is being checked (a label,
// from its open PR and the ask `programme.mjs ready` posts; the server doesn't let an agent's key set "in review").
//
//   node scripts/board-sync.mjs            show what a pass would do
//   node scripts/board-sync.mjs --apply    do it, read the board again, and say whether the two now agree
//   node scripts/board-sync.mjs --check    exit 1 if the last pass that agreed is more than 20 minutes old
//
// It replaces the github-card-sync plugin on live, which had no GitHub key for the private repos, waited for a `card` label,
// and couldn't see a card that sits under another card. It signs in with the running agent's own GitHub app and board key.
import { mkdirSync, openSync, closeSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ISSUE_REPOS, REPO, askStart, buzz, github, issueRef, names, roomFor, standingFail } from './programme.mjs';
import { listCards, parseBoardUrl, readToken } from './board-read.mjs';

export const PROJECTS = Object.freeze({ [REPO]: 'Staple Platform', 'FusionOSv2/mabel': 'MABEL', 'FusionOSv2/cap': 'CAP' });
export const MAX_NEW = 30; // More than this in one pass means something was misread, so nothing is made.
export const STALE_MINUTES = 20;
const finished = new Set(['done', 'cancelled']);
const STAPLE_ROOM = 'bf84f33f-762c-46c3-a5e2-20716c6aaca1';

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

/** Which issue a branch is for: gh-<n>-something, in the issue's own repo. */
export const issueOfBranch = name => Number(/^gh-(\d+)-/i.exec(name)?.[1] ?? 0) || null;

/** The server wakes a card's agent when the card leaves backlog, and keeps trying to start that agent while it is in progress.
 *  Only a wake switch that is off stops it for certain: a paused agent's wake can be kept and used when it is let go. */
export function staysAsleep(agent) {
  const h = agent?.runtimeConfig?.heartbeat ?? {};
  return (h.wakeOnDemand ?? h.wakeOnAssignment ?? h.wakeOnOnDemand ?? h.wakeOnAutomation ?? true) === false && h.selfWakeOnly !== true;
}

/** When somebody last moved this card from one status to another. Making the card isn't a move. */
export const movedAt = activity => activity.filter(a => a.details?.status && a.details._previous?.status && a.details.status !== a.details._previous.status)
  .map(a => Date.parse(a.createdAt)).reduce((a, b) => Math.max(a, b), 0);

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

/** What is still out of step after a pass. An agent finishing its run is normal, so that alone is never an alarm. */
export function outOfStep(plan) {
  return [...plan.problems.filter(p => p.kind !== 'agent-running'),
    ...plan.actions.map(a => (a.type === 'create' ? { kind: 'missing', repo: a.repo, number: a.number } : { kind: 'unfinished', repo: a.repo, number: a.number, cards: [a.identifier ?? a.card] }))].map(lineFor).sort();
}

/** Says something once when it changes: a new disagreement, the third failure in a row, or all clear after either. */
export function nextStatus(before, { now, error = null, lines = [], made = [], finished: done = [], moved = [], labelled = [], left, onMain }) {
  const failures = error ? (before?.failures ?? 0) + 1 : 0;
  const status = { at: now, agreedAt: !error && !lines.length ? now : before?.agreedAt ?? null, failures, error, outOfStep: error ? before?.outOfStep ?? [] : lines, made, finished: done, moved, labelled, left: left ?? before?.left ?? [], onMain: onMain ?? before?.onMain ?? [], told: before?.told ?? '' };
  const key = error ? (failures >= 3 ? 'failing' : status.told) : lines.join('\n');
  let post = null;
  if (key !== status.told) {
    if (error) post = `Card sync has failed ${failures} times in a row, so the board may be behind GitHub. ${error}`;
    else if (lines.length) post = `GitHub and the board disagree and code can't settle it:\n${lines.map(l => `- ${l}`).join('\n')}`;
    else post = 'Card sync: GitHub and the board agree again.';
    status.told = key;
  }
  return { status, post };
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
    start: id => call('PATCH', `/issues/${id}`, { status: 'in_progress' }),
    activity: id => call('GET', `/issues/${id}/activity`),
    agents: () => call('GET', `/companies/${company}/agents`),
    labels: () => call('GET', `/companies/${company}/labels`),
    makeLabel: name => call('POST', `/companies/${company}/labels`, { name, color: '#7c3aed' }),
    label: (id, labelIds) => call('PATCH', `/issues/${id}`, { labelIds }),
  };
}

export async function pass({ board, readIssues, github: gh = null, repos = ISSUE_REPOS, apply = false, log = console.log }) {
  const issuesByRepo = Object.fromEntries(repos.map(r => [r, readIssues(r)]));
  const empty = repos.filter(r => !issuesByRepo[r].length);
  if (empty.length) throw new Error(`GitHub listed no issues at all for ${empty.join(', ')}`);
  const cards = await board.cards();
  if (!cards.length) throw new Error('the board listed no cards at all');
  const plan = planAll({ issuesByRepo, cards, repos }), create = plan.actions.filter(a => a.type === 'create'), finish = plan.actions.filter(a => a.type === 'finish');
  for (const a of plan.actions) log(`${apply ? '' : 'would '}${a.type === 'create' ? `make a card for ${refOf(a.repo, a.number)} in ${a.project}` : `finish ${a.identifier} (${a.status}): ${refOf(a.repo, a.number)} is closed`}`);
  const started = async now => {
    if (!gh) return { moved: [], labelled: [], left: [] };
    const all = { board, github: gh, issuesByRepo, cards: now, repos, apply, log }, a = await syncStarted(all), b = await syncChecking(all);
    return { moved: a.moved, labelled: b.labelled, left: [...a.left, ...b.left].sort() };
  };
  if (!apply) return { lines: outOfStep(plan), made: [], finished: [], ...await started(cards) };
  if (create.length > MAX_NEW) throw new Error(`${create.length} new cards in one pass is more than ${MAX_NEW}, so none were made`);
  const projects = create.length ? await board.projects() : [], made = [], done = [];
  for (const a of create) {
    const projectId = projects.find(p => p.name === a.project)?.id;
    if (!projectId) throw new Error(`the board has no project called ${a.project}`);
    made.push((await board.create({ title: a.title, description: a.description, status: 'backlog', projectId, assigneeAgentId: null, assigneeUserId: null })).identifier);
  }
  for (const a of finish) {
    // Look once more just before closing: someone may have picked it up since the list was read.
    const c = await board.card(a.card);
    if (finished.has(c.status) || c.assigneeUserId || c.activeRun || c.executionRunId) continue;
    await board.finish(a.card, a.status);
    done.push(a.identifier);
  }
  const after = await board.cards();
  return { lines: outOfStep(planAll({ issuesByRepo, cards: after, repos })), made, finished: done, ...await started(after) };
}

/** When the newest work on a branch that isn't on main was done, or null when main has it all. */
export const aheadAt = compared => (compared.ahead_by > 0 ? compared.commits.at(-1)?.commit.committer.date ?? null : null);

/** Reads branches and pull requests. A commit that is on main stays on main, so it's never asked about twice; only branches that still exist are kept. */
export function branchReader(open, known = [], room = null) {
  const before = new Set(known), seen = new Set(), prs = new Map();
  return {
    prs(repo) { if (!prs.has(repo)) prs.set(repo, open(repo).list('pulls?state=open')); return prs.get(repo); },
    asks: (repo, pr) => room.find(roomFor(repo), Math.floor(Date.parse(pr.created_at) / 1000), pr.head.sha).messages,
    checks: (repo, pr) => ({ files: open(repo).list(`pulls/${pr.number}/files`).map(f => f.filename), comments: open(repo).list(`issues/${pr.number}/comments`) }),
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
  if (status.outOfStep.length) return `Out of step:\n${status.outOfStep.join('\n')}`;
  return null;
}

async function main(argv) {
  const agent = process.env.STAPLE_SYNC_AGENT ?? 'Marley', home = `C:/Paperclip/Agents/${agent}`;
  const file = process.env.STAPLE_SYNC_STATUS ?? 'C:/ClaudeStuff/ClaudeHP/logs/board-sync/status.json';
  if (argv.some(a => !['--apply', '--check'].includes(a))) throw new Error('usage: board-sync.mjs [--apply | --check]');
  if (argv.includes('--check')) {
    const status = readJson(file), bad = checkStatus(status); console.log(bad ?? 'GitHub and the board agree.');
    // A card that lags is for a person to look at, not a fault in the sync, so it never fails the check.
    if (status?.left?.length) console.log(`Cards that don't show where the work is:\n${status.left.join('\n')}`);
    return bad ? 1 : 0;
  }
  const apply = argv.includes('--apply'), env = { ...process.env, STAPLE_GH: `node C:/ClaudeStuff/ClaudeHP/scripts/85-gh-as.mjs ${agent} gh`, STAPLE_GH_READ: '',
    STAPLE_BUZZ_IDENTITY: `${home}/buzz-identity.txt`, STAPLE_BUZZ_DIR: 'C:/ClaudeStuff/ClaudeHP/buzz-bell' };
  mkdirSync(dirname(file), { recursive: true });
  if (apply && !takeLock(`${file}.lock`)) { console.log('Another pass is running.'); return 0; }
  try {
    const now = new Date().toISOString();
    let result;
    try {
      const board = boardClient({ base: parseBoardUrl(process.env.STAPLE_URL ?? 'https://warwick-engine.tailbc1fe3.ts.net:3100'), company: process.env.STAPLE_COMPANY_ID ?? 'e77fd69d-582d-4f49-9d45-6561b1b704a6', token: readToken({ keyFile: `${home}/claim-response.json` }) });
      const gh = branchReader(repo => github(env, undefined, repo), readJson(file)?.onMain, buzz(env));
      result = { ...await pass({ board, github: gh, apply, readIssues: repo => github(env, undefined, repo).list('issues?state=all').filter(i => !i.pull_request) }), onMain: gh.onMain() };
    } catch (e) { result = { error: String(e.message).split('\n')[0].slice(0, 200) }; }
    console.log(result.error ? `FAILED: ${result.error}` : result.lines.length ? `Out of step:\n${result.lines.join('\n')}` : 'GitHub and the board agree.');
    if (result.left?.length) console.log(`Cards that don't show where the work is:\n${result.left.join('\n')}`);
    if (!apply) return result.error ? 1 : 0;
    const before = readJson(file), { status, post } = nextStatus(before, { now, ...result });
    // If Buzz is down, say it again next pass rather than lose it.
    if (post) try { buzz(env).say(STAPLE_ROOM, post); } catch (e) { status.told = before?.told ?? ''; status.buzzError = String(e.message).slice(0, 200); }
    writeStatus(file, status);
    return result.error || result.lines.length ? 1 : 0;
  } finally { if (apply) rmSync(`${file}.lock`, { force: true }); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = await main(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exitCode = 1; }
}
