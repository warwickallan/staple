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

export const READERS = Object.freeze([
  ['openai', readOpenAI],
  ['antigravity', readAntigravity],
  ['grok', readGrok],
]);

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
  const a = parseArgs(process.argv.slice(2), ['dir']);
  const dir = a.dir ?? DEFAULT_USAGE_DIR;
  const results = await readAll(dir);
  for (const r of results) console.log(r.ok ? `ok   ${r.pool}` : `FAIL ${r.name}: ${r.error}`);
  const snapshot = buildSnapshot({ dir, now: new Date() });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'snapshot.json'), `${JSON.stringify(snapshot, null, 2)}\n`);
  console.log(snapshot.summary);
  process.exitCode = results.some(r => r.ok) ? 0 : 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
