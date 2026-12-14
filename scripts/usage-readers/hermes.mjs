#!/usr/bin/env node
// Hermes usage reader (GH-52, part of #52). Writes anthropic.json, but only as a fallback (see read-all.mjs).
// Hermes runs on Warwick's same Claude plan, so it is the anthropic pool, not a pool of its own. read-all.mjs uses it
//   only when the main anthropic.json is missing, unreadable or stale, so the plan is never counted twice.
// Source: `hermes usage --json`, run inside the Hermes WSL distro (default `wsl.exe -d hermes -- hermes usage --json`).
//   Hermes asks its configured provider for the plan's limits, the same block as its /usage command. It's a read: no
//   session or model turn. Confidence: cli-reported, since it hasn't been checked against the provider's app yet.
// Windows: "Current week" -> seven_day, "Current session"/"5h" -> five_hour. Any other label (e.g. "Fable week", a
//   model-specific week) keeps its own kind such as fable_week, so the snapshot never takes it for the pool's week.
// Extra usage ("Extra usage: on/off" in details) is copied into anthropic.json as extraUsage, because "on" means work past
//   the weekly limit can be billed. Credits spent are copied too. The snapshot ignores both; they're for people to see.
// Both the distro and the command are configurable. --distro none (or empty) runs the command directly, without WSL.
//   node scripts/usage-readers/hermes.mjs [--dir <usage dir>] [--distro <name|none>] [--hermes <hermes command>] [--wsl <wsl.exe>]
import { pathToFileURL } from 'node:url';
import { CONFIDENCE, DEFAULT_USAGE_DIR, parseArgs, reading, runJson, windowFrom, writeReading } from './lib.mjs';

export const DEFAULT_DISTRO = process.env.HERMES_WSL_DISTRO ?? 'hermes';
export const DEFAULT_HERMES = process.env.HERMES_USAGE_CMD ?? 'hermes';
export const DEFAULT_WSL = 'wsl.exe';
export const HERMES_SOURCE = 'hermes-cli';

export function kindFromHermesLabel(label) {
  const n = String(label ?? '').trim().toLowerCase();
  if (['current week', 'week', 'weekly', 'seven_day', '7d'].includes(n)) return 'seven_day';
  if (['current session', 'session', '5h', 'five_hour', 'five-hour'].includes(n)) return 'five_hour';
  const slug = n.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
  return slug || 'unknown';
}

// "Extra usage: off" -> { state: 'off', creditsSpent: { amount: 0, currency: 'USD' } }
export function extraUsageFrom(details) {
  const lines = Array.isArray(details) ? details.map(String) : [];
  const m = lines.map(l => /^extra usage:\s*(\w+)/i.exec(l)).find(Boolean);
  const state = m ? (['on', 'off'].includes(m[1].toLowerCase()) ? m[1].toLowerCase() : 'unknown') : 'unknown';
  const c = lines.map(l => /credits spent:\s*([\d.]+)\s*([A-Z]{3})?/i.exec(l)).find(Boolean);
  const amount = c ? Number(c[1]) : NaN;
  return { state, creditsSpent: Number.isFinite(amount) ? { amount, currency: c[2] ?? null } : null };
}

export function fromHermesUsage(doc, fetchedAt) {
  if (!doc || typeof doc !== 'object') throw new Error('hermes: hermes usage did not print a document');
  if (doc.unavailable_reason) throw new Error(`hermes: usage unavailable: ${String(doc.unavailable_reason).split('\n')[0]}`);
  if (!Array.isArray(doc.windows)) throw new Error('hermes: no windows');
  return reading({
    pool: 'anthropic', source: HERMES_SOURCE, confidence: CONFIDENCE.cli, fetchedAt: fetchedAt ?? doc.fetched_at,
    windows: doc.windows.map(w => w && windowFrom({ kind: kindFromHermesLabel(w.label), usedPercent: w.used_percent, resetsAt: w.resets_at ?? null })),
    extra: {
      plan: typeof doc.plan === 'string' && doc.plan ? doc.plan : 'unknown',
      provider: typeof doc.provider === 'string' ? doc.provider : 'unknown',
      extraUsage: extraUsageFrom(doc.details),
    },
  });
}

// The exe and args that run `hermes usage --json`, inside WSL unless distro is 'none' or empty.
// In WSL the command runs through a login shell: `wsl.exe -d <distro> -- hermes` gets a non-login PATH without
// ~/.local/bin, where hermes is installed. The command and its arguments are passed as positional args to
// `exec "$@"`, so nothing is pasted into shell text.
export const LOGIN_SHELL = Object.freeze(['sh', '-lc', 'exec "$@"', 'sh']);
export function hermesCommand({ distro = DEFAULT_DISTRO, hermes = DEFAULT_HERMES, wsl = DEFAULT_WSL } = {}) {
  const usage = ['usage', '--json'];
  if (!distro || distro === 'none') return { exe: hermes, args: usage };
  return { exe: wsl, args: ['-d', distro, '--', ...LOGIN_SHELL, hermes, ...usage] };
}

export async function readHermes({ distro, hermes, wsl, execFileFn } = {}) {
  const { exe, args } = hermesCommand({ distro, hermes, wsl });
  return fromHermesUsage(await runJson(exe, args, { execFileFn, timeoutMs: 60000 }));
}

async function main() {
  try {
    const a = parseArgs(process.argv.slice(2), ['dir', 'distro', 'hermes', 'wsl']);
    const doc = await readHermes({ distro: a.distro, hermes: a.hermes, wsl: a.wsl });
    console.log(`anthropic (hermes-cli): ${doc.windows.map(w => `${w.kind} ${w.remainingPercent}% left`).join(', ')}; extra usage ${doc.extraUsage.state} -> ${writeReading(a.dir ?? DEFAULT_USAGE_DIR, doc)}`);
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
