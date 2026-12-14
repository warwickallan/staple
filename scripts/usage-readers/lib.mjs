// Shared helpers for the usage readers (GH-52, part of #10).
// Every reader writes <pool>.json in the same shape as anthropic.json:
//   { pool, source, confidence, fetchedAt, windows: [ { kind, usedPercent, remainingPercent, resetsAt } ] }
// Optional capacityScope and meteredLimits identify shared entitlements and separately reported buckets; a limit ID
// is not treated as a model name unless its provider supplies that model explicitly.
// A reader that can't read writes nothing. A number is never estimated.
import { execFile } from 'node:child_process';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkUsageDir, DEFAULT_USAGE_DIR } from '../usage-dir.mjs';

export { DEFAULT_USAGE_DIR };
export const CONFIDENCE = Object.freeze({
  provider: 'provider-reported',       // the provider's own rate-limit data, passed through unchanged
  cli: 'cli-reported',                 // the provider's CLI, not yet checked against the provider's app
  cliUntrusted: 'cli-reported-untrusted', // a CLI known to disagree with the app at least once
  cliAppChecked: 'cli-reported-app-checked', // a CLI whose numbers Warwick compared with the provider's app, and they matched
});
const KIND_BY_MINUTES = new Map([[300, 'five_hour'], [1440, 'one_day'], [10080, 'seven_day']]);

export function kindFromMinutes(minutes) {
  return KIND_BY_MINUTES.get(minutes) ?? (Number.isInteger(minutes) && minutes > 0 ? `minutes_${minutes}` : 'unknown');
}

export function kindFromWindowName(name) {
  const n = String(name ?? '').toLowerCase();
  if (['weekly', 'week', 'seven_day', '7d'].includes(n)) return 'seven_day';
  if (['5h', 'five_hour', 'five-hour'].includes(n)) return 'five_hour';
  return /^[a-z0-9_-]{1,40}$/.test(n) ? n : 'unknown';
}

export function percent(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) return null;
  return Math.round(value * 10000) / 10000;
}

// Unix seconds or an ISO string -> ISO string, or null.
export function isoFrom(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return new Date(value * 1000).toISOString();
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value)) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return null;
}

export function windowFrom({ kind, usedPercent = null, remainingPercent = null, resetsAt = null }) {
  const used = percent(usedPercent);
  const left = percent(remainingPercent);
  if (used === null && left === null) return null;
  const u = used ?? Math.round((100 - left) * 10000) / 10000;
  const r = left ?? Math.round((100 - used) * 10000) / 10000;
  return { kind, usedPercent: u, remainingPercent: r, resetsAt: isoFrom(resetsAt) };
}

export function reading({ pool, source, confidence, fetchedAt, windows, extra = {}, allowEmptyWindows = false }) {
  const usable = windows.filter(Boolean);
  if (!usable.length && !allowEmptyWindows) throw new Error(`${pool}: no usable window`);
  return { pool, source, confidence, fetchedAt: isoFrom(fetchedAt) ?? new Date().toISOString(), ...extra, windows: usable };
}

export function writeReading(dir, doc) {
  checkUsageDir(dir);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${doc.pool}.json`);
  writeFileSync(`${file}.tmp`, `${JSON.stringify(doc, null, 2)}\n`);
  renameSync(`${file}.tmp`, file);
  return file;
}

export function runJson(exe, args, { timeoutMs = 30000, execFileFn = execFile } = {}) {
  return new Promise((resolve, reject) => {
    execFileFn(exe, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error) return reject(new Error(`${exe} ${args.join(' ')} failed: ${error.message.split('\n')[0]}`));
      try { resolve(JSON.parse(String(stdout))); } catch { reject(new Error(`${exe} ${args.join(' ')} did not print JSON`)); }
    });
  });
}

export function parseArgs(argv, known, booleanFlags = []) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i].replace(/^--/, '');
    const isKnown = known.includes(name);
    const isBool = booleanFlags.includes(name);
    if (!argv[i].startsWith('--') || (!isKnown && !isBool)) throw new Error(`unknown argument ${argv[i]}`);
    if (isBool) {
      out[name] = true;
      continue;
    }
    const value = argv[++i];
    if (!value || value.startsWith('--')) throw new Error(`--${name} needs a value`);
    out[name] = value;
  }
  return out;
}
