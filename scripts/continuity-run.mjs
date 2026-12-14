#!/usr/bin/env node
// Continuity run (GH-52). One thing to schedule: runs the three continuity steps in order, each as its own process,
// and writes one dated local log line set with each step's exit code. No model calls. Node built-ins only.
//
//   node scripts/continuity-run.mjs [--skip-usage] [--skip-stall] [--skip-memory] [--notify-buzz] [--live]
//        [--config FILE] [--log-dir DIR] [--step-timeout-min N] [--scripts-dir DIR]
//
// Steps, in this order:
//   usage   scripts/usage-readers/read-all.mjs   every usage reader, snapshot and usage-history.jsonl (PR 93, PR 129)
//   stall   scripts/stall-watch.mjs              shadow stall watcher (gets --notify-buzz only when given here)
//   memory  scripts/memory-routine.mjs           #71 memory routine, dry run (gets --live only when given here)
// Shadow by default: --notify-buzz and --live are passed through ONLY when given, and only to the step that knows them.
// A step that fails (non-zero exit, crash, timeout) is logged and the next step still runs.
//
// --config FILE (env STAPLE_CONTINUITY_CONFIG) is a JSON object of extra args per step, for the per-machine settings:
//   {"usage": ["--dir", "..."], "stall": ["--company", "...", "--key", "..."], "memory": ["--agents", "Hermes"]}
// Values are argv items, never shell text. Keys and env the steps need come from the environment, as when run alone.
// The log is <log-dir>/continuity-run-<UTC date>.log (default <repo>/work/continuity, env STAPLE_CONTINUITY_LOG_DIR).
// *.log is git-ignored, so it stays local. Each run appends a start line, one line per step and an end line.
// Exit 0: every step that ran exited 0 (skips count as fine). 1: any step failed. 2: bad usage or config.
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

export const STEPS = Object.freeze([
  Object.freeze({ name: 'usage', skip: '--skip-usage', script: ['usage-readers', 'read-all.mjs'], passes: [] }),
  Object.freeze({ name: 'stall', skip: '--skip-stall', script: ['stall-watch.mjs'], passes: ['--notify-buzz'] }),
  Object.freeze({ name: 'memory', skip: '--skip-memory', script: ['memory-routine.mjs'], passes: ['--live'] }),
]);
const BOOL_FLAGS = new Set(['--skip-usage', '--skip-stall', '--skip-memory', '--notify-buzz', '--live']);
const VALUE_FLAGS = new Set(['--config', '--log-dir', '--step-timeout-min', '--scripts-dir']);
const TAIL_CHARS = 400;

export function parseArgs(argv) {
  const flags = new Set();
  const values = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (BOOL_FLAGS.has(a)) flags.add(a);
    else if (VALUE_FLAGS.has(a)) {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
      values[a.slice(2)] = v;
    } else throw new Error(`unknown argument ${a.startsWith('--') ? a : '(positional)'}`);
  }
  return { flags, values };
}

export function readConfig(file) {
  if (!file) return {};
  let body;
  try { body = JSON.parse(readFileSync(file, 'utf8')); } catch { throw new Error('--config file missing or not JSON'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('--config must be a JSON object');
  const known = new Set(STEPS.map(s => s.name));
  for (const [k, v] of Object.entries(body)) {
    if (!known.has(k)) throw new Error(`--config knows only: ${[...known].join(', ')}`);
    if (!Array.isArray(v) || v.some(x => typeof x !== 'string')) throw new Error(`--config ${k} must be a list of strings`);
    // The shadow switches belong to this runner, so a config file can't turn a step live behind its back.
    if (v.some(x => x === '--notify-buzz' || x === '--live')) throw new Error(`--config ${k} may not hold --notify-buzz or --live; pass them to continuity-run`);
  }
  return body;
}

// The argv for each step: its script, the config args, then the pass-through switches it knows (only when given).
export function plan({ flags, config = {}, scriptsDir = HERE }) {
  return STEPS.map(step => ({
    name: step.name,
    skipped: flags.has(step.skip),
    args: [join(scriptsDir, ...step.script), ...(config[step.name] ?? []), ...step.passes.filter(p => flags.has(p))],
  }));
}

function tail(text) {
  const t = String(text ?? '').trim().replace(/\s+/g, ' ');
  return t.length > TAIL_CHARS ? `…${t.slice(-TAIL_CHARS)}` : t;
}

export function defaultRunner(args, { timeoutMs }) {
  const r = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
  if (r.error) return { code: null, error: r.error.code === 'ETIMEDOUT' ? 'timeout' : (r.error.code ?? 'spawn-failed'), stdout: r.stdout, stderr: r.stderr };
  if (r.signal) return { code: null, error: `signal ${r.signal}`, stdout: r.stdout, stderr: r.stderr };
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

export function run(argv, {
  env = process.env,
  runner = defaultRunner,
  now = () => new Date(),
  log = console.log,
  scriptsDir = HERE,
} = {}) {
  let parsed, config;
  try {
    parsed = parseArgs(argv);
    config = readConfig(parsed.values.config ?? env.STAPLE_CONTINUITY_CONFIG);
  } catch (e) { log(`continuity-run: ${e.message}`); return { code: 2, steps: [] }; }
  const timeoutMin = Number(parsed.values['step-timeout-min'] ?? 30);
  if (!Number.isFinite(timeoutMin) || timeoutMin <= 0) { log('continuity-run: --step-timeout-min must be a positive number'); return { code: 2, steps: [] }; }

  const logDir = parsed.values['log-dir'] ?? env.STAPLE_CONTINUITY_LOG_DIR ?? join(HERE, '..', 'work', 'continuity');
  const started = now();
  const logFile = join(logDir, `continuity-run-${started.toISOString().slice(0, 10)}.log`);
  mkdirSync(logDir, { recursive: true });
  const write = (line) => { appendFileSync(logFile, `${line}\n`); log(line); };
  const mode = [parsed.flags.has('--notify-buzz') ? 'notify-buzz' : null, parsed.flags.has('--live') ? 'live' : null].filter(Boolean);
  write(`${started.toISOString()} start mode=${mode.length ? mode.join('+') : 'shadow'}`);

  const steps = [];
  for (const step of plan({ flags: parsed.flags, config, scriptsDir: parsed.values['scripts-dir'] ?? scriptsDir })) {
    if (step.skipped) {
      steps.push({ name: step.name, skipped: true, code: null });
      write(`${now().toISOString()} ${step.name} skipped`);
      continue;
    }
    const t0 = Date.now();
    let r;
    try { r = runner(step.args, { timeoutMs: timeoutMin * 60_000 }); } catch (e) { r = { code: null, error: e?.message ?? 'runner-threw' }; }
    const ok = r.code === 0 && !r.error;
    steps.push({ name: step.name, skipped: false, code: r.code ?? null, error: r.error ?? null, ok });
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    const out = tail(r.stdout);
    const errText = ok ? '' : tail(r.stderr);
    write(`${now().toISOString()} ${step.name} exit=${r.code ?? 'none'}${r.error ? ` error=${r.error}` : ''} ${secs}s${out ? ` | ${out}` : ''}${errText ? ` | stderr: ${errText}` : ''}`);
  }
  const failed = steps.filter(s => !s.skipped && !s.ok).map(s => s.name);
  const code = failed.length ? 1 : 0;
  write(`${now().toISOString()} end exit=${code}${failed.length ? ` failed=${failed.join(',')}` : ''}`);
  return { code, steps, logFile };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = run(process.argv.slice(2)).code;
}
