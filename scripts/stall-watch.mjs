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
//
// Optional Buzz notice (GH-21, off unless asked): --notify-buzz
//   --crumpet-pubkey HEX|npub1...   (env STAPLE_CRUMPET_PUBKEY)   who gets the DM
//   --buzz-identity FILE            (env STAPLE_BUZZ_IDENTITY)    the sender's identity file
//   --buzz-dir DIR                  (env STAPLE_BUZZ_DIR)         where buzz-bell's lib.mjs lives
//   --board-url URL                 (env STAPLE_BOARD_URL)        optional, e.g. https://host:3100/STA/issues
// Each alert that would wake Warwick (level 1 or 2 with Warwick as the target, so owner and deputy alerts never
// send) sends ONE Buzz DM to Crumpet: workRef, title, condition, owner, last progress and age, plus
// "Card: <board-url>/<identifier>" when both are known. No card description and no keys are ever sent.
// Once per workRef + episode, tracked in <out>.notified.json (separate from the log dedupe). notifiedAt is set,
// and the log line says sent:true, only when the relay answers OK. A failed send logs sent:false and an error
// code (relay-rejected, timeout, send-threw) and the next run retries while the same stall is still open.
// If any of the three required settings is missing the run stops at once with a non-zero exit.
// Without --notify-buzz nothing is sent and the output and log are unchanged.
//
// Delivery alerts in two tiers (GH-21, same --notify-buzz and the same settings, only with --bridge-log and/or --gateway-log):
//   --owner-pubkey HEX|npub1...     (env STAPLE_OWNER_PUBKEY)     tier 1 recipient; unset = tier 1 is skipped, never sent to Crumpet instead
//   --delivery-owner-minutes N      default 30    an UNANSWERED/NOT-TAKEN row still open this long: ONE DM to the owner
//   --delivery-warwick-minutes N    default 120   still open this long: ONE DM to the Crumpet pubkey above
//   --bridge-config FILE            the bridge's config.json; only its static "names" map is read (pubkey -> name), no lookups
// A row is open until a posted reply (replyTo = its id) appears in the bridge log, or a later TAKEN for its id. Age is now minus
// the woke time (wokeAt on the UNANSWERED line; else that line's own time minus its window), or now minus the NOT-TAKEN time.
// Each tier is notified once, tracked in <out>.notified.json under delivery|<id>|owner and ...|warwick; a failed send
// is retried each run while the row is open. The DM never holds message text, full ids or keys:
//   "Staple delivery for owner: <agent|unknown> has not <answered|taken> a message for <age> (channel <8>, from <name|8>, wake <8>)."
// The printed count line is the same with or without --notify-buzz. Tests use --now as the clock.
//
// Deaf bridges (GH-21, off unless asked; the rules are in stall-watch-bridges.mjs):
//   --bridge NAME=LOG               a Buzz bridge and its log.jsonl on this machine; repeat for each bridge
//   --bridge-deaf-minutes N         default 10
// A bridge not listening that long gives one line in the shadow log, and one more when it recovers. With --notify-buzz the
// same two go to the owner pubkey as Buzz DMs. Without an owner pubkey they are only logged, never sent to Crumpet instead.
// While Buzz is down the DM is held and retried every run; after a recovery one DM covers the whole episode.
// A chat rollover the bridge refused (wrong model, GH-84) gives one more notice by the same rules.
// Followed in <out>.bridges.json. The printed line then adds "bridges: Carbon listening, Gravity DEAF 25m".

import { readFileSync, appendFileSync, existsSync, writeFileSync, renameSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sendBuzzDm } from '../lib/buzz-dm.mjs';
import { readTail, watchBridges } from './stall-watch-bridges.mjs';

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

export function summarise(alerts, sent = 0) {
  if (!alerts.length) return `shadow: 0 would-wake, ${sent} sent`;
  const who = alerts.map(alert => `${alert.wouldWake}: ${alert.why}`).join('; ');
  return `shadow: ${alerts.length} would-wake, ${sent} sent — ${who}`;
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
    '--crumpet-pubkey': 'crumpetPubkey',
    '--buzz-identity': 'buzzIdentity',
    '--buzz-dir': 'buzzDir',
    '--board-url': 'boardUrl',
    '--owner-pubkey': 'ownerPubkey',
    '--delivery-owner-minutes': 'deliveryOwnerMinutes',
    '--delivery-warwick-minutes': 'deliveryWarwickMinutes',
    '--bridge-config': 'bridgeConfig',
    '--bridge': 'bridge',
    '--bridge-deaf-minutes': 'bridgeDeafMinutes',
  };
  const result = { paperclip: 'http://127.0.0.1:3100', out: 'shadow-log.jsonl' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--notify-buzz') {
      result.notifyBuzz = true;
      continue;
    }
    const name = flags[argv[i]];
    if (!name) throw new Error('Invalid command-line arguments');
    const value = argv[++i];
    if (!value || value.startsWith('--')) throw new Error(`${argv[i - 1]} needs a value`);
    if (name === 'bridge') {
      const [, bridge, file] = /^([\w .-]{1,32})=(.+)$/.exec(value) ?? [];
      if (!file) throw new Error('--bridge needs NAME=LOG');
      result.bridges ??= [];
      if (result.bridges.some(b => b.name === bridge)) throw new Error(`--bridge ${bridge} is given twice`);
      result.bridges.push({ name: bridge, file });
      continue;
    }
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
      const who = Object.fromEntries(['agent', 'channel', 'root', 'from', 'wokeAt'].filter(k => textField(event[k])).map(k => [k, event[k]]));
      unanswered.push({
        source: 'bridge-log',
        id: event.id,
        ...who,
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

// --- Buzz notice for Warwick-level stalls (GH-21) ---------------------------------------------------------------

const NOTIFY_SETTINGS = [
  ['crumpetPubkey', '--crumpet-pubkey', 'STAPLE_CRUMPET_PUBKEY'],
  ['buzzIdentity', '--buzz-identity', 'STAPLE_BUZZ_IDENTITY'],
  ['buzzDir', '--buzz-dir', 'STAPLE_BUZZ_DIR'],
];

export function notifyConfig(opts, env = process.env) {
  const pick = (key, envName) => {
    const value = opts[key] ?? env?.[envName];
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  };
  const missing = NOTIFY_SETTINGS.filter(([key, , envName]) => !pick(key, envName)).map(([, flag, envName]) => `${flag} (or ${envName})`);
  if (missing.length) throw new Error(`--notify-buzz needs: ${missing.join(', ')}`);
  const recipientPubkey = pick('crumpetPubkey', 'STAPLE_CRUMPET_PUBKEY');
  if (!/^[0-9a-f]{64}$/i.test(recipientPubkey) && !/^npub1[0-9a-z]+$/.test(recipientPubkey)) {
    throw new Error('The Crumpet pubkey must be 64 hex characters or an npub1... key');
  }
  const ownerPubkey = pick('ownerPubkey', 'STAPLE_OWNER_PUBKEY');
  if (ownerPubkey && !/^[0-9a-f]{64}$/i.test(ownerPubkey) && !/^npub1[0-9a-z]+$/.test(ownerPubkey)) {
    throw new Error('The owner pubkey must be 64 hex characters or an npub1... key');
  }
  return {
    recipientPubkey,
    ownerPubkey,
    deliveryOwnerMinutes: numberOption(opts.deliveryOwnerMinutes ?? 30, '--delivery-owner-minutes'),
    deliveryWarwickMinutes: numberOption(opts.deliveryWarwickMinutes ?? 120, '--delivery-warwick-minutes'),
    identityFile: pick('buzzIdentity', 'STAPLE_BUZZ_IDENTITY'),
    buzzDir: pick('buzzDir', 'STAPLE_BUZZ_DIR'),
    boardUrl: pick('boardUrl', 'STAPLE_BOARD_URL'),
  };
}

const defaultSender = ({ buzzDir, identityFile, recipientPubkey, text }) => sendBuzzDm({ buzzDir, identityFile, recipientPubkey, text });

function isWarwickAlert(alert, config) {
  return alert.wouldWake === config.warwick && alert.level >= 1;
}

function notifyKey(alert) {
  return `${alert.workRef}|${alert.condition}|${alert.episode}`;
}

function readNotified(file) {
  if (!existsSync(file)) return {};
  const body = readJson(file);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error(`Invalid notified state: ${file}`);
  return body;
}

function writeNotified(file, state) {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(tmp, file);
}

function ageOf(fromIso, nowMs) {
  return ageFromMs(parseTime(fromIso), nowMs);
}

function ageFromMs(from, nowMs) {
  if (from == null || from > nowMs) return null;
  const minutes = Math.floor((nowMs - from) / MINUTE);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

export function dmText(alert, card, now, config, boardUrl) {
  const title = typeof card?.title === 'string' ? card.title.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
  const age = ageOf(alert.lastProgressAt, now.getTime());
  const since = alert.lastProgressAt ?? 'unknown';
  const identifier = typeof card?.identifier === 'string' && card.identifier.trim() ? card.identifier.trim() : null;
  const link = boardUrl && identifier ? ` Card: ${boardUrl.replace(/\/+$/, '')}/${encodeURIComponent(identifier)}.` : '';
  const head = `Staple stall for ${config.warwick}: ${alert.workRef}${title ? ` ${title}` : ''}`;
  return `${head}, ${alert.condition}, owner ${alert.owner}, no progress since ${since}${age ? ` (${age})` : ''}.${link}`;
}

async function attempt(sender, notify, text) {
  try {
    const res = await sender({ buzzDir: notify.buzzDir, identityFile: notify.identityFile, recipientPubkey: notify.recipientPubkey, text });
    if (res?.ok === true) return { ok: true };
    return { ok: false, error: res?.msg === 'timeout' ? 'timeout' : 'relay-rejected' };
  } catch {
    return { ok: false, error: 'send-threw' };
  }
}

// Sends one DM per new Warwick-level alert, and retries earlier failures while the same stall is still open.
// New alerts are decorated in place (sent / notifiedAt / error) before they are logged; a retry that succeeds
// returns an extra log line. Notified state is saved after every attempt.
async function notifyWarwick({ alerts, cards, promises, now, config, notify, sender, statePath }) {
  const state = readNotified(statePath);
  const nowIso = now.toISOString();
  const fresh = alerts.filter(alert => isWarwickAlert(alert, config));
  const freshKeys = new Set(fresh.map(notifyKey));
  const retries = evaluate({ cards, promises, now, config, prior: [] })
    .filter(alert => isWarwickAlert(alert, config) && !freshKeys.has(notifyKey(alert)))
    .filter(alert => state[notifyKey(alert)] && !state[notifyKey(alert)].notifiedAt);
  const extraLines = [];
  let sent = 0;
  for (const [alert, isRetry] of [...fresh.map(a => [a, false]), ...retries.map(a => [a, true])]) {
    const key = notifyKey(alert);
    if (state[key]?.notifiedAt) {
      if (!isRetry) { alert.sent = true; alert.notifiedAt = state[key].notifiedAt; }
      continue;
    }
    const text = dmText(alert, cardFor(cards, alert.workRef), now, config, notify.boardUrl);
    const result = await attempt(sender, notify, text);
    if (result.ok) {
      sent++;
      state[key] = { notifiedAt: nowIso };
    } else {
      state[key] = { failedAt: nowIso, error: result.error, attempts: (state[key]?.attempts ?? 0) + 1 };
    }
    writeNotified(statePath, state);
    if (!isRetry) {
      alert.sent = result.ok;
      if (result.ok) alert.notifiedAt = nowIso;
      else alert.error = result.error;
    } else if (result.ok) {
      extraLines.push({ ...alert, at: nowIso, sent: true, notifiedAt: nowIso });
    }
  }
  return { sent, extraLines };
}

// --- Delivery alerts in two tiers (GH-21) ------------------------------------------------------------------------

// The bridge's static names map only (pubkey -> name), as bridge.mjs senderLine reads cfg.names. No profile lookups.
function bridgeNames(file) {
  if (!file) return {};
  const body = readJson(file);
  const names = body && typeof body === 'object' ? body.names : null;
  return names && typeof names === 'object' && !Array.isArray(names) ? names : {};
}

function senderName(from, names) {
  if (typeof from !== 'string' || !from) return 'unknown';
  const known = Object.hasOwn(names, from) && typeof names[from] === 'string' ? names[from].replace(/[\r\n]+/g, ' ').trim().slice(0, 32) : '';
  return known || from.slice(0, 8);
}

function deliveryRows(delivery) {
  const rows = [];
  for (const item of delivery?.unanswered ?? []) {
    const woke = parseTime(item.wokeAt);
    const logged = parseTime(item.at);
    const start = woke ?? (logged != null && typeof item.minutes === 'number' ? logged - item.minutes * MINUTE : null);
    rows.push({ id: item.id, start, verb: 'answered', agent: item.agent, channel: item.channel, from: item.from });
  }
  for (const item of delivery?.notTaken ?? []) {
    rows.push({ id: item.id, start: parseTime(item.at), verb: 'taken', agent: item.agent });
  }
  return rows.filter(row => typeof row.id === 'string' && row.id && row.start != null);
}

function deliveryText(row, tier, age, names, config) {
  const short = value => (typeof value === 'string' && value ? value.slice(0, 8) : 'unknown');
  const who = tier === 'owner' ? 'owner' : config.warwick;
  const agent = typeof row.agent === 'string' && row.agent ? row.agent.replace(/\s+/g, ' ').trim().slice(0, 32) : 'unknown';
  return `Staple delivery for ${who}: ${agent} has not ${row.verb} a message for ${age} (channel ${short(row.channel)}, from ${senderName(row.from, names)}, wake ${short(row.id)}).`;
}

function deliveryKey(id, tier) {
  return `delivery|${id}|${tier}`;
}

function legacyDeliveryKeys(state, id, tier) {
  const prefix = 'delivery|';
  const suffix = `|${id}|${tier}`;
  return Object.keys(state).filter(key => {
    if (key.length <= prefix.length + suffix.length) return false;
    if (!key.startsWith(prefix) || !key.endsWith(suffix)) return false;
    const source = key.slice(prefix.length, key.length - suffix.length);
    return !source.includes('|');
  });
}

// One DM per tier per open row, keyed on id + tier (not source) so adding a second source does not re-alert.
// Legacy delivery|<source>|<id>|<tier> entries in notified.json are still recognized for (id, tier) dedupe and retry counts.
// notifiedAt is set only on relay OK; a failure is kept (failedAt, error, attempts) and retried while the row is still open.
async function notifyDelivery({ delivery, now, config, notify, sender, statePath, names }) {
  const notices = [];
  const nowMs = now.getTime();
  const tiers = [
    { tier: 'owner', minutes: notify.deliveryOwnerMinutes, recipientPubkey: notify.ownerPubkey },
    { tier: 'warwick', minutes: notify.deliveryWarwickMinutes, recipientPubkey: notify.recipientPubkey },
  ];
  let state = null;
  for (const row of deliveryRows(delivery)) {
    for (const { tier, minutes, recipientPubkey } of tiers) {
      if (!recipientPubkey || nowMs - row.start < minutes * MINUTE) continue;
      state ??= readNotified(statePath);
      const key = deliveryKey(row.id, tier);
      const legacyKeys = legacyDeliveryKeys(state, row.id, tier);
      if (state[key]?.notifiedAt || legacyKeys.some(legacyKey => state[legacyKey]?.notifiedAt)) continue;
      const priorAttempts = [state[key], ...legacyKeys.map(legacyKey => state[legacyKey])]
        .reduce((max, entry) => Math.max(max, typeof entry?.attempts === 'number' ? entry.attempts : 0), 0);
      const text = deliveryText(row, tier, ageFromMs(row.start, nowMs), names, config);
      const result = await attempt(sender, { ...notify, recipientPubkey }, text);
      state[key] = result.ok
        ? { notifiedAt: now.toISOString() }
        : { failedAt: now.toISOString(), error: result.error, attempts: priorAttempts + 1 };
      for (const legacyKey of legacyKeys) delete state[legacyKey];
      writeNotified(statePath, state);
      notices.push(result.ok ? { key, tier, sent: true } : { key, tier, sent: false, error: result.error });
    }
  }
  return notices;
}

export async function run(argv, { fetcher = fetch, log = console.log, cwd = process.cwd(), sender = defaultSender, env = process.env } = {}) {
  const opts = options(argv);
  const notify = opts.notifyBuzz ? notifyConfig(opts, env) : null;
  const config = configFrom(opts, opts.config ? readConfig(opts.config) : {});
  const now = opts.now ? new Date(opts.now) : new Date();
  if (Number.isNaN(now.getTime())) throw new Error('--now must be an ISO time');
  const cards = opts.cards
    ? readCards(opts.cards)
    : await fetchCards({ paperclip: opts.paperclip, company: opts.company, key: readKey(opts.key), fetcher });
  const promises = opts.promises ? readPromises(opts.promises) : [];
  const out = isAbsolute(opts.out) ? opts.out : join(cwd, opts.out);
  const alerts = evaluate({ cards, promises, now, config, prior: readLog(out) });
  let notified = null;
  if (notify) notified = await notifyWarwick({ alerts, cards, promises, now, config, notify, sender, statePath: `${out}.notified.json` });
  appendLog(out, notified ? [...alerts, ...notified.extraLines] : alerts);
  const delivery = deliveryFromOpts(opts);
  const deliveryNotices = notify && delivery
    ? await notifyDelivery({ delivery, now, config, notify, sender, statePath: `${out}.notified.json`, names: bridgeNames(opts.bridgeConfig) })
    : [];
  let bridges = null;
  if (opts.bridges) {
    const statePath = `${out}.bridges.json`;
    const state = readNotified(statePath);
    bridges = await watchBridges({
      bridges: opts.bridges.map(({ name, file }) => ({ name, text: readTail(isAbsolute(file) ? file : join(cwd, file)) })),
      state,
      nowMs: now.getTime(),
      deafMs: numberOption(opts.bridgeDeafMinutes ?? 10, '--bridge-deaf-minutes') * MINUTE,
      send: notify?.ownerPubkey ? text => attempt(sender, { ...notify, recipientPubkey: notify.ownerPubkey }, text) : null,
      record: entry => appendLog(out, [entry]),
      save: () => writeNotified(statePath, state),
    });
  }
  const base = notified ? summarise(alerts, notified.sent) : summarise(alerts);
  const summary = [base, delivery && summariseDelivery(delivery), bridges?.summary].filter(Boolean).join('; ');
  log(summary);
  const bridgeNotices = bridges ? { bridgeNotices: bridges.notices } : {};
  return notified ? { alerts, summary, delivery, notified: notified.sent, deliveryNotices, ...bridgeNotices } : { alerts, summary, delivery, ...bridgeNotices };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await run(process.argv.slice(2)).catch(error => {
    console.error(error instanceof Error ? error.message : 'Stall watcher failed');
    process.exitCode = 1;
  });
}
