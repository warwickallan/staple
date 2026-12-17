#!/usr/bin/env node
// Staple's programme of works, as code (GH-215). This file IS the procedure: `rules` prints it from the same values the
// checks use, so there is no separate document to drift. AGENTS.md only points here.
//
//   node scripts/programme.mjs rules                print the procedure
//   node scripts/programme.mjs status               every open release, its items, and anything out of place
//   node scripts/programme.mjs setup                create or repair the labels
//   node scripts/programme.mjs pr <n>               may this PR be built and merged under the rules? (the gate runs this)
//   node scripts/programme.mjs merge <n>            the same, plus green gate and checker's PASS, then merge
//   node scripts/programme.mjs release <n> <sha>    is it ready, and what is in it? Prints the go-live request
//   node scripts/programme.mjs may-release <sha>    the live installer runs this; refuses without a ready release and a yes
//
// GitHub is the only record: a milestone is a release, its issues are the list. Nothing is kept in a file or a memory.
// Reads use `gh`. Writes need STAPLE_GH, an agent's own identity, e.g. STAPLE_GH="node <path>/gh-as.mjs Marley gh",
// so this never acts as Warwick. Exit 0 ok, 1 refused by a rule, 2 could not tell (also a refusal).
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { issueOfPr, parseVerdict, summariseCi, traceLine } from './trace.mjs';

export const REPO = 'warwickallan/staple';
export const RULES = Object.freeze({
  start: '2026-12-17T13:00:00Z', // PRs opened before this are not judged by it
  maxItems: 5,                   // issues in a release
  maxHotfixItems: 1,
  maxDoneWhen: 5,                // acceptance points on an issue
  maxPrs: 3,                     // PRs per issue
  daysBetweenReleases: 14,       // feature releases, from release 5 on
  firstPaced: 5,
  checksBeforeRuling: 2,         // one check and one re-check, then Marley rules
});
export const TYPES = ['type:feature', 'type:upgrade', 'type:tool', 'type:hotfix'];
export const RISKS = ['risk:low', 'risk:normal', 'risk:high'];
export const LABELS = Object.freeze({
  'type:feature': ['1D76DB', 'Something new or better that Staple does'],
  'type:upgrade': ['5319E7', 'A newer version of Paperclip'],
  'type:tool': ['0E8A16', 'Bridges, scripts, skills and tests around Staple'],
  'type:hotfix': ['D93F0B', 'Live is broken, losing data or leaking'],
  'risk:low': ['C2E0C6', 'Automatic tests are enough'],
  'risk:normal': ['FBCA04', 'One checker from another model family'],
  'risk:high': ['B60205', 'One checker, and the PR states the way back'],
  'ready-to-build': ['0E8A16', 'Agreed implementation scope; eligible for assignment, not an automatic wake'],
  'proof-on-live': ['BFD4F2', 'Built and merged; closes once seen working on live'],
  parked: ['CFD3D7', 'Agreed as not now; in no release'],
});
// Only these reasons fail a build. A FAIL must name one on a "Blocks:" line.
export const BLOCKERS = ['done-when', 'lost data', 'leak', 'now broken', 'no way back'];
// Changing these can lose data, open access or stop us going back, so the issue cannot be tagged low risk.
const NEVER_LOW = [/^\.github\/workflows\//, /^app\/packages\/db\//, /(^|\/)(auth|permissions?|secrets?)[^/]*/i,
  /^scripts\/(staple-|programme)(?!.*\.test\.)/, /^scripts\/ci-gate\.mjs$/];
const TRUSTED = new Set(['warwickallan', ...['marley-wa', 'mack-wa', 'keel-wa', 'carbon-wa', 'gravity-wa', 'pax-wa', 'gpt-staple'].map(a => `${a}[bot]`)]);
const MODELS = [['claude', /claude|opus|sonnet|haiku|fable/i], ['gemini', /gemini/i], ['gpt', /\bgpt|codex/i], ['grok', /grok/i], ['meta', /\bmuse|llama/i], ['kimi', /\bkimi/i]];
// For when only a name is given. Gravity runs more than one family, so must state the model.
const NAMES = { marley: 'claude', mack: 'claude', keel: 'claude', pax: 'claude', silas: 'claude', carbon: 'gemini', elon: 'grok', kimbal: 'grok', gpt: 'gpt', booboo: 'gpt', beauty: 'gpt', rook: 'gpt', crumpet: 'meta' };

// ---- rules: plain data in, list of problems out ---------------------------------------------------

export const names = issue => (issue.labels ?? []).map(l => (typeof l === 'string' ? l : l.name));
const typed = (issue, set) => names(issue).filter(l => set.includes(l));

export function family(text) {
  const s = String(text ?? '');
  for (const [name, re] of MODELS) if (re.test(s)) return name;
  return NAMES[/[a-z]+/i.exec(s)?.[0].toLowerCase()] ?? null;
}

// Top-level list items under a "Done when" or "Acceptance" heading. null when there is no such heading.
export function doneWhen(body) {
  const lines = String(body ?? '').replace(/\r/g, '').split('\n');
  const at = lines.findIndex(l => /^\s*(#{1,6}\s+|\*\*)\s*(done when|acceptance)\b/i.test(l));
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
  const line = key => new RegExp(`^${key}:[ \\t]*(.+)$`, 'im').exec(String(milestone.description ?? '').replace(/\r/g, ''))?.[1].trim() ?? null;
  return { hotfix: m[1] === 'Hot fix', number: Number(m[2]), title: milestone.title, purpose: line('Purpose'), commit: line('Commit'), yes: line('Yes'), live: line('Live'), tested: line('Tested'), hold: line('On hold'), open: milestone.state === 'open' };
}

export function issueProblems(issue) {
  const out = [], l = names(issue), type = typed(issue, TYPES), risk = typed(issue, RISKS);
  if (type.length !== 1) out.push(`#${issue.number} needs exactly one type label (${TYPES.join(', ')})`);
  if (risk.length !== 1) out.push(`#${issue.number} needs exactly one risk label (${RISKS.join(', ')})`);
  if (l.includes('parked')) out.push(`#${issue.number} is both parked and in a release`);
  if (l.includes('decision')) out.push(`#${issue.number} is still a decision, so it can't be in a release`);
  const r = releaseOf(issue.milestone);
  if (!r) out.push(`#${issue.number} is not in a release`);
  else if (type.length === 1 && r.hotfix !== (type[0] === 'type:hotfix')) out.push(`#${issue.number} is ${type[0]} but sits in "${r.title}"`);
  return out;
}

export function releaseProblems(milestone, issues) {
  const r = releaseOf(milestone);
  if (!r) return [`milestone "${milestone.title}" is not named "Release N: name" or "Hot fix N: name"`];
  const max = r.hotfix ? RULES.maxHotfixItems : RULES.maxItems, out = [];
  if (!r.purpose) out.push(`"${r.title}" has no "Purpose:" line`);
  if (issues.length > max) out.push(`"${r.title}" has ${issues.length} items; the most is ${max}`);
  return [...out, ...issues.flatMap(issueProblems)];
}

export const wordsOnly = files => files.length > 0 && files.every(f => /\.md$/i.test(f));
export const inApp = f => f.startsWith('app/') && !/^app\/staple-tests|(^|\/)(__tests__|tests)\/|\.test\.[cm]?[jt]sx?$|\.md$/.test(f);

export function prProblems({ pr, files, issue, issuePrs, siblings }) {
  if (wordsOnly(files)) return [];
  if (!issue) return ['the PR names no issue: start the title "GH-<n>:" or write "Part of #<n>"'];
  const out = issueProblems(issue);
  if (issue.state !== 'open') out.push(`#${issue.number} is closed`);
  if (issue.milestone && issue.milestone.state !== 'open') out.push(`"${issue.milestone.title}" is closed`);
  if (!names(issue).includes('ready-to-build')) out.push(`#${issue.number} is not marked ready-to-build`);
  const points = doneWhen(issue.body);
  if (!points) out.push(`#${issue.number} has no "Done when" list`);
  else if (points > RULES.maxDoneWhen) out.push(`#${issue.number} has ${points} "done when" points; the most is ${RULES.maxDoneWhen}`);
  if (issuePrs > RULES.maxPrs) out.push(`#${issue.number} would have ${issuePrs} PRs; the most is ${RULES.maxPrs}. Put fixes in the open PR`);
  if (issue.milestone && siblings) out.push(...releaseProblems(issue.milestone, siblings).filter(p => !out.includes(p) && !/^#/.test(p)));
  const risky = files.find(f => NEVER_LOW.some(re => re.test(f)));
  if (risky && names(issue).includes('risk:low')) out.push(`${risky} can't be low risk: use risk:normal or risk:high`);
  if (/MISSING|:\s*$/.test(traceLine(pr.body, 'Built by'))) out.push('the PR has no "Built by:" line');
  if (names(issue).includes('risk:high') && /MISSING|:\s*$/.test(traceLine(pr.body, 'Way back'))) out.push('high risk: the PR needs a "Way back:" line');
  return out;
}

// Comments oldest first. Only known authors count: the repo is public, so anyone can type "PASS".
export function checkProblems({ pr, files, issue, comments }) {
  if (wordsOnly(files) || (issue && names(issue).includes('risk:low'))) return [];
  const head = pr.head.sha, verdicts = [];
  for (const c of comments.filter(c => TRUSTED.has(c.user?.login))) {
    const ruling = /^\s*Ruling at `([0-9a-f]{7,40})`: \*\*MERGE\*\* \S/i.exec(c.body ?? '');
    if (ruling && c.user.login === 'marley-wa[bot]' && verdicts.length >= RULES.checksBeforeRuling && head.startsWith(ruling[1].toLowerCase())) return [];
    const v = parseVerdict(c, head);
    if (v) verdicts.push({ ...v, who: /check\s*\(([^)]*?)(?:,\s*at\b|\))/i.exec(c.body)?.[1] ?? '', blocks: /^[\s*-]*Blocks:\s*(.+)$/im.exec(c.body)?.[1] ?? null });
  }
  const last = verdicts.at(-1);
  if (!last) return ['no checker\'s verdict yet'];
  if (!last.sha || last.sha.length < 7 || last.stale) return ['the last verdict is for an older version; ask for a re-check of the changes only'];
  const builder = family(traceLine(pr.body, 'Built by').replace(/^[^:]*:/, '')), checker = family(last.who);
  if (!builder || !checker) return [`can't tell the model family of the ${builder ? 'checker' : 'builder'}; name the model`];
  if (builder === checker) return [`builder and checker are both ${builder}`];
  if (last.verdict === 'PASS') return [];
  if (!BLOCKERS.some(b => last.blocks?.toLowerCase().includes(b))) return [`the FAIL names none of the allowed reasons on a "Blocks:" line (${BLOCKERS.join('; ')}); ask the checker to restate it`];
  return [verdicts.length < RULES.checksBeforeRuling ? `checker failed it: ${last.blocks}` : `failed twice: ${last.blocks}. Marley fixes it, drops it from the release, or rules`];
}

// done: [{number, live}] of earlier releases; merged: [{number, files, issue}] between live and this commit.
export function readyProblems({ milestone, issues, prs, merged, earlier, sha, today }) {
  const r = releaseOf(milestone), out = releaseProblems(milestone, issues);
  if (!r) return out;
  for (const i of issues) {
    if (i.state === 'open' && !names(i).includes('proof-on-live')) out.push(`#${i.number} is not finished: ${i.title}`);
  }
  for (const p of prs.filter(p => p.state === 'open')) out.push(`PR ${p.number} is still open`);
  for (const p of prs.filter(p => p.problems?.length)) out.push(...p.problems.map(x => `PR ${p.number}: ${x}`));
  if (r.hold) out.push(`on hold: ${r.hold}`);
  const tested = /^\S.*, \d{4}-\d{2}-\d{2} \d{2}:\d{2}Z, for ([0-9a-f]{40})$/.exec(r.tested ?? '');
  if (tested?.[1] !== sha) out.push('this commit has no pass on the test copy. After one, add to the milestone: "Tested: <who>, <YYYY-MM-DD HH:MMZ>, for <full commit>"');
  const listed = new Set(issues.map(i => i.number));
  for (const p of merged.filter(p => p.files.some(inApp) && !listed.has(p.issue))) out.push(`PR ${p.number} changes the app but is not on the list${p.issue ? ` (#${p.issue})` : ''}`);
  const last = earlier.filter(e => !e.hotfix && e.live).map(e => Date.parse(e.live)).filter(Number.isFinite).sort((a, b) => b - a)[0];
  if (!r.hotfix && r.number >= RULES.firstPaced && last && (Date.parse(today) - last) / 864e5 < RULES.daysBetweenReleases) {
    out.push(`the last feature release was under ${RULES.daysBetweenReleases} days ago`);
  }
  if (!/^[0-9a-f]{40}$/.test(sha)) out.push('give the full 40-character commit');
  return out;
}

export function yesProblems(release, sha) {
  if (release.commit !== sha) return [`"${release.title}" names commit ${release.commit ?? '(none)'}, not ${sha}`];
  const yes = /^(Warwick|GPT|Crumpet), .+, \d{4}-\d{2}-\d{2} \d{2}:\d{2}Z, for ([0-9a-f]{40})$/.exec(release.yes ?? '');
  if (!yes) return ['no go-live yes recorded. After one is given directly, add to the milestone: "Yes: <Warwick|GPT|Crumpet>, <where>, <YYYY-MM-DD HH:MMZ>, for <full commit>"'];
  return yes[2] === sha ? [] : ['the yes was for a different commit'];
}

export function rulesText() {
  const R = RULES;
  return `STAPLE: HOW WORK IS PLANNED, CHECKED AND RELEASED (printed from the checks themselves)

1. PLAN. Every open issue is in a release, parked, or a decision. A release is a GitHub milestone named "Release N: name"
   with a "Purpose:" line, agreed with Warwick before building. The issues in it are the list: at most ${R.maxItems}.
2. TAG. Each issue in a release has one type (${TYPES.map(t => t.slice(5)).join(', ')}) and one risk (${RISKS.map(t => t.slice(5)).join(', ')}).
3. BUILD only from an issue marked ready-to-build with 1 to ${R.maxDoneWhen} "Done when" points. At most ${R.maxPrs} PRs an issue; fixes stay in the open PR.
4. CHECK by risk. Words-only and low: automatic tests. Normal: one checker from another model family.
   High: the same, and the PR says "Way back:". Workflows, database, access, installer and these rules are never low.
5. FAIL only for: ${BLOCKERS.join('; ')}. The verdict says which on a "Blocks:" line. Everything else is a note.
   Leaks and lost data count however unlikely.
   One check, one re-check of the fixes, then Marley rules.
6. MERGE with "programme.mjs merge <PR>", never by hand. Merging never releases.
7. RELEASE at most one feature release every ${R.daysBetweenReleases} days. Test the exact commit once on the test copy
   and record it on the milestone. "programme.mjs release <N> <commit>"
   prints the request. It needs a yes from Warwick, GPT or Crumpet, given directly, recorded on the milestone.
8. HOT FIX only when live is broken, losing data or leaking: "Hot fix N: name", one issue, from live's commit. Same yes, no waiting.
The live installer refuses any commit that breaks these.`;
}

// ---- GitHub ---------------------------------------------------------------------------------------

const exec = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
export function github(env = process.env, run = exec) {
  const own = (env.STAPLE_GH ?? '').split(' ').filter(Boolean);
  const read = own.length ? own : ['gh'];
  return {
    get: path => JSON.parse(run(read[0], [...read.slice(1), 'api', `repos/${REPO}/${path}`])),
    list(path) {
      const out = [];
      for (let page = 1; ; page++) {
        const part = this.get(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
        const items = Array.isArray(part) ? part : part.check_runs;
        out.push(...items);
        if (items.length < 100) return out;
      }
    },
    write(args) {
      if (!own.length) throw new Error('set STAPLE_GH to your own GitHub identity first; this never acts as Warwick');
      return run(own[0], [...own.slice(1), ...args]);
    },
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

function loadPr(gh, n) {
  const pr = gh.get(`pulls/${n}`), files = filesOf(gh, pr), number = issueOfPr(pr);
  let issue = number ? gh.get(`issues/${number}`) : null;
  if (issue?.pull_request) issue = null;
  return { pr, files, issue };
}

const recentPrs = gh => gh.list('pulls?state=all&sort=created&direction=desc').filter(p => p.created_at >= RULES.start && (p.state === 'open' || p.merged_at));

function judgePr(gh, n) {
  const x = loadPr(gh, n);
  const siblings = x.issue?.milestone ? issuesIn(gh, x.issue.milestone) : null;
  const issuePrs = x.issue ? recentPrs(gh).filter(p => issueOfPr(p) === x.issue.number).length : 0;
  return { ...x, problems: prProblems({ ...x, issuePrs, siblings }) };
}

const checked = (gh, x) => checkProblems({ ...x, comments: gh.list(`issues/${x.pr.number}/comments`) });

function judgeRelease(gh, milestone, sha, run = exec) {
  const r = releaseOf(milestone), all = gh.list('milestones?state=all');
  const earlier = all.filter(m => m.number !== milestone.number).map(releaseOf).filter(Boolean);
  const base = earlier.filter(e => e.live && e.commit).sort((a, b) => Date.parse(b.live) - Date.parse(a.live))[0];
  if (!base) throw new Error('no earlier release has "Live:" and "Commit:" lines, so what is new can\'t be worked out');
  const issues = issuesIn(gh, milestone), listed = new Set(issues.map(i => i.number));
  run('git', ['merge-base', '--is-ancestor', base.commit, sha]);
  const numbers = run('git', ['log', '--first-parent', '--format=%s', `${base.commit}..${sha}`]).trim().split('\n').filter(Boolean)
    .map(s => ({ s, n: Number((/\(#(\d+)\)\s*$/.exec(s) ?? /^Merge pull request #(\d+)/.exec(s))?.[1] ?? 0) }));
  const loose = numbers.filter(x => !x.n).map(x => `commit "${x.s}" came from no PR`);
  const merged = numbers.filter(x => x.n).map(x => { const p = loadPr(gh, x.n); return { ...p, number: x.n, title: p.pr.title, issue: p.issue?.number ?? null, full: p }; });
  const prs = [
    ...recentPrs(gh).filter(p => p.state === 'open' && listed.has(issueOfPr(p))).map(p => ({ number: p.number, state: 'open' })),
    ...merged.filter(m => m.full.pr.created_at >= RULES.start).map(m => ({ number: m.number, state: 'merged', problems: checked(gh, m.full) })),
  ];
  const gate = gh.list(`commits/${sha}/check-runs`);
  const problems = [...loose, ...readyProblems({ milestone, issues, prs, merged, earlier, sha, today: new Date().toISOString() })];
  if (!gate.some(c => /package/.test(c.name) && c.conclusion === 'success')) problems.push('no package has been built from this commit');
  return { r, base, issues, merged, problems };
}

function main([command, a, b], gh = github()) {
  const say = (problems, good) => { console.log(problems.length ? `REFUSED\n${problems.map(p => `  - ${p}`).join('\n')}` : good); return problems.length ? 1 : 0; };
  if (command === 'rules') { console.log(rulesText()); return 0; }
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
    for (const m of gh.list('milestones?state=open')) {
      const issues = issuesIn(gh, m);
      problems.push(...releaseProblems(m, issues));
      console.log(`${m.title}\n  ${releaseOf(m)?.purpose ?? ''}`);
      for (const i of issues) {
        const l = names(i), state = i.state === 'closed' ? 'done' : l.includes('proof-on-live') ? 'built' : l.includes('ready-to-build') ? 'ready' : 'to scope';
        console.log(`  ${state.padEnd(8)} #${i.number} ${i.title} [${[...typed(i, TYPES), ...typed(i, RISKS)].join(', ')}]`);
      }
    }
    for (const i of gh.list('issues?state=open').filter(i => !i.pull_request && !i.milestone)) {
      if (!names(i).some(l => ['parked', 'decision', 'wayfinder:map'].includes(l))) problems.push(`#${i.number} is in no release and not parked or a decision: ${i.title}`);
    }
    return say(problems, 'Everything is in place.');
  }
  if ((command === 'pr' || command === 'merge') && /^\d+$/.test(a ?? '')) {
    const x = judgePr(gh, a);
    if (command === 'pr') return say(x.problems, `PR ${a} follows the programme.`);
    const ci = summariseCi(gh.list(`commits/${x.pr.head.sha}/check-runs`));
    const problems = [...x.problems, ...checked(gh, x)];
    if (ci.status !== 'PASS' || !/gate$/.test(ci.name ?? '')) problems.push(`the gate is ${ci.status}`);
    if (x.pr.state !== 'open' || x.pr.draft || x.pr.base.ref !== 'main') problems.push('not an open, finished PR to main');
    if (problems.length) return say(problems);
    gh.write(['pr', 'merge', a, '-R', REPO, '--merge', '--match-head-commit', x.pr.head.sha]);
    console.log(`PR ${a} merged. Nothing has gone live.`);
    return 0;
  }
  if ((command === 'release' && a && b) || (command === 'may-release' && a)) {
    const sha = command === 'release' ? b : a, open = gh.list('milestones?state=open');
    const milestone = open.find(m => { const r = releaseOf(m); return r && (command === 'release' ? m.title.startsWith(/^\d+$/.test(a) ? `Release ${a}:` : `${a}:`) : r.commit === sha); });
    if (!milestone) return say([`no open release ${command === 'release' ? `"${a}"` : `names commit ${sha}`}`]);
    const x = judgeRelease(gh, milestone, sha), problems = x.problems;
    if (command === 'may-release') return say([...problems, ...yesProblems(x.r, sha)], `${x.r.title}: ready, with a yes from ${x.r.yes}`);
    console.log(`${x.r.title}\n${x.r.purpose}\nCommit ${sha}, replacing ${x.base.title}\n\nIn it:`);
    for (const i of x.issues) console.log(`  - ${i.title} (#${i.number})`);
    const other = x.merged.filter(m => !x.issues.some(i => i.number === m.issue));
    if (other.length) console.log(`\nAlso merged since, not in the app:\n${other.map(m => `  - ${m.title} (PR ${m.number})`).join('\n')}`);
    console.log('');
    return say(problems, 'READY to ask for the go-live yes.');
  }
  console.error(readFileSync(new URL(import.meta.url), 'utf8').split('\n').filter(l => l.startsWith('//   node')).map(l => l.slice(5)).join('\n'));
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { console.error(`REFUSED: could not check (${String(e.stderr || e.message).trim().slice(0, 400)})`); process.exitCode = 2; }
}
