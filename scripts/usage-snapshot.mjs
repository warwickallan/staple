#!/usr/bin/env node
// Read-only fuel gauge. Local JSON only: no model calls and no network.
// Writes snapshot.json beside its sources, appends one line to usage-history.jsonl, and prints one summary line.
// snapshot.json also carries trend and trendSummary: each pool's use over the last 24h from usage-history.jsonl and
// where that pace leaves it at reset (scripts/usage-trend.mjs). They're informational; the use-first order is unchanged.
//
// anthropic.json is the cache-gauge file: windows[].usedPercent, remainingPercent, resetsAt.
// manual.json is what Warwick types from his apps:
//   { "pools": [ { "pool": "openai", "kind": "seven_day", "remainingPercent": 98,
//       "resetsAt": "2026-12-19T00:00:00.000Z", "fetchedAt": "2026-12-12T14:00:00.000Z" } ] }
// A seven_day (or weekly/week) window stays the headline figure when one is present, and money is worked out from it.
// A five_hour window is shown beside it (fiveHour) because the 5-hour limit is what actually stops Codex (#52).
// Order uses the window that bites first: of the live seven_day and five_hour windows, the one with the least
// percent left (closest to its limit). Its reset time is the ordering clock, so a pool with a nearly spent
// five_hour window sorts ahead of one with a lower seven_day figure but slack five_hour. A five_hour window
// already past its reset is ignored; without a five_hour window the bite is the seven_day, as before. A figure older than
// two hours, or whose reset time has passed, is stale and stays out of the use-first order.
// Nothing read is "unknown". Numbers are never estimated.
// <pool>.json, for any of the six pools, is a reader file in the same shape as anthropic.json, written by
// scripts/usage-readers/ (GH-52, part of #10). It can also carry capacityScope and opaque meteredLimits; a model is
// named only when the provider explicitly reports one. Like anthropic.json, it always beats manual.json, even when stale.
// A confidence containing "untrusted" is shown but kept out of the use-first order, as a stale reading is.
// valueLeftGBP = monthly price / 4.33 * remainingPercent / 100, and only for a weekly window.
// A shorter window keeps its percent and leaves the weekly value unknown.
// Summary order: soonest reset first, then the most money left.
// A free pool keeps its percent and a £0 value, and never ranks above a paid pool that is about to expire.

import {
  appendFileSync, closeSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { trendWithCurrent } from './usage-trend.mjs';

import { checkUsageDir, DEFAULT_USAGE_DIR } from './usage-dir.mjs';
export { DEFAULT_USAGE_DIR };
export const USAGE_HISTORY_FILENAME = 'usage-history.jsonl';
export const DEFAULT_USAGE_HISTORY = join(DEFAULT_USAGE_DIR, USAGE_HISTORY_FILENAME);
export const POOLS = Object.freeze([
  'anthropic', 'openai', 'grok', 'google-gemini', 'google-thirdparty', 'meta-muse',
]);
// Monthly prices, each from the day it began (UTC). Stated prices, not live quotes. When a plan changes, add a line; never
// change an old one, so work done before it keeps the price it had.
// - Marley, 16 Dec 2026: Claude £200, OpenAI £20, Grok £30, Antigravity £80.
// - Warwick, 26 Dec 2026: ChatGPT went from Plus to Pro (£100), and £20 comes off Antigravity (£60).
// Antigravity is ONE plan with two allowances: google-gemini (Gemini) and google-thirdparty (Claude/GPT). The table is per
// pool, so the plan is split in half: adding the two pools gives the plan's price, never twice it. Meta Muse is a free plan.
const FIRST_PRICES = { anthropic: 200, openai: 20, grok: 30, 'google-gemini': 40, 'google-thirdparty': 40, 'meta-muse': 0 };
export const PRICE_CHANGES = Object.freeze([
  Object.freeze({ from: null, prices: Object.freeze(FIRST_PRICES) }),
  Object.freeze({ from: '2026-12-26', prices: Object.freeze({ ...FIRST_PRICES, openai: 100, 'google-gemini': 30, 'google-thirdparty': 30 }) }),
]);
/** The prices now, for anything that has no day of its own. */
export const PRICES_GBP_PER_MONTH = PRICE_CHANGES.at(-1).prices;
/** The prices on a day: a Date or milliseconds. */
export function pricesOn(when) {
  const day = new Date(when).toISOString().slice(0, 10);
  return PRICE_CHANGES.findLast((c) => c.from === null || c.from <= day).prices;
}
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
  return checkUsageDir(dir ?? fallback);
}

export function parseSnapshotArgs(argv, fallbackDir = DEFAULT_USAGE_DIR) {
  let dir = null;
  let historyPath = null;
  let dryRun = false;
  let appendHistory = true;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (arg === '--no-history') {
      appendHistory = false;
      continue;
    }
    if (arg === '--dir' || arg === '--usage-history') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error(`${arg} needs a path`);
      if (arg === '--dir') {
        if (dir) throw new Error('--dir was given twice');
        dir = value;
      } else {
        if (historyPath) throw new Error('--usage-history was given twice');
        historyPath = value;
      }
      continue;
    }
    throw new Error('Invalid command-line arguments');
  }
  const resolvedDir = checkUsageDir(dir ?? fallbackDir);
  return {
    dir: resolvedDir,
    historyPath: checkUsageDir(historyPath ?? join(resolvedDir, USAGE_HISTORY_FILENAME)),
    dryRun,
    appendHistory,
  };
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

function staleAt(fetchedMs, resetMs, now) {
  return fetchedMs === null || now.getTime() - fetchedMs > STALE_AFTER_MS || (resetMs !== null && resetMs <= now.getTime());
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
  const byLeast = (a, b) => a.remainingPercent - b.remainingPercent
    || (a.resetsAt ?? Number.POSITIVE_INFINITY) - (b.resetsAt ?? Number.POSITIVE_INFINITY);
  candidates.sort(byLeast);
  const fiveHour = usable.filter(window => window.kind.toLowerCase() === 'five_hour').sort(byLeast)[0] ?? null;
  return { ...candidates[0], fiveHour };
}

function weeklyValue(kind, pricePerMonth, remainingPercent) {
  if (!WEEKLY_KINDS.has(String(kind).toLowerCase())) return 'unknown';
  return valueLeftGBP(pricePerMonth, remainingPercent);
}

function readingFrom(input, now) {
  const fetchedMs = instant(input.fetchedAt);
  const resetMs = typeof input.resetsAt === 'number' ? input.resetsAt : instant(input.resetsAt);
  const hoursToReset = resetMs === null ? 'unknown' : Math.round(((resetMs - now.getTime()) / 3600000) * 100) / 100;
  // A five_hour window already past its reset has rolled over, so it is not shown and cannot bite.
  const five = input.fiveHour;
  const fiveMs = five?.resetsAt ?? null;
  const fiveLive = five && (fiveMs === null || fiveMs > now.getTime());
  const fiveHour = fiveLive ? {
    remainingPercent: five.remainingPercent,
    resetsAt: fiveMs === null ? 'unknown' : new Date(fiveMs).toISOString(),
    hoursToReset: fiveMs === null ? 'unknown' : Math.round(((fiveMs - now.getTime()) / 3600000) * 100) / 100,
  } : 'unknown';
  const fiveBites = fiveLive && input.window !== 'five_hour' && five.remainingPercent < input.remainingPercent;
  return {
    pool: input.pool,
    remainingPercent: input.remainingPercent,
    resetsAt: resetMs === null ? 'unknown' : new Date(resetMs).toISOString(),
    source: input.source,
    fetchedAt: fetchedMs === null ? 'unknown' : new Date(fetchedMs).toISOString(),
    confidence: input.confidence,
    capacityScope: input.capacityScope ?? 'unknown',
    meteredLimits: input.meteredLimits ?? 'unknown',
    stale: staleAt(fetchedMs, resetMs, now),
    window: input.window,
    priceGBPPerMonth: pricesOn(now)[input.pool],
    valueLeftGBP: weeklyValue(input.window, pricesOn(now)[input.pool], input.remainingPercent),
    hoursToReset,
    fiveHour,
    bites: fiveBites ? 'five_hour' : input.window,
    bitesHoursToReset: fiveBites ? fiveHour.hoursToReset : hoursToReset,
    ...(input.resetCredits ? { resetCredits: input.resetCredits } : {}),
  };
}

// Provider-granted free resets (Codex rateLimitResetCredits, see usage-readers/codex.mjs). Counts and times only; a
// credit is not a window and never changes remainingPercent or the use-first order.
function resetCreditsFrom(raw) {
  if (!isObject(raw) || !Number.isInteger(raw.available) || raw.available < 0) return null;
  const credits = Array.isArray(raw.credits) ? raw.credits.flatMap((c) => {
    if (!isObject(c)) return [];
    const at = (v) => (instant(v) === null ? 'unknown' : new Date(instant(v)).toISOString());
    return [{
      type: token(c.type, /^[a-z0-9_-]{1,40}$/i, 'unknown'),
      status: token(c.status, /^[a-z0-9_-]{1,40}$/i, 'unknown'),
      title: token(c.title, /^[\w ()+.,:-]{1,80}$/, ''),
      grantedAt: at(c.grantedAt),
      expiresAt: at(c.expiresAt),
    }];
  }) : [];
  return { available: raw.available, credits };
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
  const defaults = FILE_DEFAULTS[pool] ?? { source: 'reader', confidence: 'unknown' };
  const source = token(doc.source, /^[a-z0-9][a-z0-9._-]{0,80}$/i, defaults.source);
  const confidence = token(doc.confidence, /^[a-z0-9-]{1,80}$/i, defaults.confidence);
  const poolFetchedMs = instant(doc.fetchedAt);
  const capacityScope = isObject(doc.capacityScope) && doc.capacityScope.kind === 'shared'
    ? {
      kind: 'shared',
      id: token(doc.capacityScope.id, /^[a-z0-9_-]{1,80}$/i, 'unknown'),
      group: token(doc.capacityScope.group, /^[a-z0-9][a-z0-9 -]{0,80}$/i, 'unknown'),
      model: token(doc.capacityScope.model, /^[a-z0-9._-]{1,80}$/i, 'unknown'),
      bucketIds: Array.isArray(doc.capacityScope.bucketIds)
        ? doc.capacityScope.bucketIds.filter(id => typeof id === 'string' && /^[a-z0-9._-]{1,100}$/i.test(id))
        : [],
    }
    : 'unknown';
  const meteredLimits = Array.isArray(doc.meteredLimits)
    ? doc.meteredLimits.flatMap((limit) => {
      if (!isObject(limit) || !token(limit.id, /^[a-z0-9._-]{1,100}$/i, '')) return [];
      const windows = Array.isArray(limit.windows) ? limit.windows.flatMap((item) => {
        if (!isObject(item)) return [];
        const remainingPercent = remainingOf(item);
        if (remainingPercent === null) return [];
        return [{
          kind: token(item.kind, /^[a-z0-9_-]{1,40}$/i, 'unknown'),
          remainingPercent,
          resetsAt: instant(item.resetsAt) === null ? 'unknown' : new Date(instant(item.resetsAt)).toISOString(),
        }];
      }) : [];
      const limitSource = token(limit.source, /^[a-z0-9][a-z0-9._-]{0,80}$/i, source);
      const limitConfidence = token(limit.confidence, /^[a-z0-9-]{1,80}$/i, confidence);
      const fetchedMs = instant(limit.fetchedAt) ?? poolFetchedMs;
      const limitFetchedAt = fetchedMs === null ? 'unknown' : new Date(fetchedMs).toISOString();
      const liveWindow = windows.some(item => instant(item.resetsAt) === null || instant(item.resetsAt) > now.getTime());
      return windows.length ? [{
        id: limit.id,
        model: token(limit.model, /^[a-z0-9._-]{1,100}$/i, 'unknown'),
        windows,
        source: limitSource,
        confidence: limitConfidence,
        fetchedAt: limitFetchedAt,
        stale: staleAt(fetchedMs, null, now) || !liveWindow,
      }] : [];
    })
    : 'unknown';
  if (!window) {
    if (meteredLimits === 'unknown' || !meteredLimits.length) return null;
    const fetchedMs = poolFetchedMs;
    return {
      ...unknownPool(pool, now),
      source,
      fetchedAt: fetchedMs === null ? 'unknown' : new Date(fetchedMs).toISOString(),
      confidence,
      stale: staleAt(fetchedMs, null, now),
      capacityScope,
      meteredLimits,
    };
  }
  return readingFrom({
    pool,
    remainingPercent: window.remainingPercent,
    resetsAt: window.resetsAt,
    source,
    fetchedAt: doc.fetchedAt,
    confidence,
    capacityScope,
    meteredLimits,
    window: window.kind,
    fiveHour: window.fiveHour,
    resetCredits: resetCreditsFrom(doc.resetCredits),
  }, now);
}

// A reader file always wins over manual.json, even when stale: a hand-typed figure never replaces a read one
// (the same rule anthropic.json has always had).
// The one exception: a reader file with metered buckets but no shared window reads 'unknown'; a manual reading
// for that pool wins, and the file's metered limits ride along on it.
function chooseReading(fromFile, fromManual) {
  if (fromFile && fromManual && fromFile.remainingPercent === 'unknown') {
    return { ...fromManual, capacityScope: fromFile.capacityScope, meteredLimits: fromFile.meteredLimits };
  }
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
      fiveHour: window.fiveHour,
    }, now));
  }
  return found;
}

function unknownPool(pool, now) {
  return {
    pool,
    remainingPercent: 'unknown',
    resetsAt: 'unknown',
    source: 'unknown',
    fetchedAt: 'unknown',
    confidence: 'unknown',
    capacityScope: 'unknown',
    meteredLimits: 'unknown',
    stale: false,
    window: 'unknown',
    priceGBPPerMonth: pricesOn(now)[pool],
    valueLeftGBP: 'unknown',
    hoursToReset: 'unknown',
    fiveHour: 'unknown',
    bites: 'unknown',
    bitesHoursToReset: 'unknown',
  };
}

function group(pool) {
  // An empty pool has nothing to use first, however soon it resets. That includes an empty five_hour window.
  if (pool.stale || untrusted(pool) || pool.remainingPercent === 0 || pool.fiveHour?.remainingPercent === 0) return 2;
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
    // Order by when the window that bites first resets (see the header).
    const aHours = typeof a.bitesHoursToReset === 'number' ? a.bitesHoursToReset : a.hoursToReset;
    const bHours = typeof b.bitesHoursToReset === 'number' ? b.bitesHoursToReset : b.hoursToReset;
    if (aHours !== bHours) return aHours - bHours;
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
    const five = pool.fiveHour !== 'unknown' && pool.window !== 'five_hour'
      ? ` 5h ${pool.fiveHour.remainingPercent}% left, ${typeof pool.fiveHour.hoursToReset === 'number' ? hours(pool.fiveHour.hoursToReset) + 'h' : 'reset unknown'}`
      : '';
    const credits = pool.resetCredits?.available > 0
      ? ` +${pool.resetCredits.available} reset credit${pool.resetCredits.available === 1 ? '' : 's'}`
      : '';
    return `${pool.pool} ${money}, ${reset} (${pool.remainingPercent}%, ${age})${five}${credits}`;
  }).join('; ');
}

export function buildSnapshot({ dir, now }) {
  if (typeof dir !== 'string' || dir === '') throw new Error('dir is required');
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new Error('now must be a valid Date');
  const manual = manualReadings(readJson(dir, 'manual.json'), now);
  const rows = POOLS.map((pool, index) => ({
    ...(chooseReading(poolFileReading(readJson(dir, `${pool}.json`), pool, now), manual.get(pool)) ?? unknownPool(pool, now)),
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

function roundPercent(value) {
  return Math.round(value * 10000) / 10000;
}

export function buildHistoryEntry(snapshot) {
  if (!isObject(snapshot)) throw new Error('snapshot must be an object');
  const rawTs = typeof snapshot.generatedAt === 'string' && snapshot.generatedAt
    ? snapshot.generatedAt
    : (typeof snapshot.timestamp === 'string' && snapshot.timestamp ? snapshot.timestamp : null);
  const tsMs = instant(rawTs);
  if (tsMs === null) throw new Error('snapshot must have a valid timestamp');
  const timestamp = new Date(tsMs).toISOString();
  const sourcePools = Array.isArray(snapshot.pools) ? snapshot.pools : [];
  const pools = [];
  for (const item of sourcePools) {
    if (!isObject(item) || typeof item.pool !== 'string' || !POOLS.includes(item.pool)) continue;
    const remaining = finite(item.remainingPercent);
    const used = finite(item.usedPercent);
    let remainingPercent = null;
    let usedPercent = null;
    if (remaining !== null && remaining >= 0 && remaining <= 100) {
      remainingPercent = roundPercent(remaining);
      usedPercent = used !== null && used >= 0 && used <= 100 && Math.abs(used + remaining - 100) <= 0.05
        ? roundPercent(used)
        : roundPercent(100 - remainingPercent);
    } else if (used !== null && used >= 0 && used <= 100) {
      usedPercent = roundPercent(used);
      remainingPercent = roundPercent(100 - usedPercent);
    }
    if (usedPercent === null) continue;
    const window = typeof item.window === 'string' && item.window !== '' ? item.window : 'unknown';
    const resetMs = typeof item.resetsAt === 'number' ? item.resetsAt : instant(item.resetsAt);
    pools.push({
      pool: item.pool,
      usedPercent,
      remainingPercent,
      window,
      resetsAt: resetMs === null ? null : new Date(resetMs).toISOString(),
    });
  }
  return { timestamp, pools };
}

function needsLeadingNewline(filePath) {
  let fd;
  try {
    const st = statSync(filePath);
    if (st.isDirectory()) throw new Error(`Cannot append usage history: ${filePath} is a directory`);
    if (st.size === 0) return false;
    fd = openSync(filePath, 'r');
    const buf = Buffer.alloc(1);
    readSync(fd, buf, 0, 1, st.size - 1);
    return buf[0] !== 0x0a;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function appendUsageHistory(historyPath, snapshot) {
  if (typeof historyPath !== 'string' || historyPath.trim() === '') {
    throw new Error('historyPath is required');
  }
  const entry = buildHistoryEntry(snapshot);
  const line = JSON.stringify(entry);
  mkdirSync(dirname(historyPath), { recursive: true });
  const prefix = needsLeadingNewline(historyPath) ? '\n' : '';
  appendFileSync(historyPath, `${prefix}${line}\n`, { encoding: 'utf8', flag: 'a' });
  return entry;
}

export function writeSnapshot({
  dir,
  snapshot,
  historyPath = join(dir, USAGE_HISTORY_FILENAME),
  appendHistory = true,
  dryRun = false,
}) {
  if (typeof dir !== 'string' || dir === '') throw new Error('dir is required');
  const resolvedHistory = appendHistory ? historyPath : null;
  const entry = appendHistory ? buildHistoryEntry(snapshot) : null;
  if (dryRun) {
    return {
      snapshotPath: join(dir, 'snapshot.json'),
      historyPath: resolvedHistory,
      entry,
      written: false,
    };
  }
  mkdirSync(dir, { recursive: true });
  const snapshotPath = join(dir, 'snapshot.json');
  writeFileSync(snapshotPath, `${JSON.stringify(snapshot, null, 2)}\n`);
  if (appendHistory) appendUsageHistory(resolvedHistory, snapshot);
  return {
    snapshotPath,
    historyPath: resolvedHistory,
    entry,
    written: true,
  };
}

export function runSnapshot(argv, { now = new Date(), log = console.log } = {}) {
  const { dir, historyPath, dryRun, appendHistory } = parseSnapshotArgs(argv);
  const snapshot = buildSnapshot({ dir, now });
  Object.assign(snapshot, trendWithCurrent(historyPath, buildHistoryEntry(snapshot), now));
  const writeResult = writeSnapshot({ dir, snapshot, historyPath, appendHistory, dryRun });
  log(snapshot.summary);   // still one line: the trend is in snapshot.json (trend, trendSummary), and read-all prints it
  return { snapshot, ...writeResult };
}

function main() {
  try {
    runSnapshot(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Usage snapshot failed');
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
