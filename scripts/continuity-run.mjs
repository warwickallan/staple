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

// Secrets never reach the log or the console. redact() runs on the output before tail() cuts it, so a token split
// at the tail boundary can't leave a usable piece (Carbon, PR 143).
// 1. The value of any env var whose name holds KEY, TOKEN, SECRET, PASSWORD or PASSWD (6+ characters).
// 2. Known shapes: Bearer and Basic credentials, GitHub ghp_/gho_/ghs_/ghu_/ghr_/github_pat_, sk-…, pcp_…, nsec1…,
//    xox?-… (Slack), AKIA… (AWS), JWTs, the password in scheme://user:pass@host URLs, 32+ hex runs, 40+ base64 runs
//    that mix upper case, lower case and digits, and the value of a secret-named key (see KEY_VALUE below).
// Every pattern starts at a literal, a lookbehind or a bounded run, so redact() is linear in the input: no pattern
// can backtrack quadratically on long hyphenated or repeated text (Carbon's ReDoS finding). As defence in depth,
// tail() redacts only the last MAX_REDACT_CHARS of a step's output, and drops the fragment at that cut.
const SECRET_ENV_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD/i;
export const MAX_REDACT_CHARS = 64 * 1024;
const SECRET_KEY_NAME = String.raw`[\w-]{0,40}?(?:api[_-]?key|apikey|access[_-]?key|private[_-]?key|token|secret|password|passwd|pwd|authorization|credentials?|[_-]key)[\w-]{0,20}`;
// A secret-named key, then : or =, then its value: "double quoted", 'single quoted' (spaces included), or a bare run.
// A quoted "value" that is itself followed by : or = is a key, not the value, so the real value after it is the one
// masked ('Missing api_key: "api_key": "…"').
const KEY_VALUE = new RegExp(
  String.raw`(?<![\w-])(["']?)(${SECRET_KEY_NAME})\1(\s{0,8}[:=]\s{0,8})` +
  String.raw`(?:"((?:[^"\\\n]|\\.){1,4096})"(?!\s*[:=])|'((?:[^'\\\n]|\\.){1,4096})'(?!\s*[:=])|((?:(?:Bearer|Basic|Token)\s{1,8})?[^\s"',;]{1,4096}))`,
  'gi');
function maskKeyValue(m, q, key, sep, dq, sq, bare) {
  if (dq !== undefined) return `${q}${key}${q}${sep}"[REDACTED]"`;
  if (sq !== undefined) return `${q}${key}${q}${sep}'[REDACTED]'`;
  const scheme = /^(Bearer|Basic|Token)\s+/i.exec(bare)?.[0] ?? '';
  if (bare.length - scheme.length < 6) return m;   // too short to be a credential ("token: none", "tokens: 12")
  return `${q}${key}${q}${sep}${scheme}[REDACTED]`;
}
const isBase64Secret = (m) => /[A-Z]/.test(m) && /[a-z]/.test(m) && /\d/.test(m)
  && !(/[/+]/.test(m) && /[-_]/.test(m));   // standard base64 uses + and /, url-safe uses - and _; a path mixes / and -
const SECRET_PATTERNS = [
  [/\bBearer\s{1,8}[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]'],
  [/\bBasic\s{1,8}(?=[A-Za-z0-9+/]{0,512}[\d+/=])[A-Za-z0-9+/]{8,}={0,2}/gi, 'Basic [REDACTED]'],   // not "Basic settings"
  [/(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{0,30}:\/\/[^\s:/@"'<>]{1,256}:)[^\s@/"'<>]{1,256}@/gi, '$1[REDACTED]@'],
  [/\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{16,}\b/g, '[REDACTED]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[REDACTED]'],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, '[REDACTED]'],
  [/\bpcp_[A-Za-z0-9_-]{8,}/g, '[REDACTED]'],
  [/\bnsec1[02-9ac-hj-np-z]{20,}/g, '[REDACTED]'],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, '[REDACTED]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED]'],
  [KEY_VALUE, maskKeyValue],
  [/\b[0-9a-fA-F]{32,}\b/g, '[REDACTED]'],
  [/[A-Za-z0-9+/_-]{40,}={0,2}/g, (m) => (isBase64Secret(m) ? '[REDACTED]' : m)],
];

export function redact(text, env = {}) {
  let t = String(text ?? '');
  const values = Object.entries(env)
    .filter(([name, value]) => SECRET_ENV_NAME.test(name) && typeof value === 'string' && value.length >= 6)
    .sort((a, b) => b[1].length - a[1].length);
  for (const [name, value] of values) t = t.split(value).join(`[REDACTED:${name}]`);
  for (const [re, to] of SECRET_PATTERNS) t = t.replace(re, to);
  return t;
}

// Only the end of the output is kept, so only the last MAX_REDACT_CHARS are redacted. The whole partial LINE at that
// cut is dropped (not just the partial word), so a secret split there can't survive, even a multi-word one or one
// followed by mostly whitespace. Output with no newline in its last 64KB therefore logs nothing from that part.
export function tail(text, env) {
  let raw = String(text ?? '');
  if (raw.length > MAX_REDACT_CHARS) raw = raw.slice(-MAX_REDACT_CHARS).replace(/^[^\n]*(?:\n|$)/, '');
  const t = redact(raw, env).trim().replace(/\s+/g, ' ');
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
    const out = tail(r.stdout, env);
    const errText = ok ? '' : tail(r.stderr, env);
    const errLabel = r.error ? ` error=${tail(r.error, env)}` : '';   // a thrown message can carry a secret too
    write(`${now().toISOString()} ${step.name} exit=${r.code ?? 'none'}${errLabel} ${secs}s${out ? ` | ${out}` : ''}${errText ? ` | stderr: ${errText}` : ''}`);
  }
  const failed = steps.filter(s => !s.skipped && !s.ok).map(s => s.name);
  const code = failed.length ? 1 : 0;
  write(`${now().toISOString()} end exit=${code}${failed.length ? ` failed=${failed.join(',')}` : ''}`);
  return { code, steps, logFile };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = run(process.argv.slice(2)).code;
}
