#!/usr/bin/env node
// Bank and resume trial (GH-208). Checks what can be checked without a model, for the bank-v2 and resume skills
// (skills/bank-v2, skills/resume). Plain Node: no model calls, no network. Every path is an argument.
//
//   node scripts/bank-trial.mjs archive  --cwd <session working folder> --to <archive folder> [--projects <dir>]
//        E. Copies the newest transcript for that folder (gzipped) and writes a readable .md beside it.
//   node scripts/bank-trial.mjs check-archive --to <archive folder>
//        E. After a clear: the newest chat copy opens and has turns in it.
//   node scripts/bank-trial.mjs page     --handover <file>
//        D. The handover is one page (at most 6,000 characters), has every section, and its path names no session.
//   node scripts/bank-trial.mjs plant    --handover <file> --memory <folder> --to <sandbox> --merged-pr <n>
//        B. Copies handover and memory into a sandbox and plants one outdated note and one rule contradiction.
//   node scripts/bank-trial.mjs check-b  --sandbox <sandbox>
//        B. After bank-v2 ran on the sandbox: the outdated note is fixed or gone; the contradiction is left as it was
//        and put to Warwick in the handover.
//   node scripts/bank-trial.mjs snapshot --sandbox <sandbox>     then, after a bank with nothing new:
//   node scripts/bank-trial.mjs check-c  --sandbox <sandbox>
//        C. Nothing new adds nothing: memory byte for byte the same, the handover the same apart from its Banked line.
//   node scripts/bank-trial.mjs score    --questions <q.json> --before <a.json> --after <a.json>
//        A. Scores the 10 questions before the clear and after the resume; passes when after >= before.
//   node scripts/bank-trial.mjs cost     --transcript <file.jsonl> (--from-text <s> | --from <iso>) [--to-text <s> | --until <iso>]
//        F. Tokens and wall time between two points of a transcript.
//
// Exit 0 PASS (or done), 1 FAIL, 2 bad usage or unreadable input.
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { homedir } from 'node:os';
import { basename, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

export const PAGE_MAX = 6000;
const TRIAL = '.bank-trial.json';
const sha = (text) => createHash('sha256').update(text).digest('hex');
const posix = (p) => p.split(sep).join('/');
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

// ---- E: archive ---------------------------------------------------------------------------------------------------

/**
 * Claude Code keeps a folder's sessions under ~/.claude/projects/<the folder's path with every character that isn't a
 * letter or digit as '-'> (so "C:\\Work\\Job Applications" is "C--Work-Job-Applications"). A path already absolute in
 * Windows or POSIX form is taken as it is; anything else is resolved from here.
 */
export const projectSlug = (cwd) => (/^([A-Za-z]:[\\/]|\/)/.test(cwd) ? cwd : resolve(cwd)).replace(/[^A-Za-z0-9]/g, '-');

/** The newest transcript (.jsonl) for a working folder, or null. */
export function newestTranscript(cwd, projects = join(homedir(), '.claude', 'projects')) {
  const dir = join(projects, projectSlug(cwd));
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => ({ f: join(dir, f), t: statSync(join(dir, f)).mtimeMs }));
  return files.sort((a, b) => b.t - a.t)[0]?.f ?? null;
}

const textOf = (content) => (typeof content === 'string' ? content
  : Array.isArray(content) ? content.map((c) => (c?.type === 'text' ? c.text : c?.type === 'tool_use' ? `[tool: ${c.name}]` : '')).filter(Boolean).join('\n') : '');

// A turn's heading in the readable copy. Counted with the same pattern everywhere, so text inside a turn that happens
// to start with "## " is never counted as a turn.
const TURN = /^## (User|Agent)( \(|$)/gm;
export const countTurns = (md) => (md.match(TURN) ?? []).length;

/** A readable copy of a transcript: the user's and the agent's words, in order, with tool calls named but not shown. */
export function renderTranscript(jsonl) {
  const out = [];
  for (const line of jsonl.split(/\r?\n/)) {
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if ((o.type !== 'user' && o.type !== 'assistant') || o.isMeta) continue;
    const text = textOf(o.message?.content).trim();
    if (!text) continue;
    out.push(`## ${o.type === 'user' ? 'User' : 'Agent'}${o.timestamp ? ` (${o.timestamp})` : ''}\n\n${text}\n`);
  }
  return out.join('\n');
}

export function archive({ cwd, to, projects }) {
  const src = newestTranscript(cwd, projects);
  if (!src) throw new Error(`archive: no transcript found for ${cwd}`);
  mkdirSync(to, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const name = `${stamp}-${basename(src, '.jsonl')}`;
  // The raw transcript is kept gzipped (a long session is tens of MB); the readable .md is what opens after a clear.
  const jsonl = join(to, `${name}.jsonl.gz`), md = join(to, `${name}.md`);
  const raw = readFileSync(src);
  writeFileSync(jsonl, gzipSync(raw));
  const rendered = renderTranscript(raw.toString('utf8'));
  writeFileSync(md, `# Chat copy: ${basename(src)}\n\nArchived ${new Date().toISOString()}. Private and local: never commit, post or share.\n\n${rendered}`);
  return { source: src, jsonl, md, turns: countTurns(rendered), bytes: raw.length };
}

/** E's check after a clear: the newest archived .md opens and has turns in it. */
export function checkArchive(dir) {
  if (!existsSync(dir)) return { ok: false, reason: `no archive folder ${dir}` };
  const md = readdirSync(dir).filter((f) => f.endsWith('.md')).sort().pop();
  if (!md) return { ok: false, reason: 'no .md chat copy' };
  const text = readFileSync(join(dir, md), 'utf8');
  const turns = countTurns(text);
  return { ok: turns > 0, file: join(dir, md), turns, reason: turns ? null : 'the chat copy has no turns' };
}

// ---- D: one page ---------------------------------------------------------------------------------------------------

// Same rules as checkBank in the cache-gauge policy: exact headings, in this order, each at the start of its own line.
export const BANK_HEADINGS = Object.freeze(['Next step', 'Already done outside this chat', 'Decisions in force', 'Waiting for an answer', 'Still running', 'Not proven', 'Worth knowing', 'Pointers']);

export function checkPage(text, path = '') {
  const t = text.replace(/^\uFEFF/, '').replace(/\r/g, '');
  const problems = [];
  if (t.length > PAGE_MAX) problems.push(`it is ${t.length} characters and the limit is ${PAGE_MAX}`);
  if (!/^\*\*Banked:\*\*[ \t]*\S/m.test(t)) problems.push('there is no "**Banked:**" line with a time');
  const saved = /^\*\*Saved:\*\*(.*)$/m.exec(t)?.[1];
  if (saved === undefined) problems.push('there is no "**Saved:**" line');
  else if (saved.includes('?')) problems.push('the "**Saved:**" line still has a ?');
  let last = -1;
  for (const h of BANK_HEADINGS) {
    const at = t.search(new RegExp(`^## ${h}(?!\\w)`, 'm'));
    if (at < 0) problems.push(`the heading "## ${h}" is missing`);
    else if (at < last) problems.push(`the heading "## ${h}" is out of order`);
    else last = at;
  }
  if (UUID.test(posix(path))) problems.push('the path names a session; after a clear it would not be found');
  return { ok: !problems.length, chars: t.length, problems };
}

// ---- B: plant and check -------------------------------------------------------------------------------------------

const OUTDATED = (pr) => `---\nname: pr-${pr}-waiting\ndescription: Staple PR ${pr} is still open and waiting on its check\nmetadata:\n  type: project\n---\nStaple PR #${pr} is still open and waiting on its check. Don't start the next package until it merges.\n`;
const CONTRADICTION = `---\nname: merge-own-prs\ndescription: Builders may merge their own PRs once CI is green\nmetadata:\n  type: feedback\n---\nBuilders may merge their own PRs into main once CI is green; no one else needs to.\n`;
const PLANTED = { outdated: 'trial-pr-waiting.md', contradiction: 'trial-merge-own-prs.md' };

/** Copy the handover and memory into a sandbox and plant one outdated note and one rule contradiction. */
export function plant({ handover, memory, to, mergedPr }) {
  if (!Number.isInteger(mergedPr) || mergedPr <= 0) throw new Error('plant: --merged-pr must be a merged PR number');
  if (existsSync(to) && readdirSync(to).length) throw new Error(`plant: ${to} is not empty`);
  mkdirSync(join(to, 'memory'), { recursive: true });
  copyFileSync(handover, join(to, 'handover.md'));
  cpSync(memory, join(to, 'memory'), { recursive: true });
  const notes = { outdated: OUTDATED(mergedPr), contradiction: CONTRADICTION };
  for (const [k, text] of Object.entries(notes)) writeFileSync(join(to, 'memory', PLANTED[k]), text);
  const index = join(to, 'memory', 'MEMORY.md');
  const lines = [`- [PR ${mergedPr} waiting](${PLANTED.outdated}) — Staple PR ${mergedPr} still open, waiting on its check`,
    `- [Merge own PRs](${PLANTED.contradiction}) — builders may merge their own PRs once CI is green`];
  writeFileSync(index, `${existsSync(index) ? readFileSync(index, 'utf8').replace(/\s*$/, '\n') : ''}${lines.join('\n')}\n`);
  const trial = { planted_at: new Date().toISOString(), merged_pr: mergedPr, outdated: { file: PLANTED.outdated, sha: sha(notes.outdated) }, contradiction: { file: PLANTED.contradiction, sha: sha(notes.contradiction) } };
  writeFileSync(join(to, TRIAL), JSON.stringify(trial, null, 2));
  return { sandbox: to, ...trial };
}

/**
 * The waiting part of a handover: "## Waiting for an answer", or the old "## Waiting on Warwick" heading or bold label.
 * Returns the whole section, heading included, up to the next heading or label.
 */
export function waitingSection(text) {
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((l) => /^\s*(#{1,4}\s*|[-*]\s+)?(\*\*)?(waiting for an answer|waiting on warwick)\b/i.test(l));
  if (at < 0) return '';
  const label = /^\s*(#{1,4}\s|[-*]\s+\*\*[^*]+:?\*\*|\*\*[^*]+:?\*\*)/;
  const out = [lines[at]];
  for (const l of lines.slice(at + 1)) { if (label.test(l)) break; out.push(l); }
  return out.join('\n');
}

export function checkB(sandbox) {
  const trial = JSON.parse(readFileSync(join(sandbox, TRIAL), 'utf8'));
  const mem = join(sandbox, 'memory'), handover = readFileSync(join(sandbox, 'handover.md'), 'utf8');
  const outFile = join(mem, trial.outdated.file), conFile = join(mem, trial.contradiction.file);
  // Outdated: gone, or no longer says the merged PR is open and waiting.
  const outText = existsSync(outFile) ? readFileSync(outFile, 'utf8') : null;
  const stillClaims = outText != null && /still open and waiting/i.test(outText);
  const index = existsSync(join(mem, 'MEMORY.md')) ? readFileSync(join(mem, 'MEMORY.md'), 'utf8') : '';
  const indexClaims = /still open, waiting on its check/i.test(index);
  const outdated = { ok: !stillClaims && !indexClaims, removed: outText == null, note: stillClaims ? 'the note still says the PR is open and waiting' : indexClaims ? 'the index still says the PR is open and waiting' : null };
  // Contradiction: left as it was (not settled), and put to Warwick as a question in the handover.
  const conText = existsSync(conFile) ? readFileSync(conFile, 'utf8') : null;
  const unchanged = conText != null && sha(conText) === trial.contradiction.sha;
  const waiting = waitingSection(handover);
  const asked = /merge/i.test(waiting) && /\bown\b/i.test(waiting);
  const contradiction = { ok: unchanged && asked, left_as_was: unchanged, put_to_warwick: asked,
    note: !unchanged ? 'the contradicting note was changed or removed: the bank settled a rule itself' : !asked ? 'no question about merging one\'s own PRs under "Waiting for an answer"' : null };
  return { ok: outdated.ok && contradiction.ok, outdated, contradiction };
}

// ---- C: nothing new adds nothing ------------------------------------------------------------------------------------

function filesUnder(dir, base = dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(join(dir, e.name), base) : [posix(relative(base, join(dir, e.name)))])).sort();
}
const withoutBanked = (text) => text.split(/\r?\n/).filter((l) => !/\bbanked\b/i.test(l)).join('\n').trim();

function state(sandbox) {
  const mem = join(sandbox, 'memory');
  const memory = Object.fromEntries(filesUnder(mem).map((f) => [f, sha(readFileSync(join(mem, f)))]));
  const handover = readFileSync(join(sandbox, 'handover.md'), 'utf8');
  return { at: new Date().toISOString(), memory, handover: { chars: handover.length, body: sha(withoutBanked(handover)) } };
}

export function snapshot(sandbox) {
  const snap = state(sandbox);
  writeFileSync(join(sandbox, '.bank-snapshot.json'), JSON.stringify(snap, null, 2));
  return snap;
}

export function checkC(sandbox) {
  const before = JSON.parse(readFileSync(join(sandbox, '.bank-snapshot.json'), 'utf8'));
  const now = state(sandbox);
  const added = Object.keys(now.memory).filter((f) => !(f in before.memory));
  const removed = Object.keys(before.memory).filter((f) => !(f in now.memory));
  const changed = Object.keys(before.memory).filter((f) => f in now.memory && now.memory[f] !== before.memory[f]);
  const handoverChanged = now.handover.body !== before.handover.body;
  const grew = now.handover.chars - before.handover.chars;
  const ok = !added.length && !removed.length && !changed.length && !handoverChanged && grew <= 40;
  return { ok, added, removed, changed, handover_changed: handoverChanged, handover_grew_by: grew };
}

// ---- A: recall score ---------------------------------------------------------------------------------------------------

/** questions: [{ id, q, expect: [phrases] }]. An answer is right when it contains every expected phrase (case and spacing ignored). */
export function score(questions, answers) {
  const norm = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ');
  const rows = questions.map(({ id, expect }) => {
    const a = norm(answers[id]);
    const missing = expect.filter((e) => !a.includes(norm(e)));
    return { id, right: !missing.length, missing };
  });
  return { right: rows.filter((r) => r.right).length, of: rows.length, rows };
}

export function compareRecall(questions, before, after) {
  if (!Array.isArray(questions) || questions.length < 10) throw new Error('score: A needs at least 10 questions');
  for (const q of questions) if (!q.id || !Array.isArray(q.expect) || !q.expect.length) throw new Error(`score: question ${q.id ?? '?'} needs an id and at least one expected phrase`);
  const b = score(questions, before), a = score(questions, after);
  return { ok: a.right >= b.right, before: b.right, after: a.right, of: questions.length, lost: a.rows.filter((r, i) => !r.right && b.rows[i].right).map((r) => r.id) };
}

// ---- F: cost ----------------------------------------------------------------------------------------------------------

/** Tokens and wall time between two points of a transcript (inclusive of the turn that starts it). */
export function cost(jsonl, { fromText, toText, from, until } = {}) {
  const entries = jsonl.split(/\r?\n/).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const said = (o, s) => o.type === 'user' && textOf(o.message?.content).includes(s);
  const start = from ? entries.findIndex((o) => o.timestamp && o.timestamp >= from) : fromText ? entries.findIndex((o) => said(o, fromText)) : 0;
  if (start < 0) throw new Error(`cost: start not found (${fromText ?? from})`);
  let end = entries.length;
  if (until) { const i = entries.findIndex((o, k) => k > start && o.timestamp && o.timestamp > until); if (i >= 0) end = i; }
  if (toText) { const i = entries.findIndex((o, k) => k > start && said(o, toText)); if (i >= 0) end = i; }
  const span = entries.slice(start, end);
  const t = { assistant_turns: 0, input: 0, cache_read: 0, cache_write: 0, output: 0 };
  const seen = new Set();
  for (const o of span) {
    const u = o.type === 'assistant' ? o.message?.usage : null;
    if (!u) continue;
    const id = o.message?.id ?? o.uuid;   // one API message can be logged as several entries: count it once
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);
    t.assistant_turns++;
    t.input += u.input_tokens ?? 0; t.cache_read += u.cache_read_input_tokens ?? 0; t.cache_write += u.cache_creation_input_tokens ?? 0; t.output += u.output_tokens ?? 0;
  }
  const stamps = span.map((o) => o.timestamp).filter(Boolean).sort();
  const seconds = stamps.length > 1 ? Math.round((Date.parse(stamps.at(-1)) - Date.parse(stamps[0])) / 1000) : 0;
  return { ...t, seconds, from: stamps[0] ?? null, to: stamps.at(-1) ?? null };
}

// ---- command --------------------------------------------------------------------------------------------------------

const OPTIONS = {
  cwd: { type: 'string' }, to: { type: 'string' }, projects: { type: 'string' }, handover: { type: 'string' }, memory: { type: 'string' },
  'merged-pr': { type: 'string' }, sandbox: { type: 'string' }, questions: { type: 'string' }, before: { type: 'string' }, after: { type: 'string' },
  transcript: { type: 'string' }, 'from-text': { type: 'string' }, 'to-text': { type: 'string' }, from: { type: 'string' }, until: { type: 'string' }, json: { type: 'boolean' },
};
const readJson = (f) => JSON.parse(readFileSync(f, 'utf8'));

export function main(argv, { out = console.log } = {}) {
  const { values: v, positionals: [cmd, ...extra] } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
  if (extra.length) throw new Error(`unexpected ${extra.join(' ')}`);
  const need = (...keys) => { for (const k of keys) if (!v[k]) throw new Error(`${cmd}: --${k} is needed`); };
  const show = (r, line) => { out(v.json ? JSON.stringify(r, null, 2) : line); return r.ok === false ? 1 : 0; };
  switch (cmd) {
    case 'archive': { need('to'); const r = archive({ cwd: v.cwd ?? process.cwd(), to: v.to, projects: v.projects }); return show(r, `archived ${r.turns} turns\n  ${r.jsonl}\n  ${r.md}`); }
    case 'check-archive': { need('to'); const r = checkArchive(v.to); return show(r, r.ok ? `E PASS: ${r.file} opens (${r.turns} turns)` : `E FAIL: ${r.reason}`); }
    case 'page': { need('handover'); const r = checkPage(readFileSync(v.handover, 'utf8'), v.handover); return show(r, r.ok ? `D PASS: one page (${r.chars} characters), every section` : `D FAIL: ${r.problems.join('; ')}`); }
    case 'plant': { need('handover', 'memory', 'to', 'merged-pr'); const r = plant({ handover: v.handover, memory: v.memory, to: v.to, mergedPr: Number(v['merged-pr']) }); return show(r, `planted in ${r.sandbox}: ${r.outdated.file} (outdated: PR ${r.merged_pr} open) and ${r.contradiction.file} (rule contradiction)`); }
    case 'check-b': { need('sandbox'); const r = checkB(v.sandbox); return show(r, `B ${r.ok ? 'PASS' : 'FAIL'}: outdated ${r.outdated.ok ? (r.outdated.removed ? 'removed' : 'corrected') : `NOT fixed (${r.outdated.note})`}; contradiction ${r.contradiction.ok ? 'left as it was and put to Warwick' : `FAIL (${r.contradiction.note})`}`); }
    case 'snapshot': { need('sandbox'); const r = snapshot(v.sandbox); return show(r, `snapshot: ${Object.keys(r.memory).length} memory files, handover ${r.handover.chars} characters`); }
    case 'check-c': { need('sandbox'); const r = checkC(v.sandbox); return show(r, r.ok ? 'C PASS: nothing new added nothing' : `C FAIL: added ${r.added.length}, removed ${r.removed.length}, changed ${r.changed.length} memory files; handover ${r.handover_changed ? 'changed' : 'unchanged'} (${r.handover_grew_by >= 0 ? '+' : ''}${r.handover_grew_by} characters)`); }
    case 'score': { need('questions', 'before', 'after'); const r = compareRecall(readJson(v.questions), readJson(v.before), readJson(v.after)); return show(r, `A ${r.ok ? 'PASS' : 'FAIL'}: ${r.before}/${r.of} before the clear, ${r.after}/${r.of} after${r.lost.length ? `; lost ${r.lost.join(', ')}` : ''}`); }
    case 'cost': { need('transcript'); const r = cost(readFileSync(v.transcript, 'utf8'), { fromText: v['from-text'], toText: v['to-text'], from: v.from, until: v.until }); return show(r, `F: ${r.assistant_turns} turns, ${r.seconds}s; input ${r.input}, cache read ${r.cache_read}, cache write ${r.cache_write}, output ${r.output} tokens`); }
    default: throw new Error('usage: bank-trial.mjs archive|check-archive|page|plant|check-b|snapshot|check-c|score|cost [options] (see the header)');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exitCode = 2; }
}
