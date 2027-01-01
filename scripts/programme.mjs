#!/usr/bin/env node
// Staple's programme of works, as code (GH-215). This file IS the procedure: `rules` prints it from the same values the
// checks use, so there is no separate document to drift. AGENTS.md only points here.
//
//   node scripts/programme.mjs rules                print the procedure
//   node scripts/programme.mjs status               every open release, its items, leftover merged worktrees, and anything out of place
//   node scripts/programme.mjs mismatches            where GitHub and the board disagree, from the card sync's last pass; no key needed
//   node scripts/programme.mjs mismatches --key <file> [--repo <owner/name>] [--board <url>] [--company <id>]  the same, read from the board now
//   node scripts/programme.mjs overnight            overnight scheduled checks on the HP and their last run
//   node scripts/programme.mjs setup                create or repair the labels
//   node scripts/programme.mjs pr <n>               may this PR be built and merged under the rules? (the gate runs this)
//   node scripts/programme.mjs dispatch <n|repo#n> [--gap "..."]  show merged PRs and Done-when before handing out work
//   node scripts/programme.mjs brief <n>            the checker's brief for this PR, or the re-check brief after a FAIL
//   node scripts/programme.mjs ready <n> --as <you> [--to <checker>] [--dry]   ask a checker whose verdict will count, in Buzz, once a commit
//   node scripts/programme.mjs merge <n>            the same, plus green gate and checker's PASS, then merge, then tidy this repo's finished worktree
//   node scripts/programme.mjs pr|brief|ready|merge <owner/name>#<n>   the same for a PR in another repo these rules govern (GH-262)
//   node scripts/programme.mjs release <n> <sha>    is it ready, and what is in it? Prints the go-live request
//   node scripts/programme.mjs may-go-live <sha> --live <sha> [--test-copy]   may this go live by the quick route, in no release? Refuses while that route is off
//   node scripts/programme.mjs may-release <sha>    the live installer runs this; refuses without a ready release and a yes
//
// A GitHub milestone is a release and its issues are the list. The original yes stays in the Staple App or the decisions list.
// Reads use `gh`, or STAPLE_GH_READ (scripts/gh-read.mjs: read-only, for live, which has no gh). Writes need STAPLE_GH, an agent's own identity, e.g. STAPLE_GH="node <path>/gh-as.mjs Marley gh",
// so this never acts as Warwick. `ready` needs only the caller's name: `--as <you>`, or the one
// STAPLE_GH already holds. From it come the GitHub identity and the Buzz identity file in the caller's own folder. For a
// machine laid out differently: STAPLE_GH, STAPLE_AGENT_ROOT, STAPLE_BUZZ_IDENTITY and STAPLE_BUZZ_DIR. Exit 0 ok, 1 refused by a rule, 2 could not tell (also a refusal).
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { issueOfPr, labelled, parseVerdict, summariseCi, traceLine } from './trace.mjs';
import { DISK, diskCheck } from './disk-room.mjs';
import { EXIT_FINDINGS, REPORT_DIR } from './memory-routine.mjs';
import { firstIssueNumber, plan as cardSyncPlan } from './github-card-sync.mjs';
import { DEFAULT_USAGE_DIR } from './usage-dir.mjs';
import { saysOff } from './closing-rule.mjs';
import { formatLeftovers, leftoverMergedWorktrees, tidyMergedWorktree } from './finished-worktree.mjs';
import { FINISH_HEADING_ALT, isProgrammeFinishHeading } from './finish-headings.mjs';
import { readReleaseApproval, releaseQuestion } from './release-approval.mjs';

export const REPO = 'warwickallan/staple';
export const RULES = Object.freeze({
  start: '2026-12-17T13:00:00Z', // PRs opened before this are not judged by it
  maxHotfixItems: 1,
  maxDoneWhen: 5,                // acceptance points on an issue
  manyPrs: 3,                    // more PRs than this on one issue and `status` says so; it stops nothing
  checksBeforeRuling: 2,         // one check and one re-check, then Marley rules
  sameProviderReview: '2027-01-18', // STA-111: compare same-provider and other-provider checks; status flags it from then
  // GH-407, Warwick, 24 Dec 2026: "temporarily relax the checks by another provider rule - route all checks to veritas once
  // Gemini runs out. Do not stop building." It ends by itself when Gemini's weekly allowance resets. CAP keeps its own checkers.
  relief: Object.freeze({ checker: 'veritas', from: '2026-12-24T14:45:00Z', until: '2026-12-27T10:40:00Z' }),
  // STA-353, Warwick, 26 Dec 2026: "Grok can be replaced by Codex/Gpt on pro 100 sub when the Grok sub ends." Later that
  // day, sooner: "If Gemini runs out you may use beauty and booboo on sensible model." Those two are Codex. Nothing changes
  // before `from`. The plan is Warwick's own GPT's too, so checks get a weekly share of it: at most maxChecksAWeek asks in any
  // seven days, and none once the plan's week is stopAtPlanUsed percent gone, whoever used it.
  next: Object.freeze({ checker: 'Codex', from: '2026-12-26T21:26:00Z', maxChecksAWeek: 10, stopAtPlanUsed: 60, readingHours: 26 }),
  // GH-567, Warwick, 29 Dec 2026: Rook takes over at the cutoff below and does the checking Elon and Kimbal did.
  // Rook shares Codex's weekly share of the GPT plan. A new verdict by Elon or Kimbal from `from` no longer counts.
  rook: Object.freeze({ checker: 'Rook', from: '2026-12-31T04:00:00Z' }),
});
export const clock = { now: () => Date.now() };   // tests set it, so none of them depends on today's date
const relieved = (repo, who, at) => !rulesFor(repo).checkers && agentsNamed(who).join() === RULES.relief.checker
  && Date.parse(at) >= Date.parse(RULES.relief.from) && Date.parse(at) < Date.parse(RULES.relief.until);
export const TYPES = ['type:feature', 'type:upgrade', 'type:tool', 'type:hotfix'];
export const RISKS = ['risk:low', 'risk:normal', 'risk:high'];
export const LABELS = Object.freeze({
  'type:feature': ['1D76DB', 'Something new or better that Staple does'],
  'type:upgrade': ['5319E7', 'A newer version of Paperclip'],
  'type:tool': ['0E8A16', 'Bridges, scripts, skills and tests around Staple'],
  'type:hotfix': ['D93F0B', 'Live is broken, losing data or leaking'],
  'risk:low': ['C2E0C6', 'Automatic tests are enough'],
  'risk:normal': ['FBCA04', 'Another provider checks, or a fresh chat of the builder\'s provider'],
  'risk:high': ['B60205', 'Another provider checks, and the PR states the way back'],
  'ready-to-build': ['0E8A16', 'Agreed implementation scope; eligible for assignment, not an automatic wake'],
  'proof-on-live': ['BFD4F2', 'Built and merged; closes once seen working on live'],
  parked: ['CFD3D7', 'Agreed as not now; in no release'],
});
// Only these reasons fail a build. A FAIL must name one on a "Blocks:" line.
export const BLOCKERS = ['done-when', 'lost data', 'leak', 'now broken', 'no way back'];
// Changing these can lose data, open access or stop us going back, so the change is always high risk (STA-111).
const NEVER_LOW = [/^\.github\/workflows\//, /^app\/packages\/db\//, /(^|\/)(auth|permissions?|secrets?)[^/]*/i,
  /^scripts\/(staple-|programme)(?!.*\.test\.)/, /^scripts\/ci-gate\.mjs$/];
// GH-467: high risk in every other repo we govern: signing in, who may do what, keys, set-up files that hold them, and changes to a
// database's shape. A page of notes or a stylesheet with such a name is neither.
const GUARDED = Object.freeze([/(^|\/)(auth|permissions?|secrets?)[^/]*/i, /(^|\/)migrations\//i,
  /(^|[/._-])(log-?ins?|sign-?ins?|sessions?|credentials?|passwords?|oauth|tokens?)(?!.*\.(md|css)$)/i, /[a-z](Log-?[Ii]n|Sign-?[Ii]n|Session|Credential|Password|OAuth|Token)(?!.*\.(md|css)$)/,
  /(^|\/)[^/]*\.env(\.[^/]*)?$|\.(pem|key|pfx|p12|jks|keystore)$/i]);
// GH-262: the repos these rules govern. A plain PR number means this repo. A repo's issues live here, in
// warwickallan/staple, unless it has `ownIssues` (GH-301). The other repos aren't released through milestones (their app ships on its own), so every
// change there is the product: risk starts at normal. `ci`: 'gate' needs the gate job, 'all' needs every check
// green, null means the repo has no CI, so the checker's PASS must state its own test run on a "Ran:" line.
export const REPOS = Object.freeze({
  [REPO]: Object.freeze({ ci: 'gate', released: true, base: 'low', high: NEVER_LOW }),
  'FusionOSv2/staple-app': Object.freeze({ ci: 'all', released: false, base: 'normal', high: [/^\.github\/workflows\//, /(^|\/)(signing|keystore)[^/]*/i, ...GUARDED] }),
  'FusionOSv2/brain': Object.freeze({ ci: null, released: false, base: 'normal', high: [/^\.github\/workflows\//, ...GUARDED] }),
  // GH-449: the cockpit, Warwick's one screen. Its issues live here. `server.mjs` is what drops a sign-in the browser sends it.
  'FusionOSv2/cockpit': Object.freeze({ ci: null, released: false, base: 'normal', high: [/^\.github\/workflows\//, /^server\.mjs$/, ...GUARDED] }),
  // GH-296: MABEL, a second build project run on this process (Warwick, 20 Dec 2026). Private repo, no CI yet.
  // GH-301: its issues live in its own repo, so a bare "#n" in one of its PRs is its own issue, never one of ours.
  'FusionOSv2/mabel': Object.freeze({ ci: null, released: false, ownIssues: true, room: 'mabel', base: 'normal', high: [/^\.github\/workflows\//, ...GUARDED] }),
  // GH-24: Commercial, with its own issues, as MABEL's are. `ownBoard`: its cards are on its own board, so the sync makes and changes none here.
  'FusionOSv2/commercial': Object.freeze({ ci: null, released: false, ownIssues: true, ownBoard: true, base: 'normal', high: [/^\.github\/workflows\//, /\.sql$/i, ...GUARDED] }),
  // GH-24: the Vault, the team's notes. It has no issues of its own: its PRs name one here, or in full in a repo that has its own.
  // `namesOthers`: only here may a PR answer an issue in a third repo.
  'FusionOSv2/vault': Object.freeze({ ci: null, released: false, namesOthers: true, base: 'normal', high: [/^\.github\/workflows\//, ...GUARDED] }),
  // GH-343: CAP, run as MABEL is, with its own checkers (in the order asked) and its own room for asks and verdicts.
  // `never`: those agents' verdicts are passed over, whoever posts them, and so are the builder's own. CAP material is outside
  // the Grok seats (GH-370), so a checker of the builder's own provider is asked, for a fresh check, unless the risk is high.
  'FusionOSv2/cap': Object.freeze({ ci: null, released: false, ownIssues: true, ownRules: true, room: 'cap', verdictRoom: 'cap', checkers: Object.freeze(['Gravity', 'Carbon']), never: Object.freeze(['veritas', 'kimbal', 'elon', 'grok', 'codex', 'booboo', 'beauty', 'rook']), base: 'normal', high: [/^\.github\/workflows\//, ...GUARDED] }),
});
const SHORT = Object.fromEntries(Object.keys(REPOS).map(r => [r.split('/')[1].toLowerCase(), r]));
// GH-314: repositories that hold their own GitHub issues (this repo, plus any repo with ownIssues) and have their cards on our board.
export const ISSUE_REPOS = Object.freeze(Object.keys(REPOS).filter(r => r === REPO || (REPOS[r].ownIssues && !REPOS[r].ownBoard)));
// "<n>", "<owner/name>#<n>" or "<name>#<n>"; null if it isn't a PR in a governed repo.
export function parseTarget(arg) {
  const s = String(arg ?? '').trim();
  if (/^\d+$/.test(s)) return { repo: REPO, number: Number(s) };
  const m = /^(?:([\w.-]+)\/)?([\w.-]+)#(\d+)$/.exec(s);
  if (!m) return null;
  const repo = m[1] ? Object.keys(REPOS).find(r => r.toLowerCase() === `${m[1]}/${m[2]}`.toLowerCase()) : SHORT[m[2].toLowerCase()];
  return repo ? { repo, number: Number(m[3]) } : null;
}
const keepsFresh = repo => Boolean(rulesFor(repo).checkers);   // CAP: a re-check there is always a fresh session
const rulesFor = repo => REPOS[repo] ?? (() => { throw new Error(`${repo} is not a repo these rules govern`); })();
// Which issue a PR answers, as { repo, number }. Where the issues live here but the PR doesn't (brain, staple-app), a
// bare "#n" would mean that repo's own issue, so only "GH-<n>:" in the title, a gh-<n>- branch, or an explicit
// warwickallan/staple reference count. A repo with its own issues (GH-301) reads the title, the branch and "Closes #n"
// as its own; there, only an explicit warwickallan/staple reference means an issue here.
const FULL_REFS = /\b(?:part of|closes|fixes)\s+(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+)(?:#|\/issues\/)(\d+)(?!\d)/gi;
// GH-466: CAP keeps its own rules (`ownRules`), so a PR in a repo that may name others can't answer one of its issues.
export function refusedRef(pr, repo) {
  if (!REPOS[repo]?.namesOthers) return null;
  const own = Object.keys(REPOS).filter(r => REPOS[r].ownRules).map(r => r.toLowerCase());
  return [...(pr.body ?? '').matchAll(FULL_REFS)].some(m => own.includes(m[1].toLowerCase())) ? "a vault PR can't answer a CAP issue; put that work in CAP's own repo" : null;
}
const STAPLE_REF = /warwickallan\/staple(?:#|\/issues\/)(\d+)(?!\d)/i;
export function issueRef(pr, repo = REPO) {
  const at = (r, n) => (n ? { repo: r, number: Number(n) } : null);
  if (repo === REPO) return at(REPO, issueOfPr(pr));
  if (refusedRef(pr, repo)) return null;
  const named = /^\s*GH-(\d+):/i.exec(pr.title ?? '') ?? /^gh-(\d+)-/i.exec(pr.head?.ref ?? ''), body = pr.body ?? '';
  if (!REPOS[repo]?.ownIssues) {
    // GH-24: in the Vault, the first "Closes|Part of|Fixes" to an issue named in full, here or in a repo that has its own.
    if (!named && REPOS[repo]?.namesOthers) for (const [, ref, n] of body.matchAll(FULL_REFS)) {
      const r = Object.keys(REPOS).find(x => (x === REPO || REPOS[x].ownIssues) && x.toLowerCase() === ref.toLowerCase()); if (r) return at(r, n);
    }
    return at(REPO, (named ?? STAPLE_REF.exec(body))?.[1]);
  }
  if (named) return at(repo, named[1]);
  // The first "Closes|Part of|Fixes" reference to an issue in either repo; else any explicit reference to one here.
  for (const [, ref, n] of body.matchAll(/\b(?:part of|closes|fixes)\s+(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+)?(?:#|\/issues\/)(\d+)(?!\d)/gi)) {
    const r = !ref ? repo : [repo, REPO].find(x => x.toLowerCase() === ref.toLowerCase());
    if (r) return at(r, n);
  }
  return at(REPO, STAPLE_REF.exec(body)?.[1]);
}
export const issueOf = (pr, repo = REPO) => issueRef(pr, repo)?.number ?? null;

const TRUSTED = new Set(['warwickallan', ...['marley-wa', 'mack-wa', 'keel-wa', 'carbon-wa', 'gravity-wa', 'veritas-wa', 'pax-wa', 'gpt-staple'].map(a => `${a}[bot]`)]);
// Provider is the company that made the model (STA-111). A verdict must name the checker's model, matched here.
// Honey Badger's local models count by their maker too (GH-350): Gemma is Google's, gpt-oss is OpenAI's.
const MODELS = [['qwen', /\bqwen/i], ['claude', /claude|opus|sonnet|haiku|fable/i], ['gemini', /gemini|gemma/i], ['gpt', /\bgpt|codex/i], ['grok', /grok/i], ['meta', /\bmuse|llama/i], ['kimi', /\bkimi/i]];
const LEVELS = ['low', 'normal', 'high'];
// The provider of each agent, by name (Warwick, 19 Dec 2026: Veritas is Claude's QA agent, Gravity is Gemini's).
const NAMES = { marley: 'claude', mack: 'claude', keel: 'claude', pax: 'claude', silas: 'claude', carbon: 'gemini', gravity: 'gemini', veritas: 'claude', elon: 'grok', kimbal: 'grok', gpt: 'gpt', codex: 'gpt', booboo: 'gpt', beauty: 'gpt', rook: 'gpt', crumpet: 'meta' };

// GH-222: overnight scheduled tasks on the HP (kept in one place).
export const OVERNIGHT_TASKS = Object.freeze([
  'HP-Staple-Stall-Watch',
  'HP-Staple-Continuity',
  'HP-Staple-Memory-Routine',
]);
export const OVERNIGHT_MAX_AGE_HOURS = 26;
const SCHTASKS_RUNNING = 267009;    // 0x41301 SCHED_S_TASK_RUNNING
const SCHTASKS_NOT_RUN = 267011;    // 0x41303 SCHED_S_TASK_HAS_NOT_RUN

// ---- overnight scheduled tasks (GH-222) -----------------------------------------------------------

// Windows `schtasks /fo csv` wraps every field in quotes but sometimes leaves unescaped internal quotes
// inside fields like `Task To Run` or `Comment`. Treat a quote as closing only before `,` or end-of-line.
export function parseCsvLine(line) {
  const s = String(line ?? '').replace(/\r$/, '');
  const fields = [];
  let i = 0;
  while (i <= s.length) {
    if (s[i] === '"') {
      i++;
      let val = '';
      while (i < s.length) {
        if (s[i] === '"') {
          if (s[i + 1] === '"') { val += '"'; i += 2; continue; }
          if (i + 1 === s.length || s[i + 1] === ',') { i++; break; }
        }
        val += s[i++];
      }
      fields.push(val);
      if (s[i] === ',') i++;
      else break;
    } else {
      const next = s.indexOf(',', i);
      if (next < 0) { fields.push(s.slice(i)); break; }
      fields.push(s.slice(i, next));
      i = next + 1;
    }
  }
  return fields;
}

// Parse `Last Run Time` from `schtasks /query /v /fo csv`. Handles DD/MM/YYYY (HP locale), MM/DD/YYYY (US),
// YYYY-MM-DD / YYYY/MM/DD, optional AM/PM, and ISO timestamps. Returns null for N/A or never-run sentinels (<=1999).
export function parseSchtasksDate(text, { dateOrder = 'DMY' } = {}) {
  const s = String(text ?? '').trim();
  if (!s || /^(n\/a|never)$/i.test(s)) return null;
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) {
    const d = new Date(s);
    return Number.isNaN(d.getTime()) || d.getUTCFullYear() <= 1999 ? null : d;
  }
  const iso = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?$/i.exec(s);
  if (iso) {
    const [, y, mo, da, h, mi, se = '0', ap] = iso;
    const year = Number(y), month = Number(mo), day = Number(da);
    if (year <= 1999 || month < 1 || month > 12 || day < 1 || day > 31) return null;
    let hour = Number(h);
    if (ap) hour = (hour % 12) + (/pm/i.test(ap) ? 12 : 0);
    const d = new Date(year, month - 1, day, hour, Number(mi), Number(se));
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?$/i.exec(s);
  if (!m) return null;
  const [, p1, p2, y, h, mi, se = '0', ap] = m;
  const year = Number(y), a = Number(p1), b = Number(p2);
  if (year <= 1999) return null;
  let day, month;
  if (a > 12) { day = a; month = b; }
  else if (b > 12) { month = a; day = b; }
  else if (dateOrder === 'MDY') { month = a; day = b; }
  else { day = a; month = b; }
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  let hour = Number(h);
  if (ap) hour = (hour % 12) + (/pm/i.test(ap) ? 12 : 0);
  if (hour < 0 || hour > 23) return null;
  const d = new Date(year, month - 1, day, hour, Number(mi), Number(se));
  return Number.isNaN(d.getTime()) ? null : d;
}

const normTaskName = name => String(name ?? '').trim().replace(/^\\+/, '').toLowerCase();

export function parseSchtasksCsv(csv, opts = {}) {
  const lines = String(csv ?? '').replace(/^\uFEFF/, '').split(/\r?\n/).filter(l => l.trim());
  const byName = new Map();
  let cols = null;
  for (const line of lines) {
    const fields = parseCsvLine(line);
    if (!fields.length) continue;
    if (fields[1] === 'TaskName' || fields[0] === 'HostName') {
      cols = Object.fromEntries(fields.map((h, idx) => [h.trim().toLowerCase(), idx]));
      continue;
    }
    if (!cols) continue;
    const rawName = fields[cols['taskname']] ?? '';
    const key = normTaskName(rawName);
    if (!key) continue;
    const lastRunText = (fields[cols['last run time']] ?? '').trim();
    const lastResultRaw = (fields[cols['last result']] ?? '').trim();
    const lastResult = /^-?\d+$/.test(lastResultRaw) ? Number(lastResultRaw) : null;
    const status = (fields[cols['status']] ?? '').trim() || null;
    const lastRun = parseSchtasksDate(lastRunText, opts);
    const row = { taskName: rawName.trim(), status, lastRunText, lastRun, lastResult };
    const prev = byName.get(key);
    if (!prev || (row.lastRun && (!prev.lastRun || row.lastRun > prev.lastRun))) byName.set(key, row);
  }
  return byName;
}

// Count agents with FAIL findings in the latest dated batch of memory-routine reports (returns null if none/unreadable).
export function latestMemoryFindingsCount(reportDir) {
  if (!reportDir) return null;
  let files;
  try { files = readdirSync(reportDir); } catch { return null; }
  const dated = files
    .map(f => ({ f, date: /-(\d{4}-\d{2}-\d{2})\.txt$/.exec(f)?.[1] ?? null }))
    .filter(x => x.date);
  if (!dated.length) return null;
  const latest = dated.map(x => x.date).sort().at(-1);
  let count = 0;
  for (const { f } of dated.filter(x => x.date === latest)) {
    try {
      const head = readFileSync(join(reportDir, f), 'utf8').split(/\r?\n/, 1)[0] ?? '';
      if (/^memory-check(?:\s*\(bank only\))?:\s*FAIL\b/.test(head)) count++;
    } catch { /* ignore unreadable individual report */ }
  }
  return count > 0 ? count : null;
}

export function evaluateOvernightTasks(rowsByName, { tasks = OVERNIGHT_TASKS, maxAgeHours = OVERNIGHT_MAX_AGE_HOURS, now = new Date(), findingsCount = null } = {}) {
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  return tasks.map(name => {
    const row = rowsByName.get(normTaskName(name));
    if (!row) return { name, state: 'MISSING', status: null, lastRunText: 'never', lastRun: null, lastResult: null, ageHours: null, detail: 'not scheduled' };
    const lastRunText = row.lastRunText || 'N/A';
    const neverRun = !row.lastRun || row.lastResult === SCHTASKS_NOT_RUN;
    if (neverRun) return { name, state: 'MISSED', status: row.status, lastRunText, lastRun: null, lastResult: row.lastResult, ageHours: null, detail: 'never run' };
    const ageHours = Math.round(((nowMs - row.lastRun.getTime()) / 3600000) * 10) / 10;
    const isRunning = row.lastResult === SCHTASKS_RUNNING && /^running$/i.test(row.status ?? '');
    if (row.lastResult === EXIT_FINDINGS) {
      if (ageHours > maxAgeHours) {
        return { name, state: 'MISSED', status: row.status, lastRunText, lastRun: row.lastRun, lastResult: row.lastResult, ageHours, detail: `last run ${ageHours}h ago (>${maxAgeHours}h), had findings` };
      }
      const n = typeof findingsCount === 'number' && findingsCount > 0 ? findingsCount : null;
      return { name, state: 'FINDINGS', status: row.status, lastRunText, lastRun: row.lastRun, lastResult: row.lastResult, ageHours, detail: n ? `${n} ${n === 1 ? 'agent' : 'agents'}` : '' };
    }
    if (row.lastResult !== null && row.lastResult !== 0 && !isRunning) {
      const stale = ageHours > maxAgeHours ? `, ${ageHours}h ago` : '';
      return { name, state: 'FAILED', status: row.status, lastRunText, lastRun: row.lastRun, lastResult: row.lastResult, ageHours, detail: `last result ${row.lastResult}${stale}` };
    }
    if (ageHours > maxAgeHours) {
      return { name, state: 'MISSED', status: row.status, lastRunText, lastRun: row.lastRun, lastResult: row.lastResult, ageHours, detail: `last run ${ageHours}h ago (>${maxAgeHours}h)` };
    }
    return { name, state: 'OK', status: row.status, lastRunText, lastRun: row.lastRun, lastResult: row.lastResult, ageHours, detail: '' };
  });
}

export function checkOvernight({ tasks = OVERNIGHT_TASKS, maxAgeHours = OVERNIGHT_MAX_AGE_HOURS, now = new Date(), platform = process.platform, run = exec, dateOrder = 'DMY', env = process.env, reportDir, findingsCount } = {}) {
  if (platform !== 'win32') {
    return { available: false, reason: 'Windows Task Scheduler (schtasks) is only available on Windows', checks: [], problems: [], findings: [] };
  }
  let csv;
  try {
    csv = run('schtasks', ['/query', '/v', '/fo', 'csv']);
  } catch (e) {
    const msg = String(e.stderr || e.message || e).trim().slice(0, 200);
    return { available: false, error: msg, checks: [], problems: [`overnight: could not query schtasks (${msg})`], findings: [] };
  }
  const rows = parseSchtasksCsv(csv, { dateOrder });
  const defaultReportDir = join(env.STAPLE_AGENTS_LOCAL ? dirname(env.STAPLE_AGENTS_LOCAL) : join(homedir(), '.staple'), REPORT_DIR);
  const count = findingsCount !== undefined ? findingsCount : latestMemoryFindingsCount(reportDir ?? defaultReportDir);
  const checks = evaluateOvernightTasks(rows, { tasks, maxAgeHours, now, findingsCount: count });
  const problems = checks
    .filter(c => c.state !== 'OK' && c.state !== 'FINDINGS')
    .map(c => `overnight ${c.state}: ${c.name} (${c.detail}; last run: ${c.lastRunText}, result: ${c.lastResult ?? 'n/a'})`);
  const findings = checks
    .filter(c => c.state === 'FINDINGS')
    .map(c => `overnight FINDINGS: ${c.name}${c.detail ? ` (${c.detail})` : ''} (last run: ${c.lastRunText}, result: ${c.lastResult})`);
  return { available: true, checks, problems, findings };
}

export function formatOvernight(report) {
  if (!report.available) return `Overnight checks: unavailable (${report.error ?? report.reason})`;
  const padName = Math.max(12, ...report.checks.map(c => c.name.length));
  const lines = ['Overnight checks:'];
  for (const c of report.checks) {
    const base = `  ${c.state.padEnd(8)} ${c.name.padEnd(padName)}`;
    if (c.state === 'MISSING') lines.push(`${base}  not scheduled`);
    else lines.push(`${base}  last run ${c.lastRunText}  result ${c.lastResult ?? 'n/a'}${c.detail ? `  (${c.detail})` : ''}`);
  }
  return lines.join('\n');
}

export function formatOvernightAlerts(report) {
  if (!report) return '';
  const blocks = [];
  if (report.problems?.length) {
    if (!report.available) {
      blocks.push(`OVERNIGHT ALERT: could not query scheduled tasks (${report.error ?? report.reason})`);
    } else {
      const flagged = report.checks.filter(c => c.state !== 'OK' && c.state !== 'FINDINGS');
      const lines = ['OVERNIGHT ALERTS:'];
      for (const c of flagged) {
        lines.push(`  ${c.state.padEnd(8)} ${c.name}: ${c.detail} (last run: ${c.lastRunText}, result: ${c.lastResult ?? 'n/a'})`);
      }
      blocks.push(lines.join('\n'));
    }
  }
  if (report.available && report.findings?.length) {
    const found = report.checks.filter(c => c.state === 'FINDINGS');
    const lines = ['OVERNIGHT FINDINGS:'];
    for (const c of found) {
      const note = c.detail ? ` (${c.detail})` : '';
      lines.push(`  FINDINGS ${c.name}${note}: last run ${c.lastRunText}`);
    }
    blocks.push(lines.join('\n'));
  }
  return blocks.join('\n\n');
}

// ---- rules: plain data in, list of problems out ---------------------------------------------------

export const names = issue => (issue.labels ?? []).map(l => (typeof l === 'string' ? l : l.name));
const typed = (issue, set) => names(issue).filter(l => set.includes(l));

export function family(text) {
  const s = String(text ?? '');
  for (const [name, re] of MODELS) if (re.test(s)) return name;
  return NAMES[/[a-z]+/i.exec(s)?.[0].toLowerCase()] ?? null;
}
// The provider from a model named in the text; an agent's name alone isn't enough (STA-111).
export function modelFamily(text) {
  for (const [name, re] of MODELS) if (re.test(String(text ?? ''))) return name;
  return null;
}
// Risk is set by the script (STA-111): high for the never-low files, hot fixes and upgrades; normal when the app
// changes; otherwise low. A risk label may raise it. Only a comment from Warwick ("Risk: low") may lower it.
export function riskOf({ files, issue, comments = [], repo = REPO }) {
  const said = comments.filter(c => c.user?.login === 'warwickallan')
    .map(c => /^(low|normal|high)\b/i.exec(labelled(c.body, 'Risk')?.[1] ?? '')?.[1].toLowerCase()).filter(Boolean).at(-1);
  if (said) return said;
  const type = issue ? typed(issue, TYPES) : [];
  const R = rulesFor(repo);
  const set = files.some(f => R.high.some(re => re.test(f))) || type.some(t => t === 'type:hotfix' || t === 'type:upgrade') ? 2
    : Math.max(LEVELS.indexOf(R.base), R.released && files.some(inApp) ? 1 : 0);
  const label = Math.max(-1, ...(issue ? typed(issue, RISKS) : []).map(r => LEVELS.indexOf(r.slice(5))));
  return LEVELS[Math.max(set, label)];
}

// The lines a diff adds and removes, by file. Takes a unified diff, or GitHub's [{filename, patch}].
export function changesOf(diff) {
  const out = new Map(), add = (f, l) => { if (!out.has(f)) out.set(f, []); if (l !== undefined) out.get(f).push(l.trimEnd()); };
  if (Array.isArray(diff)) {
    for (const f of diff) { add(f.filename); for (const l of String(f.patch ?? '').split('\n')) if (/^[+-]/.test(l)) add(f.filename, l); }
    return out;
  }
  const lines = String(diff ?? '').replace(/\r/g, '').split('\n');
  let file = null;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^--- /.test(l) && /^\+\+\+ /.test(lines[i + 1] ?? '')) { file = lines[++i].slice(4).replace(/^b\//, '').trim(); add(file); continue; }
    if (file && /^[+-]/.test(l)) add(file, l);
  }
  return out;
}
export function sameChanges(a, b) {
  const x = changesOf(a), y = changesOf(b);
  return x.size > 0 && x.size === y.size && [...x].every(([f, l]) => JSON.stringify(y.get(f)) === JSON.stringify(l));
}
// GH-308: what counts as a test file, in all our repos: *.test.js/ts and kin (here and brain), tools/test-*.js (MABEL) and
// app/src/test*/...Test.kt (staple-app). Helpers, fixtures, test lists and folders named "test" don't count.
const TEST_FILE = /\.test\.[cm]?[jt]sx?$|^tools\/test-[^/]+\.js$|^app\/src\/test(Debug)?\/.+Test\.kt$/;
export const isTestFile = f => TEST_FILE.test(f);
// What a change holds beyond the checker's own patch: [] when nothing, the test files when it only adds lines to those, else
// null. files is GitHub's compare list. A file it can't show in full (too big, binary, renamed, past its 300) gives null.
export function testsBeside(patch, files = []) {
  const mine = changesOf(patch), extra = files.filter(f => !mine.has(f.filename));
  if (files.length >= 300 || !sameChanges(patch, files.filter(f => mine.has(f.filename)))) return null;
  const onlyAdds = f => { const l = changesOf([f]).get(f.filename); return ['added', 'modified'].includes(f.status) && f.deletions === 0 && l.length > 0 && l.length === f.additions; };
  return extra.every(f => isTestFile(f.filename) && onlyAdds(f)) ? extra.map(f => f.filename) : null;
}
// What a verdict says after a label: on the same line, or on the next line with anything on it. null when nothing follows.
const stated = (body, key) => { const l = labelled(body, key); return l ? l[1] || l[2].trim().split('\n')[0] || null : null; };
const ran = body => Boolean(stated(body, 'Ran'));
// Does a verdict name this test file, by its path, its name, or its name without the ending?
const namesFile = (body, f) => new RegExp(`(?<![\\w-])${f.split('/').at(-1).replace(/(\.test)?\.\w+$/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`).test(body ?? '');
// The patch a checker attached to a FAIL, in ```diff or ```patch blocks.
export const patchOf = body => [...String(body ?? '').replace(/\r/g, '').matchAll(/```(?:diff|patch)\n([\s\S]*?)```/g)].map(m => m[1]).join('\n') || null;
const agentOf = login => String(login ?? '').replace(/(-wa)?\[bot\]$/, '').toLowerCase();

// Top-level list items under a "Done when" or "Acceptance" heading. null when there is no such heading.
export function doneWhen(body) {
  const lines = String(body ?? '').replace(/\r/g, '').split('\n');
  const at = lines.findIndex(isProgrammeFinishHeading);
  if (at < 0) return null;
  let n = 0;
  for (const l of lines.slice(at + 1)) {
    if (/^#{1,6}\s/.test(l)) break;
    if (/^(\d+[.)]|[-*])\s+\S/.test(l)) n++;
  }
  return n;
}

export function releaseOf(milestone) {
  const m = /^(Release|Hot fix) (\d+): \S/.exec(milestone?.title ?? '');
  if (!m) return null;
  const line = key => labelled(milestone.description, key)?.[1] || null;
  return { hotfix: m[1] === 'Hot fix', number: Number(m[2]), title: milestone.title, purpose: line('Purpose'), commit: line('Commit'), yes: line('Yes'), live: line('Live'), tested: line('Tested'), reviewed: line('Reviewed'), wanted: line('Wanted'), hold: line('On hold'), open: milestone.state === 'open' };
}

// Only changes to the app are released (Warwick, 18 Dec 2026). Tool work goes into use when it merges, in no release.
export function issueProblems(issue) {
  const out = [], l = names(issue), type = typed(issue, TYPES), risk = typed(issue, RISKS);
  if (type.length !== 1) out.push(`#${issue.number} needs exactly one type label (${TYPES.join(', ')})`);
  if (risk.length !== 1) out.push(`#${issue.number} needs exactly one risk label (${RISKS.join(', ')})`);
  if (!issue.milestone) return out;
  const r = releaseOf(issue.milestone);
  if (!r) return [...out, `#${issue.number} is in milestone "${issue.milestone.title}", which is not a release`];
  if (l.includes('parked')) out.push(`#${issue.number} is both parked and in a release`);
  if (l.includes('decision')) out.push(`#${issue.number} is still a decision, so it can't be in a release`);
  if (type[0] === 'type:tool') out.push(`#${issue.number} is tool work, which goes into use when it merges; take it out of "${r.title}"`);
  else if (type.length === 1 && r.hotfix !== (type[0] === 'type:hotfix')) out.push(`#${issue.number} is ${type[0]} but sits in "${r.title}"`);
  return out;
}

export function releaseProblems(milestone, issues) {
  const r = releaseOf(milestone);
  if (!r) return [`milestone "${milestone.title}" is not named "Release N: name" or "Hot fix N: name"`];
  const out = [];
  if (!r.purpose) out.push(`"${r.title}" has no "Purpose:" line`);
  if (r.hotfix && issues.length > RULES.maxHotfixItems) out.push(`"${r.title}" has ${issues.length} items; the most is ${RULES.maxHotfixItems}`);
  return [...out, ...issues.flatMap(issueProblems)];
}

// Words that ship: skills, agents' instructions and the like are copied into the build as they are, so changing one changes the app. The list is from
// what Release 13's built packages hold, and the quick install (staple-swap.mjs) uses this same one. Every other page, and each package's own README, is only words.
const SHIPS = /^app\/(skills|server\/src\/(onboarding-assets|built-ins|services\/scripts)|ui\/public|packages\/(skills-catalog\/catalog|adapters\/[^/]+\/skills))\/.*\.md$|^app\/packages\/shared\/src\/cliplab\/PROVENANCE\.md$/i;
export const shipsWords = f => SHIPS.test(f);
export const wordsOnly = files => files.length > 0 && files.every(f => /\.md$/i.test(f) && !shipsWords(f));
export const inApp = f => shipsWords(f) || (f.startsWith('app/') && !/^app\/staple-tests|(^|\/)(__tests__|tests)\/|\.test\.[cm]?[jt]sx?$|\.md$/.test(f));

// What the quick install can put in file by file, and the rule's list of what may go that way: the server's own code and the screens. It uses this too.
// A .d.ts holds only types: the build makes no file from it, so the install would find nothing to put in.
export const serverCode = f => /(^|\/)(migrations|__tests__)\/|\.d\.ts$/.test(f) ? null : /^app\/server\/src\/(.+)\.tsx?$/.exec(f)?.[1] ?? null;
export const screenCode = f => /^app\/ui\/(src|public)\/|^app\/ui\/index\.html$/.test(f);

// GH-604: the quick route is OFF until both of these are recorded here, by a PR like any other change to these rules:
//   yes:    Warwick's standing yes, "Warwick, <where>, <YYYY-MM-DD HH:MMZ>: <Warwick's words>"
//   tested: Veritas's pass of this and the quick install together on a test copy, "Veritas, <YYYY-MM-DD HH:MMZ>, for <full commit>"
// Warwick's yes starts only with the second, and covers an ordinary Staple card: not the database, permissions, packages, Paperclip's own updates,
// or putting an older version back. While it is off every change to live goes as before: in a release, with its own yes. Tests set it, as they do the clock.
export const quickRoute = { yes: "Warwick, Marley's chat, 2027-01-01 00:57Z: Yes", tested: 'Veritas, 2027-01-01 03:58Z, for 19528d8585227f518f5984ecfab28785bc591ec5' };
export const quickOn = ({ yes, tested } = quickRoute) => /^Warwick, .+, \d{4}-\d{2}-\d{2} \d{2}:\d{2}Z: \S/.test(yes ?? '') && /^Veritas, \d{4}-\d{2}-\d{2} \d{2}:\d{2}Z, for [0-9a-f]{40}$/.test(tested ?? '');

// How a merged change reaches live (Warwick, 1 Jan 2027: "why we can't just do what is needed there and then and merged into main?").
// 'merge': nothing in the app, in use when it merges. 'quick': an ordinary card, in no release. 'full': a release of its own, for what
// could lose data, open access or not be put back. The script decides from the files, the type and the risk; nobody chooses.
const PACKAGES = /(^|\/)(package(-lock)?\.json|npm-shrinkwrap\.json|pnpm-(lock|workspace)\.yaml|yarn\.lock|\.npmrc|\.pnpmfile\.c?js|\.nvmrc)$|(^|\/)patches\//;
const DATABASE = /^app\/packages\/db\/|(^|\/)migrations?\/|\.sql$/i;
function fullReasons(files) {
  const app = files.filter(inApp), why = [], some = (list, what) => { if (list.length) why.push(`${what}: ${list.slice(0, 3).join(', ')}${list.length > 3 ? ` and ${list.length - 3} more` : ''}`); };
  some(app.filter(f => DATABASE.test(f)), 'changes the database');
  some(app.filter(f => PACKAGES.test(f)), 'changes a package or lock file');
  some(app.filter(shipsWords), "changes a skill or instructions that ship in the build, which the quick install doesn't place");
  some(app.filter(f => !DATABASE.test(f) && GUARDED.some(re => re.test(f))), 'changes a guarded file');
  if (!why.length) some(app.filter(f => !serverCode(f) && !screenCode(f)), "changes a file the quick install can't put in by itself");
  return why;
}
export function routeOf({ files, issue, comments = [], repo = REPO }) {
  if (!rulesFor(repo).released || !files.some(inApp)) return { route: 'merge', why: [] };
  const why = fullReasons(files);
  if (!issue) why.push('names no issue');
  if (!why.length && riskOf({ files, issue, comments, repo }) === 'high') why.push('high risk');
  return { route: why.length ? 'full' : 'quick', why };
}
const routeText = ({ route, why }) => ({
  merge: 'Route: in use when it merges. Nothing in the app changes.',
  quick: `Route: quick. An ordinary card: live when it is merged, with no release.${quickOn() ? '' : ' That route is still off, so for now it goes in a release like the rest.'}\nNo file here shows a permission change, and a risk:high label is the only other sign of one. If this loosens who can do what, label its issue risk:high.`,
  full: `Route: full. It needs a release (${why.join('; ')}).`,
})[route];

// An install takes everything up to one commit, so a full change that is merged but not live holds back every ordinary one merged after it.
// Its release has no commit before the merge, so the sign of a yes is that Warwick asked for it. A warning only: Marley holds the merge.
export function heldBack({ route }, milestone) {
  const r = milestone && releaseOf(milestone);
  return route === 'full' && !r?.yes && !r?.wanted ? 'WARNING: this takes the full route and its release has no "Wanted:" or "Yes:" line yet. Once merged, it holds back every ordinary change merged after it until it is live.' : null;
}

export function prProblems({ pr, files, issue, siblings, comments = [], repo = REPO }) {
  if (wordsOnly(files)) return [];
  if (!issue) return ['the PR names no issue: start the title "GH-<n>:" or write "Part of #<n>"'];
  const out = issueProblems(issue);
  if (issue.state !== 'open') out.push(`#${issue.number} is closed`);
  const way = routeOf({ files, issue, comments, repo });
  const quick = way.route === 'quick' && quickOn();
  if (way.route !== 'merge' && !quick && !releaseOf(issue.milestone)?.open) out.push(`this changes the app, so #${issue.number} must be feature, upgrade or hotfix work in an open release`);
  if (quick && typed(issue, TYPES).includes('type:tool')) out.push(`this changes the app, so #${issue.number} can't be tool work`);
  if (issue.milestone && issue.milestone.state !== 'open') out.push(`"${issue.milestone.title}" is closed`);
  if (!names(issue).includes('ready-to-build')) out.push(`#${issue.number} is not marked ready-to-build`);
  const points = doneWhen(issue.body);
  if (!points) out.push(`#${issue.number} has no "Done when" list`);
  else if (points > RULES.maxDoneWhen) out.push(`#${issue.number} has ${points} "done when" points; the most is ${RULES.maxDoneWhen}`);
  if (issue.milestone && siblings) out.push(...releaseProblems(issue.milestone, siblings).filter(p => !out.includes(p) && !/^#/.test(p)));
  if (/MISSING|:\s*$/.test(traceLine(pr.body, 'Built by'))) out.push('the PR has no "Built by:" line');
  if (riskOf({ files, issue, comments, repo }) === 'high' && /MISSING|:\s*$/.test(traceLine(pr.body, 'Way back'))) out.push('high risk: the PR needs a "Way back:" line');
  return out;
}

// Comments oldest first. Only known authors count: the repo is public, so anyone can type "PASS".
// compare(sha, to) gives the builder's change from that commit to `to`, or to the PR's head, as GitHub's [{filename, patch}].
// The agents a verdict's "(...)" names. A relayed verdict names the checker only: naming two agents ("Marley for
// Gravity") leaves it unclear whose check it is, so it doesn't count (GH-262).
// GH-343: a verdict by an agent who never checks this repo, or who built this PR (GH-370): that agent's name, else null.
// It is passed over, so its FAIL doesn't stand either.
const grokSeat = who => {
  const words = String(who ?? '').toLowerCase().match(/[a-z]+/g) ?? [];
  return ['elon', 'kimbal', 'grok'].find(n => words.includes(n)) ?? null;
};
// GH-567: from the cutoff a new verdict by Elon, Kimbal or Grok no longer counts. Earlier verdicts still count.
const grokEnded = (who, at) => {
  const seat = grokSeat(who);
  if (!seat) return null;
  const when = Date.parse(at ?? '') || clock.now();
  return when >= Date.parse(RULES.rook.from) ? seat : null;
};
const passedOver = (repo, who, poster, pr, at) => {
  const { never } = rulesFor(repo), words = String(who ?? '').toLowerCase().match(/[a-z]+/g) ?? [];
  const barred = never ? [...never, ...buildersOf(pr)].find(n => n === poster || words.includes(n)) ?? null : null;
  return barred ?? grokEnded(who, at);
};
// The agents who built a PR. Antigravity is the program Carbon works in, so on its own that name means Carbon.
const buildersOf = pr => { const built = builtBy(pr), named = agentsNamed(built); return named.length ? named : /\bantigravity\b/i.test(built) ? ['carbon'] : []; };
export const agentsNamed = who => {
  const all = [...new Set((String(who ?? '').toLowerCase().match(/[a-z]+/g) ?? []).filter(w => Object.hasOwn(NAMES, w)))];
  return all.includes('codex') ? all.filter(w => w !== 'gpt') : all;   // "Codex, GPT-6.2 Sol" is one checker and its model
};
// Who a verdict says it is from: what its "(...)" holds before the commit. "fresh" counts on either side of the commit.
const whoOf = body => {
  const m = /check\s*\(([^)]*?)(?:,\s*at\b([^)]*)\)|\)|,\s*at\b)/i.exec(body ?? ''), who = m?.[1] ?? '';
  return !/\bfresh\b/i.test(who) && /`\s*,?\s*(?:a\s+)?fresh\b/i.test(m?.[2] ?? '') ? `${who}, fresh` : who;
};

// GH-310: the last FAIL, unless a later PASS counted when it was given. A PASS that was refused, or would have been, changes
// nothing: until GH-310 it wiped the FAIL out, and the next PASS went through as a first check.
export function standingFail(x) {
  const all = verdictsOn(x), at = all.findLastIndex(v => v.verdict === 'FAIL');
  const counted = p => p.sha && !checkProblems({ ...x, pr: { ...x.pr, head: { ...x.pr.head, sha: p.sha } }, comments: x.comments.slice(0, p.at + 1), compare: x.compare && (sha => x.compare(sha, p.sha)) }).length;
  return at < 0 || all.slice(at + 1).some(counted) ? null : all[at];
}

export function checkProblems({ pr, files, issue, comments, compare, repo = REPO }) {
  const risk = riskOf({ files, issue, comments, repo });
  if (wordsOnly(files) || risk === 'low') return [];
  const head = pr.head.sha, verdicts = [];
  let over = null;
  for (const [at, c] of comments.entries()) {
    if (!TRUSTED.has(c.user?.login)) continue;
    const ruling = /^\s*Ruling at `([0-9a-f]{7,40})`: \*\*MERGE\*\* \S/i.exec(c.body ?? '');
    if (ruling && c.user.login === 'marley-wa[bot]' && verdicts.filter(v => v.verdict === 'FAIL').length >= RULES.checksBeforeRuling && head.startsWith(ruling[1].toLowerCase())) return [];
    const v = parseVerdict(c, head);
    if (!v) continue;
    const who = whoOf(c.body), poster = agentOf(c.user.login);
    const barred = passedOver(repo, who, poster, pr, c.created_at);
    if (barred) { over = barred; continue; }
    verdicts.push({ ...v, at, given: c.created_at, body: c.body, poster, who, blocks: stated(c.body, 'Blocks') });
  }
  const last = verdicts.at(-1);
  if (!last) return [over ? `no checker's verdict yet: ${named(over)}'s doesn't count on ${repo}${(rulesFor(repo).never ?? []).includes(over) || grokSeat(over) ? '' : ', because it built this'}` : 'no checker\'s verdict yet'];
  const built = traceLine(pr.body, 'Built by').replace(/^[^:]*:/, '').trim(), builder = family(built), checker = family(last.who);
  if (!builder) return ['can\'t tell the builder\'s provider; name the model on the "Built by:" line'];
  if (agentsNamed(last.who).length > 1) return [`the verdict names ${agentsNamed(last.who).join(' and ')}: a verdict, relayed or not, names only the checking agent, e.g. "(Gravity, at \`<sha>\`)"`];
  if (!checker) return ['can\'t tell the checker\'s provider; the verdict must name the agent, e.g. "(Gravity, at `<sha>`)"'];
  const older = 'the last verdict is for an older version; ask for a re-check of the changes only ("programme.mjs brief")';
  if (last.stale && last.verdict === 'PASS') return [older];   // it says nothing about this commit, so nor do the rules on re-checks
  // A re-check answers a FAIL. A new check after a PASS, on changed code, is a first check again.
  const prev = standingFail({ pr, files, issue, comments: comments.slice(0, last.at), compare, repo }), recheck = Boolean(prev), fails = verdicts.filter(v => v.verdict === 'FAIL').length;
  // The checker's own patch, applied unchanged (rule 5): that checker may confirm it at the new head without a fresh
  // session, because nothing changed since its FAIL but its patch. It keeps the FAIL's own standing (fresh or not).
  // GH-308: the same when the builder also added tests, if the verdict names them and says what it ran.
  const prevPatch = prev ? patchOf(prev.body) : null, agent = w => agentsNamed(w)[0];
  const beside = prevPatch && compare && prev.sha && agent(prev.who) && agent(prev.who) === agent(last.who)
    && prev.poster === last.poster ? testsBeside(prevPatch, compare(prev.sha) ?? []) : null;
  const patchOnly = Boolean(beside), unnamed = (beside ?? []).filter(f => !namesFile(last.body, f));
  const fresh = /\bfresh\b/i.test(last.who) || (patchOnly && /\bfresh\b/i.test(prev.who));
  // Warwick, 27 Dec 2026: a re-check that names this commit counts, "fresh" or not. CAP keeps its own rule, and so does a checker
  // of the builder's own provider (below).
  if (keepsFresh(repo) && recheck && !fresh && !patchOnly) return ['a re-check is a fresh session given only the blocker, the fix and the test results ("programme.mjs brief"); its verdict says "fresh"'];
  if ((keepsFresh(repo) || builder === checker) && beside?.length && !/\bfresh\b/i.test(last.who) && (unnamed.length || !ran(last.body)))
    return [`the change since the FAIL is the checker's patch plus tests, so the verdict must name them (${beside.join(', ')}) and say what it ran on a "Ran:" line`];
  if (builder === checker) {
    if (risk === 'high' && !relieved(repo, last.who, last.given)) return [`high risk needs a checker from another provider; builder and checker are both ${builder}`];
    if (!fresh) return [`builder and checker are both ${builder}: use another provider, or a fresh checker whose verdict says "fresh"`];
    if (!recheck && !ran(last.body)) return ['a fresh checker lists the tests it ran, and any it couldn\'t, on a "Ran:" line'];
    if (last.poster === /[a-z]+/i.exec(built)?.[0].toLowerCase()) return ['a fresh checker is started and posted by someone other than the builder'];
  }
  if (!last.sha || last.sha.length < 7) return ['the last verdict names no commit; ask the checker to restate it'];
  if (last.stale) {
    const patch = last.verdict === 'FAIL' ? patchOf(last.body) : null;
    if (patch && compare && sameChanges(patch, compare(last.sha, undefined, true))) return [];   // nobody has seen this commit, so nothing is left out
    return [older];
  }
  if (last.verdict === 'PASS') {
    if (!rulesFor(repo).ci && !ran(last.body)) return [`${repo} has no CI, so the PASS must state the checker's own test run on a "Ran:" line`];
    return [];
  }
  if (!BLOCKERS.some(b => last.blocks?.toLowerCase().includes(b))) return [`the FAIL names none of the allowed reasons on a "Blocks:" line (${BLOCKERS.join('; ')}); ask the checker to restate it`];
  return [fails < RULES.checksBeforeRuling ? `checker failed it: ${last.blocks}` : `failed twice: ${last.blocks}. Marley fixes it, drops it from the release, or rules`];
}

// done: [{number, live}] of earlier releases; merged: [{number, files, issue}] between live and this commit.
// builders: the providers that built anything in it. A feature release as a whole is reviewed by another (STA-111).
// The date and time a release went live, wherever it sits on its "Live:" line ("Live: 2026-12-19 15:00Z" or "Live: Mack, 2026-12-19 15:00Z, for ...").
export const liveAt = live => /\d{4}-\d{2}-\d{2} \d{2}:\d{2}Z/.exec(live ?? '')?.[0].replace(' ', 'T') ?? null;

export function readyProblems({ milestone, issues, prs, merged, earlier, sha, today, builders = [], checkingApproval = false }) {
  const r = releaseOf(milestone), out = releaseProblems(milestone, issues);
  if (!r) return out;
  if (!r.hotfix) {
    const rev = /^(.+), \d{4}-\d{2}-\d{2} \d{2}:\d{2}Z, for ([0-9a-f]{40})$/.exec(r.reviewed ?? ''), by = rev && family(rev[1]);
    if (rev?.[2] !== sha) out.push('this commit has no whole-release review. After one, add to the milestone: "Reviewed: <who>, <YYYY-MM-DD HH:MMZ>, for <full commit>"');
    else if (!by) out.push('the "Reviewed:" line must name the reviewing agent or its model');
    else if (builders.includes(by)) out.push(`the whole-release reviewer must be from a provider that built none of it, not ${by}`);
  }
  for (const i of issues) {
    if (i.state === 'open' && !names(i).includes('proof-on-live')) out.push(`#${i.number} is not finished: ${i.title}`);
  }
  for (const p of prs.filter(p => p.state === 'open')) out.push(`PR ${p.number} is still open`);
  for (const p of prs.filter(p => p.problems?.length)) out.push(...p.problems.map(x => `PR ${p.number}: ${x}`));
  if (r.hold) out.push(`on hold: ${r.hold}`);
  // Finished work is no reason for a release (Warwick, 24 Dec 2026). It waits, tested, until Warwick wants it. A recorded yes says so too.
  if (!checkingApproval && !r.hotfix && !r.yes && !/^Warwick, .+, \d{4}-\d{2}-\d{2} \d{2}:\d{2}Z: \S/.test(r.wanted ?? '')) out.push("Warwick hasn't asked for this release, so don't ask for a yes. Say once that it's ready, then leave it. When Warwick wants it, add to the milestone: \"Wanted: Warwick, <where>, <YYYY-MM-DD HH:MMZ>: <Warwick's words>\"");
  // At most one release a day (Warwick, 19 Dec 2026): each one costs a test run, a review, his yes, and a backup that fills the HP.
  const sameDay = !r.hotfix && earlier.find(e => !e.hotfix && liveAt(e.live)?.slice(0, 10) === today.slice(0, 10));
  if (sameDay) out.push(`one release a day: Release ${sameDay.number} went live today, so this one waits until tomorrow (UTC). Add any other ready work to it meanwhile.`);
  const tested = /^\S.*, \d{4}-\d{2}-\d{2} \d{2}:\d{2}Z, for ([0-9a-f]{40})$/.exec(r.tested ?? '');
  if (tested?.[1] !== sha) out.push('this commit has no pass on the test copy. After one, add to the milestone: "Tested: <who>, <YYYY-MM-DD HH:MMZ>, for <full commit>"');
  const listed = new Set(issues.map(i => i.number));
  for (const p of merged.filter(p => p.files.some(inApp) && !(p.route === 'quick' && quickOn()) && !listed.has(p.issue))) out.push(`PR ${p.number} changes the app but is not on the list${p.issue ? ` (#${p.issue})` : ''}`);
  if (!/^[0-9a-f]{40}$/.test(sha)) out.push('give the full 40-character commit');
  return out;
}

// May these merged PRs go live by the quick route? merged: [{number, files, route, why, comments, problems}] between live and sha, oldest
// first. Nothing may while the route is off, except on a test copy, where everything else still holds: that is where it is proved.
export function quickProblems({ files = [], merged = [], loose = [], testCopy = false }) {
  const out = [...(quickOn() || testCopy ? [] : ["the quick route is off: Warwick's standing yes starts only when Veritas's pass on a test copy is recorded in this script, so this needs a release and its own yes"]), ...loose], app = merged.filter(m => m.files.some(inApp));
  if (!app.length) out.push('nothing in the app has changed since live');
  for (const m of app.filter(m => m.route !== 'quick')) out.push(`PR ${m.number} takes the full route (${m.why.join('; ')}), so it goes first, in its own release`);
  if (app.every(m => m.route === 'quick')) out.push(...fullReasons(files));   // what the PRs' own lists might not show
  for (const m of merged) out.push(...(m.problems ?? []).map(x => `PR ${m.number}: ${x}`));
  return out;
}

// GH-262: a stacked PR (based on another PR's branch) merges only after that PR has, and then only once retargeted.
// basePrs: the PRs whose head is this PR's base branch.
export function stackProblems({ pr, basePrs = [], defaultBranch = 'main' }) {
  if (pr.base?.ref === defaultBranch) return [];
  const open = basePrs.find(p => p.state === 'open'), merged = basePrs.find(p => p.merged_at);
  if (open) return [`stacked on PR ${open.number} (${pr.base.ref}), which hasn't merged: merge that one first`];
  if (merged) return [`its base, PR ${merged.number}, has merged: retarget this PR to ${defaultBranch}, merge ${defaultBranch} in, and ask again`];
  return [`not a PR to ${defaultBranch}, and no PR has ${pr.base?.ref} as its branch`];
}

// The FAIL still standing, when the PR has moved on from it: then the brief is for the re-check.
export function failToRecheck(x) {
  const v = standingFail(x);
  return v?.stale ? { sha: v.sha, body: v.body } : null;
}
const section = (body, name) => {
  const lines = String(body ?? '').replace(/\r/g, '').split('\n'), at = lines.findIndex(l => new RegExp(`^\\s*(#{1,6}\\s+|\\*\\*)\\s*${name}\\b`, 'i').test(l));
  if (at < 0) return [];
  const end = lines.slice(at + 1).findIndex(l => /^#{1,6}\s/.test(l));
  return lines.slice(at + 1, end < 0 ? undefined : at + 1 + end).filter(l => l.trim());
};

// GH-282: does a PR's title or body name (issueRepo, issueNumber)?
// Same repo: bare #N, GH-N, or explicit repo#N / repo/issues/N.
// Another repo: explicit repo#N / repo/issues/N; when the issue lives in staple, GH-N also counts, unless the PR's
// repo has its own issues (GH-301): there, GH-N is one of those.
export function prNamesIssue(pr, prRepo, issueRepo, issueNumber) {
  const text = `${pr?.title ?? ''}\n${pr?.body ?? ''}`, n = Number(issueNumber);
  if (!Number.isInteger(n) || n <= 0) return false;
  const esc = issueRepo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`${esc}(?:#|/issues/)${n}(?!\\d)`, 'i').test(text)) return true;
  if (issueRepo === REPO && !REPOS[prRepo]?.ownIssues && new RegExp(`\\bGH-${n}(?!\\d)`, 'i').test(text)) return true;
  if (prRepo === issueRepo) return new RegExp(`(?<![\\w/-])#${n}(?!\\d)|\\bGH-${n}(?!\\d)`, 'i').test(text);
  return false;
}

export function mergedForIssue({ repo = REPO, number, prsByRepo = [] }) {
  const out = [];
  for (const { repo: prRepo, prs } of prsByRepo) {
    for (const p of prs ?? []) {
      if (!p?.merged_at) continue;
      if (prNamesIssue(p, prRepo, repo, number)) {
        out.push({ repo: prRepo, number: p.number, title: p.title ?? '', mergedAt: p.merged_at });
      }
    }
  }
  return out.sort((a, b) => Date.parse(a.mergedAt) - Date.parse(b.mergedAt));
}

export function dispatchProblems({ issue, merged = [], gap = null }) {
  if (!issue || issue.pull_request) return ['not an issue'];
  const out = [];
  if (issue.state !== 'open') out.push(`#${issue.number} is closed`);
  if (names(issue).includes('parked')) out.push(`#${issue.number} is parked`);
  if (merged.length && !String(gap ?? '').trim()) {
    out.push(`#${issue.number} already has ${merged.length} merged PR${merged.length === 1 ? '' : 's'}: pass --gap "<the unmet Done-when items>" to dispatch remaining work`);
  }
  return out;
}

export function dispatchText({ repo = REPO, issue, merged = [], gap = null }) {
  const where = repo === REPO ? '' : `${repo} `;
  const done = section(issue?.body, `(?:${FINISH_HEADING_ALT})`);
  const lines = [`DISPATCH ${where}#${issue.number}: ${issue.title}`];
  if (merged.length) {
    lines.push('', 'Merged PRs:');
    for (const m of merged) {
      const mWhere = m.repo === REPO ? '' : `${m.repo} `;
      const date = String(m.mergedAt ?? '').slice(0, 10) || 'unknown date';
      lines.push(`  - ${mWhere}PR #${m.number} (merged ${date}): ${m.title}`);
    }
  } else {
    lines.push('', 'Merged PRs: none.');
  }
  lines.push('', 'Done when:', ...(done.length ? done.map(l => `  ${l}`) : ['  (none)']));
  const cleanGap = String(gap ?? '').trim();
  if (cleanGap) lines.push('', `Gap: ${cleanGap}`);
  return lines.join('\n');
}

// ---- GH-314: board vs GitHub mismatches (read-only, no AI) -----------------------------------------------------

export const NO_ISSUE_LABELS = Object.freeze(['no-issue', 'operations', 'research']);

// Cards that properly have no GitHub issue (operations, research) can carry "No issue: <reason>" in their description
// or one of the NO_ISSUE_LABELS on the card itself.
export function cardHasNoIssueMark(card) {
  if (labelled(card?.description, 'No issue')?.[1]) return true;
  return (card?.labels ?? []).some(l => NO_ISSUE_LABELS.includes(String(typeof l === 'string' ? l : l?.name ?? '').trim().toLowerCase()));
}

// Reuses github-card-sync's plan() for issue-linked disagreements, and flags open parent cards with no issue link
// unless marked as properly having no issue.
export function findMismatches({ repos = ISSUE_REPOS, issuesByRepo = {}, cards = [] }) {
  // A card belongs to the first issue it links in any of our repos, whichever repo is being asked about; later links are only mentions.
  const homeOf = card => ISSUE_REPOS.map(repo => ({ repo, n: firstIssueNumber(card.description, repo) })).filter(x => x.n !== null)
    .map(x => ({ ...x, at: String(card.description).indexOf(`https://github.com/${x.repo}/issues/${x.n}`) })).sort((a, b) => a.at - b.at)[0]?.repo ?? null;
  const byId = new Map(cards.map(c => [c.id, c]));
  const cardLabel = id => byId.get(id)?.identifier || id;
  const out = [];
  // A work package under its own issue's card is part of that card, as the card sync has it (GH-405), not a second one.
  const under = (card, repo) => {
    const n = firstIssueNumber(card.description, repo), seen = new Set([card.id]);
    for (let p = byId.get(card.parentId); p && !seen.has(p.id); p = byId.get(p.parentId)) {
      seen.add(p.id);
      if (p.status !== 'cancelled' && homeOf(p) === repo && firstIssueNumber(p.description, repo) === n) return true;
    }
    return false;
  };
  for (const repo of repos) {
    const actions = cardSyncPlan(issuesByRepo[repo] ?? [], cards.filter(c => homeOf(c) === repo && !under(c, repo)), { repo });
    for (const a of actions) {
      if (a.type === 'duplicate') {
        out.push({ kind: 'duplicate', repo, number: a.number, cards: a.cards.map(cardLabel) });
      } else if (a.type === 'reopened') {
        const c = byId.get(a.card);
        out.push({ kind: 'open-issue', repo, number: a.number, card: cardLabel(a.card), status: c?.status ?? 'done', title: c?.title ?? '' });
      } else if (a.type === 'update' || a.type === 'assigned-skip') {
        const c = byId.get(a.card);
        out.push({ kind: 'closed-issue', repo, number: a.number, desired: a.status ?? a.desired, assigned: a.type === 'assigned-skip', card: cardLabel(a.card), status: c?.status ?? '', title: c?.title ?? '' });
      }
    }
  }
  for (const card of cards) {
    if (card.parentId || card.status === 'done' || card.status === 'cancelled') continue;
    if (homeOf(card)) continue;
    if (cardHasNoIssueMark(card)) continue;
    out.push({ kind: 'no-issue', card: card.identifier || card.id, status: card.status, title: card.title ?? '' });
  }
  return out;
}

export function formatMismatches({ repos = ISSUE_REPOS, cardsCount = 0, mismatches = [] }) {
  const unlinked = mismatches.filter(m => m.kind === 'no-issue'), real = mismatches.length - unlinked.length;
  if (!mismatches.length) return `No mismatches (${repos.join(', ')}; ${cardsCount} cards).`;
  const ref = m => (m.repo === REPO ? `#${m.number}` : `${m.repo}#${m.number}`);
  const lines = [real ? `MISMATCHES (${real}):` : 'No mismatches.'];
  for (const m of [...mismatches.filter(m => m.kind !== 'no-issue'), ...unlinked]) {
    if (m === unlinked[0]) lines.push(`Open cards with no issue (${unlinked.length}). A card may stand by itself, so these aren't faults:`);
    if (m.kind === 'closed-issue') lines.push(`  - closed issue, open card: ${ref(m)} is closed (${m.desired}), but ${m.card} is ${m.status}${m.assigned ? ' (assigned to a person)' : ''} — ${m.title}`);
    else if (m.kind === 'open-issue') lines.push(`  - open issue, finished card: ${ref(m)} is open, but ${m.card} is ${m.status} — ${m.title}`);
    else if (m.kind === 'duplicate') lines.push(`  - duplicate cards: ${ref(m)} has ${m.cards.length} live cards (${m.cards.join(', ')})`);
    else if (m.kind === 'no-issue') lines.push(`  - no issue link: ${m.card} [${m.status}] ${m.title}`);
  }
  if (unlinked.length) {
    lines.push('To leave one off this list, add "No issue: <reason>" to the description or label them "no-issue".');
  }
  return lines.join('\n');
}

export function readBoard(opts = {}, env = process.env, run = exec, exists = existsSync) {
  const args = [join(dirname(fileURLToPath(import.meta.url)), 'board-read.mjs')];
  if (opts.board) args.push('--board', opts.board);
  if (opts.company) args.push('--company', opts.company);
  let keyFile = opts.keyFile ?? null;
  if (!keyFile && !env.STAPLE_BOARD_KEY && !env.PAPERCLIP_API_KEY) {
    const me = ghAgent(env.STAPLE_GH);
    const candidate = me ? `${env.STAPLE_AGENT_ROOT || AGENT_ROOT}/${me}/claim-response.json` : null;
    if (candidate && exists(candidate)) keyFile = candidate;
  }
  if (keyFile) args.push('--key', keyFile);
  return JSON.parse(run(process.execPath, args));
}

// With nothing asked for, `mismatches` says what the card sync's own last pass found: today's rule, and no board key needed.
export function lastBoardPass(run = spawnSync) {
  const r = run(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), 'board-sync.mjs'), '--check'], { encoding: 'utf8' });
  const text = `${r.stdout ?? ''}`.trim() || `could not read the last pass: ${String(r.stderr || r.error?.message || 'no answer').trim().slice(0, 200)}`;
  return { text: r.status === 0 ? text : `${text}\nTo read the board now: mismatches --key <your board key file>`, code: r.status === 0 ? 0 : 1 };
}

function parseMismatchesArgs(args) {
  const out = { repos: [], board: null, company: null, keyFile: null };
  for (let i = 0; i < args.length; i++) {
    const w = args[i], next = args[i + 1];
    if (w === '--repo' && next) {
      const resolved = Object.keys(REPOS).find(r => r.toLowerCase() === next.toLowerCase()) ?? SHORT[next.toLowerCase()];
      if (!resolved) return { bad: `"${next}" is not a governed repo (${Object.keys(REPOS).join(', ')})` };
      if (!out.repos.includes(resolved)) out.repos.push(resolved);
      i++;
    } else if ((w === '--board' || w === '--paperclip') && next) { out.board = next; i++; }
    else if (w === '--company' && next) { out.company = next; i++; }
    else if (w === '--key' && next) { out.keyFile = next; i++; }
    else return { bad: 'usage: mismatches [--repo <owner/name>] [--board <url>] [--company <id>] [--key <file>]' };
  }
  return out;
}

// ---- GH-24: asking for the check --------------------------------------------------------------------------------
// The agents who check, in the order they're asked (AGENTS.md names Gravity and Veritas; Carbon is the spare).
export const CHECKERS = Object.freeze(['Gravity', 'Veritas', 'Carbon']);
export const checkersFor = repo => rulesFor(repo).checkers ?? CHECKERS;
// Who `ready` may ask: from RULES.next.from, Codex too; from RULES.rook.from, Rook as well, last. Neither has its
// verdict counted from its own GitHub account here, so Marley copies it to the PR. A repo that names its own checkers (CAP) keeps them.
const nextIn = repo => !rulesFor(repo).checkers && clock.now() >= Date.parse(RULES.next.from);
const rookIn = repo => !rulesFor(repo).checkers && clock.now() >= Date.parse(RULES.rook.from);
const askable = repo => [...checkersFor(repo), ...(nextIn(repo) ? [RULES.next.checker] : []), ...(rookIn(repo) ? [RULES.rook.checker] : [])];
const isNext = name => String(name ?? '').toLowerCase() === RULES.next.checker.toLowerCase();
const isRook = name => String(name ?? '').toLowerCase() === RULES.rook.checker.toLowerCase();
const isShare = name => isNext(name) || isRook(name);

/** Why Codex can't take another check now, or null. asked: its asks in the last seven days. reading: its plan's usage file. */
export function nextFull({ asked, reading, now = clock.now() }) {
  const N = RULES.next, week = reading?.windows?.find(w => ['seven_day', 'weekly', 'week'].includes(w.kind));
  const who = now >= Date.parse(RULES.rook.from) ? `${RULES.rook.checker} and ${N.checker}` : N.checker;
  if (asked >= N.maxChecksAWeek) return `${who} ${who.includes(' and ') ? 'have' : 'has'} had ${asked} checks in the last seven days, and ${N.maxChecksAWeek} is ${who.includes(' and ') ? 'their' : 'its'} weekly limit`;
  if (typeof week?.usedPercent !== 'number' || !(now - Date.parse(reading.fetchedAt) < N.readingHours * 3_600_000)) return `there is no reading of ${N.checker}'s plan from the last ${N.readingHours} hours, so it can't be told how much is left`;
  if (Date.parse(week.resetsAt) <= now) return null;   // the week it describes is over
  return week.usedPercent >= N.stopAtPlanUsed ? `${Math.round(week.usedPercent)}% of ${N.checker}'s plan is used this week, and checks stop at ${N.stopAtPlanUsed}%` : null;
}
export const readPlan = (file = join(DEFAULT_USAGE_DIR, 'openai.json')) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };

export const roomFor = repo => rulesFor(repo).room ?? 'staple';
const verdictRoom = repo => rulesFor(repo).verdictRoom ?? 'staple';
const named = who => `${who[0].toUpperCase()}${who.slice(1)}`;
const hasGitHub = name => TRUSTED.has(`${name.toLowerCase()}-wa[bot]`);
const verdictsOn = ({ pr, comments = [], repo = REPO }) => comments.map((c, at) => ({ at, v: TRUSTED.has(c.user?.login) ? parseVerdict(c, pr.head.sha) : null, body: c.body, poster: agentOf(c.user?.login), given: c.created_at })).filter(x => x.v)
  .map(x => ({ ...x.v, at: x.at, body: x.body, poster: x.poster, who: whoOf(x.body), given: x.given })).filter(x => !passedOver(repo, x.who, x.poster, pr, x.given));
const builtBy = pr => traceLine(pr.body, 'Built by').replace(/^[^:]*:/, '').trim();
// GH-506: the agent the "Built by" line names first, as Buzz knows them, or null when it names none: "Stark (Claude); pushed by
// Marley" is Stark. A model's or a company's name isn't an agent's, and Antigravity on its own is Carbon, as in buildersOf.
export function builderOf(pr) {
  const who = /^[\s*_`@]*([A-Z][A-Za-z]*(?: [A-Z][A-Za-z]*)*)/.exec(builtBy(pr))?.[1] ?? '';
  if (/^antigravity$/i.test(who)) return 'Carbon';
  return !who || /^(none|nobody|unknown|missing|tbc|tbd)$/i.test(who) || (!Object.hasOwn(NAMES, who.toLowerCase()) && MODELS.some(([, re]) => re.test(who))) ? null : who;
}
// Who hears a verdict: Marley, who merges it, and whoever built it, so nobody has to pass it on.
const tellVerdict = (pr, repo) => {
  const who = builderOf(pr), to = `Then @mention Marley in Buzz #${verdictRoom(repo)} with the verdict`;
  return !who ? `${to}. Marley alone: the PR names no builder.` : who === 'Marley' ? `${to}.` : `${to}, and @mention ${who}, who built it, in the same message.`;
};

// Who could give a PASS that counts? Each checker's PASS is tried against checkProblems itself, so the asking and the
// merging can't disagree. A checker of the builder's own provider is never asked, even at normal risk: that verdict needs
// a fresh chat somebody else starts, and a mention in Buzz only reaches the chat that is already open. A repo with its own
// checkers is the exception (GH-370), and so is Veritas while Gemini is out (GH-407): there the ask itself says to start a new chat.
export function whoMayCheck(x, checkers = checkersFor(x.repo ?? REPO)) {
  const builder = family(builtBy(x.pr)), failed = standingFail(x), recheck = Boolean(failed);
  const own = Boolean(rulesFor(x.repo ?? REPO).checkers), now = new Date(clock.now()).toISOString(), same = name => family(name) === builder;
  const pass = name => ({ created_at: now, user: { login: hasGitHub(name) ? `${name.toLowerCase()}-wa[bot]` : 'marley-wa[bot]' }, body: `Cross-family check (${name}${recheck ? ', fresh re-check' : same(name) ? ', fresh' : ''}, at \`${x.pr.head.sha}\`): **PASS**\nRan: the tests` });
  const can = checkers.filter(n => builder && (own || !same(n) || relieved(x.repo ?? REPO, n, now)) && !passedOver(x.repo ?? REPO, n, null, x.pr, now) && !checkProblems({ ...x, comments: [...(x.comments ?? []), pass(n)] }).length);
  const before = recheck ? agentsNamed(failed.who)[0] : null;   // whoever failed it knows the blocker: ask them first
  return can.sort((a, b) => (b.toLowerCase() === before) - (a.toLowerCase() === before));
}

// GH-443: tool work goes into use when it merges. Two skills merged switched off, and for nine days nobody had the job of switching them on. So a PR for a skill, hook or
// guard always says who does, and any other tool PR does when its own words say something is left off.
const SWITCHES = /(^|\/)(?:skills|hooks)\/|guard/i, SWITCHED_ON = /^[\s*_-]*switched on by\s*[*_]*:[*_]*\s*(\S.*)$/im;
const LEFT_OFF = /\bby name only\b|\bonly (?:if|when|runs? when|runs? if) (?:it's |they're )?(?:called|asked)|\bnothing live changes\b|\bduring the trial\b/i;
export function switchOnProblems({ pr, files, issue }) {
  const body = String(pr.body ?? ''), line = SWITCHED_ON.exec(body)?.[1], kind = files.find(f => SWITCHES.test(f) && !isTestFile(f) && !/\.md$/i.test(f.replace(/SKILL\.md$/, '')));
  if (line && (/^(?:the )?merg(?:e|ing)\b/i.test(line) || /^nobody needed\W+\w.*\w{3}/i.test(line) || /\b[A-Z]{2,6}-\d+\b/.test(line) || /^[A-Z][\w ]{1,30}?,? (?:after|once|when|as soon as)\b\W*\w{3}/i.test(line))) return [];
  const said = !kind && (issue?.labels ?? []).some(l => (l.name ?? l) === 'type:tool') && (LEFT_OFF.exec(body)?.[0] ?? saysOff(body).find(x => !/\bwait/i.test(x.says))?.says);
  if (!kind && !said) return [];
  return [`${kind ? `this changes a skill, hook or guard (${kind})` : `the description says something is left off ("${said}")`}, so say who switches it on and after what, on a line of its own: "Switched on by: Mack, after <what>". If the merge does it: "Switched on by: the merge". If nothing is left to switch on: "Switched on by: nobody needed, <why>"`];
}

// What to do about a PR its builder calls ready: { refuse: [why] }, { done: why nobody need be asked }, or { ask: [names], ... }.
export function readyPlan({ problems = [], ci, to = null, checkers, full = () => null, ...x }) {
  const { pr, files, issue, comments, repo = REPO } = x, risk = riskOf({ files, issue, comments, repo });
  const refuse = [...problems, ...switchOnProblems(x), ...ciProblems(repo, ci)];
  if (pr.state !== 'open' || pr.draft) refuse.push('not an open, finished PR');
  if (refuse.length) return { refuse };
  if (wordsOnly(files) || risk === 'low') return { done: `no checker needed: ${wordsOnly(files) ? 'only words change' : 'low risk, so automatic tests are enough'}. Marley can merge it.` };
  const open = checkProblems(x), last = standingFail(x), fails = verdictsOn(x).filter(v => v.verdict === 'FAIL').length;
  if (!open.length) return { done: 'already checked at this commit. Marley can merge it.' };
  if (last && !last.stale && verdictsOn(x).at(-1).verdict === 'FAIL') return { refuse: open };
  if (last && fails >= RULES.checksBeforeRuling) return { refuse: [`failed ${fails} times: Marley fixes it, drops it from the release, or rules`] };
  if (!family(builtBy(pr))) return { refuse: ['can\'t tell the builder\'s provider; name the model on the "Built by:" line'] };
  let can = whoMayCheck(x, checkers ?? askable(repo));
  const own = rulesFor(repo).checkers && (checkers ?? checkersFor(repo));
  if (isNext(to) && !rulesFor(repo).checkers && !nextIn(repo)) return { refuse: [`${RULES.next.checker} starts checking on ${RULES.next.from.slice(0, 10)}, not before; ask ${can.join(' or ') || 'Marley'}`] };
  if (isRook(to) && !rulesFor(repo).checkers && !rookIn(repo)) return { refuse: [`${RULES.rook.checker} starts checking on ${RULES.rook.from.slice(0, 16).replace('T', ' ') + ' UTC'}, not before; ask ${can.join(' or ') || 'Marley'}`] };
  // Its share of the plan is looked at only when it would be the one asked. Rook and Codex share that one share.
  const why = can.some(isShare) && (to ? isShare(to) : isShare(can[0])) ? full(to ?? can[0]) : null;
  if (why) {
    can = can.filter(n => !isShare(n));
    if (to || !can.length) return { refuse: [`${why}. ${can.length ? `The next free checker is ${can[0]}: --to ${can[0]}` : 'No other checker may check this one, so ask Marley'}`] };
  }
  if (!can.length && own) return { ask: ['Marley'], nobody: `Nobody may check this: it is ${risk} risk and built by ${family(builtBy(pr))}, and the checkers for ${repo} are ${own.map(n => `${n} (${family(n)}${buildersOf(pr).includes(n.toLowerCase()) ? ', the builder' : ''})`).join(' and ')}. Marley decides who does.`, risk, room: roomFor(repo), recheck: false, confirm: null, needs: open };
  if (!can.length) return { refuse: ['no checker\'s verdict would count here: ask Marley'] };
  if (to && !can.some(n => n.toLowerCase() === to.toLowerCase())) return { refuse: [`${to}'s verdict wouldn't count here (${risk} risk, built by ${builtBy(pr).replace(/@/g, '')}); ask ${can.join(' or ')}`] };
  const ask = to ? can.filter(n => n.toLowerCase() === to.toLowerCase()) : can, recheck = Boolean(last);
  return { ask, risk, room: roomFor(repo), recheck, confirm: recheck && agentsNamed(last.who)[0] === ask[0].toLowerCase() ? testsToConfirm(last, x.compare?.(last.sha)) : null, needs: open };
}
// GH-308: the tests added beside the checker's own patch since its FAIL, or null when that isn't all that changed.
function testsToConfirm(fail, files) {
  const patch = patchOf(fail.body), tests = patch && files ? testsBeside(patch, files) : null;
  return tests?.length ? tests : null;
}

// The start of every ask. Finding it in the room is how a repeat is recognised, so it holds the PR and the whole commit.
export const askStart = (name, pr) => `@${name} ready to check: ${pr.html_url} at \`${pr.head.sha}\``;
export function askText({ name, pr, repo = REPO, risk, recheck, confirm, nobody }) {
  const plain = (s, n) => String(s ?? '').replace(/@/g, '').replace(/\s+/g, ' ').trim().slice(0, n);   // only the checker is mentioned
  return [`${askStart(name, pr)}. Risk ${risk.toUpperCase()}.`, `${plain(pr.title, 160)} (built by ${plain(builtBy(pr), 80)})`,
    ...(nobody ? [nobody] : []),
    ...(confirm ? [`This is a RE-CHECK of your FAIL. Only your patch and added tests (${plain(confirm.join(', '), 300)}) changed, so you can confirm in the same chat: name those tests and say what you ran on a "Ran:" line.`]
      : recheck && (keepsFresh(repo) || family(name) === family(builtBy(pr))) ? ['This is a RE-CHECK of a FAIL: use a new chat and say "fresh" in the verdict, or it won\'t count.']
      : recheck ? ['This is a RE-CHECK of a FAIL: rule on the fix, and name this commit in the verdict.']
      : family(name) === family(builtBy(pr)) && !nobody ? ['You and the builder have the same provider: use a new chat and say "fresh" in the verdict, or it won\'t count.'] : []),
    ...(nobody || rulesFor(repo).ci ? [] : ['This repo has no CI: put your own test run on a "Ran:" line.']),
    ...(isShare(name) && !nobody ? [`You have no GitHub account here, so give your verdict in #${verdictRoom(repo)} and Marley copies it to the PR. Name yourself as "${name}".`] : []),
    ...(rulesFor(repo).verdictRoom && !nobody ? [`Give your verdict in #${verdictRoom(repo)} only${hasGitHub(name) ? ', and on the PR' : '. Your own GitHub account isn\'t counted, so Marley copies it to the PR'}.`] : []),
    `Brief: node scripts/programme.mjs brief ${repo === REPO ? '' : `${repo}#`}${pr.number}`].join('\n');
}

// The checker's whole input, made from the issue and the PR, never from the builder's notes (STA-111).
export function briefText({ pr, files, issue, comments = [], fix, ci, compare, repo = REPO, issueRepo = REPO }) {
  const at = pr.head.sha.slice(0, 8), fail = failToRecheck({ pr, files, issue, comments, compare, repo }), risk = riskOf({ files, issue, comments, repo });
  const where = repo === REPO ? '' : `${repo} `;
  const noCi = rulesFor(repo).ci ? [] : ['', `${repo} has no CI: run its tests yourself and put what ran, with the counts, on a "Ran:" line. A PASS without one doesn't count.`];
  // From the same function that picks the checker, so the brief can't say otherwise (GH-370).
  const may = rulesFor(repo).checkers && builtBy(pr) ? whoMayCheck({ pr, files, issue, comments, compare, repo }) : null;
  const only = may ? [`Who may check: ${may.length ? `${may.map(n => `${n}${family(n) === family(builtBy(pr)) ? ' (in a fresh chat)' : ''}`).join(' or ')}, never the builder` : 'nobody on this repo\'s list. Marley decides who does'}.`] : [];
  const verdict = re => `Your verdict's first line: Cross-family check (<your name>${re}, at \`${at}\`): **PASS** or **FAIL**`;
  const confirm = fail && testsToConfirm(fail, fix);
  if (fail) return [
    `RE-CHECK of ${where}PR ${pr.number} (${pr.html_url ?? ''}): the fixes since \`${fail.sha}\`, now at \`${at}\`.`,
    '', 'The FAIL being answered:', fail.body.trim(),
    '', 'The fix:', ...(fix ?? []).map(f => `--- ${f.filename}\n${f.patch ?? '(no text diff)'}`),
    '', 'Tests on this commit:', ...(ci ?? []).map(r => `  ${r.status}  ${r.name}`),
    '', 'Rule only on whether each blocker is fixed, and on anything new in the fix. Raise nothing on unchanged code.', ...only, ...noCi,
    ...(confirm ? ['', `Only the checker's own patch and added tests (${confirm.join(', ')}) changed. Whoever failed it can confirm in the same chat, leaving out "fresh re-check": name those tests and put what you ran on a "Ran:" line.`]
      : keepsFresh(repo) ? [] : ['', 'In the same chat that failed it, leave out "fresh": the verdict still counts, unless your provider built this PR.']),
    `FAIL only for: ${BLOCKERS.join('; ')}, on a "Blocks:" line.`, verdict(', fresh re-check'), tellVerdict(pr, repo),
  ].join('\n');
  const intro = String(issue?.body ?? '').replace(/\r/g, '').split(/\n\s*\n|\n#/)[0].trim();
  const done = section(issue?.body, `(?:${FINISH_HEADING_ALT})`), risks = section(issue?.body, 'risks?');
  return [
    `CHECK of ${where}PR ${pr.number} (${pr.html_url ?? ''}) at \`${pr.head.sha}\`.`,
    issue ? `Issue ${!issueRepo || issueRepo === REPO ? '' : issueRepo}#${issue.number}: ${issue.title}` : 'No issue.', intro,
    '', `Risk: ${risk}, set by the script. ${risk === 'high' ? 'Only a checker from a provider other than the builder\'s counts.' : 'Another provider, or a fresh chat of the builder\'s provider, not started by the builder.'}`, ...only,
    '', `Model: use the one your own instructions name for ${risk} risk.`,
    '', 'Done when (each point needs a test that proves it; a point with no test is your first finding):', ...done,
    ...(risks.length ? ['', 'Look hardest at:', ...risks] : []),
    '', `Files changed (${files.length}):`, ...files.slice(0, 40).map(f => `  ${f}`), ...(files.length > 40 ? ['  ...'] : []),
    ...(repo === REPO && files.some(inApp) ? ['', "Ask of this change: does it loosen who can do what? A file list can't show that. If it does and the risk above isn't high, it must be: say so first, and its issue gets risk:high."] : []),
    '', 'Run the tests that prove each point and the suites for these files. List what ran, and what you couldn\'t run, on a "Ran:" line.', ...noCi,
    `FAIL only for: ${BLOCKERS.join('; ')}. Each blocker on a "Blocks:" line, saying how it happens, how likely it is and what it costs.`,
    'If a blocker can be fixed in a few lines, attach the exact patch in a ```diff block; applied unchanged, it needs no re-check. If you also ask for a test, you can confirm both in the same chat.',
    'At most 5 findings, ranked; each note one line. Out of scope: style, naming, refactors, anything outside the diff.',
    verdict(''), `A new chat from the builder's own provider adds ", fresh". ${tellVerdict(pr, repo)}`,
  ].join('\n');
}

export function rulesText() {
  const R = RULES;
  const rookFrom = R.rook.from.slice(0, 16).replace('T', ' ') + ' UTC';
  return `STAPLE: HOW WORK IS PLANNED, CHECKED AND RELEASED (printed from the checks themselves)

1. PLAN. Every open issue has one type (${TYPES.map(t => t.slice(5)).join(', ')}) and one risk (${RISKS.map(t => t.slice(5)).join(', ')}).
   Tool work (CI, scripts, bridges, skills) is in no release: it goes into use when it merges, and if a running
   bridge or service needs restarting for it, Mack does that. App work (feature, upgrade, hot fix) is in a release,
   parked, or a decision. Working on live is part of done: an app card can't finish until a line on it says "Seen on live: <where, and what you saw>".
   THE QUICK ROUTE (${quickOn() ? 'ON' : "OFF: Warwick's standing yes starts only when Veritas's pass on a test copy is recorded in this script; until then every change to live goes in a release, with its own yes"}):
   an ordinary app card goes live when it is merged, in no release, with no "Wanted:" line and no one-a-day limit. The full route, a release,
   is for the database, permissions and other guarded files, packages, Paperclip's own updates, hot fixes and anything else at high risk.
   "programme.mjs pr <PR>" says which route a change takes and why, from its files, type and risk.
2. RELEASES hold only app changes. A release is a GitHub milestone named "Release N: name" with a "Purpose:" line,
   agreed with Warwick. It has no item limit. It goes out only when Warwick wants one, never because work is finished
   (Warwick, 24 Dec 2026), and never more than one a day (hot fixes aside).
3. BUILD only from an issue marked ready-to-build with 1 to ${R.maxDoneWhen} "Done when" points. Dispatch work only through
   "programme.mjs dispatch <issue>" (with --gap "<unmet items>" if PRs have already merged); the builder's brief carries the gap line.
   Fixes stay in the open PR. An issue may have as many PRs as it needs; "status" names any with more than ${R.manyPrs}.
   Builders: Keel builds Staple (this repo, staple-app, brain and cockpit); Percy builds MABEL (FusionOSv2/mabel);
   Travers leads CAP (FusionOSv2/cap) and Antigravity (Gemini) builds it.
4. CHECK by risk, which the script sets from the files and the type. A label may raise it; only Warwick may lower it.
   Low (nothing in the app changes): automatic tests.
   Normal (the app changes): a checker from another provider, or a fresh chat of the builder's provider
   that the builder didn't start or post. It gets only "programme.mjs brief <PR>"
   and the code, and lists what it ran on a "Ran:" line.
   High (workflows, database, access, installer, these rules, hot fixes, upgrades): another provider, and "Way back:".
   From ${R.next.from.slice(0, 10)}, ${R.next.checker} (GPT) may check when Gemini's allowance is out (Warwick, 26 Dec 2026).
   Booboo and Beauty are its two seats: they answer on their own cards, by name. Ask with "--to ${R.next.checker}".
   From ${rookFrom}, ${R.rook.checker} (GPT) takes over the checks Elon and Kimbal did (Warwick, 29 Dec 2026).
   Ask with "--to ${R.rook.checker}". Before the cutoff, Rook is refused and told when it starts. A plain "ready" still asks Gravity first.
   Rook never checks CAP, nor a PR that Rook or any other GPT or Codex seat built.
   Rook and Codex share one weekly share of the GPT plan: at most ${R.next.maxChecksAWeek} checks in any seven days
   and none once ${R.next.stopAtPlanUsed}% of the plan's week is used; "ready" then names the next free checker. Codex never checks CAP.
   From ${rookFrom} a new verdict by Elon or Kimbal no longer counts; one given before the cutoff still does.
   PRs checked while the Veritas cover ran are still judged as they were.
   Every verdict names the checking agent, whose provider the script knows. Which model each agent uses is in its
   own instructions, not here. A fresh one says "fresh", before or after the commit: Marley asks the usual checker to start a new chat, never a
   one-off run. The board check tells the builder when the tests end. "programme.mjs ready <PR> --as <you>" then asks a checker
   whose verdict will count (#mabel for MABEL, #cap for CAP, else #staple), once a commit, who @mentions Marley and the builder with the verdict.
   CAP is checked by ${checkersFor('FusionOSv2/cap').join(', or by ')} if ${checkersFor('FusionOSv2/cap')[0]} built it, in a fresh chat when the builder is Gemini too. The builder,
   Veritas, the Grok seats (Kimbal, Elon), Codex and Rook never check it: their verdicts there don't count. When nobody may, as at high risk
   for a Gemini build, "ready" asks Marley who does. Its verdicts go to #cap, not #staple.
5. FAIL only for: ${BLOCKERS.join('; ')}. The verdict says which on a "Blocks:" line. Everything else is a note.
   Leaks and lost data count however unlikely. A blocker fixable in a few lines comes with the exact patch in a
   diff block; if the builder applies it unchanged, no re-check, and the same checker may confirm it at the new
   commit without a fresh session, while the change since its FAIL is exactly that patch, or that patch plus lines added
   to test files (*.test.js/ts and kin, tools/test-*.js, app/src/test*/...Test.kt). Then its verdict names those test files and
   has a "Ran:" line. That limit is for CAP and for a checker of the builder's own provider: there, a test line removed or
   changed, or any other file, needs a fresh one. Everywhere else a re-check counts when it names the newest commit, "fresh" or
   not (Warwick, 27 Dec 2026). Merging the base branch in isn't
   the builder's change; a conflict settled by hand is. A FAIL stands until a PASS that answers it: one that was refused
   changes nothing. Otherwise one re-check given
   only the blocker, the fix and the test results ("programme.mjs brief <PR>"), then Marley rules.
   Every label ("Way back:", "Built by:", "Ran:", "Blocks:" and the rest) counts in bold or plain.
   On ${R.sameProviderReview}, compare what same-provider and other-provider checks let through, and decide whether to keep them.
6. MERGE with "programme.mjs merge <PR>", never by hand. Merging never changes the app on live.
   It refuses if GitHub would close an issue the PR doesn't say it closes, in a sentence of its own: quoting "fixes" beside a number is enough,
   in the description or in a commit's message.
   The same rules govern ${Object.keys(REPOS).filter(r => r !== REPO).join(' and ')}: "brief|pr|ready|merge <owner/name>#<PR>".
   Issues live here, except MABEL's, CAP's and Commercial's: in a MABEL PR, "#n" is MABEL's own issue (theirs likewise) and "${REPO}#n" is one here.
   Every change there starts at normal risk; a repo with no CI needs the checker's own test run on the PASS's
   "Ran:" line. A stacked PR merges only after its base PR, once retargeted.
7. RELEASE the app only when Warwick wants one, recorded as "Wanted:" on the milestone. Say once that work is ready, then don't ask again.
   Test the exact commit once on the test copy
   and record it on the milestone, with a review of the whole release by a provider that built none of it.
   "programme.mjs release <N> <commit>"
   prints the request. It needs a direct yes from Warwick, GPT or Crumpet for that release and commit.
   "programme.mjs may-release <commit>" reads the original answer in the Staple App or the decisions list.
   Both it and the live installer refuse when the real free space on the WSL disk's drive is less than a release needs
   (the live install, a copy of the live instance and a backup, measured, else ${DISK.releaseGb} GB) plus a ${DISK.marginGb} GB margin,
   and list what Mack's keep-list would remove, and what a clean-up must never remove because live reads it to start. Space reusable inside WSL is shown, never counted. They only read:
   deleting is Warwick's yes.
   By the quick route there is no release: the quick install asks "programme.mjs may-go-live <commit> --live <the commit on live>", which
   needs a PASS and green tests for every app PR in between, and refuses while a full-route change is merged and not yet live. It backs up
   the data first, keeps the version before, and checks health after. Putting an older version back still needs Warwick's yes.
8. HOT FIX only when live is broken, losing data or leaking: "Hot fix N: name", one issue, from live's commit. Same yes, no waiting.
The live installer refuses any commit that breaks these.`;
}

// ---- GitHub ---------------------------------------------------------------------------------------

const exec = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
// GH-262: for another repo, a gh-as identity is told which repo its token is for ("<Agent> --repo <owner/name>").
function forRepo(cmd, repo) {
  if (repo === REPO) return cmd;
  const at = cmd.findIndex(w => /gh-as\.mjs$/i.test(w));
  return at < 0 || at + 1 >= cmd.length ? cmd : [...cmd.slice(0, at + 2), '--repo', repo, ...cmd.slice(at + 2)];
}
export function github(env = process.env, run = exec, repo = REPO) {
  rulesFor(repo);
  const own = forRepo((env.STAPLE_GH ?? '').split(' ').filter(Boolean), repo);
  // GH-249: STAPLE_GH_READ is a read-only stand-in for `gh` (scripts/gh-read.mjs on live). It is never used to write,
  // and it serves this repo only.
  const readOnly = repo === REPO ? (env.STAPLE_GH_READ ?? '').split(' ').filter(Boolean) : [];
  const read = readOnly.length ? readOnly : own.length ? own : ['gh'];
  return {
    repo,
    get: path => JSON.parse(run(read[0], [...read.slice(1), 'api', `repos/${repo}/${path}`])),
    list(path) {
      const out = [];
      for (let page = 1; ; page++) {
        const part = this.get(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
        const items = Array.isArray(part) ? part : part.check_runs;
        out.push(...items);
        if (items.length < 100) return out;
      }
    },
    // The issues GitHub will close when this PR merges (GH-443). The REST API doesn't give them.
    closing(n) {
      const [owner, name] = repo.split('/'), query = `query{repository(owner:"${owner}",name:"${name}"){pullRequest(number:${Number(n)}){closingIssuesReferences(first:100){totalCount nodes{number repository{nameWithOwner}}}}}}`;
      const c = JSON.parse(run(read[0], [...read.slice(1), 'api', 'graphql', '-f', `query=${query}`])).data?.repository?.pullRequest?.closingIssuesReferences;
      if (!Number.isInteger(c?.totalCount) || !Array.isArray(c.nodes)) throw new Error("GitHub didn't say which issues this PR closes");
      return { total: c.totalCount, refs: c.nodes.filter(Boolean).map(i => `${i.repository.nameWithOwner}#${i.number}`) };
    },
    write(args) {
      if (!own.length) throw new Error('set STAPLE_GH to your own GitHub identity first; this never acts as Warwick');
      return run(own[0], [...own.slice(1), ...args]);
    },
  };
}

// GH-24: who is running `ready`, and from the name alone, their settings. Whatever the environment sets wins; it can't
// contradict the name. The folders are where the HP keeps them, as in carbon-buzz/config.json and gh-as.mjs.
export const GH_AS = 'C:/ClaudeStuff/ClaudeHP/scripts/85-gh-as.mjs', BUZZ_DIR = 'C:/ClaudeStuff/ClaudeHP/buzz-bell', AGENT_ROOT = 'C:/Paperclip/Agents';
const ghAgent = gh => { const w = String(gh ?? '').split(' ').filter(Boolean), at = w.findIndex(x => /gh-as\.mjs$/i.test(x)); return at < 0 ? null : w[at + 1] ?? null; };
export function callerEnv(argv, env = process.env, exists = existsSync) {
  if (argv[0] !== 'ready') return env;
  const at = argv.indexOf('--as'), as = at < 0 ? null : argv[at + 1] ?? '', known = ghAgent(env.STAPLE_GH), me = as ?? known;
  if (as !== null && !/^[A-Za-z][A-Za-z0-9-]*$/.test(as)) throw new Error('--as needs your own agent name, e.g. --as Keel');
  if (as && known && as.toLowerCase() !== known.toLowerCase()) throw new Error(`STAPLE_GH is ${known}'s, so this can't run as ${as}; use your own name`);
  if (!me) return env;
  const out = { ...env, STAPLE_GH: env.STAPLE_GH || `node ${GH_AS} ${me} gh`, STAPLE_BUZZ_DIR: env.STAPLE_BUZZ_DIR || BUZZ_DIR,
    STAPLE_BUZZ_IDENTITY: env.STAPLE_BUZZ_IDENTITY || `${env.STAPLE_AGENT_ROOT || AGENT_ROOT}/${me}/buzz-identity.txt` };
  if (!argv.includes('--dry') && !exists(out.STAPLE_BUZZ_IDENTITY)) throw new Error(`no Buzz identity for ${me} at ${out.STAPLE_BUZZ_IDENTITY}`);
  return out;
}

// GH-24: Buzz, as the caller and nobody else. The identity file must sit in the folder of the agent STAPLE_GH names, so one
// agent can't post as another by mistake. buzz-bell's say.mjs does the posting; no key passes through here.
export function buzz(env = process.env, run = exec) {
  const file = env.STAPLE_BUZZ_IDENTITY, dir = env.STAPLE_BUZZ_DIR, me = ghAgent(env.STAPLE_GH);
  if (!file || !dir) throw new Error('set STAPLE_BUZZ_IDENTITY to your own Buzz identity file, and STAPLE_BUZZ_DIR to the buzz-bell folder');
  if (!me) throw new Error('set STAPLE_GH to your own GitHub identity, or say --as <you>, so it is clear who is asking');
  if (file.split(/[\\/]/).at(-2)?.toLowerCase() !== me.toLowerCase()) throw new Error(`that Buzz identity is not in ${me}'s own folder; use your own, never another agent's`);
  const node = args => { try { return JSON.parse(run(process.execPath, args)); } catch (e) { throw new Error(`Buzz: ${String(e.stderr || e.message).replace(/nsec1\w+/g, '[key]').trim().slice(0, 200)}`); } };
  return {
    find: (room, since, text) => node([join(dirname(fileURLToPath(import.meta.url)), 'buzz-find.mjs'), file, dir, room, String(since), text]),
    say: (channel, text) => node([join(dir, 'say.mjs'), file, '--channel', channel, '--text', text]),
  };
}

const issuesIn = (gh, m) => gh.list(`issues?milestone=${m.number}&state=all`).filter(i => !i.pull_request);

// GitHub lists at most 3,000 files. Past that, assume it touches everything.
function filesOf(gh, pr) {
  if (pr.changed_files > 2900) return ['app/(too many to list)', '.github/workflows/(too many to list)'];
  const files = gh.list(`pulls/${pr.number}/files`).flatMap(f => [f.filename, f.previous_filename].filter(Boolean));
  if (files.length < pr.changed_files) throw new Error(`PR ${pr.number}: GitHub listed ${files.length} of ${pr.changed_files} files`);
  return files;
}

// gh reads the PR's own repo; staple reads this repo; ghFor opens any other. The issue is read from the repo the PR's reference means.
const readerOf = (repo, gh, staple, ghFor) => (repo === REPO ? staple : repo === (gh.repo ?? REPO) ? gh : ghFor(repo));
function loadPr(gh, n, staple = gh, ghFor) {
  const repo = gh.repo ?? REPO, pr = gh.get(`pulls/${n}`), files = filesOf(gh, pr), ref = issueRef(pr, repo);
  let issue = ref ? readerOf(ref.repo, gh, staple, ghFor).get(`issues/${ref.number}`) : null;
  if (issue?.pull_request) issue = null;
  return { pr, files, issue, issueRepo: ref?.repo ?? null, comments: gh.list(`issues/${n}/comments`), repo };
}
// What the builder changed from one commit of a PR to a later one (GH-310). Merging the base branch in isn't the builder's
// change, so what the base brought is left out; a conflict settled by hand still counts. raw: everything, base included.
// [] when it can't be told apart (the history was rewritten, a list is cut short, something the base brought was dropped):
// an empty list never matches a checker's patch, so that needs a fresh re-check.
export function compareTo(gh, pr) {
  const cmp = (a, b) => gh.get(`compare/${a}...${b}`), start = c => c.merge_base_commit?.sha;
  let tip;   // the base branch: as it is now or, for a merged PR, as it was just before the merge
  const base = () => (tip ??= pr.merged_at ? gh.get(`commits/${pr.merge_commit_sha}`).parents[0].sha : pr.base?.ref);
  return (sha, to = pr.head.sha, raw = false) => {
    const all = cmp(sha, to), files = all.files ?? [];
    if (raw || !files.length || !base()) return files;
    if (['diverged', 'behind'].includes(all.status)) return [];
    const before = cmp(base(), sha), from = start(before), upTo = start(cmp(base(), to));
    return from === upTo ? files : withoutBase({ files, before: before.files ?? [], brought: cmp(from, upTo).files ?? [] });
  };
}
// files: all that changed. before: the PR's own files at the start. brought: what the base branch changed in the meantime.
// A file the PR hadn't touched is the base's if it now matches the base exactly; one it had, if the base's lines and no others changed.
export function withoutBase({ files, before, brought }) {
  if ([files, before, brought].some(l => l.length >= 300)) return [];
  const by = l => new Map(l.map(f => [f.filename, f])), now = by(files), mine = by(before), kept = f => f.patch !== undefined && changesOf([f]).get(f.filename).length === f.additions + f.deletions;
  const theirs = b => { const f = now.get(b.filename); return f?.status === b.status && (mine.has(b.filename) ? kept(f) && kept(b) && sameChanges([f], [b]) : Boolean(f.sha) && f.sha === b.sha); };
  if (brought.some(b => !now.has(b.filename))) return [];
  const drop = new Set(brought.filter(theirs).map(b => b.filename));
  return files.filter(f => !drop.has(f.filename));
}


const recentPrs = gh => gh.list('pulls?state=all&sort=created&direction=desc').filter(p => p.created_at >= RULES.start && (p.state === 'open' || p.merged_at));

function judgePr(gh, n, staple = gh, ghFor) {
  const x = loadPr(gh, n, staple, ghFor);
  const siblings = x.issue?.milestone ? issuesIn(readerOf(x.issueRepo, gh, staple, ghFor), x.issue.milestone) : null;
  return { ...x, problems: prProblems({ ...x, siblings }) };
}

const checked = (gh, x) => checkProblems({ ...x, compare: compareTo(gh, x.pr) });

// The test results on a commit. Some logins may not read them (Veritas's, on MABEL): that is "not known", never a pass, so a
// repo with CI is still refused and one without carries on. Any other failure still stops the command.
export function ciOn(gh, sha) {
  try { return summariseCi(gh.list(`commits/${sha}/check-runs`)); } catch (e) {
    if (!/not accessible by (integration|personal access token)/i.test(`${e.stderr ?? ''} ${e.stdout ?? ''} ${e.message}`)) throw e;
    return { status: "not known: this login can't read the test results", runs: [{ status: 'NOT KNOWN', name: "This login can't read the test results. Don't count them as passed." }] };
  }
}

// GitHub's merge message puts the branch name just before the title, so "gh-443-small-fixes" then "GH-443: ..." read as
// "fixes GH-443" and closed the issue. A branch name ending in one of GitHub's closing words is left out of the message.
export const mergeSubject = (n, branch) => (/(^|[^a-z])(clos(e|es|ed)|fix(es|ed)?|resolv(e|es|ed))$/i.test(branch ?? '') ? ['--subject', `Merge pull request #${n}`] : []);

// GH-443: GitHub closes an issue when a description so much as quotes "fixes GH-443", even where the PR says "Part of" it.
// A PR means to close an issue only when a sentence of its own says so: "Closes #8" at the start of a line, or after a full
// stop, colon, semicolon, bar or dot. Quoted words and code don't count, nor does an issue it also says it is part of.
const REF = String.raw`(?:(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+)(?:#|\/issues\/)|#|GH-)(\d+)(?!\d)`, CLOSING = '(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)';
export function meansToClose(body, repo = REPO) {
  const own = String(body ?? '').replace(/<!--[\s\S]*?-->|^[ \t]*(```|~~~)[\s\S]*?^[ \t]*\1.*$|`[^`\n]*`|"[^"\n]*"|\u201c[^\u201d\n]*\u201d/gm, ' x ').replace(/^\s*>.*$/gm, '').replace(/\*\*|__/g, '');
  const refs = text => [...text.matchAll(new RegExp(REF, 'gi'))].map(m => `${m[1] ?? repo}#${m[2]}`.toLowerCase());
  const said = start => [...own.matchAll(new RegExp(`${start}:?\\s+${REF}(?:(?:\\s*,\\s*(?:and\\s+)?|\\s+and\\s+)(?:${CLOSING}:?\\s+)?${REF})*`, 'gim'))].flatMap(m => refs(m[0]));
  const part = said('\\bpart of');
  return said(`(?:^[ \\t]*(?:[-*+]\\s+)?|[.:;|\u00b7]\\s+)${CLOSING}`).filter(x => !part.includes(x));
}
// closing: GitHub's own list for the PR, as { total, refs: ["owner/name#n"] }.
export function closingProblems({ pr, closing, repo = REPO }) {
  if (closing.refs.length !== closing.total) return [`GitHub says merging this closes ${closing.total} issue(s) but names ${closing.refs.length} of them, so they can't be checked`];
  const meant = meansToClose(pr.body, repo), show = x => (x.toLowerCase().startsWith(`${repo.toLowerCase()}#`) ? x.slice(repo.length) : x);
  return closing.refs.filter(x => !meant.includes(x.toLowerCase())).map(x => `merging this would close ${show(x)}, and the PR doesn't say it means to. Reword the closing word beside ${show(x)} in the description, or unlink it under "Development" on the PR. If it should close, say "Closes ${show(x)}" in a sentence of its own, and not "Part of"`);
}

// GitHub also closes an issue when a commit that reaches the main branch has a closing word beside it, and leaves it off that
// list. Quotes don't save it there, so every closing word counts. The PR's title goes into the merge commit, so it's read too.
export function commitClosingProblems({ pr, commits, repo = REPO }) {
  if (Number.isInteger(pr.commits) && commits.length !== pr.commits) return [`only ${commits.length} of the PR's ${pr.commits} commit messages could be read, so what they close can't be checked`];
  const meant = meansToClose(pr.body, repo), out = new Map(), closes = new RegExp(`(?<![a-z])${CLOSING}:?\\s+${REF}`, 'gi');
  for (const [where, text] of [...commits.map(c => [`commit ${c.sha.slice(0, 10)}`, c.commit.message]), ["the PR's title", pr.title]]) for (const m of (text ?? '').matchAll(closes)) {
    const own = !m[1] || m[1].toLowerCase() === repo.toLowerCase(), key = `${own ? repo : m[1]}#${m[2]}`.toLowerCase(), show = own ? `#${m[2]}` : `${m[1]}#${m[2]}`;
    if (!meant.includes(key) && !out.has(key)) out.set(key, `${where} says "${m[0].replace(/\s+/g, ' ')}", so merging this would close ${show}, and the PR doesn't say it means to. If it should close, say "Closes ${show}" in a sentence of its own in the description. If not, ${where.startsWith('commit') ? 'ask Marley: a pushed commit can\'t be reworded, so the work needs a new branch without that message' : 'reword the title'}`);
  }
  return [...out.values()];
}

// Is the repo's CI green for this commit? A repo with no CI relies on the checker's "Ran:" line instead (checkProblems).
export function ciProblems(repo, ci) {
  const mode = rulesFor(repo).ci;
  if (mode === 'gate') return ci.status === 'PASS' && /gate$/.test(ci.name ?? '') ? [] : [`the gate is ${ci.status}`];
  if (mode === 'all') return ci.status === 'PASS' && ci.runs.length ? [] : [`CI is ${ci.status}`];
  return [];
}

// Who built the release: only PRs that change the app count, since a release holds only app changes (Warwick, 18 Dec 2026).
export const releaseBuilders = merged => [...new Set(merged.filter(m => (m.full?.files ?? m.files ?? []).some(f => inApp(f.filename ?? f)))
  .map(m => family(traceLine(m.full?.pr?.body ?? '', 'Built by').replace(/^[^:]*:/, ''))).filter(Boolean))];

// The PRs merged between the commit on live and another, oldest first, with the route each takes.
function between(gh, from, sha, run) {
  run('git', ['merge-base', '--is-ancestor', from, sha]);
  const commits = run('git', ['log', '--first-parent', '--reverse', '--format=%H %s', `${from}..${sha}`]).trim().split('\n').filter(Boolean)
    .map(l => ({ at: l.slice(0, 40), s: l.slice(41) })).map(c => ({ ...c, n: Number((/\(#(\d+)\)\s*$/.exec(c.s) ?? /^Merge pull request #(\d+)/.exec(c.s))?.[1] ?? 0) }));
  const loose = commits.filter(x => !x.n).map(x => `commit "${x.s}" came from no PR`);
  const merged = commits.filter(x => x.n).map(x => { const p = loadPr(gh, x.n); return { ...p, ...routeOf(p), at: x.at, number: x.n, title: p.pr.title, issue: p.issue?.number ?? null, full: p }; });
  return { loose, merged };
}
function judgeQuick(gh, live, sha, { testCopy = false, run = exec } = {}) {
  try { run('git', ['merge-base', '--is-ancestor', live, sha]); } catch { return { merged: [], problems: [`the commit on live (${live}) isn't known here as an earlier one than this, so what is new can't be worked out. It takes the full route`] }; }
  const { loose, merged } = between(gh, live, sha, run);
  for (const m of merged) m.problems = [...(m.full.pr.merge_commit_sha === m.at ? [] : ['this commit is not the one GitHub merged']), ...(m.files.some(inApp) ? [...checked(gh, m.full), ...ciProblems(REPO, ciOn(gh, m.full.pr.head.sha))] : [])];
  const files = run('git', ['diff', '--name-only', '--no-renames', '-z', live, sha]).split('\0').filter(Boolean);
  const problems = quickProblems({ files, merged, loose, testCopy });
  if (!gh.list(`commits/${sha}/check-runs`).some(c => /package/.test(c.name) && c.conclusion === 'success')) problems.push('no package has been built from this commit');
  return { merged: merged.filter(m => m.files.some(inApp)), problems };
}

function judgeRelease(gh, milestone, sha, checkingApproval) {
  const r = releaseOf(milestone), all = gh.list('milestones?state=all');
  const earlier = all.filter(m => m.number !== milestone.number).map(releaseOf).filter(Boolean);
  const base = earlier.filter(e => liveAt(e.live) && e.commit).sort((a, b) => Date.parse(liveAt(b.live)) - Date.parse(liveAt(a.live)))[0];
  if (!base) throw new Error('no earlier release has "Live:" and "Commit:" lines, so what is new can\'t be worked out');
  const issues = issuesIn(gh, milestone), listed = new Set(issues.map(i => i.number));
  const { loose, merged } = between(gh, base.commit, sha, exec);
  const prs = [
    ...recentPrs(gh).filter(p => p.state === 'open' && listed.has(issueOfPr(p))).map(p => ({ number: p.number, state: 'open' })),
    ...merged.filter(m => m.full.pr.created_at >= RULES.start).map(m => ({ number: m.number, state: 'merged', problems: checked(gh, m.full) })),
  ];
  const gate = gh.list(`commits/${sha}/check-runs`);
  const builders = releaseBuilders(merged);
  const problems = [...loose, ...readyProblems({ milestone, issues, prs, merged, earlier, sha, builders, checkingApproval, today: new Date().toISOString() })];
  if (!gate.some(c => /package/.test(c.name) && c.conclusion === 'success')) problems.push('no package has been built from this commit');
  return { r, base, issues, merged, problems };
}

function parseDispatchArgs(args) {
  let target = null, gap = null;
  for (let i = 0; i < args.length; i++) {
    const x = args[i];
    if (x === '--gap') gap = args[++i] ?? '';
    else if (x.startsWith('--gap=')) gap = x.slice(6);
    else if (!target) target = x;
  }
  return { target, gap };
}

// `--as` is read by callerEnv, before GitHub is asked anything; here it only has to be well formed.
function readyArgs(rest) {
  const out = {};
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i], name = rest[i + 1];
    if (w === '--dry') out.dry = true;
    else if ((w === '--to' || w === '--as') && !out[w.slice(2)] && /^[a-z][a-z0-9-]*$/i.test(name ?? '')) { out[w.slice(2)] = name; i++; }
    else return { bad: true };
  }
  return out;
}

// GitHub says 404 for a repo that doesn't exist yet or that this login can't open. Any other failure isn't this.
const cantOpen = e => /HTTP 404|Not Found/i.test(`${e?.stderr ?? ''} ${e?.stdout ?? ''} ${e?.message ?? ''}`);

export function main(argv = [], gh = github(callerEnv(argv)), ghFor = repo => github(callerEnv(argv), exec, repo), disk = () => diskCheck(), overnight = () => checkOvernight(), chat = () => buzz(callerEnv(argv)), board = null, plan = readPlan, lastPass = lastBoardPass, approval = readReleaseApproval) {
  const [command, a, b] = argv;
  const say = (problems, good) => { console.log(problems.length ? `REFUSED\n${problems.map(p => `  - ${p}`).join('\n')}` : good); return problems.length ? 1 : 0; };
  if (command === 'rules') { console.log(rulesText()); return 0; }
  if (command === 'mismatches') {
    if (argv.length === 1 && !board) { const { text, code } = lastPass(); console.log(text); return code; }
    const parsed = parseMismatchesArgs(argv.slice(1));
    if (parsed.bad) return say([parsed.bad]);
    const repos = parsed.repos.length ? parsed.repos : [...ISSUE_REPOS];
    const clients = {};
    const client = r => (r === REPO ? gh : (clients[r] ??= ghFor(r)));
    const issuesByRepo = Object.fromEntries(repos.map(r => [r, client(r).list('issues?state=all').filter(i => !i.pull_request)]));
    const cards = (board ?? readBoard)({ board: parsed.board, company: parsed.company, keyFile: parsed.keyFile });
    const mismatches = findMismatches({ repos, issuesByRepo, cards });
    console.log(formatMismatches({ repos, cardsCount: cards.length, mismatches }));
    return mismatches.some(m => m.kind !== 'no-issue') ? 1 : 0;
  }
  if (command === 'overnight') {
    const report = overnight();
    console.log(formatOvernight(report));
    if (!report.available) return 2;
    return say(report.problems, report.findings?.length ? 'All overnight checks ran (findings to review).' : 'All overnight checks ran and passed.');
  }
  if (command === 'dispatch') {
    const { target: rawTarget, gap } = parseDispatchArgs(argv.slice(1));
    const target = rawTarget ? parseTarget(rawTarget) : null;
    if (!target) return say([rawTarget ? `"${rawTarget}" is not an issue here or in ${Object.keys(REPOS).filter(r => r !== REPO).join(' or ')} ("<n>" or "<owner/name>#<n>")` : 'usage: dispatch <n|brain#n|staple-app#n|mabel#n|cap#n> [--gap "<unmet Done-when items>"]']);
    const clients = {};
    const client = r => (r === REPO ? gh : (clients[r] ??= ghFor(r)));
    const issue = client(target.repo).get(`issues/${target.number}`);
    if (!issue || issue.pull_request) return say([`${target.repo === REPO ? '' : `${target.repo} `}#${target.number} is not an issue`]);
    const repos = [target.repo, ...Object.keys(REPOS).filter(r => r !== target.repo)];
    // The issue's own repo must be readable. Another that can't be opened is named, and doesn't stop this one's work.
    const unread = [], prsByRepo = repos.map(r => {
      try { return { repo: r, prs: client(r).list('pulls?state=closed&sort=updated&direction=desc') }; } catch (e) {
        if (r === target.repo || r === REPO || !cantOpen(e)) throw e;
        unread.push(r); return { repo: r, prs: [] };
      }
    });
    const merged = mergedForIssue({ repo: target.repo, number: target.number, prsByRepo });
    console.log(dispatchText({ repo: target.repo, issue, merged, gap }));
    if (unread.length) console.log(`Not read: ${unread.join(', ')}. It isn't there yet, or this login can't open it, so anything merged there for this issue isn't counted.`);
    return say(dispatchProblems({ issue, merged, gap }), 'READY to dispatch.');
  }
  if (command === 'setup') {
    const have = new Map(gh.list('labels').map(l => [l.name, l]));
    for (const [name, [color, description]] of Object.entries(LABELS)) {
      const l = have.get(name);
      if (l && l.color.toUpperCase() === color && l.description === description) continue;
      gh.write(['api', '-X', l ? 'PATCH' : 'POST', `repos/${REPO}/labels${l ? `/${encodeURIComponent(name)}` : ''}`, '-f', `${l ? 'new_name' : 'name'}=${name}`, '-f', `color=${color}`, '-f', `description=${description}`]);
      console.log(`${l ? 'repaired' : 'created'} ${name}`);
    }
    return 0;
  }
  if (command === 'status') {
    const problems = [];
    const night = overnight();
    const alert = formatOvernightAlerts(night);
    if (alert) { console.log(`${alert}\n`); problems.push(...night.problems); }
    const open = gh.list('milestones?state=open');
    for (const m of open) {
      const issues = issuesIn(gh, m);
      problems.push(...releaseProblems(m, issues));
      console.log(`${m.title}\n  ${releaseOf(m)?.purpose ?? ''}`);
      for (const i of issues) {
        const l = names(i), state = i.state === 'closed' ? 'done' : l.includes('proof-on-live') ? 'built' : l.includes('ready-to-build') ? 'ready' : 'to scope';
        console.log(`  ${state.padEnd(8)} #${i.number} ${i.title} [${[...typed(i, TYPES), ...typed(i, RISKS)].join(', ')}]`);
      }
    }
    const openIssues = gh.list('issues?state=open').filter(i => !i.pull_request), prsOf = new Map();
    for (const p of recentPrs(gh)) { const n = issueOf(p); if (n) prsOf.set(n, (prsOf.get(n) ?? 0) + 1); }
    for (const i of openIssues) if (prsOf.get(i.number) > RULES.manyPrs) console.log(`Note: #${i.number} has ${prsOf.get(i.number)} PRs. Is each one worth its own? ${i.title}`);
    // With the quick route on, a feature's route shows only once it is built. Upgrades and hot fixes always need a release.
    for (const i of openIssues.filter(i => !i.milestone)) {
      if (!names(i).some(l => ['parked', 'decision', 'wayfinder:map', 'type:tool', ...(quickOn() ? ['type:feature'] : [])].includes(l))) problems.push(`#${i.number} is app work in no release, and not parked or a decision: ${i.title}`);
    }
    if (new Date().toISOString() >= RULES.sameProviderReview) problems.push(`due since ${RULES.sameProviderReview}: compare same-provider and other-provider checks (STA-111), then change or keep the rule by PR`);
    try {
      const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
      const merged = gh.list('pulls?state=closed&sort=updated&direction=desc').filter(p => p.merged_at);
      const left = formatLeftovers(leftoverMergedWorktrees({ repoRoot, mergedPrs: merged }));
      if (left) console.log(left);
    } catch (e) {
      console.log(`Worktrees whose PRs have merged could not be listed: ${String(e.stderr || e.message || e).trim().split('\n')[0].slice(0, 160)}`);
    }
    return say(problems, 'Everything is in place.');
  }
  const onPr = ['brief', 'pr', 'ready', 'merge'].includes(command), target = onPr ? parseTarget(a) : null;
  if (onPr && a && !target) return say([`"${a}" is not a PR here or in ${Object.keys(REPOS).filter(r => r !== REPO).join(' or ')} ("<n>" or "<owner/name>#<n>")`]);
  const g = target && target.repo !== REPO ? ghFor(target.repo) : gh, n = target ? String(target.number) : null;
  const name = target && target.repo !== REPO ? `${target.repo} PR ${n}` : `PR ${n}`;
  // Before anything else is read, its issue above all.
  const refused = target && REPOS[target.repo].namesOthers ? refusedRef(g.get(`pulls/${n}`), target.repo) : null;
  if (refused) return say([refused]);
  if (command === 'brief' && target) {
    const loaded = loadPr(g, n, gh, ghFor), x = { ...loaded, compare: compareTo(g, loaded.pr) }, fail = failToRecheck(x);
    const own = fail ? x.compare(fail.sha) : [];
    const extra = fail ? { fix: own.length ? own : x.compare(fail.sha, undefined, true), ci: ciOn(g, x.pr.head.sha).runs } : {};
    console.log(briefText({ ...x, ...extra }));
    return 0;
  }
  if (command === 'ready' && target) {
    const { to = null, dry = false, bad } = readyArgs(argv.slice(2));
    if (bad) return say(['usage: ready <PR> --as <you> [--to <checker>] [--dry]']);
    const x = judgePr(g, n, gh, ghFor), ci = ciOn(g, x.pr.head.sha);
    let b = null;
    const full = who => {
      const N = RULES.next, starts = [`@${N.checker} ready to check:`, ...(rookIn(x.repo) ? [`@${RULES.rook.checker} ready to check:`] : [])], since = Math.floor(clock.now() / 1000) - 7 * 86400;
      b ??= chat();
      const rooms = [...new Set(Object.keys(REPOS).filter(r => !rulesFor(r).checkers).map(roomFor))];
      const asks = [...new Set(starts.flatMap(start => rooms.flatMap(room => b.find(room, since, start).messages).filter(m => m.startsWith(start))))];
      const askedName = isRook(who) ? RULES.rook.checker : RULES.next.checker;
      return asks.some(m => m.startsWith(askStart(askedName, x.pr))) ? null : nextFull({ asked: asks.length, reading: plan() });   // asked already: nothing more is used
    };
    const p = readyPlan({ ...x, ci, to, full, compare: compareTo(g, x.pr) });
    if (p.refuse) return say(p.refuse);
    if (p.done) { console.log(`${name}: ${p.done}`); return 0; }
    const text = askText({ name: p.ask[0], ...x, ...p });
    if (dry) { console.log(`Would post in #${p.room}:\n${text}`); return 0; }
    b ??= chat();
    const { channel, messages } = b.find(p.room, Math.floor(Date.parse(x.pr.created_at) / 1000), x.pr.head.sha);
    const asked = p.ask.find(who => messages.some(m => m.startsWith(askStart(who, x.pr))));
    if (asked) { console.log(`${name}: ${asked} was already asked at this commit, in #${p.room}. Nothing posted. Still waiting for: ${p.needs.join('; ')}`); return 0; }
    const sent = b.say(channel, text);
    if (!sent.ok) throw new Error(`Buzz did not confirm the message (${String(sent.msg).slice(0, 120)}). Run it again: it posts only if that one didn't arrive`);
    console.log(`Asked ${p.ask[0]} in #${p.room}:\n${text}`);
    return 0;
  }
  if ((command === 'pr' || command === 'merge') && target) {
    const x = judgePr(g, n, gh, ghFor);
    const way = x.repo === REPO ? routeOf(x) : null, held = way && heldBack(way, x.issue?.milestone);
    if (command === 'pr' && way) console.log(routeText(way));
    if (held) console.log(held);
    if (command === 'pr') return say(x.problems, `${name} follows the programme.`);
    const ci = ciOn(g, x.pr.head.sha);
    const problems = [...x.problems, ...checked(g, x), ...ciProblems(x.repo, ci)];
    if (x.pr.state !== 'open' || x.pr.draft) problems.push('not an open, finished PR');
    const defaultBranch = x.pr.base?.repo?.default_branch ?? 'main';
    const basePrs = x.pr.base?.ref && x.pr.base.ref !== defaultBranch ? g.list(`pulls?state=all&head=${x.repo.split('/')[0]}:${x.pr.base.ref}`) : [];
    problems.push(...stackProblems({ pr: x.pr, basePrs, defaultBranch }));
    if (g.closing) problems.push(...closingProblems({ pr: x.pr, closing: g.closing(n), repo: x.repo }));   // github() always has it
    problems.push(...commitClosingProblems({ pr: x.pr, commits: g.list(`pulls/${n}/commits`), repo: x.repo }));
    if (problems.length) return say(problems);
    g.write(['pr', 'merge', n, '-R', x.repo, '--merge', '--match-head-commit', x.pr.head.sha, ...mergeSubject(n, x.pr.head.ref)]);
    console.log(`${name} merged. The app on live is unchanged${x.repo === REPO && x.files.some(inApp) ? routeOf(x).route === 'quick' && quickOn() ? ' until this goes in by the quick route' : ' until this is released' : ''}.`);
    if (x.repo === REPO) {
      try {
        tidyMergedWorktree({
          repoRoot: join(dirname(fileURLToPath(import.meta.url)), '..'),
          branch: x.pr.head.ref,
          headSha: x.pr.head.sha,
        });
      } catch (e) {
        console.log(`Left the work folder: ${String(e.stderr || e.message || e).trim().split('\n')[0].slice(0, 160)}.`);
      }
    }
    return 0;
  }
  if (command === 'may-go-live') {
    // What is running comes from the machine itself, never from a note. Its version names 12 characters of its commit.
    const testCopy = argv[4] === '--test-copy';
    if (argv.length !== (testCopy ? 5 : 4) || !/^[0-9a-f]{40}$/.test(a) || b !== '--live' || !/^[0-9a-f]{12,40}$/.test(argv[3])) return say(['usage: may-go-live <full commit> --live <commit running now, 12 characters or more> [--test-copy]']);
    const x = judgeQuick(gh, argv[3], a, { testCopy });
    console.log(`Commit ${a}, replacing ${argv[3]}\n\nIn it:\n${x.merged.map(m => `  - ${m.title} (PR ${m.number}, ${m.route})`).join('\n') || '  nothing in the app'}\n`);
    return say(x.problems, testCopy ? `May go on a test copy by the quick route. This is no leave to go live${quickOn() ? '' : ', where the route is still off'}.` : 'May go live by the quick route.');
  }
  if ((command === 'release' && a && b) || (command === 'may-release' && a)) {
    const sha = command === 'release' ? b : a, open = gh.list('milestones?state=open');
    if (!/^[0-9a-f]{40}$/.test(sha)) return say(['give the full 40-character commit']);
    const matches = open.filter(m => { const r = releaseOf(m); return r && (command === 'release' ? m.title.startsWith(/^\d+$/.test(a) ? `Release ${a}:` : `${a}:`) : r.commit === sha); });
    if (matches.length > 1) return say([`more than one open release names commit ${sha}`]);
    const [milestone] = matches;
    if (!milestone) return say([`no open release ${command === 'release' ? `"${a}"` : `names commit ${sha}`}`]);
    // GH-278: a release never starts when the HP is too short of disk to survive it. Reads only; deletes nothing.
    const x = judgeRelease(gh, milestone, sha, command === 'may-release'), problems = [...x.problems, ...disk()];
    if (command === 'may-release') {
      if (problems.length) return say(problems);
      return approval(x.r, sha).then(({ source, reason }) => say(reason ? [reason] : [], `${x.r.title}: ready, with a yes from ${source}`));
    }
    console.log(`${x.r.title}\n${x.r.purpose}\nCommit ${sha}, replacing ${x.base.title}\n\nIn it:`);
    for (const i of x.issues) console.log(`  - ${i.title} (#${i.number})`);
    const beside = x.merged.filter(m => quickOn() && m.route === 'quick' && !x.issues.some(i => i.number === m.issue));
    if (beside.length) console.log(`\nOrdinary cards merged since that release:\n${beside.map(m => `  - ${m.title} (PR ${m.number})`).join('\n')}`);
    const other = x.merged.filter(m => !beside.includes(m) && !x.issues.some(i => i.number === m.issue));
    if (other.length) console.log(`\nAlso merged since, not in the app:\n${other.map(m => `  - ${m.title} (PR ${m.number})`).join('\n')}`);
    if (!problems.length) {
      const question = releaseQuestion(x.r, sha);
      console.log(`\nStaple App question (${question.kind})\n${question.title}\n${question.summary}`);
    }
    console.log('');
    return say(problems, 'READY to ask for the go-live yes.');
  }
  console.error(readFileSync(new URL(import.meta.url), 'utf8').split('\n').filter(l => l.startsWith('//   node')).map(l => l.slice(5)).join('\n'));
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = await main(process.argv.slice(2)); } catch (e) { console.error(`REFUSED: could not check (${String(e.stderr || e.message).trim().slice(0, 400)})`); process.exitCode = 2; }
}
