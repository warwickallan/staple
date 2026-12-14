#!/usr/bin/env node
// Antigravity usage reader (GH-52, part of #10). Writes google-gemini.json and google-thirdparty.json.
// Source: `agy usage --json`. The reader only accepts output that reports num_turns 0 and usage.total_tokens 0; anything
//   else is refused and nothing is written. That check runs AFTER agy has run, so on its own it can't prevent a billable
//   call. The proof that the installed `agy usage` makes no model call is in read-all.mjs (GH-52, 14 Dec 2026): it only
//   calls loadCodeAssist and fetchAvailableModels, so read-all now runs this reader by default.
// Confidence: cli-reported-app-checked. GPT and Warwick found `agy usage` disagreeing with the Antigravity app once (12 Dec),
//   so it was untrusted. On 14 Dec, about 14:00Z, Warwick compared it with the app and it matched (Gemini weekly 72% left,
//   Claude and GPT models weekly 94% left, both 5h 100% left), so these pools now enter the use-first order. If agy and the
//   app disagree again, set CONFIDENCE_AGY back to CONFIDENCE.cliUntrusted.
// Groups: "Gemini Models" -> google-gemini; "Claude and GPT models" -> google-thirdparty. A disabled bucket is skipped.
//   node scripts/usage-readers/antigravity.mjs [--dir <usage dir>] [--agy <agy.exe>]
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CONFIDENCE, DEFAULT_USAGE_DIR, kindFromWindowName, parseArgs, reading, runJson, windowFrom, writeReading } from './lib.mjs';

export const CONFIDENCE_AGY = CONFIDENCE.cliAppChecked;
export const POOL_BY_GROUP = Object.freeze({ 'gemini models': 'google-gemini', 'claude and gpt models': 'google-thirdparty' });
const SCOPE_ID_BY_GROUP = Object.freeze({ 'gemini models': 'gemini-models', 'claude and gpt models': 'claude-and-gpt-models' });

export function fromAgyUsage(doc, fetchedAt = new Date().toISOString()) {
  if (!doc || doc.status !== 'SUCCESS') throw new Error('antigravity: agy usage did not succeed');
  if (doc.num_turns !== 0 || doc.usage?.total_tokens !== 0) throw new Error('antigravity: agy usage reported a model turn or tokens; refusing');
  const groups = doc.command?.data?.groups;
  if (!Array.isArray(groups)) throw new Error('antigravity: no quota groups');
  const out = [];
  for (const g of groups) {
    const groupName = String(g?.name ?? '').toLowerCase();
    const pool = POOL_BY_GROUP[groupName];
    if (!pool || !Array.isArray(g.buckets)) continue;
    const buckets = g.buckets.flatMap((b) => {
      if (!b || b.disabled || typeof b.remaining_fraction !== 'number') return [];
      const window = windowFrom({ kind: kindFromWindowName(b.window), remainingPercent: b.remaining_fraction * 100, resetsAt: b.reset_time ?? null });
      return window ? [{ id: typeof b.id === 'string' ? b.id : null, window }] : [];
    });
    if (!buckets.length) continue;
    const windows = buckets.map(b => b.window);
    out.push(reading({
      pool, source: 'agy-usage', confidence: CONFIDENCE_AGY, fetchedAt, windows,
      extra: {
        capacityScope: {
          kind: 'shared', id: SCOPE_ID_BY_GROUP[groupName], group: g.name, model: 'unknown',
          bucketIds: buckets.map(b => b.id).filter(Boolean),
        },
        meteredLimits: 'unknown',
      },
    }));
  }
  if (!out.length) throw new Error('antigravity: no known group had a usable bucket');
  return out;
}

export function defaultAgyExe() { return join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'agy', 'bin', 'agy.exe'); }

export async function readAntigravity({ agyExe = defaultAgyExe(), execFileFn } = {}) {
  const doc = await runJson(agyExe, ['usage', '--json'], { execFileFn });
  return fromAgyUsage(doc);
}

async function main() {
  try {
    const a = parseArgs(process.argv.slice(2), ['dir', 'agy']);
    for (const doc of await readAntigravity({ agyExe: a.agy })) {
      console.log(`${doc.pool}: ${doc.windows.map(w => `${w.kind} ${w.remainingPercent}% left`).join(', ')} (${doc.confidence}) -> ${writeReading(a.dir ?? DEFAULT_USAGE_DIR, doc)}`);
    }
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
