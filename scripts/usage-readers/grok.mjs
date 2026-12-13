#!/usr/bin/env node
// Grok usage reader (GH-52, part of #10). Writes grok.json.
// Source: `grok usage --json`. With no session id, the Grok CLI prints the plan's usage limit from its background
//   service. It's a read and starts no session or turn. Confidence: cli-reported, since it hasn't been checked against
//   the Grok app yet.
// The pay-as-you-go setting is copied into grok.json, because mode "unlimited" means work past the weekly limit can be
//   billed. The snapshot ignores the field; it's there for people to see.
//   node scripts/usage-readers/grok.mjs [--dir <usage dir>] [--grok <grok.exe>]
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CONFIDENCE, DEFAULT_USAGE_DIR, kindFromWindowName, parseArgs, reading, runJson, windowFrom, writeReading } from './lib.mjs';

export function fromGrokUsage(doc, fetchedAt = new Date().toISOString()) {
  if (!doc || doc.status !== 'ok') throw new Error('grok: grok usage did not return ok');
  const payg = doc.payAsYouGo && typeof doc.payAsYouGo === 'object'
    ? { mode: String(doc.payAsYouGo.mode ?? 'unknown'), usedCents: typeof doc.payAsYouGo.usedCents === 'number' ? doc.payAsYouGo.usedCents : null }
    : null;
  return reading({
    pool: 'grok', source: 'grok-usage', confidence: CONFIDENCE.cli, fetchedAt,
    windows: [windowFrom({ kind: kindFromWindowName(doc.period), usedPercent: doc.usedPercent, resetsAt: doc.resetsAt ?? null })],
    extra: {
      plan: typeof doc.plan === 'string' ? doc.plan : 'unknown', payAsYouGo: payg, partialFailure: doc.partialFailure ?? null,
      capacityScope: { kind: 'shared', model: 'unknown' }, meteredLimits: 'unknown',
    },
  });
}

export function defaultGrokExe() { return join(homedir(), '.grok', 'bin', 'grok.exe'); }

export async function readGrok({ grokExe = defaultGrokExe(), execFileFn } = {}) {
  return fromGrokUsage(await runJson(grokExe, ['usage', '--json'], { execFileFn }));
}

async function main() {
  try {
    const a = parseArgs(process.argv.slice(2), ['dir', 'grok']);
    const doc = await readGrok({ grokExe: a.grok });
    console.log(`grok: ${doc.windows.map(w => `${w.kind} ${w.remainingPercent}% left`).join(', ')}; pay-as-you-go ${doc.payAsYouGo?.mode ?? 'unknown'} -> ${writeReading(a.dir ?? DEFAULT_USAGE_DIR, doc)}`);
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
