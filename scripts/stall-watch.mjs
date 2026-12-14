#!/usr/bin/env node
// Shadow stall watcher. Plain Node: no model calls, no wakes, no scheduler.
// It reads one company's Paperclip cards and an optional promises file, then
// appends shadow-log.jsonl lines for who it WOULD wake, and prints one line.
//
//   node scripts/stall-watch.mjs --cards cards.json --promises promises.json --out shadow-log.jsonl
//   node scripts/stall-watch.mjs --company COMPANY --key C:\path\to\paperclip.key
//
// Cards are a JSON array, or { cards } / { issues }. Each card uses status,
// assignee (or assigneeAgentId), and updatedAt. Optional events, activity, or
// signals are { at, kind }. Pings, listeners, heartbeats (including
// heartbeat.run.progress), cache pings, and doorbells are never progress.
// When any of those lists are present, updatedAt is ignored.
// A comment counts only with evidence, a next action, or a due time.
//
// promises.json is one promise or a list: { owner, action, dueAt, workRef }.
// Defaults, all overridable via --config or flags: assigned 15 min, promise
// grace 5 min, in progress 2 h (sooner when that card's own due time —
// nextActionDueAt, dueAt, or Paperclip monitorNextCheckAt — is sooner and no
// promise already covers it), in_review with an overdue monitor/due time,
// then the deputy, then Warwick, 30 min apart.
// The same would-wake is not written twice inside the cooldown, and each level
// is written once per stall. Nothing is sent.
//
// Optional delivery files stay in shadow mode too. They add no would-wake line
// and send nothing:
//   --bridge-log log.jsonl     carbon-buzz lines whose ev is UNANSWERED
//   --gateway-log gateway.log  NOT-TAKEN and TAKEN lines, key=value or one JSON object
//   --delivery-status delivery-status.json
// A later TAKEN for the same id clears it. A posted reply clears that UNANSWERED.
// The printed line then adds "delivery: N UNANSWERED, M NOT-TAKEN, 0 wakes".

import { readFileSync, appendFileSync, existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULTS = Object.freeze({
  assignedMinutes: 15,
  promiseGraceMinutes: 5,
  inProgressHours: 2,
  escalateMinutes: 30,
  cooldownMinutes: 30,
  warwick: 'Warwick',
});

const CONFIG_KEYS = new Set(Object.keys(DEFAULTS));
const MINUTE = 60_000;
const MAX_PAGES = 100;
const MAX_JSON_CHARS = 5 * 1024 * 1024;
const LIVENESS = /heartbeat|cache[-_ ]?ping|(^|[._-])ping($|[._-])|listener|doorbell|liveness|process-running|(^|[._-])process($|[._-])/i;
const PROGRESS_KINDS = new Set([
  'progress', 'status', 'commit', 'pull-request', 'pull_request', 'review', 'merge',
  'test', 'deliverable', 'decision', 'dependency', 'delivery', 'evidence',
]);

function kindOf(event) {
  return String(event?.kind ?? event?.type ?? event?.action ?? '').toLowerCase();
}

export function isLivenessKind(kind) {
  return LIVENESS.test(String(kind ?? ''));
}

export function isProgressEvent(event) {
  if (!event || typeof event !== 'object') return false;
  if (isLivenessKind(kindOf(event)) || event.liveness === true || event.progress === false) return false;
  if (event.progress === true) return true;
  const kind = kindOf(event);
  if (kind === 'acknowledgement' || kind === 'ack' || kind === 'acknowledged') {
    return Boolean(event.evidence || event.nextAction || event.dueAt);
  }
  if (kind === 'comment' || kind === 'issue.comment_added') return Boolean(event.evidence || event.nextAction || event.dueAt);
  return PROGRESS_KINDS.has(kind);
}

function isAck(event) {
  if (!event || typeof event !== 'object' || isLivenessKind(kindOf(event))) return false;
  const kind = kindOf(event);
  return kind === 'acknowledgement' || kind === 'ack' || kind === 'acknowledged';
}

function parseTime(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.getTime();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function iso(ms) {
  return ms == null ? null : new Date(ms).toISOString();
}

function eventsOf(card) {
  return [card?.events, card?.activity, card?.signals].filter(Array.isArray).flat();
}

function timedEvents(card, nowMs) {
  const events = [];
  for (const event of eventsOf(card)) {
    const at = parseTime(event?.at ?? event?.createdAt ?? event?.updatedAt);
    if (at != null && at <= nowMs) events.push({ event, at });
  }
  return events;
}

export function lastProgressMs(card, nowMs) {
  const events = timedEvents(card, nowMs);
  if (events.length) {
    const progress = events.filter(item => isProgressEvent(item.event)).map(item => item.at);
    if (progress.length) return Math.max(...progress);
    return parseTime(card.assignedAt) ?? parseTime(card.startedAt) ?? parseTime(card.createdAt);
  }
  return parseTime(card?.lastProgressAt) ?? parseTime(card?.updatedAt) ?? parseTime(card?.startedAt) ?? parseTime(card?.createdAt);
}

function ackedSince(card, nowMs, sinceMs) {
  return timedEvents(card, nowMs).some(item => item.at >= sinceMs && isAck(item.event));
}

function person(value) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (value && typeof value === 'object') {
    const name = value.name || value.id;
    if (name) return String(name);
  }
  return null;
}

function assigneeOf(card) {
  if (!card) return null;
  return person(card.assignee) || person(card.assigneeName) || person(card.assigneeAgentName)
    || (typeof card.assigneeAgentId === 'string' && card.assigneeAgentId)
    || (typeof card.assigneeUserId === 'string' && card.assigneeUserId)
    || null;
}

function deputyOf(card, promise) {
  const listed = Array.isArray(card?.deputies) ? card.deputies[0] : null;
  return person(promise?.deputy) || person(card?.deputy) || person(card?.deputyAgentId) || person(listed);
}

function statusOf(card) {
  return String(card?.status ?? '').toLowerCase().replaceAll('-', '_');
}

function refsOf(card) {
  return [card?.workRef, card?.identifier, card?.id, card?.issueNumber != null ? String(card.issueNumber) : null]
    .filter(value => value != null && value !== '')
    .map(value => String(value));
}

function cardFor(cards, workRef) {
  return cards.find(card => refsOf(card).includes(String(workRef))) ?? null;
}

function levelFor(nowMs, opensAt, escalateMs) {
  if (nowMs < opensAt) return -1;
  return Math.min(2, Math.floor((nowMs - opensAt) / escalateMs));
}

function targetFor(level, owner, deputy, warwick) {
  if (level <= 0) return owner;
  if (level === 1 && deputy && deputy !== owner) return deputy;
  return warwick;
}

function resolvedLevel(nowMs, opensAt, escalateMs, owner, deputy, warwick) {
  const level = levelFor(nowMs, opensAt, escalateMs);
  if (level < 0) return null;
  const target = targetFor(level, owner, deputy, warwick);
  for (let earlier = 0; earlier < level; earlier++) {
    if (targetFor(earlier, owner, deputy, warwick) === target) return { level: earlier, target };
  }
  return { level, target };
}

function parked(lines, refs, progressAt, warwick) {
  return lines.some(line => refs.includes(String(line.workRef)) && line.lastProgressAt === progressAt && line.wouldWake === warwick);
}

function primaryRef(card, promises) {
  const refs = refsOf(card);
  const linked = promises.find(promise => refs.includes(String(promise.workRef)));
  return linked ? String(linked.workRef) : (refs[0] ?? null);
}

function duplicate(lines, alert, nowMs, cooldownMs) {
  return lines.some(line => {
    if (line.workRef !== alert.workRef || line.condition !== alert.condition || line.episode !== alert.episode) return false;
    if (line.level === alert.level) return true;
    const at = parseTime(line.at);
    return line.wouldWake === alert.wouldWake && at != null && (nowMs - at) < cooldownMs;
  });
}

function line({ now, target, why, condition, level, workRef, owner, action, dueAt, progressAt, episode }) {
  return {
    at: now.toISOString(),
    wouldWake: target,
    why,
    condition,
    level,
    workRef,
    owner,
    action: action ?? null,
    dueAt: dueAt ?? null,
    lastProgressAt: progressAt,
    episode,
    sent: false,
  };
}

function consider(alerts, emitted, alert, nowMs, cooldownMs, warwick, refs) {
  if (!alert?.wouldWake) return;
  if (parked(emitted, refs, alert.lastProgressAt, warwick)) return;
  if (duplicate(emitted, alert, nowMs, cooldownMs)) return;
  emitted.push(alert);
  alerts.push(alert);
}

export function summarise(alerts) {
  if (!alerts.length) return 'shadow: 0 would-wake, 0 sent';
  const who = alerts.map(alert => `${alert.wouldWake}: ${alert.why}`).join('; ');
  return `shadow: ${alerts.length} would-wake, 0 sent — ${who}`;
}

export function evaluate({ cards = [], promises = [], now, config = DEFAULTS, prior = [] }) {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new Error('now must be a valid Date');
  const nowMs = now.getTime();
  const graceMs = config.promiseGraceMinutes * MINUTE;
  const escalateMs = config.escalateMinutes * MINUTE;
  const cooldownMs = config.cooldownMinutes * MINUTE;
  const progressWindow = config.inProgressHours * 60 * MINUTE;
  const emitted = [...prior];
  const alerts = [];

  for (const promise of promises) {
    const dueMs = parseTime(promise.dueAt);
    if (dueMs == null) continue;
    const card = cardFor(cards, promise.workRef);
    const progress = card ? lastProgressMs(card, nowMs) : null;
    const opensAt = dueMs + graceMs;
    if (nowMs < opensAt) continue;
    if ((progress != null && progress >= dueMs) || (card && ackedSince(card, nowMs, dueMs))) continue;
    const owner = person(promise.owner);
    const deputy = deputyOf(card, promise);
    const resolved = resolvedLevel(nowMs, opensAt, escalateMs, owner, deputy, config.warwick);
    if (!resolved) continue;
    const base = `promise more than ${config.promiseGraceMinutes} min overdue: "${promise.action}" due ${promise.dueAt}`;
    const why = resolved.level <= 0
      ? base
      : `${base}; no progress, escalate to ${resolved.target === config.warwick ? config.warwick : `deputy ${resolved.target}`}`;
    const refs = card ? refsOf(card) : [String(promise.workRef)];
    consider(alerts, emitted, line({
      now, target: resolved.target, why, condition: 'promise-overdue', level: resolved.level,
      workRef: String(promise.workRef), owner, action: promise.action, dueAt: promise.dueAt,
      progressAt: iso(progress), episode: `promise:${promise.dueAt}`,
    }), nowMs, cooldownMs, config.warwick, refs);
  }

  for (const card of cards) {
    const status = statusOf(card);
    const owner = assigneeOf(card);
    const refs = refsOf(card);
    const workRef = primaryRef(card, promises);
    if (!owner || !workRef) continue;
    if (status === 'done' || status === 'cancelled' || status === 'backlog') continue;
    const progress = lastProgressMs(card, nowMs);
    const deputy = deputyOf(card, null);
    const covered = promises.some(promise => refs.includes(String(promise.workRef)));

    if (status === 'todo' || status === 'assigned') {
      const assignedAt = parseTime(card.assignedAt) ?? parseTime(card.createdAt);
      if (assignedAt != null) {
        const opened = assignedAt + config.assignedMinutes * MINUTE;
        const acknowledged = (progress != null && progress > assignedAt) || ackedSince(card, nowMs, assignedAt + 1);
        if (!acknowledged) {
          const resolved = resolvedLevel(nowMs, opened, escalateMs, owner, deputy, config.warwick);
          if (resolved) {
            const base = `assigned with no progress for ${config.assignedMinutes} min`;
            const why = resolved.level <= 0
              ? base
              : `${base}; escalate to ${resolved.target === config.warwick ? config.warwick : `deputy ${resolved.target}`}`;
            consider(alerts, emitted, line({
              now, target: resolved.target, why, condition: 'assigned-no-progress', level: resolved.level,
              workRef, owner, progressAt: iso(progress), episode: `assigned:${iso(assignedAt)}`,
            }), nowMs, cooldownMs, config.warwick, refs);
          }
        }
      }
    }

    if (status === 'in_progress') {
      if (progress == null) continue;
      let opensAt = progress + progressWindow;
      let sooner = false;
      const dueRaw = card.nextActionDueAt ?? card.dueAt ?? card.monitorNextCheckAt;
      const dueMs = parseTime(dueRaw);
      if (!covered && dueMs != null && dueMs + graceMs < opensAt) {
        opensAt = dueMs + graceMs;
        sooner = true;
      }
      const resolved = resolvedLevel(nowMs, opensAt, escalateMs, owner, deputy, config.warwick);
      if (!resolved) continue;
      const note = sooner ? (person(card.monitorNotes) ?? person(card.nextAction)) : null;
      const dueLabel = note ? `"${note}" due ${dueRaw}` : `due ${dueRaw}`;
      const base = sooner
        ? `in progress, due sooner than ${config.inProgressHours} h: ${dueLabel}`
        : `in progress with no change for ${config.inProgressHours} h`;
      const why = resolved.level <= 0
        ? base
        : `${base}; escalate to ${resolved.target === config.warwick ? config.warwick : `deputy ${resolved.target}`}`;
      consider(alerts, emitted, line({
        now, target: resolved.target, why, condition: 'in-progress-stale', level: resolved.level,
        workRef, owner, action: note, dueAt: sooner ? dueRaw : null, progressAt: iso(progress), episode: `progress:${iso(progress)}`,
      }), nowMs, cooldownMs, config.warwick, refs);
    }

    if (status === 'in_review') {
      const dueRaw = card.nextActionDueAt ?? card.dueAt ?? card.monitorNextCheckAt;
      const dueMs = parseTime(dueRaw);
      if (!covered && dueMs != null) {
        const opensAt = dueMs + graceMs;
        if (nowMs >= opensAt && !((progress != null && progress >= dueMs) || ackedSince(card, nowMs, dueMs))) {
          const resolved = resolvedLevel(nowMs, opensAt, escalateMs, owner, deputy, config.warwick);
          if (resolved) {
            const note = person(card.monitorNotes) ?? person(card.nextAction);
            const dueLabel = note ? `"${note}" due ${dueRaw}` : `due ${dueRaw}`;
            const base = `in review, wake more than ${config.promiseGraceMinutes} min overdue: ${dueLabel}`;
            const why = resolved.level <= 0
              ? base
              : `${base}; escalate to ${resolved.target === config.warwick ? config.warwick : `deputy ${resolved.target}`}`;
            consider(alerts, emitted, line({
              now, target: resolved.target, why, condition: 'monitor-overdue', level: resolved.level,
              workRef, owner, action: note, dueAt: dueRaw, progressAt: iso(progress), episode: `monitor:${dueRaw}`,
            }), nowMs, cooldownMs, config.warwick, refs);
          }
        }
      }
    }
  }

  return alerts;
}

function readJson(file) {
  const text = readFileSync(file, 'utf8');
  if (text.length > MAX_JSON_CHARS) throw new Error(`Refusing to read ${file}: file is too large`);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Invalid JSON: ${file}`);
  }
}

export function readCards(file) {
  const body = readJson(file);
  const cards = Array.isArray(body) ? body : body?.cards ?? body?.issues;
  if (!Array.isArray(cards)) throw new Error('--cards must be a list of cards');
  return cards;
}

export function readPromises(file) {
  const body = readJson(file);
  const list = Array.isArray(body) ? body : Array.isArray(body?.promises) ? body.promises : [body];
  return list.map((promise, index) => {
    if (!promise || typeof promise !== 'object') throw new Error(`Promise ${index + 1} is not an object`);
    for (const field of ['owner', 'action', 'dueAt', 'workRef']) {
      if (typeof promise[field] !== 'string' || promise[field].trim() === '') throw new Error(`Promise ${index + 1} needs ${field}`);
    }
    if (parseTime(promise.dueAt) == null) throw new Error(`Promise ${index + 1} dueAt is not a time`);
    return {
      owner: promise.owner.trim(),
      action: promise.action.trim(),
      dueAt: new Date(promise.dueAt).toISOString(),
      workRef: promise.workRef.trim(),
      deputy: person(promise.deputy),
    };
  });
}

export function readKey(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    throw new Error('Cannot read the API key file');
  }
  const key = text.trim();
  if (!key) throw new Error('The API key file is empty');
  return key;
}

export function readConfig(file) {
  const body = readJson(file);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('--config must be a JSON object');
  for (const key of Object.keys(body)) {
    if (!CONFIG_KEYS.has(key)) throw new Error(`Unknown config field: ${key}`);
  }
  return body;
}

function numberOption(value, name) {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`${name} must be a positive number`);
  return parsed;
}

export function configFrom(opts = {}, fileConfig = {}) {
  const merged = { ...DEFAULTS, ...fileConfig };
  for (const key of ['assignedMinutes', 'promiseGraceMinutes', 'inProgressHours', 'escalateMinutes', 'cooldownMinutes']) {
    if (opts[key] != null) merged[key] = opts[key];
    merged[key] = numberOption(merged[key], key);
  }
  if (opts.warwick != null) merged.warwick = opts.warwick;
  if (typeof merged.warwick !== 'string' || merged.warwick.trim() === '') throw new Error('warwick must be a name');
  merged.warwick = merged.warwick.trim();
  return merged;
}

export function options(argv) {
  const flags = {
    '--company': 'company',
    '--key': 'key',
    '--paperclip': 'paperclip',
    '--cards': 'cards',
    '--promises': 'promises',
    '--now': 'now',
    '--out': 'out',
    '--config': 'config',
    '--assigned-minutes': 'assignedMinutes',
    '--promise-grace-minutes': 'promiseGraceMinutes',
    '--in-progress-hours': 'inProgressHours',
    '--escalate-minutes': 'escalateMinutes',
    '--cooldown-minutes': 'cooldownMinutes',
    '--warwick': 'warwick',
    '--bridge-log': 'bridgeLog',
    '--gateway-log': 'gatewayLog',
    '--delivery-status': 'deliveryStatus',
  };
  const result = { paperclip: 'http://127.0.0.1:3100', out: 'shadow-log.jsonl' };
  for (let i = 0; i < argv.length; i++) {
    const name = flags[argv[i]];
    if (!name) throw new Error('Invalid command-line arguments');
    const value = argv[++i];
    if (!value || value.startsWith('--')) throw new Error(`${argv[i - 1]} needs a value`);
    result[name] = value;
  }
  if (!result.cards && !(result.key && result.company)) throw new Error('Required: --cards FILE, or --company ID --key FILE');
  return result;
}

export async function fetchCards({ paperclip, company, key, fetcher = fetch }) {
  let base;
  try {
    base = new URL(paperclip);
  } catch {
    throw new Error('--paperclip must be an HTTP(S) URL');
  }
  if (base.protocol !== 'http:' && base.protocol !== 'https:') throw new Error('--paperclip must be an HTTP(S) URL');
  const cards = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = new URL(`/api/companies/${encodeURIComponent(company)}/issues`, base);
    url.searchParams.set('limit', '100');
    url.searchParams.set('offset', String(page * 100));
    const response = await fetcher(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
    });
    if (!response?.ok) throw new Error(`GET issues: HTTP ${response?.status ?? 'error'}`);
    const body = await response.json();
    const batch = Array.isArray(body) ? body : body?.issues ?? body?.items;
    if (!Array.isArray(batch)) throw new Error('Unexpected Paperclip issue response');
    cards.push(...batch);
    const more = response.headers?.get?.('X-Paperclip-Has-More');
    if (more === 'false' || batch.length < 100) return cards;
  }
  throw new Error('Paperclip issue list did not end');
}

export function readLog(file) {
  if (!existsSync(file)) return [];
  const text = readFileSync(file, 'utf8');
  const lines = [];
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    if (raw.trim() === '') continue;
    try {
      lines.push(JSON.parse(raw));
    } catch {
      throw new Error(`Invalid shadow log line ${index + 1}`);
    }
  }
  return lines;
}

export function appendLog(file, alerts) {
  if (!alerts.length) return;
  appendFileSync(file, `${alerts.map(alert => JSON.stringify(alert)).join('\n')}\n`);
}

const NOT_TAKEN = /(?:^|[^A-Za-z0-9-])NOT-TAKEN(?:$|[^A-Za-z0-9-])/;
const TAKEN = /(?:^|[^A-Za-z0-9-])TAKEN(?:$|[^A-Za-z0-9-])/;

function jsonlEvents(text) {
  const events = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    if (!raw.trim()) continue;
    try {
      const event = JSON.parse(raw);
      if (event && typeof event === 'object' && !Array.isArray(event)) events.push(event);
    } catch { /* a gateway or bridge log can contain plain text too */ }
  }
  return events;
}

function signalName(record) {
  const value = record?.status ?? record?.ev ?? record?.state ?? record?.signal;
  if (value === 'NOT-TAKEN' || value === 'TAKEN' || value === 'UNANSWERED') return value;
  return null;
}

function fieldsFromLine(line) {
  const trimmed = line.trim();
  if (trimmed.startsWith('{')) {
    try {
      const body = JSON.parse(trimmed);
      if (body && typeof body === 'object' && !Array.isArray(body)) return body;
    } catch { /* key=value on the same line */ }
  }
  const fields = {};
  const stamp = trimmed.match(/^(\d{4}-\d{2}-\d{2}T\S+)/);
  if (stamp) fields.at = stamp[1];
  for (const match of trimmed.matchAll(/(?:^|\s)([A-Za-z][\w-]*)=(\S+)/g)) fields[match[1]] = match[2];
  return fields;
}

function lineSignal(line, fields) {
  const named = signalName(fields);
  if (named) return named;
  if (NOT_TAKEN.test(line)) return 'NOT-TAKEN';
  if (TAKEN.test(line)) return 'TAKEN';
  return null;
}

function deliveryItems(body) {
  if (body == null) return [];
  if (Array.isArray(body)) return body;
  if (typeof body !== 'object') return [];
  for (const key of ['items', 'deliveries', 'queue', 'events']) {
    if (Array.isArray(body[key])) return body[key];
  }
  if (signalName(body)) return [body];
  return [];
}

function textField(value) {
  return typeof value === 'string' ? value : null;
}

export function collectDelivery({ bridgeLog = '', gatewayLog = '', deliveryStatus = null } = {}) {
  const unanswered = [];
  const answered = new Set();
  const seenUnanswered = new Set();
  for (const event of jsonlEvents(bridgeLog)) {
    if (event.ev === 'posted' && typeof event.replyTo === 'string') answered.add(event.replyTo);
    if (event.ev === 'UNANSWERED' && typeof event.id === 'string' && !seenUnanswered.has(event.id)) {
      seenUnanswered.add(event.id);
      unanswered.push({
        source: 'bridge-log',
        id: event.id,
        at: textField(event.at),
        minutes: typeof event.minutes === 'number' ? event.minutes : null,
      });
    }
  }

  const open = new Map();
  for (const raw of String(gatewayLog ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const fields = fieldsFromLine(line);
    const signal = lineSignal(line, fields);
    const id = textField(fields.id);
    if (signal === 'TAKEN') {
      if (id) open.delete(id);
      continue;
    }
    if (signal !== 'NOT-TAKEN') continue;
    const key = id ?? `line:${line}`;
    if (open.has(key)) continue;
    open.set(key, { source: 'gateway-log', id, at: textField(fields.at), agent: textField(fields.agent) });
  }

  for (const item of deliveryItems(deliveryStatus)) {
    if (!item || typeof item !== 'object') continue;
    const signal = signalName(item);
    const id = textField(item.id);
    if (signal === 'TAKEN') {
      if (id) open.delete(id);
      continue;
    }
    if (signal !== 'NOT-TAKEN') continue;
    const key = id ?? `status:${JSON.stringify(item)}`;
    const existing = open.get(key);
    if (existing) {
      if (existing.source === 'gateway-log') existing.source = 'gateway-log+delivery-status';
      continue;
    }
    open.set(key, { source: 'delivery-status', id, at: textField(item.at), agent: textField(item.agent) });
  }

  return {
    unanswered: unanswered.filter(item => !answered.has(item.id)),
    notTaken: [...open.values()],
    sent: false,
    wakes: 0,
  };
}

export function summariseDelivery(delivery) {
  const unanswered = delivery?.unanswered?.length ?? 0;
  const notTaken = delivery?.notTaken?.length ?? 0;
  return `delivery: ${unanswered} UNANSWERED, ${notTaken} NOT-TAKEN, 0 wakes`;
}

function readText(file, label) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    throw new Error(`Cannot read ${label}`);
  }
  if (text.length > MAX_JSON_CHARS) throw new Error(`Refusing to read ${file}: file is too large`);
  return text;
}

function deliveryFromOpts(opts) {
  if (!opts.bridgeLog && !opts.gatewayLog && !opts.deliveryStatus) return null;
  return collectDelivery({
    bridgeLog: opts.bridgeLog ? readText(opts.bridgeLog, 'the bridge log') : '',
    gatewayLog: opts.gatewayLog ? readText(opts.gatewayLog, 'the gateway log') : '',
    deliveryStatus: opts.deliveryStatus ? readJson(opts.deliveryStatus) : null,
  });
}

export async function run(argv, { fetcher = fetch, log = console.log, cwd = process.cwd() } = {}) {
  const opts = options(argv);
  const config = configFrom(opts, opts.config ? readConfig(opts.config) : {});
  const now = opts.now ? new Date(opts.now) : new Date();
  if (Number.isNaN(now.getTime())) throw new Error('--now must be an ISO time');
  const cards = opts.cards
    ? readCards(opts.cards)
    : await fetchCards({ paperclip: opts.paperclip, company: opts.company, key: readKey(opts.key), fetcher });
  const promises = opts.promises ? readPromises(opts.promises) : [];
  const out = isAbsolute(opts.out) ? opts.out : join(cwd, opts.out);
  const alerts = evaluate({ cards, promises, now, config, prior: readLog(out) });
  appendLog(out, alerts);
  const delivery = deliveryFromOpts(opts);
  const summary = delivery ? `${summarise(alerts)}; ${summariseDelivery(delivery)}` : summarise(alerts);
  log(summary);
  return { alerts, summary, delivery };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await run(process.argv.slice(2)).catch(error => {
    console.error(error instanceof Error ? error.message : 'Stall watcher failed');
    process.exitCode = 1;
  });
}
