#!/usr/bin/env node
// Run every usage reader once, then rebuild snapshot.json (GH-52, part of #10).
// A reader that fails writes nothing, and that pool keeps whatever manual.json says, or stays unknown. One failure never
// stops the others. Exit code 0 if at least one reader succeeded, 1 if none did.
//   node scripts/usage-readers/read-all.mjs [--dir <usage dir>]
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildSnapshot } from '../usage-snapshot.mjs';
import { readAntigravity } from './antigravity.mjs';
import { readOpenAI } from './codex.mjs';
import { readGrok } from './grok.mjs';
import { DEFAULT_USAGE_DIR, parseArgs, writeReading } from './lib.mjs';

// Antigravity is NOT in the default set (PR 65 review, finding 1). The reader's "no model turn" check runs on agy's output,
// after `agy usage` has already run, so it can't stop a billable call. It stays out until someone proves that the
// installed `agy usage` makes no model call. Until then it runs only when asked for: --with antigravity.
export const READERS = Object.freeze([
  ['openai', readOpenAI],
  ['grok', readGrok],
]);
export const OPTIONAL_READERS = Object.freeze({ antigravity: readAntigravity });

export async function readAll(dir, readers = READERS) {
  const results = [];
  for (const [name, read] of readers) {
    try {
      const docs = [].concat(await read());
      for (const doc of docs) results.push({ name, pool: doc.pool, ok: true, file: writeReading(dir, doc) });
    } catch (e) { results.push({ name, ok: false, error: e.message }); }
  }
  return results;
}

async function main() {
  const a = parseArgs(process.argv.slice(2), ['dir', 'with']);
  const dir = a.dir ?? DEFAULT_USAGE_DIR;
  const extra = a.with ? a.with.split(',').map((n) => {
    if (!OPTIONAL_READERS[n]) throw new Error(`--with knows only: ${Object.keys(OPTIONAL_READERS).join(', ')}`);
    return [n, OPTIONAL_READERS[n]];
  }) : [];
  const results = await readAll(dir, [...READERS, ...extra]);
  for (const r of results) console.log(r.ok ? `ok   ${r.pool}` : `FAIL ${r.name}: ${r.error}`);
  const snapshot = buildSnapshot({ dir, now: new Date() });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'snapshot.json'), `${JSON.stringify(snapshot, null, 2)}\n`);
  console.log(snapshot.summary);
  process.exitCode = results.some(r => r.ok) ? 0 : 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
