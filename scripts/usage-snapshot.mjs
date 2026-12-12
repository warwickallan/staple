#!/usr/bin/env node
// Read-only fuel gauge. Local JSON only: no model calls and no network.
// Writes snapshot.json beside its sources and prints one summary line.
//
// anthropic.json is the cache-gauge file: windows[].usedPercent, remainingPercent, resetsAt.
// manual.json is what Warwick types from his apps:
//   { "pools": [ { "pool": "openai", "kind": "seven_day", "remainingPercent": 98,
//       "resetsAt": "2026-12-19T00:00:00.000Z", "fetchedAt": "2026-12-12T14:00:00.000Z" } ] }
// A seven_day (or weekly/week) window wins when one is present. A figure older than
// two hours, or whose reset time has passed, is stale and stays out of the use-first order.
// Nothing read is "unknown". Numbers are never estimated.
// <pool>.json, for any of the six pools, is a reader file in the same shape as anthropic.json, written by
// scripts/usage-readers/ (GH-52, part of #10). Like anthropic.json, it always beats manual.json, even when stale.
// A confidence containing "untrusted" is shown but kept out of the use-first order, as a stale reading is.
// valueLeftGBP = monthly price / 4.33 * remainingPercent / 100, and only for a weekly window.
// A shorter window keeps its percent and leaves the weekly value unknown.
// Summary order: soonest reset first, then the most money left.
// A free pool keeps its percent and a £0 value, and never ranks above a paid pool that is about to expire.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_USAGE_DIR = 'C:\\ClaudeStuff\\Shared\\usage';
export const POOLS = Object.freeze([
  'anthropic', 'openai', 'grok', 'google-gemini', 'google-thirdparty', 'meta-muse',
]);
// Monthly prices from the GH-52 brief. £20 is the stated approximate price, not a live quote.
// Meta Muse is a free plan.
export const PRICES_GBP_PER_MONTH = Object.freeze({
  anthropic: 200,
  openai: 20,
  grok: 20,
  'google-gemini': 20,
  'google-thirdparty': 20,
  'meta-muse': 0,
});
export const STALE_AFTER_MS = 2 * 60 * 60 * 1000;
export const WEEKS_PER_MONTH = 4.33;
const MAX_SOURCE_CHARS = 256 * 1024;
const WEEKLY_KINDS = new Set(['seven_day', 'weekly', 'week']);
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

export function valueLeftGBP(pricePerMonth, remainingPercent) {
  const pence = Math.round((pricePerMonth / WEEKS_PER_MONTH) * (remainingPercent / 100) * 100);
  return pence / 100;
}

export function usageDir(argv, fallback = DEFAULT_USAGE_DIR) {
  let dir = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== '--dir') throw new Error('Invalid command-line arguments');
    const value = argv[++i];
    if (!value || value.startsWith('--')) throw new Error('--dir needs a path');
    if (dir) throw new Error('--dir was given twice');
    dir = value;
  }
  return dir ?? fallback;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function instant(value) {
  if (typeof value !== 'string' || !ISO_INSTANT.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function token(value, pattern, fallback) {
  return typeof value === 'string' && pattern.test(value) ? value : fallback;
}

function readJson(dir, name) {
  let text;
  try {
    text = readFileSync(join(dir, name), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new Error(`Cannot read ${name}`);
  }
  if (text.length > MAX_SOURCE_CHARS) throw new Error(`${name} is too large`);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${name} is not valid JSON`);
  }
}

function remainingOf(window) {
  if (!isObject(window)) return null;
  const remaining = finite(window.remainingPercent);
  const used = finite(window.usedPercent);
  let value = null;
  if (remaining !== null && used !== null) {
    if (Math.abs(used + remaining - 100) > 0.05) return null;
    value = remaining;
  } else if (remaining !== null) value = remaining;
  else if (used !== null) value = 100 - used;
  if (value === null || value < 0 || value > 100) return null;
  return Math.round(value * 10000) / 10000;
}

function pickWindow(windows) {
  const usable = [];
  for (const window of windows) {
    const remainingPercent = remainingOf(window);
    if (remainingPercent === null) continue;
    const kind = token(window.kind, /^[a-z0-9_-]{1,40}$/i, 'unknown');
    usable.push({ kind, remainingPercent, resetsAt: instant(window.resetsAt) });
  }
  if (!usable.length) return null;
  const weekly = usable.filter(window => WEEKLY_KINDS.has(window.kind.toLowerCase()));
  const candidates = weekly.length ? weekly : usable;
  candidates.sort((a, b) => a.remainingPercent - b.remainingPercent
    || (a.resetsAt ?? Number.POSITIVE_INFINITY) - (b.resetsAt ?? Number.POSITIVE_INFINITY));
  return candidates[0];
}

function weeklyValue(kind, pricePerMonth, remainingPercent) {
  if (!WEEKLY_KINDS.has(String(kind).toLowerCase())) return 'unknown';
  return valueLeftGBP(pricePerMonth, remainingPercent);
}

function readingFrom(input, now) {
  const fetchedMs = instant(input.fetchedAt);
  const resetMs = typeof input.resetsAt === 'number' ? input.resetsAt : instant(input.resetsAt);
  const expired = resetMs !== null && resetMs <= now.getTime();
  return {
    pool: input.pool,
    remainingPercent: input.remainingPercent,
    resetsAt: resetMs === null ? 'unknown' : new Date(resetMs).toISOString(),
    source: input.source,
    fetchedAt: fetchedMs === null ? 'unknown' : new Date(fetchedMs).toISOString(),
    confidence: input.confidence,
    stale: fetchedMs === null || now.getTime() - fetchedMs > STALE_AFTER_MS || expired,
    window: input.window,
    priceGBPPerMonth: PRICES_GBP_PER_MONTH[input.pool],
    valueLeftGBP: weeklyValue(input.window, PRICES_GBP_PER_MONTH[input.pool], input.remainingPercent),
    hoursToReset: resetMs === null ? 'unknown' : Math.round(((resetMs - now.getTime()) / 3600000) * 100) / 100,
  };
}

const FILE_DEFAULTS = Object.freeze({
  anthropic: { source: 'claude-code-rate-limits', confidence: 'provider-reported' },
});

function poolFileReading(doc, pool, now) {
  if (doc === null) return null;
  const name = `${pool}.json`;
  if (!isObject(doc)) throw new Error(`${name} is not an object`);
  if (doc.pool !== undefined && doc.pool !== pool) return null;
  if (!Array.isArray(doc.windows)) throw new Error(`${name} has no windows`);
  const window = pickWindow(doc.windows);
  if (!window) return null;
  const defaults = FILE_DEFAULTS[pool] ?? { source: 'reader', confidence: 'unknown' };
  return readingFrom({
    pool,
    remainingPercent: window.remainingPercent,
    resetsAt: window.resetsAt,
    source: token(doc.source, /^[a-z0-9][a-z0-9._-]{0,80}$/i, defaults.source),
    fetchedAt: doc.fetchedAt,
    confidence: token(doc.confidence, /^[a-z0-9-]{1,80}$/i, defaults.confidence),
    window: window.kind,
  }, now);
}

// A reader file always wins over manual.json, even when stale: a hand-typed figure never replaces a read one
// (the same rule anthropic.json has always had).
function chooseReading(fromFile, fromManual) {
  return fromFile ?? fromManual ?? null;
}

function untrusted(pool) {
  return /untrusted/i.test(String(pool.confidence));
}

function manualReadings(doc, now) {
  const found = new Map();
  if (doc === null) return found;
  if (!isObject(doc) || !Array.isArray(doc.pools)) throw new Error('manual.json needs a pools array');
  for (const entry of doc.pools) {
    if (!isObject(entry) || typeof entry.pool !== 'string' || !POOLS.includes(entry.pool)) {
      throw new Error('manual.json has a pool that is not one of the six');
    }
    if (found.has(entry.pool)) throw new Error(`manual.json lists ${entry.pool} more than once`);
    const window = pickWindow([entry]);
    if (!window) throw new Error(`manual.json ${entry.pool} has no remaining percent`);
    found.set(entry.pool, readingFrom({
      pool: entry.pool,
      remainingPercent: window.remainingPercent,
      resetsAt: window.resetsAt,
      source: token(entry.source, /^[a-z0-9][a-z0-9._-]{0,80}$/i, 'manual'),
      fetchedAt: entry.fetchedAt ?? doc.fetchedAt,
      confidence: token(entry.confidence, /^[a-z0-9-]{1,80}$/i, 'manual-entry'),
      window: window.kind,
    }, now));
  }
  return found;
}

function unknownPool(pool) {
  return {
    pool,
    remainingPercent: 'unknown',
    resetsAt: 'unknown',
    source: 'unknown',
    fetchedAt: 'unknown',
    confidence: 'unknown',
    stale: false,
    window: 'unknown',
    priceGBPPerMonth: PRICES_GBP_PER_MONTH[pool],
    valueLeftGBP: 'unknown',
    hoursToReset: 'unknown',
  };
}

function group(pool) {
  // An empty pool has nothing to use first, however soon it resets.
  if (pool.stale || untrusted(pool) || pool.remainingPercent === 0) return 2;
  const hours = typeof pool.hoursToReset === 'number' && pool.hoursToReset > 0;
  const value = typeof pool.valueLeftGBP === 'number';
  if (hours && value) return 0;
  if (value) return 1;
  return 2;
}

function compareRows(a, b) {
  const byGroup = group(a) - group(b);
  if (byGroup) return byGroup;
  if (group(a) === 0) {
    // £0 is still a value, so a free plan stays in this group, but it must not
    // jump a paid pool whose reset is still ahead.
    const aFree = a.priceGBPPerMonth === 0;
    const bFree = b.priceGBPPerMonth === 0;
    if (aFree !== bFree) return aFree ? 1 : -1;
    if (a.hoursToReset !== b.hoursToReset) return a.hoursToReset - b.hoursToReset;
  }
  if (group(a) < 2 && a.valueLeftGBP !== b.valueLeftGBP) return b.valueLeftGBP - a.valueLeftGBP;
  return a.index - b.index;
}

export function formatSummary(snapshot) {
  const hours = value => value.toFixed(2).replace(/\.00$/, '').replace(/(\.\d)0$/, '$1');
  return snapshot.pools.map(pool => {
    if (typeof pool.remainingPercent !== 'number') return `${pool.pool} unknown`;
    const reset = typeof pool.hoursToReset === 'number' ? `${hours(pool.hoursToReset)}h` : 'reset unknown';
    const age = (pool.stale ? 'stale' : 'fresh') + (untrusted(pool) ? ', untrusted' : '');
    const money = typeof pool.valueLeftGBP === 'number' ? `£${pool.valueLeftGBP.toFixed(2)} left` : 'value unknown';
    return `${pool.pool} ${money}, ${reset} (${pool.remainingPercent}%, ${age})`;
  }).join('; ');
}

export function buildSnapshot({ dir, now }) {
  if (typeof dir !== 'string' || dir === '') throw new Error('dir is required');
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new Error('now must be a valid Date');
  const manual = manualReadings(readJson(dir, 'manual.json'), now);
  const rows = POOLS.map((pool, index) => ({
    ...(chooseReading(poolFileReading(readJson(dir, `${pool}.json`), pool, now), manual.get(pool)) ?? unknownPool(pool)),
    index,
  }));
  rows.sort(compareRows);
  const snapshot = {
    generatedAt: now.toISOString(),
    staleAfterHours: STALE_AFTER_MS / 3600000,
    pools: rows.map(({ index, ...pool }) => pool),
  };
  snapshot.summary = formatSummary(snapshot);
  return snapshot;
}

function main() {
  try {
    const dir = usageDir(process.argv.slice(2));
    const snapshot = buildSnapshot({ dir, now: new Date() });
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'snapshot.json'), `${JSON.stringify(snapshot, null, 2)}\n`);
    console.log(snapshot.summary);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Usage snapshot failed');
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
