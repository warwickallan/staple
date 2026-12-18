#!/usr/bin/env node
// Staple's programme of works, as code (GH-215). This file IS the procedure: `rules` prints it from the same values the
// checks use, so there is no separate document to drift. AGENTS.md only points here.
//
//   node scripts/programme.mjs rules                print the procedure
//   node scripts/programme.mjs status               every open release, its items, and anything out of place
//   node scripts/programme.mjs setup                create or repair the labels
//   node scripts/programme.mjs pr <n>               may this PR be built and merged under the rules? (the gate runs this)
//   node scripts/programme.mjs brief <n>            the checker's brief for this PR, or the re-check brief after a FAIL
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
  maxHotfixItems: 1,
  maxDoneWhen: 5,                // acceptance points on an issue
  maxPrs: 3,                     // PRs per issue
  checksBeforeRuling: 2,         // one check and one re-check, then Marley rules
  sameProviderReview: '2027-01-18', // STA-111: compare same-provider and other-provider checks; status flags it from then
});
export const TYPES = ['type:feature', 'type:upgrade', 'type:tool', 'type:hotfix'];
export const RISKS = ['risk:low', 'risk:normal', 'risk:high'];
export const LABELS = Object.freeze({
  'type:feature': ['1D76DB', 'Something new or better that Staple does'],
  'type:upgrade': ['5319E7', 'A newer version of Paperclip'],
  'type:tool': ['0E8A16', 'Bridges, scripts, skills and tests around Staple'],
  'type:hotfix': ['D93F0B', 'Live is broken, losing data or leaking'],
  'risk:low': ['C2E0C6', 'Automatic tests are enough'],
  'risk:normal': ['FBCA04', 'Another provider checks, or a fresh session of the builder\'s exact model'],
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
const TRUSTED = new Set(['warwickallan', ...['marley-wa', 'mack-wa', 'keel-wa', 'carbon-wa', 'gravity-wa', 'pax-wa', 'gpt-staple'].map(a => `${a}[bot]`)]);
// Provider is the company that made the model (STA-111). A verdict must name the checker's model, matched here.
const MODELS = [['claude', /claude|opus|sonnet|haiku|fable/i], ['gemini', /gemini/i], ['gpt', /\bgpt|codex/i], ['grok', /grok/i], ['meta', /\bmuse|llama/i], ['kimi', /\bkimi/i]];
const LEVELS = ['low', 'normal', 'high'];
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
// The provider from a model named in the text; an agent's name alone isn't enough (STA-111).
export function modelFamily(text) {
  for (const [name, re] of MODELS) if (re.test(String(text ?? ''))) return name;
  return null;
}
// The exact model, as written: lower case, spaces and dots as dashes ("Claude Opus 5.5" -> "claude-opus-5-5").
// No list of models is kept, so nothing here changes when models do (Warwick, 18 Dec 2026).
const norm = t => String(t ?? '').toLowerCase().replace(/[\s.]+/g, '-');
export const builtModel = built => String(built ?? '').split(/\s*[\/,;]\s*/).map(norm).filter(x => modelFamily(x) && /\d/.test(x)).at(-1) ?? null;
const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const sameModel = (built, who) => {
  const m = builtModel(built);
  if (!m) return false;
  const pat = m.split('-').filter(Boolean).map(escRe).join('[\\s.-]+');
  return new RegExp(`(?<![a-z0-9.-])${pat}(?![a-z0-9]|[.-][a-z0-9])`, 'i').test(String(who ?? ''));
};

// Risk is set by the script (STA-111): high for the never-low files, hot fixes and upgrades; normal when the app
// changes; otherwise low. A risk label may raise it. Only a comment from Warwick ("Risk: low") may lower it.
export function riskOf({ files, issue, comments = [] }) {
  const said = comments.filter(c => c.user?.login === 'warwickallan')
    .map(c => /^[\s*]*Risk:\s*(low|normal|high)\b/im.exec(c.body ?? '')?.[1].toLowerCase()).filter(Boolean).at(-1);
  if (said) return said;
  const type = issue ? typed(issue, TYPES) : [];
  const set = files.some(f => NEVER_LOW.some(re => re.test(f))) || type.some(t => t === 'type:hotfix' || t === 'type:upgrade') ? 2 : files.some(inApp) ? 1 : 0;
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
// The patch a checker attached to a FAIL, in ```diff or ```patch blocks.
export const patchOf = body => [...String(body ?? '').replace(/\r/g, '').matchAll(/```(?:diff|patch)\n([\s\S]*?)```/g)].map(m => m[1]).join('\n') || null;
const agentOf = login => String(login ?? '').replace(/(-wa)?\[bot\]$/, '').toLowerCase();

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
  return { hotfix: m[1] === 'Hot fix', number: Number(m[2]), title: milestone.title, purpose: line('Purpose'), commit: line('Commit'), yes: line('Yes'), live: line('Live'), tested: line('Tested'), reviewed: line('Reviewed'), hold: line('On hold'), open: milestone.state === 'open' };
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

export const wordsOnly = files => files.length > 0 && files.every(f => /\.md$/i.test(f));
export const inApp = f => f.startsWith('app/') && !/^app\/staple-tests|(^|\/)(__tests__|tests)\/|\.test\.[cm]?[jt]sx?$|\.md$/.test(f);

export function prProblems({ pr, files, issue, issuePrs, siblings, comments = [] }) {
  if (wordsOnly(files)) return [];
  if (!issue) return ['the PR names no issue: start the title "GH-<n>:" or write "Part of #<n>"'];
  const out = issueProblems(issue);
  if (issue.state !== 'open') out.push(`#${issue.number} is closed`);
  if (files.some(inApp) && !releaseOf(issue.milestone)?.open) out.push(`this changes the app, so #${issue.number} must be feature, upgrade or hotfix work in an open release`);
  if (issue.milestone && issue.milestone.state !== 'open') out.push(`"${issue.milestone.title}" is closed`);
  if (!names(issue).includes('ready-to-build')) out.push(`#${issue.number} is not marked ready-to-build`);
  const points = doneWhen(issue.body);
  if (!points) out.push(`#${issue.number} has no "Done when" list`);
  else if (points > RULES.maxDoneWhen) out.push(`#${issue.number} has ${points} "done when" points; the most is ${RULES.maxDoneWhen}`);
  if (issuePrs > RULES.maxPrs) out.push(`#${issue.number} would have ${issuePrs} PRs; the most is ${RULES.maxPrs}. Put fixes in the open PR`);
  if (issue.milestone && siblings) out.push(...releaseProblems(issue.milestone, siblings).filter(p => !out.includes(p) && !/^#/.test(p)));
  if (/MISSING|:\s*$/.test(traceLine(pr.body, 'Built by'))) out.push('the PR has no "Built by:" line');
  if (riskOf({ files, issue, comments }) === 'high' && /MISSING|:\s*$/.test(traceLine(pr.body, 'Way back'))) out.push('high risk: the PR needs a "Way back:" line');
  return out;
}

// Comments oldest first. Only known authors count: the repo is public, so anyone can type "PASS".
// compare(sha) gives the change from that commit to the PR's head, as GitHub's [{filename, patch}].
export function checkProblems({ pr, files, issue, comments, compare }) {
  const risk = riskOf({ files, issue, comments });
  if (wordsOnly(files) || risk === 'low') return [];
  const head = pr.head.sha, verdicts = [];
  for (const c of comments.filter(c => TRUSTED.has(c.user?.login))) {
    const ruling = /^\s*Ruling at `([0-9a-f]{7,40})`: \*\*MERGE\*\* \S/i.exec(c.body ?? '');
    if (ruling && c.user.login === 'marley-wa[bot]' && verdicts.filter(v => v.verdict === 'FAIL').length >= RULES.checksBeforeRuling && head.startsWith(ruling[1].toLowerCase())) return [];
    const v = parseVerdict(c, head);
    if (v) verdicts.push({ ...v, body: c.body, poster: agentOf(c.user.login), who: /check\s*\(([^)]*?)(?:,\s*at\b|\))/i.exec(c.body)?.[1] ?? '', blocks: /^[\s*-]*Blocks:\s*(.+)$/im.exec(c.body)?.[1] ?? null });
  }
  const last = verdicts.at(-1);
  if (!last) return ['no checker\'s verdict yet'];
  const built = traceLine(pr.body, 'Built by').replace(/^[^:]*:/, '').trim(), builder = family(built), checker = modelFamily(last.who);
  if (!builder) return ['can\'t tell the builder\'s provider; name the model on the "Built by:" line'];
  if (!checker) return ['the verdict must name the checker\'s model, e.g. "(Carbon, Gemini 3 Pro, at `<sha>`)"'];
  if (!/\d/.test(last.who)) return ['the verdict must name the checker\'s exact model, e.g. "(Carbon, Gemini 3 Pro, at `<sha>`)"'];
  // A re-check answers a FAIL. A new check after a PASS, on changed code, is a first check again.
  const fresh = /\bfresh\b/i.test(last.who), recheck = verdicts.at(-2)?.verdict === 'FAIL', fails = verdicts.filter(v => v.verdict === 'FAIL').length;
  if (recheck && !fresh) return ['a re-check is a fresh session given only the blocker, the fix and the test results ("programme.mjs brief"); its verdict says "fresh"'];
  if (builder === checker) {
    if (risk === 'high') return [`high risk needs a checker from another provider; builder and checker are both ${builder}`];
    if (!fresh) return [`builder and checker are both ${builder}: use another provider, or a fresh checker whose verdict says "fresh"`];
    if (!builtModel(built)) return ['for a same-provider check the "Built by:" line must name the exact model, e.g. claude-opus-5-5'];
    if (!sameModel(built, last.who)) return [`a checker from the builder's own provider must run the builder's exact model (${builtModel(built)}), named in the verdict`];
    if (!recheck && !/^[\s*-]*Ran:\s*\S/im.test(last.body ?? '')) return ['a fresh checker lists the tests it ran, and any it couldn\'t, on a "Ran:" line'];
    if (last.poster === /[a-z]+/i.exec(built)?.[0].toLowerCase()) return ['a fresh checker is started and posted by someone other than the builder'];
  }
  if (!last.sha || last.sha.length < 7) return ['the last verdict names no commit; ask the checker to restate it'];
  if (last.stale) {
    const patch = last.verdict === 'FAIL' ? patchOf(last.body) : null;
    if (patch && compare && sameChanges(patch, compare(last.sha))) return [];
    return ['the last verdict is for an older version; ask for a re-check of the changes only ("programme.mjs brief")'];
  }
  if (last.verdict === 'PASS') return [];
  if (!BLOCKERS.some(b => last.blocks?.toLowerCase().includes(b))) return [`the FAIL names none of the allowed reasons on a "Blocks:" line (${BLOCKERS.join('; ')}); ask the checker to restate it`];
  return [fails < RULES.checksBeforeRuling ? `checker failed it: ${last.blocks}` : `failed twice: ${last.blocks}. Marley fixes it, drops it from the release, or rules`];
}

// done: [{number, live}] of earlier releases; merged: [{number, files, issue}] between live and this commit.
// builders: the providers that built anything in it. A feature release as a whole is reviewed by another (STA-111).
export function readyProblems({ milestone, issues, prs, merged, earlier, sha, today, builders = [] }) {
  const r = releaseOf(milestone), out = releaseProblems(milestone, issues);
  if (!r) return out;
  if (!r.hotfix) {
    const rev = /^(.+), \d{4}-\d{2}-\d{2} \d{2}:\d{2}Z, for ([0-9a-f]{40})$/.exec(r.reviewed ?? ''), by = rev && modelFamily(rev[1]);
    if (rev?.[2] !== sha) out.push('this commit has no whole-release review. After one, add to the milestone: "Reviewed: <who and model>, <YYYY-MM-DD HH:MMZ>, for <full commit>"');
    else if (!by) out.push('the "Reviewed:" line must name the reviewer\'s model');
    else if (builders.includes(by)) out.push(`the whole-release reviewer must be from a provider that built none of it, not ${by}`);
  }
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
  if (!/^[0-9a-f]{40}$/.test(sha)) out.push('give the full 40-character commit');
  return out;
}

export function yesProblems(release, sha) {
  if (release.commit !== sha) return [`"${release.title}" names commit ${release.commit ?? '(none)'}, not ${sha}`];
  const yes = /^(Warwick|GPT|Crumpet), .+, \d{4}-\d{2}-\d{2} \d{2}:\d{2}Z, for ([0-9a-f]{40})$/.exec(release.yes ?? '');
  if (!yes) return ['no go-live yes recorded. After one is given directly, add to the milestone: "Yes: <Warwick|GPT|Crumpet>, <where>, <YYYY-MM-DD HH:MMZ>, for <full commit>"'];
  return yes[2] === sha ? [] : ['the yes was for a different commit'];
}

// The last trusted FAIL, when the PR has moved on from it: then the brief is for the re-check.
export function failToRecheck({ pr, comments = [] }) {
  const v = comments.filter(c => TRUSTED.has(c.user?.login)).map(c => ({ c, v: parseVerdict(c, pr.head.sha) })).filter(x => x.v).at(-1);
  return v && v.v.verdict === 'FAIL' && v.v.stale ? { sha: v.v.sha, body: v.c.body } : null;
}
const section = (body, name) => {
  const lines = String(body ?? '').replace(/\r/g, '').split('\n'), at = lines.findIndex(l => new RegExp(`^\\s*(#{1,6}\\s+|\\*\\*)\\s*${name}\\b`, 'i').test(l));
  if (at < 0) return [];
  const end = lines.slice(at + 1).findIndex(l => /^#{1,6}\s/.test(l));
  return lines.slice(at + 1, end < 0 ? undefined : at + 1 + end).filter(l => l.trim());
};

// Which tier of model a cross-check uses (Warwick, 18 Dec 2026: the top models "Only when its life or death!").
// Tiers, not names, so nothing here changes when models do.
export const modelAdvice = risk => risk === 'high'
  ? 'Model: high risk, so use your provider\'s top model.'
  : 'Model: use your provider\'s everyday model, not its top one. The top model is for high risk only.';

// The checker's whole input, made from the issue and the PR, never from the builder's notes (STA-111).
export function briefText({ pr, files, issue, comments = [], fix, ci }) {
  const at = pr.head.sha.slice(0, 8), fail = failToRecheck({ pr, comments }), risk = riskOf({ files, issue, comments });
  const verdict = re => `Your verdict's first line: Cross-family check (<you, your model>${re}, at \`${at}\`): **PASS** or **FAIL**`;
  if (fail) return [
    `RE-CHECK of PR ${pr.number} (${pr.html_url ?? ''}): the fixes since \`${fail.sha}\`, now at \`${at}\`.`,
    '', 'The FAIL being answered:', fail.body.trim(),
    '', 'The fix:', ...(fix ?? []).map(f => `--- ${f.filename}\n${f.patch ?? '(no text diff)'}`),
    '', 'Tests on this commit:', ...(ci ?? []).map(r => `  ${r.status}  ${r.name}`),
    '', 'Rule only on whether each blocker is fixed, and on anything new in the fix. Raise nothing on unchanged code.',
    `FAIL only for: ${BLOCKERS.join('; ')}, on a "Blocks:" line.`, verdict(', fresh re-check'),
  ].join('\n');
  const intro = String(issue?.body ?? '').replace(/\r/g, '').split(/\n\s*\n|\n#/)[0].trim();
  const done = section(issue?.body, '(done when|acceptance)'), risks = section(issue?.body, 'risks?');
  return [
    `CHECK of PR ${pr.number} (${pr.html_url ?? ''}) at \`${pr.head.sha}\`.`,
    issue ? `Issue #${issue.number}: ${issue.title}` : 'No issue.', intro,
    '', `Risk: ${risk}, set by the script. ${risk === 'high' ? 'Only a checker from a provider other than the builder\'s counts.' : 'Another provider, or a fresh session of the builder\'s exact model, not started by the builder.'}`,
    '', modelAdvice(risk),
    '', 'Done when (each point needs a test that proves it; a point with no test is your first finding):', ...done,
    ...(risks.length ? ['', 'Look hardest at:', ...risks] : []),
    '', `Files changed (${files.length}):`, ...files.slice(0, 40).map(f => `  ${f}`), ...(files.length > 40 ? ['  ...'] : []),
    '', 'Run the tests that prove each point and the suites for these files. List what ran, and what you couldn\'t run, on a "Ran:" line.',
    `FAIL only for: ${BLOCKERS.join('; ')}. Each blocker on a "Blocks:" line, saying how it happens, how likely it is and what it costs.`,
    'If a blocker can be fixed in a few lines, attach the exact patch in a ```diff block; applied unchanged, it needs no re-check.',
    'At most 5 findings, ranked; each note one line. Out of scope: style, naming, refactors, anything outside the diff.',
    verdict(''), 'Name your exact model. A new session of the builder\'s own model adds ", fresh".',
  ].join('\n');
}

export function rulesText() {
  const R = RULES;
  return `STAPLE: HOW WORK IS PLANNED, CHECKED AND RELEASED (printed from the checks themselves)

1. PLAN. Every open issue has one type (${TYPES.map(t => t.slice(5)).join(', ')}) and one risk (${RISKS.map(t => t.slice(5)).join(', ')}).
   Tool work (CI, scripts, bridges, skills) is in no release: it goes into use when it merges, and if a running
   bridge or service needs restarting for it, Mack does that. App work (feature, upgrade, hot fix) is in a release,
   parked, or a decision.
2. RELEASES hold only app changes. A release is a GitHub milestone named "Release N: name" with a "Purpose:" line,
   agreed with Warwick. It has no item limit and no schedule: it goes out when its work is merged and tested.
3. BUILD only from an issue marked ready-to-build with 1 to ${R.maxDoneWhen} "Done when" points. At most ${R.maxPrs} PRs an issue; fixes stay in the open PR.
4. CHECK by risk, which the script sets from the files and the type. A label may raise it; only Warwick may lower it.
   Low (nothing in the app changes): automatic tests.
   Normal (the app changes): a checker from another provider, or a fresh session of the builder's exact model
   (as on its "Built by:" line) that the builder didn't start or post. It gets only "programme.mjs brief <PR>"
   and the code, and lists what it ran on a "Ran:" line.
   High (workflows, database, access, installer, these rules, hot fixes, upgrades): another provider, and "Way back:".
   Every verdict names the checker's exact model; the provider comes from the model, not the app it runs in.
   A fresh one says "fresh": Marley asks the usual checker to start a new chat, never a one-off run. A cross-check uses the provider's everyday model; its top model only for high risk.
5. FAIL only for: ${BLOCKERS.join('; ')}. The verdict says which on a "Blocks:" line. Everything else is a note.
   Leaks and lost data count however unlikely. A blocker fixable in a few lines comes with the exact patch in a
   diff block; if the builder applies it unchanged, no re-check. Otherwise one re-check by a fresh session given
   only the blocker, the fix and the test results ("programme.mjs brief <PR>"), then Marley rules.
   On ${R.sameProviderReview}, compare what same-provider and other-provider checks let through, and decide whether to keep them.
6. MERGE with "programme.mjs merge <PR>", never by hand. Merging never changes the app on live.
7. RELEASE the app when its work is ready. Test the exact commit once on the test copy
   and record it on the milestone, with a review of the whole release by a provider that built none of it.
   "programme.mjs release <N> <commit>"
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
  return { pr, files, issue, comments: gh.list(`issues/${n}/comments`) };
}
const compareTo = (gh, pr) => sha => gh.get(`compare/${sha}...${pr.head.sha}`).files ?? [];

const recentPrs = gh => gh.list('pulls?state=all&sort=created&direction=desc').filter(p => p.created_at >= RULES.start && (p.state === 'open' || p.merged_at));

function judgePr(gh, n) {
  const x = loadPr(gh, n);
  const siblings = x.issue?.milestone ? issuesIn(gh, x.issue.milestone) : null;
  const issuePrs = x.issue ? recentPrs(gh).filter(p => issueOfPr(p) === x.issue.number).length : 0;
  return { ...x, problems: prProblems({ ...x, issuePrs, siblings }) };
}

const checked = (gh, x) => checkProblems({ ...x, compare: compareTo(gh, x.pr) });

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
  const builders = [...new Set(merged.map(m => family(traceLine(m.full.pr.body, 'Built by').replace(/^[^:]*:/, ''))).filter(Boolean))];
  const problems = [...loose, ...readyProblems({ milestone, issues, prs, merged, earlier, sha, builders, today: new Date().toISOString() })];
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
    const open = gh.list('milestones?state=open'), problems = [];
    for (const m of open) {
      const issues = issuesIn(gh, m);
      problems.push(...releaseProblems(m, issues));
      console.log(`${m.title}\n  ${releaseOf(m)?.purpose ?? ''}`);
      for (const i of issues) {
        const l = names(i), state = i.state === 'closed' ? 'done' : l.includes('proof-on-live') ? 'built' : l.includes('ready-to-build') ? 'ready' : 'to scope';
        console.log(`  ${state.padEnd(8)} #${i.number} ${i.title} [${[...typed(i, TYPES), ...typed(i, RISKS)].join(', ')}]`);
      }
    }
    for (const i of gh.list('issues?state=open').filter(i => !i.pull_request && !i.milestone)) {
      if (!names(i).some(l => ['parked', 'decision', 'wayfinder:map', 'type:tool'].includes(l))) problems.push(`#${i.number} is app work in no release, and not parked or a decision: ${i.title}`);
    }
    if (new Date().toISOString() >= RULES.sameProviderReview) problems.push(`due since ${RULES.sameProviderReview}: compare same-provider and other-provider checks (STA-111), then change or keep the rule by PR`);
    return say(problems, 'Everything is in place.');
  }
  if (command === 'brief' && /^\d+$/.test(a ?? '')) {
    const x = loadPr(gh, a), fail = failToRecheck(x);
    const extra = fail ? { fix: compareTo(gh, x.pr)(fail.sha), ci: summariseCi(gh.list(`commits/${x.pr.head.sha}/check-runs`)).runs } : {};
    console.log(briefText({ ...x, ...extra }));
    return 0;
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
    console.log(`PR ${a} merged. The app on live is unchanged${x.files.some(inApp) ? ' until this is released' : ''}.`);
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
