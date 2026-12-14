#!/usr/bin/env node
// Run every usage reader once, then rebuild snapshot.json and append usage-history.jsonl (GH-52, part of #10).
// A reader that fails writes nothing, and that pool keeps whatever manual.json says, or stays unknown. One failure never
// stops the others. Exit code 0 if at least one reader really ran and succeeded (a skipped fallback doesn't count), 1 if
// none did.
//   node scripts/usage-readers/read-all.mjs [--dir <usage dir>] [--usage-history <path>] [--no-history] [--dry-run]
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildHistoryEntry, buildSnapshot, STALE_AFTER_MS, USAGE_HISTORY_FILENAME, writeSnapshot } from '../usage-snapshot.mjs';
import { trendWithCurrent } from '../usage-trend.mjs';
import { readAntigravity } from './antigravity.mjs';
import { readOpenAI } from './codex.mjs';
import { readGrok } from './grok.mjs';
import { HERMES_SOURCE, readHermes } from './hermes.mjs';
import { DEFAULT_USAGE_DIR, parseArgs, windowFrom, writeReading } from './lib.mjs';
import { checkUsageDir } from '../usage-dir.mjs';

// Antigravity is NOT in the default set (PR 65 review, finding 1). The reader's "no model turn" check runs on agy's output,
// after `agy usage` has already run, so it can't stop a billable call. It stays out until someone proves that the
// installed `agy usage` makes no model call. Until then it runs only when asked for: --with antigravity.
export const READERS = Object.freeze([
  ['openai', readOpenAI],
  ['grok', readGrok],
]);
export const OPTIONAL_READERS = Object.freeze({ antigravity: readAntigravity });

// Fallbacks write a pool another source owns, and run only when that source's file isn't usable. Hermes is on Warwick's
// same Claude plan, so `hermes usage` stands in for anthropic.json only when the main one is missing, unreadable or stale.
export const FALLBACK_READERS = Object.freeze([
  ['hermes', readHermes, (dir, now) => !mainAnthropicUsable(dir, now)],
]);

// The main anthropic.json is usable when it parses, isn't our own Hermes fallback, is no older than the snapshot's stale
// limit, and has a valid seven_day window (a usable percentage and a parseable resetsAt) that hasn't reset yet.
// A fresh fetchedAt alone isn't enough: missing or malformed windows mean Hermes stands in.
export function mainAnthropicUsable(dir, now = new Date()) {
  let doc;
  try { doc = JSON.parse(readFileSync(join(dir, 'anthropic.json'), 'utf8')); } catch { return false; }
  if (!doc || doc.source === HERMES_SOURCE) return false;
  const fetchedMs = Date.parse(doc.fetchedAt);
  if (!Number.isFinite(fetchedMs) || now.getTime() - fetchedMs > STALE_AFTER_MS) return false;
  const week = Array.isArray(doc.windows) ? doc.windows.find(w => w && typeof w === 'object' && w.kind === 'seven_day') : null;
  if (!week || !windowFrom(week)) return false;
  const resetMs = typeof week.resetsAt === 'string' ? Date.parse(week.resetsAt) : NaN;
  return Number.isFinite(resetMs) && resetMs > now.getTime();
}

// Exit 0 only when at least one reader really ran and succeeded. A skipped fallback isn't a success.
export function exitCodeFor(results) {
  return results.some(r => r.ok && !r.skipped) ? 0 : 1;
}

export async function readAll(dir, readers = READERS, { fallbacks = FALLBACK_READERS, now = () => new Date(), write = true } = {}) {
  const results = [];
  const run = async (name, read) => {
    try {
      const docs = [].concat(await read());
      for (const doc of docs) {
        results.push({ name, pool: doc.pool, ok: true, file: write ? writeReading(dir, doc) : null });
      }
    } catch (e) { results.push({ name, ok: false, error: e.message }); }
  };
  for (const [name, read] of readers) await run(name, read);
  for (const [name, read, needed] of fallbacks) {
    if (needed(dir, now())) await run(name, read);
    else results.push({ name, ok: true, skipped: true });
  }
  return results;
}

export async function runReadAll(argv, {
  readers = READERS,
  optionalReaders = OPTIONAL_READERS,
  fallbacks = FALLBACK_READERS,
  now = new Date(),
  log = console.log,
} = {}) {
  const a = parseArgs(argv, ['dir', 'with', 'usage-history'], ['dry-run', 'no-history']);
  const dir = checkUsageDir(a.dir ?? DEFAULT_USAGE_DIR);
  if (a['usage-history']) checkUsageDir(a['usage-history']);
  const extra = a.with ? a.with.split(',').map((n) => {
    if (!optionalReaders[n]) throw new Error(`--with knows only: ${Object.keys(optionalReaders).join(', ')}`);
    return [n, optionalReaders[n]];
  }) : [];
  const dryRun = Boolean(a['dry-run']);
  const appendHistory = !a['no-history'];
  const results = await readAll(dir, [...readers, ...extra], { fallbacks, now: () => now, write: !dryRun });
  for (const r of results) log(r.skipped ? `skip ${r.name}: main reading is fresh` : r.ok ? `ok   ${r.pool}` : `FAIL ${r.name}: ${r.error}`);
  const snapshot = buildSnapshot({ dir, now });
  const historyPath = a['usage-history'] ?? join(dir, USAGE_HISTORY_FILENAME);
  Object.assign(snapshot, trendWithCurrent(historyPath, buildHistoryEntry(snapshot), now));
  const writeResult = writeSnapshot({
    dir,
    snapshot,
    historyPath,
    appendHistory,
    dryRun,
  });
  log(snapshot.summary);
  log(`trend: ${snapshot.trendSummary}`);
  return { results, snapshot, ...writeResult, exitCode: exitCodeFor(results) };
}

async function main() {
  let res;
  try { res = await runReadAll(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exitCode = 2; return; }
  process.exitCode = res.exitCode;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
