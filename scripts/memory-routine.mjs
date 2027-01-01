#!/usr/bin/env node
// Memory routine (GH-71, part of #71). Per-machine runner: checks each local agent's memory folder with
// memory-check.mjs and posts one count-only line to the agent's home card. No model calls. Node built-ins only.
// A failure that is still there on a later day is posted again, and printed as "STILL-FAILING <name> since <date>"
// so the wrapper can tell that agent. A failing agent is re-checked even when its folder has not changed.
//
//   STAPLE_URL (default http://localhost:3200) STAPLE_BOARD_KEY [STAPLE_AGENTS_LOCAL]
//   node scripts/memory-routine.mjs [--live] [--force] [--agents A,B]
//
// Reads the untracked local agents file (STAPLE_AGENTS_LOCAL, default ~/.staple/agents-local.json, as gen3-check.mjs does):
//   {"<name>": {"bank": "<file>", "memory": "<MEMORY.md or its folder>", "card": "STA-n"}}   ("card" is optional)
// Writes beside that file: memory-routine-state.json (hashes, last posted line) and memory-reports/<agent>-<UTC date>.txt.
// Dry-run by default: prints what it would post, posts nothing, records no state. --live posts.
//
// Board routes (app/server/src/routes/issues.ts): GET /api/issues/:id (line 10160) resolves STA-n to the card's id and
// status; POST /api/issues/:id/comments (line 20245) with {body} adds the comment.
// Exit 0: every checked agent is PASS or WARN. 3: one or more agents had FAIL findings (EXIT_FINDINGS). 2: config or auth error (no key with --live, bad agents file, board refused).
// The card line carries per-rule COUNTS only: no file names, paths, values, link targets or matched words.
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkMemory, formatReport, linksIn, proseLines } from './memory-check.mjs';
import { createClient, loadEnv } from './release-evidence/lib.mjs';

export const STATE_FILE = 'memory-routine-state.json';
export const REPORT_DIR = 'memory-reports';
export const EXIT_FINDINGS = 3;
const CARD = /^STA-\d+$/;
const CLOSED = ['done', 'cancelled'];   // a comment on a closed card reopens it, so we never post there
const AGENT_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,40}$/;

const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);

// Hash of the .md files' relative names, sizes and mtimes. Throws if the folder can't be read.
export function folderHash(dir) {
  const rows = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.toLowerCase().endsWith('.md')) { const s = statSync(p); rows.push(`${relative(dir, p).split(sep).join('/')}\0${s.size}\0${Math.floor(s.mtimeMs)}`); }
    }
  };
  walk(dir);
  return createHash('sha256').update(rows.sort().join('\n')).digest('hex');
}

// The public line. Only counts and rule names (a fixed vocabulary), never content.
export function cardLine({ result, errors, warnings, rules }, date) {
  const parts = Object.entries(rules).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k, n]) => `${k} ${n}`);
  return `memory-check ${result}: ${errors} errors, ${warnings} warnings${parts.length ? ` (${parts.join(', ')})` : ''} — ${date}`;
}
const signature = (line) => line.replace(/ — \d{4}-\d{2}-\d{2}$/, '');

function readState(file) {
  try { const s = JSON.parse(readFileSync(file, 'utf8')); return isObj(s) && isObj(s.agents) ? s : { agents: {} }; } catch { return { agents: {} }; }
}
function writeAtomic(file, text, mode) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, mode ? { mode } : undefined);
  renameSync(tmp, file);
}
function bestEffortMode(p, mode) { try { chmodSync(p, mode); } catch { /* the OS may not support it */ } }

function memoryFolder(path) {
  try { return statSync(path).isFile() ? dirname(path) : path; } catch { return path; }
}

function fileHash(file) {
  const s = statSync(file);
  if (!s.isFile()) throw new Error('not a file');
  return createHash('sha256').update(`${s.size}\0${Math.floor(s.mtimeMs)}`).digest('hex');
}

export function checkBank(file) {
  const text = readFileSync(file, 'utf8');
  const findings = [];
  const name = basename(file);
  if (!text.trim()) findings.push({ level: 'error', file: name, line: 0, rule: 'empty', message: 'bank file is empty' });
  proseLines(text).forEach((line, i) => {
    for (const link of linksIn(line)) {
      if (link.kind !== 'file') continue;
      let p = link.target.split('#')[0];
      try { p = decodeURIComponent(p); } catch { /* keep as written */ }
      if (!statExists(resolve(dirname(file), p))) {
        findings.push({ level: 'error', file: name, line: i + 1, rule: 'link', message: `broken link ${link.target}` });
      }
    }
  });
  const errors = findings.filter((f) => f.level === 'error').length;
  const warnings = findings.length - errors;
  return { folder: dirname(file), files: 1, errors, warnings, result: errors ? 'FAIL' : warnings ? 'WARN' : 'PASS', findings };
}

function statExists(p) {
  try { statSync(p); return true; } catch { return false; }
}

export async function run(argv, { env = process.env, fetch: fetcher = fetch, now = Date.now() } = {}) {
  const out = []; const err = [];
  const done = (code) => ({ code, stdout: out.join('\n'), stderr: err.join('\n') });
  const opts = { live: false, force: false, agents: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--live') opts.live = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--agents') opts.agents = String(argv[++i] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    else { err.push(`unknown argument ${a.startsWith('--') ? a : '(positional)'}`); return done(2); }
  }
  const cfg = loadEnv(env);
  if (opts.live && !cfg.boardKey) { err.push('--live needs STAPLE_BOARD_KEY'); return done(2); }

  const file = env.STAPLE_AGENTS_LOCAL || join(homedir(), '.staple', 'agents-local.json');
  let local;
  try { local = JSON.parse(readFileSync(file, 'utf8')); } catch { err.push('local agents file missing or not JSON'); return done(2); }
  if (!isObj(local)) { err.push('local agents file must be an object'); return done(2); }
  const names = opts.agents ?? Object.keys(local);
  if (opts.agents && names.some((n) => !Object.hasOwn(local, n))) { err.push('--agents names an agent that is not in the local file'); return done(2); }
  if (names.some((n) => !AGENT_NAME.test(n))) { err.push('an agent name in the local file is not a plain name'); return done(2); }

  const home = dirname(file);
  const stateFile = join(home, STATE_FILE);
  const state = readState(stateFile);
  const date = new Date(now).toISOString().slice(0, 10);
  const client = createClient({ url: cfg.url, key: cfg.boardKey, fetcher, secrets: [cfg.boardKey] });
  let anyFail = false, configError = false;

  for (const name of names) {
    const entry = isObj(local[name]) ? local[name] : {};
    const say = (s) => out.push(`${name}: ${s}`);
    const memory = typeof entry.memory === 'string' && entry.memory.trim() ? entry.memory : null;
    const bank = typeof entry.bank === 'string' && entry.bank.trim() ? entry.bank : null;
    const hasCard = typeof entry.card === 'string' && CARD.test(entry.card);
    if (!memory && !bank) { say('skipped: no memory or bank path'); continue; }
    const bankOnly = !memory;
    const target = bankOnly ? bank : memoryFolder(memory);
    const prev = isObj(state.agents[name]) ? state.agents[name] : {};

    let hash = null, result;
    // Older state has no failSince: take it from a FAIL line already posted.
    const failSince = prev.failSince ?? (prev.lastPosted?.sig?.startsWith('memory-check FAIL') ? prev.lastPosted.at : null);
    try { hash = bankOnly ? fileHash(target) : folderHash(target); } catch { hash = null; }
    if (hash && !opts.force && !failSince && prev.hash === hash) { say(bankOnly ? 'unchanged (bank only)' : 'unchanged'); continue; }
    let report;
    try {
      const r = bankOnly ? checkBank(target) : checkMemory(target, { today: date });
      if (hash === null) throw new Error('unreadable');
      const rules = {};
      for (const f of r.findings) rules[f.rule] = (rules[f.rule] ?? 0) + 1;
      result = { result: r.result, errors: r.errors, warnings: r.warnings, rules };
      report = bankOnly ? formatReport(r).replace(/^memory-check:/, 'memory-check (bank only):') : formatReport(r);
    } catch {
      const none = !bankOnly && !statExists(join(target, 'MEMORY.md')) && !statExists(memory);
      result = { result: 'FAIL', errors: 1, warnings: 0, rules: { [none ? 'no MEMORY.md here' : 'unreadable']: 1 } };
      report = bankOnly ? 'memory-check (bank only): FAIL  the bank file could not be read'
        : none ? 'memory-check: FAIL  no MEMORY.md here' : 'memory-check: FAIL  the memory folder could not be read';
    }
    if (result.result === 'FAIL') anyFail = true;
    const line = cardLine(result, date);
    const label = bankOnly ? `${line} (bank only)` : line;

    try {
      const rd = join(home, REPORT_DIR);
      mkdirSync(rd, { recursive: true, mode: 0o700 }); bestEffortMode(rd, 0o700);
      const rf = join(rd, `${name}-${date}.txt`);
      writeAtomic(rf, `${report}\n`, 0o600); bestEffortMode(rf, 0o600);
    } catch { err.push(`${name}: local report not written`); }

    const stillFailing = result.result === 'FAIL' && failSince && failSince < date;
    if (stillFailing) out.push(`STILL-FAILING ${name} since ${failSince}`);
    const posting = stillFailing ? `${label} | ${name}: still failing since ${failSince}` : label;
    const unchangedLine = prev.lastPosted?.sig === signature(line) && !(stillFailing && prev.lastPosted.at !== date);
    let recordHash = true, posted = null;
    if (!hasCard) say(`${label} | no post: no card`);
    else if (unchangedLine) say(`${label} | no post: same as the last posted line`);
    else if (!opts.live) say(`${label} | would post to ${entry.card}`);
    else {
      const got = await client.get(`/api/issues/${encodeURIComponent(entry.card)}`);
      if (got.status === 404) { say(`${label} | skipped: card ${entry.card} not found`); recordHash = false; }
      else if (got.status === 401 || got.status === 403) { say(`${label} | skipped: board refused the key (HTTP ${got.status})`); configError = true; recordHash = false; }
      else if (got.status !== 200 || !got.body?.id) { say(`${label} | skipped: board answered HTTP ${got.status}`); configError = true; recordHash = false; }
      else if (CLOSED.includes(got.body.status)) say(`${label} | skipped: home card ${got.body.status}`);
      else {
        const p = await client.post(`/api/issues/${encodeURIComponent(got.body.id)}/comments`, { body: posting });
        if (p.status >= 200 && p.status < 300) { posted = { sig: signature(line), at: date }; say(`${label} | posted to ${entry.card}`); }
        else { say(`${label} | post failed (HTTP ${p.status || 'no answer'})`); configError = true; recordHash = false; }
      }
    }
    if (opts.live) {
      state.agents[name] = { ...prev, ...(hash && recordHash ? { hash } : {}), ...(posted ? { lastPosted: posted } : {}) };
      if (result.result === 'FAIL') state.agents[name].failSince = failSince ?? date;
      else delete state.agents[name].failSince;
      try { writeAtomic(stateFile, JSON.stringify(state, null, 2), 0o600); } catch { err.push('state file not written'); configError = true; }
    }
  }
  return done(configError ? 2 : anyFail ? EXIT_FINDINGS : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const r = await run(process.argv.slice(2));
  if (r.stdout) console.log(r.stdout);
  if (r.stderr) console.error(r.stderr);
  process.exitCode = r.code;
}
