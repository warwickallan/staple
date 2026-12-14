#!/usr/bin/env node
// Gen 3 reference check (GH-73): read-only. Compares docs/agents.json (declared identity) with the live board
// and, with --local, an untracked local file. One row per agent per applicable point: PROVEN, NOT YET or BLOCKED.
// There is no overall grade. Node built-ins only.
//
//   STAPLE_URL (default http://localhost:3200) STAPLE_COMPANY_ID STAPLE_BOARD_KEY [STAPLE_AGENTS_LOCAL]
//   node scripts/gen3-check.mjs [--local] [--json]
//
// Exit 0: no machine point is NOT YET. 1: at least one is. 2: config or auth error (no key, board refused, bad agents file).
// Never prints keys, adapterConfig, local paths or any board field it does not check.
import { readFileSync, statSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadEnv, createClient } from './release-evidence/lib.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DAY = 86400000;
const BANK_MAX_DAYS = 3;
export const TYPES = ['collaborator', 'worker', 'skill'];
export const WAKE_ROUTES = ['bridge', 'gateway', 'cards-only', 'none'];
const KEYS = ['name', 'type', 'family', 'checker', 'boardAgentName', 'wakeRoute'];

const POINTS = {
  a: { label: 'board seat', machine: true },
  b: { label: 'wake path', machine: true },
  c: { label: 'model and effort', machine: true },
  d: { label: 'cross-family checker', machine: true },
  e: { label: 'bank fresh', machine: true },
  f: { label: 'memory index', machine: true },
  g: { label: 'answers from its files', machine: false },
  h: { label: 'corrections become checks', machine: false },
};
const APPLIES = { skill: ['d', 'h'], worker: ['a', 'b', 'c', 'd', 'e', 'f'], collaborator: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'] };

const proven = (note = '') => ({ status: 'PROVEN', note });
const notYet = (note) => ({ status: 'NOT YET', note });
const blocked = (note) => ({ status: 'BLOCKED', note });

// Declared file: no unknown keys, no value that looks like a path, hostname, email or 64-hex string.
export function validateAgents(data) {
  const errs = [];
  if (!data || typeof data !== 'object' || Array.isArray(data)) return ['top level must be an object'];
  for (const k of Object.keys(data)) if (k !== 'agents') errs.push(`unknown top-level key "${k}"`);
  if (!Array.isArray(data.agents)) return [...errs, 'agents must be an array'];
  const names = new Set();
  data.agents.forEach((a, i) => {
    const at = `agents[${i}]`;
    if (!a || typeof a !== 'object' || Array.isArray(a)) { errs.push(`${at}: must be an object`); return; }
    for (const k of Object.keys(a)) if (!KEYS.includes(k)) errs.push(`${at}: unknown key "${k}"`);
    for (const k of KEYS) {
      if (!(k in a)) { errs.push(`${at}.${k}: missing (use null if unknown)`); continue; }
      const val = a[k];
      if (val === null) { if (k === 'name') errs.push(`${at}.name: must not be null`); continue; }
      if (typeof val !== 'string' || !val.trim()) { errs.push(`${at}.${k}: must be a non-empty string or null`); continue; }
      if (/[\/\\~]/.test(val)) errs.push(`${at}.${k}: looks like a path`);
      if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(val) || /:\/\//.test(val)) errs.push(`${at}.${k}: looks like a hostname`);
      if (/[0-9a-f]{64}/i.test(val)) errs.push(`${at}.${k}: looks like a 64-hex string`);
      if (/@/.test(val)) errs.push(`${at}.${k}: looks like an email or handle`);
    }
    if (a.type != null && !TYPES.includes(a.type)) errs.push(`${at}.type: must be one of ${TYPES.join('|')}`);
    if (a.wakeRoute != null && !WAKE_ROUTES.includes(a.wakeRoute)) errs.push(`${at}.wakeRoute: must be one of ${WAKE_ROUTES.join('|')}`);
    if (typeof a.name === 'string') { if (names.has(a.name)) errs.push(`${at}.name: duplicate`); names.add(a.name); }
  });
  data.agents.forEach((a, i) => {
    if (a && typeof a.checker === 'string' && !names.has(a.checker)) errs.push(`agents[${i}].checker: not a declared agent`);
  });
  return errs;
}

const norm = (s) => String(s ?? '').trim().toLowerCase();
const effortOf = (c) => c.modelReasoningEffort ?? c.reasoningEffort ?? c.effort;
const set = (x) => x !== undefined && x !== null && String(x).trim() !== '';

function seatPoint(decl, seats, board) {
  if (board.blocked) return blocked(board.blocked);
  if (!decl.boardAgentName) return blocked('boardAgentName not declared');
  const seat = findSeat(decl, seats);
  if (!seat) return notYet('no board seat');
  if (seat.status === 'paused' || seat.pausedAt) return notYet('seat paused');
  if (['terminated', 'pending_approval', 'error'].includes(seat.status)) return notYet(`seat status ${seat.status}`);
  return proven();
}
const findSeat = (decl, seats) => {
  const m = (seats || []).filter((s) => norm(s?.name) === norm(decl.boardAgentName));
  return m.find((s) => s.status !== 'terminated') ?? m[0];
};

function wakePoint(decl, seats, board) {
  if (decl.wakeRoute === 'none') return notYet('no wake path');
  if (!decl.wakeRoute) return blocked('wakeRoute not declared');
  if (board.blocked) return blocked(board.blocked);
  const seat = findSeat(decl, seats);
  if (!seat) return notYet('no board seat');
  const hb = (seat.runtimeConfig && typeof seat.runtimeConfig === 'object' && seat.runtimeConfig.heartbeat) || {};
  // Same rule as heartbeat-policy.ts: wakeOnDemand, or its aliases, default true.
  const raw = hb.wakeOnDemand ?? hb.wakeOnAssignment ?? hb.wakeOnOnDemand ?? hb.wakeOnAutomation;
  const on = raw === undefined || raw === null ? true : !(raw === false || raw === 'false' || raw === 0);
  if (hb.selfWakeOnly === true) return proven('self-wake only');
  if (!on) return notYet('wakeOnDemand off (wakes are skipped as heartbeat.wakeOnDemand.disabled)');
  return proven();
}

function modelPoint(decl, seats, board) {
  if (board.blocked) return blocked(board.blocked);
  const seat = findSeat(decl, seats);
  if (!seat) return notYet('no board seat');
  const c = (seat.adapterConfig && typeof seat.adapterConfig === 'object') ? seat.adapterConfig : {};
  return set(c.model) && set(effortOf(c)) ? proven('model and effort recorded') : notYet('model/effort not recorded');
}

function checkerPoint(decl, byName) {
  if (!decl.checker) return notYet('no checker named');
  const ck = byName.get(decl.checker);
  if (!ck) return notYet('checker not a declared agent');
  if (!decl.family || !ck.family) return blocked('family not declared');
  return norm(decl.family) === norm(ck.family) ? notYet('checker is the same family') : proven('different family');
}

function localPoints(decl, ctx) {
  if (!ctx.useLocal) return { e: blocked('needs --local'), f: blocked('needs --local') };
  const entry = ctx.local?.[decl.name];
  if (!entry || typeof entry !== 'object') return { e: blocked('no local entry'), f: blocked('no local entry') };
  return { e: bankPoint(entry.bank, ctx.now), f: memoryPoint(entry.memory) };
}
function bankPoint(p, now) {
  if (!set(p)) return blocked('no bank in local entry');
  let st;
  try { st = statSync(p); } catch { return notYet('bank file missing'); }
  const age = now - st.mtimeMs;
  const days = Math.max(0, Math.floor(age / DAY));
  return age <= BANK_MAX_DAYS * DAY ? proven(`bank present, ${days}d old`) : notYet(`bank ${days}d old (limit ${BANK_MAX_DAYS}d)`);
}
function memoryPoint(p) {
  if (!set(p)) return blocked('no memory in local entry');
  try {
    const st = statSync(p);
    if (st.isDirectory()) return existsSync(join(p, 'MEMORY.md')) ? proven('memory index present') : notYet('memory index missing');
    return proven('memory index present');
  } catch { return notYet('memory index missing'); }
}

const fmt = (r) => (r.status === 'PROVEN' ? `PROVEN${r.note ? ` (${r.note})` : ''}`
  : r.status === 'JUDGEMENT' ? 'JUDGEMENT (not machine-checked)' : `${r.status}: ${r.note}`);

export async function run(argv, { env = process.env, fetch: fetcher = fetch, agentsFile = join(HERE, '..', 'docs', 'agents.json'), now = Date.now() } = {}) {
  const res = { code: 0, stdout: '', stderr: '' };
  const useLocal = argv.includes('--local');
  const asJson = argv.includes('--json');
  const cfgErrors = [];
  let declared;
  try { declared = JSON.parse(readFileSync(agentsFile, 'utf8')); } catch { return { code: 2, stdout: '', stderr: 'agents file unreadable or not JSON' }; }
  const verr = validateAgents(declared);
  if (verr.length) return { code: 2, stdout: '', stderr: `agents file invalid:\n${verr.join('\n')}` };
  const agents = declared.agents;
  const byName = new Map(agents.map((a) => [a.name, a]));

  const cfg = loadEnv(env);
  const board = { blocked: '' };
  let seats = [];
  if (!cfg.boardKey || !cfg.companyId) {
    board.blocked = 'needs STAPLE_BOARD_KEY and STAPLE_COMPANY_ID';
    cfgErrors.push('STAPLE_BOARD_KEY and STAPLE_COMPANY_ID are required: seat, wake and model points are BLOCKED');
  } else {
    const client = createClient({ url: cfg.url, key: cfg.boardKey, fetcher, secrets: [cfg.boardKey] });
    const r = await client.get(`/api/companies/${encodeURIComponent(cfg.companyId)}/agents`);
    const list = Array.isArray(r.body) ? r.body : Array.isArray(r.body?.data) ? r.body.data : null;
    if (r.status === 0) { board.blocked = 'board unreachable'; cfgErrors.push('board unreachable: seat, wake and model points are BLOCKED'); }
    else if (r.status === 401 || r.status === 403) { board.blocked = `board refused the key (HTTP ${r.status})`; cfgErrors.push(`board refused the key (HTTP ${r.status}): seat, wake and model points are BLOCKED`); }
    else if (r.status >= 300 || !list) { board.blocked = `board answered HTTP ${r.status} with no agent list`; cfgErrors.push(board.blocked); }
    else seats = list;
  }

  let local = null;
  if (useLocal) {
    const file = env.STAPLE_AGENTS_LOCAL || join(homedir(), '.staple', 'agents-local.json');
    try { local = JSON.parse(readFileSync(file, 'utf8')); } catch { cfgErrors.push('--local: local agents file missing or not JSON: bank and memory points are BLOCKED'); }
  }
  const ctx = { useLocal, local, now };

  const out = agents.map((decl) => {
    if (!decl.type) return { name: decl.name, type: null, points: [{ id: 'type', label: 'declaration', machine: true, ...blocked('type not declared') }] };
    const loc = localPoints(decl, ctx);
    const results = {
      a: seatPoint(decl, seats, board), b: wakePoint(decl, seats, board), c: modelPoint(decl, seats, board),
      d: checkerPoint(decl, byName), e: loc.e, f: loc.f,
      g: { status: 'JUDGEMENT', note: '' }, h: { status: 'JUDGEMENT', note: '' },
    };
    return { name: decl.name, type: decl.type, points: APPLIES[decl.type].map((id) => ({ id, label: POINTS[id].label, machine: POINTS[id].machine, ...results[id] })) };
  });

  const anyNotYet = out.some((a) => a.points.some((p) => p.machine && p.status === 'NOT YET'));
  res.code = cfgErrors.length ? 2 : anyNotYet ? 1 : 0;
  if (asJson) res.stdout = JSON.stringify({ agents: out, errors: cfgErrors, exit: res.code }, null, 2);
  else res.stdout = out.flatMap((a) => a.points.map((p) => `${a.name} | ${p.id} ${p.label} | ${fmt(p)}`)).join('\n');
  if (cfgErrors.length) res.stderr = cfgErrors.join('\n');
  return res;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const r = await run(process.argv.slice(2));
  if (r.stdout) console.log(r.stdout);
  if (r.stderr) console.error(r.stderr);
  process.exitCode = r.code;
}
