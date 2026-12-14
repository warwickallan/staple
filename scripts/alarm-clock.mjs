#!/usr/bin/env node
// Alarm clock helper for Staple / Paperclip (#52).
// Sets a real scheduled wake on a Paperclip card for a promised time ("10m",
// "14:20", or an explicit ISO-8601 timestamp) using Paperclip's built-in issue
// monitor (`executionPolicy.monitor` -> `monitorNextCheckAt`) or headless
// schedule (`POST /api/companies/:id/schedules`), with fail-closed validation
// and zero parallel ledger.
//
//   node scripts/alarm-clock.mjs --card STA-52 --at 10m --note "back in 10 minutes" --key C:\path\to\agent.key
//   node scripts/alarm-clock.mjs --card STA-52 --at 14:20 --note "check PR CI" --dry-run

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const DEFAULT_PAPERCLIP_URL = 'http://127.0.0.1:3200';
export const DEFAULT_SERVICE_NAME = 'alarm-clock';
export const RESERVED_QUOTA_SERVICE_NAME = 'AI provider quota';
export const MAX_NOTE_LENGTH = 500;
export const MAX_SERVICE_NAME_LENGTH = 120;
export const MAX_FUTURE_DAYS = 365;
export const MAX_KEY_FILE_CHARS = 64 * 1024;

const DAY_MS = 86_400_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IDENTIFIER_RE = /^[A-Za-z][A-Za-z0-9]*-\d+$/;
const WALL_TIME_RE = /^([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/;
const ISO_EXPLICIT_TZ_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const UNIT_MS = Object.freeze({
  s: 1_000,
  sec: 1_000,
  secs: 1_000,
  second: 1_000,
  seconds: 1_000,
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  minute: 60_000,
  minutes: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
  d: DAY_MS,
  day: DAY_MS,
  days: DAY_MS,
});
const SINGLE_DURATION_RE = /^(\d+(?:\.\d+)?)\s*([a-z]+)$/i;
const TOKEN_DURATION_RE = /(\d+)\s*([a-z]+)/gi;
const TERMINAL_OR_UNWAKEABLE = new Set(['done', 'cancelled', 'backlog']);
const MONITOR_STATUSES = new Set(['in_progress', 'in_review']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function redactSecret(text, secret) {
  const str = String(text ?? '');
  if (!secret || typeof secret !== 'string') return str;
  return str.split(secret).join('[REDACTED]');
}

export function parseCardRef(raw) {
  if (typeof raw !== 'string') throw new Error('--card must be a card identifier or UUID');
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('--card is required');
  if (UUID_RE.test(trimmed)) return trimmed.toLowerCase();
  if (IDENTIFIER_RE.test(trimmed)) return trimmed.toUpperCase();
  throw new Error(`Invalid card reference "${trimmed}": expected identifier like STA-52 or UUID`);
}

export function parseNote(raw) {
  if (typeof raw !== 'string') throw new Error('--note must be a string');
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(raw)) {
    throw new Error('--note contains invalid control characters');
  }
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('--note cannot be empty');
  if (trimmed.length > MAX_NOTE_LENGTH) {
    throw new Error(`--note must be at most ${MAX_NOTE_LENGTH} characters`);
  }
  return trimmed;
}

export function parseServiceName(raw) {
  if (typeof raw !== 'string') throw new Error('--service-name must be a string');
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('--service-name cannot be empty');
  if (trimmed.length > MAX_SERVICE_NAME_LENGTH) {
    throw new Error(`--service-name must be at most ${MAX_SERVICE_NAME_LENGTH} characters`);
  }
  if (trimmed.toLowerCase() === RESERVED_QUOTA_SERVICE_NAME.toLowerCase()) {
    throw new Error(`--service-name "${RESERVED_QUOTA_SERVICE_NAME}" is reserved by Paperclip`);
  }
  return trimmed;
}

export function parsePaperclipUrl(raw) {
  let url;
  try {
    url = new URL(String(raw ?? ''));
  } catch {
    throw new Error('--paperclip must be an HTTP(S) URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('--paperclip must be an HTTP(S) URL');
  }
  if (url.username || url.password) {
    throw new Error('--paperclip URL must not embed credentials');
  }
  if (url.search || url.hash) {
    throw new Error('--paperclip URL must not include query parameters or hash');
  }
  return url;
}

export function readKeyFile(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    throw new Error('Cannot read the API key file');
  }
  if (text.length > MAX_KEY_FILE_CHARS) {
    throw new Error('The API key file is too large');
  }
  const trimmed = text.trim();
  if (!trimmed) throw new Error('The API key file is empty');
  if (trimmed.startsWith('{') || /\.json$/i.test(file)) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error('Invalid JSON in the API key file');
    }
    const token = isPlainObject(parsed) && typeof parsed.token === 'string' ? parsed.token.trim() : '';
    if (!token || /[\r\n]/.test(token)) {
      throw new Error('API key JSON file must contain a single-line string "token"');
    }
    return token;
  }
  if (/[\r\n]/.test(trimmed)) {
    throw new Error('Plain-text API key file must contain a single token');
  }
  return trimmed;
}

function validateTimeZone(tz) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date(0));
    return tz;
  } catch {
    throw new Error(`Invalid --tz timezone "${tz}"`);
  }
}

function wallPartsInZone(date, timeZone) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const map = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') map[part.type] = Number(part.value);
  }
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    hour: map.hour === 24 ? 0 : map.hour,
    minute: map.minute,
    second: map.second,
  };
}

function sameWallParts(left, right) {
  return left.year === right.year
    && left.month === right.month
    && left.day === right.day
    && left.hour === right.hour
    && left.minute === right.minute
    && left.second === right.second;
}

function addDaysCalendar({ year, month, day }, deltaDays) {
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays, 12, 0, 0));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function resolveZonedWallTimeMs(target, timeZone, nowMs) {
  let guess = Date.UTC(target.year, target.month - 1, target.day, target.hour, target.minute, target.second);
  const targetAsUtc = guess;
  for (let i = 0; i < 4; i++) {
    const parts = wallPartsInZone(new Date(guess), timeZone);
    const actualAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    const delta = targetAsUtc - actualAsUtc;
    if (delta === 0) break;
    guess += delta;
  }
  if (!sameWallParts(wallPartsInZone(new Date(guess), timeZone), target)) {
    return null;
  }
  // If DST fall-back creates two instants for the same wall time, pick the earliest one still > nowMs.
  const earlier = guess - 3_600_000;
  if (earlier > nowMs && sameWallParts(wallPartsInZone(new Date(earlier), timeZone), target)) {
    return earlier;
  }
  if (guess <= nowMs) {
    const later = guess + 3_600_000;
    if (later > nowMs && sameWallParts(wallPartsInZone(new Date(later), timeZone), target)) {
      return later;
    }
  }
  return guess;
}

function parseRelativeDurationMs(raw) {
  const single = SINGLE_DURATION_RE.exec(raw);
  if (single) {
    const amount = Number(single[1]);
    const mult = UNIT_MS[single[2].toLowerCase()];
    if (!mult) return null;
    if (!Number.isFinite(amount) || amount <= 0) throw new Error(`Duration must be positive: "${raw}"`);
    return Math.round(amount * mult);
  }
  const tokens = [];
  let cursor = 0;
  TOKEN_DURATION_RE.lastIndex = 0;
  let match;
  while ((match = TOKEN_DURATION_RE.exec(raw)) !== null) {
    const gap = raw.slice(cursor, match.index);
    if (gap.trim() !== '') return null;
    const mult = UNIT_MS[match[2].toLowerCase()];
    if (!mult) return null;
    tokens.push(Number(match[1]) * mult);
    cursor = match.index + match[0].length;
  }
  if (tokens.length === 0 || raw.slice(cursor).trim() !== '') {
    return null;
  }
  const total = tokens.reduce((sum, val) => sum + val, 0);
  if (!Number.isFinite(total) || total <= 0) throw new Error(`Duration must be positive: "${raw}"`);
  return total;
}

export function resolveWakeAt(raw, {
  now = new Date(),
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
  maxFutureDays = MAX_FUTURE_DAYS,
} = {}) {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new Error('now must be a valid Date');
  }
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error('--at is required');
  }
  const trimmed = raw.trim();
  const nowMs = now.getTime();
  const tz = validateTimeZone(timeZone);
  const maxMs = maxFutureDays * DAY_MS;

  const isoMatch = ISO_EXPLICIT_TZ_RE.exec(trimmed);
  if (isoMatch) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]);
    const day = Number(isoMatch[3]);
    const hour = Number(isoMatch[4]);
    const minute = Number(isoMatch[5]);
    const second = isoMatch[6] ? Number(isoMatch[6]) : 0;
    const cal = new Date(Date.UTC(year, month - 1, day));
    if (
      cal.getUTCFullYear() !== year
      || cal.getUTCMonth() + 1 !== month
      || cal.getUTCDate() !== day
      || hour > 23
      || minute > 59
      || second > 59
    ) {
      throw new Error(`Invalid ISO calendar timestamp "${trimmed}"`);
    }
    const ms = Date.parse(trimmed);
    if (!Number.isFinite(ms)) throw new Error(`Invalid ISO timestamp "${trimmed}"`);
    if (ms <= nowMs) throw new Error(`Wake time ${new Date(ms).toISOString()} must be in the future`);
    if (ms - nowMs > maxMs) throw new Error(`Wake time cannot be more than ${maxFutureDays} days in the future`);
    return { iso: new Date(ms).toISOString(), ms, kind: 'iso', rolledToNextDay: false, timeZone: tz };
  }

  const wallMatch = WALL_TIME_RE.exec(trimmed);
  if (wallMatch) {
    const hour = Number(wallMatch[1]);
    const minute = Number(wallMatch[2]);
    const second = wallMatch[3] ? Number(wallMatch[3]) : 0;
    const today = wallPartsInZone(now, tz);
    let candidate = resolveZonedWallTimeMs({ ...today, hour, minute, second }, tz, nowMs);
    let rolledToNextDay = false;
    if (candidate === null) {
      if (hour < today.hour || (hour === today.hour && minute < today.minute) || (hour === today.hour && minute === today.minute && second <= today.second)) {
        // Today's skipped DST time already passed; try tomorrow.
        const tomorrow = addDaysCalendar(today, 1);
        candidate = resolveZonedWallTimeMs({ ...tomorrow, hour, minute, second }, tz, nowMs);
        rolledToNextDay = true;
      }
      if (candidate === null) {
        throw new Error(`Wall-clock time "${trimmed}" does not exist in timezone ${tz} due to DST transition`);
      }
    } else if (candidate <= nowMs) {
      const tomorrow = addDaysCalendar(today, 1);
      candidate = resolveZonedWallTimeMs({ ...tomorrow, hour, minute, second }, tz, nowMs);
      rolledToNextDay = true;
      if (candidate === null) {
        throw new Error(`Wall-clock time "${trimmed}" does not exist tomorrow in timezone ${tz} due to DST transition`);
      }
    }
    if (candidate <= nowMs) throw new Error(`Wake time "${trimmed}" resolved to the past`);
    if (candidate - nowMs > maxMs) throw new Error(`Wake time cannot be more than ${maxFutureDays} days in the future`);
    return { iso: new Date(candidate).toISOString(), ms: candidate, kind: 'wall_clock', rolledToNextDay, timeZone: tz };
  }

  const durationMs = parseRelativeDurationMs(trimmed);
  if (durationMs !== null) {
    if (durationMs < 1_000) throw new Error(`Relative duration must be at least 1 second: "${trimmed}"`);
    if (durationMs > maxMs) throw new Error(`Wake time cannot be more than ${maxFutureDays} days in the future`);
    const ms = nowMs + durationMs;
    return { iso: new Date(ms).toISOString(), ms, kind: 'relative', rolledToNextDay: false, timeZone: tz };
  }

  throw new Error(
    `Cannot resolve --at "${trimmed}": use a relative duration (e.g. "10m", "1h30m"), 24h time (e.g. "14:20"), or explicit ISO-8601 timestamp with timezone (e.g. "2026-12-13T14:20:00Z")`,
  );
}

export function usageText() {
  return [
    'Usage: node scripts/alarm-clock.mjs --card <STA-n|uuid> --at <10m|14:20|ISO> --note <text> [options]',
    '',
    'Options:',
    '  --card <id>           Paperclip card identifier (e.g. STA-52) or UUID (required)',
    '  --at <when>           Relative ("10m", "1h30m"), 24h wall-clock ("14:20"), or ISO-8601 with Z/offset (required)',
    '  --note <text>         Why/what action is promised, 1..500 chars (alias: --reason) (required)',
    '  --key <file>          Path to API key file (plain text or JSON {"token": ...}; else PAPERCLIP_API_KEY env)',
    `  --paperclip <url>     Paperclip base URL (default: PAPERCLIP_API_URL or ${DEFAULT_PAPERCLIP_URL})`,
    '  --via <mode>          "monitor" (default: PATCH executionPolicy.monitor) or "schedule" (POST /schedules)',
    `  --service-name <name> Monitor serviceName in monitor mode (default: "${DEFAULT_SERVICE_NAME}")`,
    '  --run-id <uuid>       Optional X-Paperclip-Run-Id header (else PAPERCLIP_RUN_ID when --key is omitted)',
    '  --tz <iana>           IANA timezone for wall-clock HH:MM (default: system timezone)',
    '  --now <iso>           Override current timestamp for deterministic time resolution',
    '  --comment             Also post an audit comment on the card after scheduling',
    '  --dry-run             Validate and print the planned request without calling the API',
    '  --json                Print structured JSON output',
    '  -h, --help            Show this help',
  ].join('\n');
}

export function parseOptions(argv, { env = process.env } = {}) {
  const valueFlags = new Map([
    ['--card', 'card'],
    ['--at', 'at'],
    ['--note', 'note'],
    ['--reason', 'note'],
    ['--key', 'keyFile'],
    ['--paperclip', 'paperclip'],
    ['--via', 'via'],
    ['--service-name', 'serviceName'],
    ['--run-id', 'runId'],
    ['--tz', 'timeZone'],
    ['--now', 'now'],
  ]);
  const boolFlags = new Map([
    ['--comment', 'comment'],
    ['--dry-run', 'dryRun'],
    ['--json', 'json'],
    ['--help', 'help'],
    ['-h', 'help'],
  ]);
  const seen = new Set();
  const parsed = {
    via: 'monitor',
    serviceName: DEFAULT_SERVICE_NAME,
    comment: false,
    dryRun: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (boolFlags.has(arg)) {
      const key = boolFlags.get(arg);
      if (parsed.help && key === 'help') continue;
      parsed[key] = true;
      continue;
    }
    const target = valueFlags.get(arg);
    if (!target) throw new Error(`Unknown command-line argument: ${arg}`);
    if (seen.has(target)) throw new Error(`Duplicate option for ${target}`);
    seen.add(target);
    const value = argv[++i];
    if (value === undefined || value.startsWith('--') || value === '-h') {
      throw new Error(`${arg} requires a value`);
    }
    parsed[target] = value;
  }

  if (parsed.help) return parsed;

  parsed.card = parseCardRef(parsed.card);
  parsed.note = parseNote(parsed.note);
  if (parsed.via !== 'monitor' && parsed.via !== 'schedule') {
    throw new Error('--via must be "monitor" or "schedule"');
  }
  parsed.serviceName = parseServiceName(parsed.serviceName);
  const paperclipRaw = parsed.paperclip ?? (env.PAPERCLIP_API_URL?.trim() || DEFAULT_PAPERCLIP_URL);
  parsed.paperclip = parsePaperclipUrl(paperclipRaw).toString().replace(/\/+$/, '');

  const rawRunId = parsed.runId ?? (!parsed.keyFile ? env.PAPERCLIP_RUN_ID?.trim() : undefined);
  if (rawRunId) {
    if (!UUID_RE.test(rawRunId.trim())) throw new Error('--run-id must be a valid UUID');
    parsed.runId = rawRunId.trim().toLowerCase();
  } else {
    parsed.runId = null;
  }

  if (parsed.now !== undefined) {
    if (!ISO_EXPLICIT_TZ_RE.test(parsed.now.trim())) {
      throw new Error('--now must be an explicit ISO-8601 timestamp with timezone');
    }
    const nowDate = new Date(parsed.now.trim());
    if (Number.isNaN(nowDate.getTime())) throw new Error('--now must be a valid ISO timestamp');
    parsed.now = nowDate;
  } else {
    parsed.now = new Date();
  }

  parsed.timeZone = validateTimeZone(
    parsed.timeZone ?? (Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'),
  );
  parsed.resolution = resolveWakeAt(parsed.at, { now: parsed.now, timeZone: parsed.timeZone });
  return parsed;
}

function resolveApiKey(opts, env) {
  if (opts.keyFile !== undefined) return readKeyFile(opts.keyFile);
  const envKey = typeof env.PAPERCLIP_API_KEY === 'string' ? env.PAPERCLIP_API_KEY.trim() : '';
  if (!envKey) throw new Error('API key required: pass --key FILE or set PAPERCLIP_API_KEY');
  if (/[\r\n]/.test(envKey)) throw new Error('PAPERCLIP_API_KEY must be a single-line token');
  return envKey;
}

async function callJson(fetcher, url, { method = 'GET', headers, body, secret }) {
  let response;
  try {
    response = await fetcher(url, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Network error';
    throw new Error(redactSecret(`${method} ${new URL(url).pathname} failed: ${msg}`, secret));
  }
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response?.ok) {
    const detail = isPlainObject(data) && typeof data.error === 'string' && data.error.trim()
      ? ` — ${redactSecret(data.error.trim(), secret)}`
      : '';
    throw new Error(`${method} ${new URL(url).pathname}: HTTP ${response?.status ?? 'error'}${detail}`);
  }
  return data;
}

export function formatSummary(result) {
  const ref = result.identifier ?? result.card ?? result.issueId;
  const nextDay = result.resolution?.rolledToNextDay ? ` (next day in ${result.resolution.timeZone})` : '';
  if (result.dryRun) {
    return `dry-run: ${ref} (${result.via}) -> ${result.wakeAt}${nextDay} — "${result.note}" (0 requests sent)`;
  }
  return `alarm set: ${ref} (${result.via}) -> ${result.wakeAt}${nextDay} for agent ${result.assigneeAgentId} — "${result.note}"`;
}

export async function setAlarm(input, { fetcher = fetch, env = process.env, log = console.log } = {}) {
  const opts = Array.isArray(input) ? parseOptions(input, { env }) : input;
  if (opts.help) {
    log(usageText());
    return { help: true };
  }

  const key = resolveApiKey(opts, env);
  const { card, note, via, serviceName, paperclip, runId, comment, dryRun, resolution } = opts;
  const wakeIso = resolution.iso;

  if (dryRun) {
    const plannedRequest = via === 'monitor'
      ? {
          method: 'PATCH',
          url: `${paperclip}/api/issues/${encodeURIComponent(card)}`,
          headers: {
            Authorization: 'Bearer [REDACTED]',
            'Content-Type': 'application/json',
            Accept: 'application/json',
            ...(runId ? { 'X-Paperclip-Run-Id': runId } : {}),
          },
          bodyNote: 'Reads current executionPolicy first and preserves existing fields with expectedExecutionPolicy',
          monitor: {
            nextCheckAt: wakeIso,
            notes: note,
            kind: 'external_service',
            serviceName,
            externalRef: null,
            timeoutAt: null,
            maxAttempts: 1,
            recoveryPolicy: 'wake_owner',
          },
        }
      : {
          method: 'POST',
          url: `${paperclip}/api/companies/{companyId}/schedules`,
          headers: {
            Authorization: 'Bearer [REDACTED]',
            'Content-Type': 'application/json',
            Accept: 'application/json',
            ...(runId ? { 'X-Paperclip-Run-Id': runId } : {}),
          },
          body: {
            target: card,
            message: note,
            at: wakeIso,
          },
        };
    const preview = {
      ok: true,
      dryRun: true,
      card,
      via,
      wakeAt: wakeIso,
      resolution,
      note,
      ...(comment ? { commentBody: `Scheduled wake for ${wakeIso} (${via}): ${note}` } : {}),
      plannedRequest,
    };
    log(opts.json ? JSON.stringify(preview, null, 2) : formatSummary(preview));
    return preview;
  }

  const readHeaders = {
    Authorization: `Bearer ${key}`,
    Accept: 'application/json',
    ...(runId ? { 'X-Paperclip-Run-Id': runId } : {}),
  };
  const writeHeaders = {
    ...readHeaders,
    'Content-Type': 'application/json',
  };

  const issue = await callJson(fetcher, `${paperclip}/api/issues/${encodeURIComponent(card)}`, {
    method: 'GET',
    headers: readHeaders,
    secret: key,
  });

  if (!isPlainObject(issue) || typeof issue.id !== 'string' || typeof issue.companyId !== 'string') {
    throw new Error(`Unexpected Paperclip issue response for ${card}`);
  }
  const ref = typeof issue.identifier === 'string' && issue.identifier ? issue.identifier : issue.id;
  const status = String(issue.status ?? '');

  if (TERMINAL_OR_UNWAKEABLE.has(status)) {
    throw new Error(`Refusing to set wake on ${ref}: card status is '${status}'`);
  }
  if (issue.assigneeUserId) {
    throw new Error(`Refusing to set wake on ${ref}: card is assigned to a user, not an agent`);
  }
  if (typeof issue.assigneeAgentId !== 'string' || !issue.assigneeAgentId) {
    throw new Error(`Refusing to set wake on ${ref}: card has no assigned agent`);
  }

  let result;
  if (via === 'monitor') {
    if (!MONITOR_STATUSES.has(status)) {
      throw new Error(
        `Issue monitor requires status 'in_progress' or 'in_review' (${ref} is '${status}'); update status first or use --via schedule`,
      );
    }
    const existingPolicy = issue.executionPolicy ?? null;
    if (existingPolicy !== null && !isPlainObject(existingPolicy)) {
      throw new Error(`Cannot update ${ref}: existing executionPolicy is not an object`);
    }
    const nextPolicy = {
      ...(existingPolicy ?? {}),
      monitor: {
        nextCheckAt: wakeIso,
        notes: note,
        kind: 'external_service',
        serviceName,
        externalRef: null,
        timeoutAt: null,
        maxAttempts: 1,
        recoveryPolicy: 'wake_owner',
      },
    };
    const updated = await callJson(fetcher, `${paperclip}/api/issues/${encodeURIComponent(issue.id)}`, {
      method: 'PATCH',
      headers: writeHeaders,
      body: {
        executionPolicy: nextPolicy,
        expectedExecutionPolicy: existingPolicy,
      },
      secret: key,
    });
    const savedAt = Date.parse(updated?.monitorNextCheckAt ?? '');
    if (
      !isPlainObject(updated)
      || !Number.isFinite(savedAt)
      || savedAt !== resolution.ms
      || updated.assigneeAgentId !== issue.assigneeAgentId
      || Boolean(updated.assigneeUserId)
      || !MONITOR_STATUSES.has(String(updated.status ?? ''))
    ) {
      throw new Error(
        `Scheduled monitor did not persist cleanly on ${ref} (status=${updated?.status ?? null}, monitorNextCheckAt=${updated?.monitorNextCheckAt ?? null})`,
      );
    }
    result = {
      ok: true,
      dryRun: false,
      via: 'monitor',
      issueId: issue.id,
      identifier: issue.identifier ?? null,
      companyId: issue.companyId,
      assigneeAgentId: updated.assigneeAgentId,
      status: updated.status,
      wakeAt: new Date(savedAt).toISOString(),
      previousWakeAt: issue.monitorNextCheckAt ?? null,
      monitorScheduledBy: updated.monitorScheduledBy ?? null,
      note,
      resolution,
      commentId: null,
    };
  } else {
    const created = await callJson(
      fetcher,
      `${paperclip}/api/companies/${encodeURIComponent(issue.companyId)}/schedules`,
      {
        method: 'POST',
        headers: writeHeaders,
        body: {
          target: ref,
          message: note,
          at: wakeIso,
        },
        secret: key,
      },
    );
    const nextRunMs = Date.parse(created?.nextRunAt ?? '');
    if (
      !isPlainObject(created)
      || typeof created.id !== 'string'
      || !created.id
      || created.status !== 'scheduled'
      || !Number.isFinite(nextRunMs)
      || nextRunMs !== resolution.ms
    ) {
      throw new Error(
        `Scheduled wake did not persist cleanly on ${ref} (status=${created?.status ?? null}, nextRunAt=${created?.nextRunAt ?? null})`,
      );
    }
    result = {
      ok: true,
      dryRun: false,
      via: 'schedule',
      scheduleId: created.id,
      issueId: issue.id,
      identifier: issue.identifier ?? null,
      companyId: issue.companyId,
      assigneeAgentId: issue.assigneeAgentId,
      status,
      wakeAt: new Date(nextRunMs).toISOString(),
      previousWakeAt: issue.monitorNextCheckAt ?? null,
      note,
      resolution,
      commentId: null,
    };
  }

  if (comment) {
    const posted = await callJson(fetcher, `${paperclip}/api/issues/${encodeURIComponent(issue.id)}/comments`, {
      method: 'POST',
      headers: writeHeaders,
      body: { body: `Scheduled wake for ${result.wakeAt} (${via}): ${note}` },
      secret: key,
    });
    result.commentId = isPlainObject(posted) && typeof posted.id === 'string' ? posted.id : null;
  }

  log(opts.json ? JSON.stringify(result, null, 2) : formatSummary(result));
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await setAlarm(process.argv.slice(2)).catch(error => {
    console.error(error instanceof Error ? error.message : 'Alarm clock failed');
    process.exitCode = 1;
  });
}
