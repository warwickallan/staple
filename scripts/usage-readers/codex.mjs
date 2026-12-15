#!/usr/bin/env node
// Codex / OpenAI usage reader (GH-52, part of #10). Writes openai.json.
// Source 1, preferred: `codex app-server`, JSON-RPC over stdio. The reader sends exactly three messages: initialize,
//   the initialized notification, and account/rateLimits/read. It never sends thread/* or turn/*, so no model turn can
//   start. ALLOWED_METHODS enforces this and the tests check it. account/rateLimits/read returns the provider's own
//   rate-limit snapshot (primary = 5-hour window, secondary = weekly), so the confidence is provider-reported.
// Source 2, fallback: the newest token_count event in ~/.codex/sessions. Codex records the provider's rate limits after
//   every turn, and reading the file makes no call at all. fetchedAt is that event's time, so an old one shows as stale.
//   node scripts/usage-readers/codex.mjs [--dir <usage dir>] [--codex <codex.exe>] [--sessions <dir>]
import { spawn } from 'node:child_process';
import { closeSync, openSync, readSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CONFIDENCE, DEFAULT_USAGE_DIR, isoFrom, kindFromMinutes, parseArgs, reading, windowFrom, writeReading } from './lib.mjs';

export const ALLOWED_METHODS = Object.freeze(['initialize', 'initialized', 'account/rateLimits/read']);

function windowOf(w, minutesKey, usedKey, resetKey) {
  if (!w || typeof w !== 'object') return null;
  return windowFrom({ kind: kindFromMinutes(w[minutesKey]), usedPercent: w[usedKey], resetsAt: w[resetKey] });
}

function meteredLimitsOf(rateLimitsByLimitId) {
  if (!rateLimitsByLimitId || typeof rateLimitsByLimitId !== 'object' || Array.isArray(rateLimitsByLimitId)) return 'unknown';
  return Object.entries(rateLimitsByLimitId).flatMap(([key, limit]) => {
    // `codex` is the shared account bucket. Other entries are metered buckets;
    // their IDs are not model names unless the provider supplies normalModelSlug.
    if (key === 'codex' || !limit || typeof limit !== 'object' || Array.isArray(limit)) return [];
    const id = typeof limit.limitId === 'string' ? limit.limitId : key;
    if (id !== key) return [];
    const windows = [windowOf(limit.primary, 'windowDurationMins', 'usedPercent', 'resetsAt'),
      windowOf(limit.secondary, 'windowDurationMins', 'usedPercent', 'resetsAt')].filter(Boolean);
    return windows.length ? [{
      id,
      model: typeof limit.normalModelSlug === 'string' ? limit.normalModelSlug : 'unknown',
      windows,
    }] : [];
  });
}

function withMeteredProvenance(doc) {
  if (!Array.isArray(doc.meteredLimits)) return doc;
  return {
    ...doc,
    meteredLimits: doc.meteredLimits.map(limit => ({
      ...limit, source: doc.source, confidence: doc.confidence, fetchedAt: doc.fetchedAt,
    })),
  };
}

// rateLimitResetCredits: free resets the provider grants ("Full reset (Weekly + 5 hr)"). The Codex app shows an available
// one beside the weekly window, so it reads as a second weekly reset; it is a credit Warwick can spend, not a window.
// Kept as counts and times only: the credit id and description are dropped. Absent from the response -> no field.
const TOKEN_RE = /^[A-Za-z0-9_-]{1,40}$/;
const tokenOr = (v) => (typeof v === 'string' && TOKEN_RE.test(v) ? v : 'unknown');   // RegExp.test(undefined) tests "undefined"
export function resetCreditsOf(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const credits = (Array.isArray(raw.credits) ? raw.credits : []).flatMap((c) => {
    if (!c || typeof c !== 'object') return [];
    return [{
      type: tokenOr(c.resetType),
      status: tokenOr(c.status),
      title: typeof c.title === 'string' ? c.title.replace(/[^\w ()+.,:-]/g, '').trim().slice(0, 80) : '',
      grantedAt: isoFrom(c.grantedAt),
      expiresAt: isoFrom(c.expiresAt),
    }];
  });
  const counted = Number.isInteger(raw.availableCount) && raw.availableCount >= 0 ? raw.availableCount : null;
  return { available: counted ?? credits.filter(c => c.status === 'available').length, credits };
}
const withResetCredits = (extra, result) => {
  const resetCredits = resetCreditsOf(result?.rateLimitResetCredits);
  return resetCredits ? { ...extra, resetCredits } : extra;
};

// Only the general "codex" bucket stands for the shared OpenAI pool. Other metered IDs are not aliases for that pool.
// Ported from Rook's aa8880ae (PR 65 review, finding 2).
const isGeneral = (id) => id === null || id === undefined || id === 'codex';

// result of account/rateLimits/read (camelCase)
export function fromAppServer(result, fetchedAt) {
  const legacy = result?.rateLimits;
  const byId = result?.rateLimitsByLimitId?.codex;
  const rl = (byId && isGeneral(byId.limitId) ? byId : null) ?? (legacy && isGeneral(legacy.limitId) ? legacy : null);
  const meteredLimits = meteredLimitsOf(result?.rateLimitsByLimitId);
  const windows = rl ? [windowOf(rl.primary, 'windowDurationMins', 'usedPercent', 'resetsAt'),
    windowOf(rl.secondary, 'windowDurationMins', 'usedPercent', 'resetsAt')] : [];
  if (!windows.some(Boolean)) {
    if (!Array.isArray(meteredLimits) || !meteredLimits.length) throw new Error('openai: app-server returned no general codex bucket');
    return withMeteredProvenance(reading({
      pool: 'openai', source: 'codex-app-server', confidence: CONFIDENCE.provider, fetchedAt,
      windows: [], allowEmptyWindows: true,
      extra: withResetCredits({ plan: typeof rl?.planType === 'string' ? rl.planType : 'unknown', capacityScope: 'unknown', meteredLimits }, result),
    }));
  }
  return withMeteredProvenance(reading({
    pool: 'openai', source: 'codex-app-server', confidence: CONFIDENCE.provider, fetchedAt,
    windows,
    extra: withResetCredits({
      plan: typeof rl.planType === 'string' ? rl.planType : 'unknown',
      capacityScope: { kind: 'shared', id: 'codex', model: 'unknown' },
      meteredLimits,
    }, result),
  }));
}

// one token_count event line from a session log (snake_case)
export function fromSessionEvent(event) {
  const rl = event?.payload?.rate_limits;
  if (!rl) throw new Error('openai: session event has no rate_limits');
  if (!isGeneral(rl.limit_id)) throw new Error('openai: session event is not the general codex bucket');
  return reading({
    pool: 'openai', source: 'codex-session-log', confidence: CONFIDENCE.provider, fetchedAt: event.timestamp,
    windows: [windowOf(rl.primary, 'window_minutes', 'used_percent', 'resets_at'),
      windowOf(rl.secondary, 'window_minutes', 'used_percent', 'resets_at')],
    extra: {
      plan: typeof rl.plan_type === 'string' ? rl.plan_type : 'unknown',
      capacityScope: { kind: 'shared', id: 'codex', model: 'unknown' },
      meteredLimits: 'unknown',
    },
  });
}

export function readAppServer(codexExe, { spawnFn = spawn, timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnFn(codexExe, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const sent = [];
    let buf = '', done = false;
    const finish = (fn, value) => { if (done) return; done = true; clearTimeout(timer); try { child.kill(); } catch { /* gone */ } fn(value); };
    const write = (msg) => {
      if (!ALLOWED_METHODS.includes(msg.method)) return finish(reject, new Error(`refusing to send ${msg.method}`));
      sent.push(msg.method); child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
    };
    const timer = setTimeout(() => finish(reject, new Error('openai: app-server did not answer in time')), timeoutMs);
    child.on('error', (e) => finish(reject, new Error(`openai: cannot start app-server: ${e.message}`)));
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m.id === 1) {
          if (m.error) return finish(reject, new Error('openai: initialize failed'));
          write({ method: 'initialized', params: {} });
          write({ id: 2, method: 'account/rateLimits/read', params: {} });
        } else if (m.id === 2) {
          if (m.error) return finish(reject, new Error('openai: rateLimits read failed'));
          return finish(resolve, { result: m.result, sent: [...sent], fetchedAt: new Date().toISOString() });
        }
      }
    });
    write({ id: 1, method: 'initialize', params: { clientInfo: { name: 'staple-usage-reader', title: 'Staple usage reader', version: '1' } } });
  });
}

function tail(file, bytes = 512 * 1024) {
  const size = statSync(file).size;
  const fd = openSync(file, 'r');
  try {
    const len = Math.min(size, bytes); const b = Buffer.alloc(len);
    readSync(fd, b, 0, len, size - len); return b.toString('utf8');
  } finally { closeSync(fd); }
}

// The newest VALID event by its own timestamp, across the most recently written session files (PR 65 review, finding 3:
// a 07:00 event used to beat a 13:58 one because files were taken in mtime order and the first hit won). "Valid" means
// fromSessionEvent accepts it: general codex bucket and at least one usable window.
export function newestSessionEvent(sessionsDir, { files: maxFiles = 20 } = {}) {
  const files = [];
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.jsonl')) files.push({ p, t: statSync(p).mtimeMs }); } };
  walk(sessionsDir);
  files.sort((a, b) => b.t - a.t);
  let best = null, bestMs = -Infinity;
  for (const { p } of files.slice(0, maxFiles)) {
    for (const line of tail(p).split('\n')) {
      if (!line.includes('"rate_limits"')) continue;
      let ev; try { ev = JSON.parse(line); } catch { continue; }   // partial first line of the tail
      const ms = Date.parse(ev?.timestamp);
      if (!Number.isFinite(ms) || ms <= bestMs) continue;
      try { fromSessionEvent(ev); } catch { continue; }
      best = ev; bestMs = ms;
    }
  }
  return best;
}

export function defaultCodexExe() {
  return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'npm', 'node_modules', '@openai', 'codex',
    'node_modules', '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe');
}

export async function readOpenAI({ codexExe = defaultCodexExe(), sessionsDir = join(homedir(), '.codex', 'sessions'), spawnFn, timeoutMs } = {}) {
  let appServerDoc;
  try {
    const { result, fetchedAt } = await readAppServer(codexExe, { spawnFn, timeoutMs });
    appServerDoc = fromAppServer(result, fetchedAt);
  } catch (first) {
    const ev = newestSessionEvent(sessionsDir);
    if (!ev) throw first;
    return fromSessionEvent(ev);
  }
  if (appServerDoc.windows.length) return appServerDoc;
  let ev;
  try { ev = newestSessionEvent(sessionsDir); } catch { /* Keep the successful app-server measurements. */ }
  if (!ev) return appServerDoc;
  const sessionDoc = fromSessionEvent(ev);
  const merged = { ...sessionDoc, meteredLimits: appServerDoc.meteredLimits };
  return appServerDoc.resetCredits ? { ...merged, resetCredits: appServerDoc.resetCredits } : merged;
}

async function main() {
  try {
    const a = parseArgs(process.argv.slice(2), ['dir', 'codex', 'sessions']);
    const doc = await readOpenAI({ codexExe: a.codex, sessionsDir: a.sessions });
    const credits = doc.resetCredits ? `, reset credits available ${doc.resetCredits.available}` : '';
    console.log(`openai: ${doc.windows.map(w => `${w.kind} ${w.remainingPercent}% left`).join(', ')}${credits} (${doc.source}) -> ${writeReading(a.dir ?? DEFAULT_USAGE_DIR, doc)}`);
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
