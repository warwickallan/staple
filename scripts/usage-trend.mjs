#!/usr/bin/env node
// Daily usage trend from usage-history.jsonl (GH-52, option B). Local JSON only: no model calls, no network, never writes.
//
// For each pool: how much of its window was used in the last 24 hours, and where that pace leaves it at reset.
//   anthropic +6%/24h, ~47% left at reset (6.2d)
//   grok +40%/24h (over 10h), runs out in ~9h, before reset (15h)
//   openai +12%/24h, ~30% left at reset (2.1d) [as of 26h ago]
// Countdowns run from the newest sample, so when that sample is an hour old or more the line says how old: a stale
// history file then can't pass for a current figure. The JSON has sampleAt and sampleAgeHours for every pool.
// Only rows from the pool's current quota period count (same window, resetsAt within 10 minutes of the newest row's), so a
// reset never reads as negative use. The span must be at least MIN_SPAN_HOURS; a shorter or missing span is
// "no trend yet". The pace is the average over the span (up to 24h), projected linearly to the reset.
// Nothing is guessed: a pool with no history, no reset time or too short a span says so.
//
//   node scripts/usage-trend.mjs [--dir <usage dir>] [--usage-history <path>] [--json]
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEFAULT_USAGE_DIR, POOLS, USAGE_HISTORY_FILENAME } from './usage-snapshot.mjs';
import { checkUsageDir } from './usage-dir.mjs';

export const TREND_WINDOW_HOURS = 24;
export const MIN_SPAN_HOURS = 1;
export const SAME_RESET_MS = 10 * 60 * 1000;
const HOUR_MS = 3600 * 1000;

const finite = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const instant = (v) => { const ms = typeof v === 'string' ? Date.parse(v) : NaN; return Number.isFinite(ms) ? ms : null; };

// Parse usage-history.jsonl text. Bad lines are skipped, never fatal.
export function parseHistory(text) {
  const out = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const ts = instant(row?.timestamp);
    if (ts === null || !Array.isArray(row.pools)) continue;
    out.push({ ts, pools: row.pools });
  }
  return out.sort((a, b) => a.ts - b.ts);
}

export function readHistory(path) {
  try { return parseHistory(readFileSync(path, 'utf8')); } catch (e) { if (e?.code === 'ENOENT') return []; throw e; }
}

// One pool's readings as { ts, used, remaining, window, resetMs }, oldest first.
function readingsFor(history, pool) {
  const out = [];
  for (const row of history) {
    const p = row.pools.find((x) => x && x.pool === pool);
    const used = finite(p?.usedPercent);
    const remaining = finite(p?.remainingPercent);
    if (used === null || remaining === null) continue;
    out.push({ ts: row.ts, used, remaining, window: typeof p.window === 'string' ? p.window : 'unknown', resetMs: instant(p.resetsAt) });
  }
  return out;
}

export function poolTrend(history, pool, now = new Date()) {
  const nowMs = now.getTime();
  const all = readingsFor(history, pool).filter((r) => r.ts <= nowMs);
  if (!all.length) return { pool, status: 'no-history' };
  const latest = all[all.length - 1];
  const sample = { sampleAt: new Date(latest.ts).toISOString(), sampleAgeHours: round((nowMs - latest.ts) / HOUR_MS, 2) };
  if (latest.resetMs === null) return { pool, status: 'no-reset', remainingPercent: latest.remaining, ...sample };
  // Current quota period only: the same window and the same reset as the newest reading. Readers report the reset
  // with jitter (Hermes: 16:00:00.215 then 16:00:00.285), so resets within SAME_RESET_MS count as one period.
  const period = all.filter((r) => r.window === latest.window && r.resetMs !== null && Math.abs(r.resetMs - latest.resetMs) <= SAME_RESET_MS);
  const since = latest.ts - TREND_WINDOW_HOURS * HOUR_MS;
  const base = period.find((r) => r.ts >= since);
  const spanHours = (latest.ts - base.ts) / HOUR_MS;
  const hoursToReset = Math.max(0, (latest.resetMs - latest.ts) / HOUR_MS);
  if (spanHours < MIN_SPAN_HOURS) {
    return { pool, status: 'too-short', remainingPercent: latest.remaining, hoursToReset: round(hoursToReset, 2), spanHours: round(spanHours, 2), ...sample };
  }
  const usedInSpan = Math.max(0, latest.used - base.used);   // usage within one period never goes down; treat noise as 0
  const perHour = usedInSpan / spanHours;
  const per24h = perHour * 24;
  const projected = latest.remaining - perHour * hoursToReset;
  const runsOut = projected < 0 && perHour > 0;
  return {
    pool,
    status: 'ok',
    window: latest.window,
    spanHours: round(spanHours, 2),
    usedPer24h: round(per24h, 1),
    remainingPercent: latest.remaining,
    hoursToReset: round(hoursToReset, 2),
    projectedRemainingAtReset: runsOut ? 0 : round(Math.min(100, projected), 1),
    runsOutInHours: runsOut ? round(latest.remaining / perHour, 1) : null,
    ...sample,
  };
}

export const STALE_SAMPLE_HOURS = 1;
// " [as of 26h ago]" when the newest sample is STALE_SAMPLE_HOURS old or more: the countdowns run from that sample.
const asOf = (t) => (typeof t.sampleAgeHours === 'number' && t.sampleAgeHours >= STALE_SAMPLE_HOURS ? ` [as of ${span(t.sampleAgeHours)} ago]` : '');

const round = (v, d) => Math.round(v * 10 ** d) / 10 ** d;

export function usageTrend(history, now = new Date(), pools = POOLS) {
  return pools.map((pool) => poolTrend(history, pool, now));
}

const span = (h) => (h >= 48 ? `${round(h / 24, 1)}d` : `${round(h, 1)}h`);

export function formatTrend(trends) {
  return trends.map((t) => {
    if (t.status === 'no-history') return `${t.pool} no trend`;
    if (t.status === 'no-reset') return `${t.pool} no trend (reset unknown)${asOf(t)}`;
    if (t.status === 'too-short') return `${t.pool} no trend yet (${span(t.spanHours)} of history)${asOf(t)}`;
    // Under a full day of history the pace is an extrapolation, so say how long it was measured over.
    const pace = `+${t.usedPer24h}%/24h${t.spanHours < TREND_WINDOW_HOURS ? ` (over ${span(t.spanHours)})` : ''}`;
    if (t.runsOutInHours !== null) return `${t.pool} ${pace}, runs out in ~${span(t.runsOutInHours)}, before reset (${span(t.hoursToReset)})${asOf(t)}`;
    return `${t.pool} ${pace}, ~${t.projectedRemainingAtReset}% left at reset (${span(t.hoursToReset)})${asOf(t)}`;
  }).join('; ');
}

// The trend for a snapshot about to be written: the history so far plus this run's own row (not yet appended).
export function trendWithCurrent(historyPath, currentEntry, now) {
  const history = historyPath ? readHistory(historyPath) : [];
  const ts = instant(currentEntry?.timestamp);
  if (ts !== null && Array.isArray(currentEntry.pools) && !history.some((r) => r.ts === ts)) history.push({ ts, pools: currentEntry.pools });
  history.sort((a, b) => a.ts - b.ts);
  const trend = usageTrend(history, now);
  return { trend, trendSummary: formatTrend(trend) };
}

function main(argv) {
  let dir = DEFAULT_USAGE_DIR, historyPath = null, json = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dir') dir = argv[++i];
    else if (argv[i] === '--usage-history') historyPath = argv[++i];
    else if (argv[i] === '--json') json = true;
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  const trend = usageTrend(readHistory(checkUsageDir(historyPath ?? join(checkUsageDir(dir), USAGE_HISTORY_FILENAME))), new Date());
  console.log(json ? JSON.stringify(trend, null, 2) : formatTrend(trend));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exitCode = 2; }
}
