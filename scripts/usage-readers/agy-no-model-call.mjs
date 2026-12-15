#!/usr/bin/env node
// Proof that `agy usage` makes no model call (GH-52, part of #10). read-all.mjs runs the Antigravity reader by default
// because of this proof, and agy updates itself, so rerun it after an agy update:
//   node scripts/usage-readers/agy-no-model-call.mjs [--agy <agy.exe>]
// It runs `agy --log-file <temp> usage --json` once and reads agy's own log, where every outbound HTTP call is a
// "URL: https://..." line. It passes only when every call is on ALLOWED_ENDPOINTS, the output reports no turn and no
// tokens, and at least one call was logged (an empty log proves nothing). It prints endpoint names and counts only:
// never log lines, which carry the signed-in account.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { defaultAgyExe } from './antigravity.mjs';
import { parseArgs, runJson } from './lib.mjs';

// Quota and model-list reads, seen in agy 1.5.30. Anything else (generateContent, streamGenerateContent, ...) fails.
export const ALLOWED_ENDPOINTS = Object.freeze(['v1internal:loadCodeAssist', 'v1internal:fetchAvailableModels']);

// "URL: https://host/path?query" -> "path" without the query; empty or non-http URLs are not calls.
export function endpointsFromAgyLog(text) {
  const counts = new Map();
  for (const m of String(text).matchAll(/URL: (https?:\/\/[^\s"]+)/g)) {
    let path;
    try { path = new URL(m[1]).pathname.replace(/^\//, ''); } catch { continue; }
    counts.set(path, (counts.get(path) ?? 0) + 1);
  }
  return counts;
}

export function checkAgyRun(logText, doc) {
  const endpoints = endpointsFromAgyLog(logText);
  const problems = [];
  if (endpoints.size === 0) problems.push('agy logged no HTTP calls, so this run proves nothing');
  for (const name of endpoints.keys()) if (!ALLOWED_ENDPOINTS.includes(name)) problems.push(`unexpected call: ${name}`);
  if (doc?.num_turns !== 0 || doc?.usage?.total_tokens !== 0) problems.push('agy reported a model turn or tokens');
  return { ok: problems.length === 0, endpoints: Object.fromEntries(endpoints), problems };
}

async function main() {
  const a = parseArgs(process.argv.slice(2), ['agy']);
  const dir = mkdtempSync(join(tmpdir(), 'agy-proof-'));
  try {
    const log = join(dir, 'agy.log');
    const doc = await runJson(a.agy ?? defaultAgyExe(), ['--log-file', log, 'usage', '--json']);
    const res = checkAgyRun(readFileSync(log, 'utf8'), doc);
    for (const [name, n] of Object.entries(res.endpoints)) console.log(`${name} x${n}`);
    console.log(res.ok ? 'PASS: agy usage made no model call' : `FAIL: ${res.problems.join('; ')}`);
    process.exitCode = res.ok ? 0 : 1;
  } catch (e) { console.error(e.message); process.exitCode = 2; } finally { rmSync(dir, { recursive: true, force: true }); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
