// Read-only Antigravity context gauge CLI & evaluator (GH-84 Part 1).
// Inspects transcript_full.jsonl (token + timing fields only), shared waker configs,
// board queue, and bank.md read-back; evaluates bank-and-alert policy; and optionally
// sends Buzz DMs (kind 1059) + appends alerts.jsonl when explicitly enabled.
// Runs no model, never pings, has no reset path, and never edits live config/state files.
//
// Usage:
//   node antigravity-gauge/gauge.mjs --dry-run [--config <path>] [--conversation <id>] [--json]
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendAlertJsonl, expandHome, sendBuzzDm } from './buzz.mjs';
import {
  DEFAULT_LIMITS,
  detectThresholdCrossing,
  evaluateContextPolicy,
  formatStatusSummary,
} from './policy.mjs';
import { readTranscriptMetrics } from './transcript.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_CONFIG_PATH = join(HERE, 'conversations.example.json');
const TERMINAL_CARD_STATUSES = new Set(['done', 'cancelled', 'closed']);

/**
 * Normalize configured conversations from either `conversations` (array or map)
 * or legacy `agents` array.
 */
export function normalizeConversations(cfg) {
  if (!cfg || typeof cfg !== 'object') return [];
  const raw = cfg.conversations ?? cfg.agents ?? [];
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object') {
    return Object.entries(raw).map(([key, val]) => ({
      id: val?.id || key,
      name: val?.name || key,
      conversationId: val?.conversationId || key,
      ...val,
    }));
  }
  return [];
}

/**
 * Safely read a single named property from a JSON file without retaining any other keys
 * (prevents accidental exposure of unrelated fields or secrets).
 */
export function readAllowlistedJsonField(filePath, fieldName) {
  const expanded = expandHome(filePath);
  if (!expanded || !existsSync(expanded)) {
    return { exists: false, value: null };
  }
  try {
    const parsed = JSON.parse(readFileSync(expanded, 'utf-8').replace(/^\uFEFF/, ''));
    const val = parsed && typeof parsed === 'object' ? parsed[fieldName] : undefined;
    return { exists: true, value: val ?? null };
  } catch {
    return { exists: true, value: null, parseError: true };
  }
}

/**
 * Resolve transcript_full.jsonl path for a conversation using os.homedir() / ANTIGRAVITY_HOME.
 */
export function resolveTranscriptPath(agent, antigravityRoot) {
  if (agent.transcriptPath) return expandHome(agent.transcriptPath);
  const root = expandHome(antigravityRoot) || expandHome(process.env.ANTIGRAVITY_HOME) || join(homedir(), '.gemini', 'antigravity');
  if (!agent.conversationId) return null;
  return join(root, 'brain', agent.conversationId, '.system_generated', 'logs', 'transcript_full.jsonl');
}

/**
 * Read-only inspection of all wakers configured for a shared conversation.
 * Collects observed conversationIds, bridge wake timestamps, and PAUSED sentinels.
 */
export function inspectWakers(wakers = []) {
  const inspected = [];
  const bridgeWakes = [];
  let paused = false;

  for (const w of wakers) {
    const field = w.field || 'conversationId';
    const wakerPath = expandHome(w.path);
    const convRes = readAllowlistedJsonField(wakerPath, field);
    const observedConversationId = typeof convRes.value === 'string' ? convRes.value : null;

    let wakesCount = null;
    if (w.stateFile) {
      const wakesRes = readAllowlistedJsonField(w.stateFile, 'wakes');
      if (Array.isArray(wakesRes.value)) {
        const nums = wakesRes.value.filter((t) => typeof t === 'number' && Number.isFinite(t));
        wakesCount = nums.length;
        bridgeWakes.push(...nums);
      }
    }

    const pausePath = expandHome(w.pauseFile);
    const wakerPaused = Boolean(pausePath && existsSync(pausePath));
    if (wakerPaused) paused = true;

    inspected.push({
      name: w.name || wakerPath,
      kind: w.kind || 'config',
      path: wakerPath,
      field,
      exists: convRes.exists,
      observedConversationId,
      wakesTracked: wakesCount,
      paused: wakerPaused,
    });
  }

  return { inspected, bridgeWakes, paused };
}

/**
 * Read-only check of the agent's banked state file (e.g. bank.md) to verify
 * read-back / write completion.
 */
export function checkBankReadBack(bankedStatePath, { bankSentAt = null, minBytes = 1 } = {}) {
  const resolvedPath = expandHome(bankedStatePath);
  if (!resolvedPath) {
    return { configured: false, verified: false, exists: false, size: 0, mtimeMs: null, mtimeIso: null, reason: 'no_bank_path' };
  }
  if (!existsSync(resolvedPath)) {
    return { configured: true, verified: false, exists: false, size: 0, mtimeMs: null, mtimeIso: null, reason: 'missing_bank_file' };
  }
  try {
    const st = statSync(resolvedPath);
    const hasBytes = st.size >= minBytes;
    const afterSent = bankSentAt == null || st.mtimeMs >= bankSentAt;
    const verified = hasBytes && afterSent;
    return {
      configured: true,
      verified,
      exists: true,
      size: st.size,
      mtimeMs: st.mtimeMs,
      mtimeIso: new Date(st.mtimeMs).toISOString(),
      reason: !hasBytes ? 'empty_bank_file' : !afterSent ? 'stale_bank_file' : 'verified',
    };
  } catch {
    return { configured: true, verified: false, exists: false, size: 0, mtimeMs: null, mtimeIso: null, reason: 'stat_failed' };
  }
}

/**
 * Query the configured board API read-only for open cards assigned to the agent.
 * Fails closed (`status: 'unknown'`, `buildQueueEmpty: null`) when board config,
 * token, or HTTP response is unavailable. Never prints or retains tokens.
 */
export async function fetchBoardQueueStatus(board, { fetchImpl = globalThis.fetch, timeoutMs = 4000 } = {}) {
  if (!board || !board.apiUrl) {
    return { configured: false, status: 'unknown', buildQueueEmpty: null, openCardCount: null, openCardIds: [], error: null };
  }

  let token = null;
  if (board.tokenFile) {
    const tokRes = readAllowlistedJsonField(board.tokenFile, 'token');
    if (typeof tokRes.value === 'string' && tokRes.value.trim()) token = tokRes.value.trim();
  } else if (board.tokenEnv) {
    const envVal = process.env[board.tokenEnv];
    if (typeof envVal === 'string' && envVal.trim()) token = envVal.trim();
  }

  if ((board.tokenFile || board.tokenEnv) && !token) {
    return { configured: true, status: 'unknown', buildQueueEmpty: null, openCardCount: null, openCardIds: [], error: 'board_token_unavailable' };
  }
  if (typeof fetchImpl !== 'function') {
    return { configured: true, status: 'unknown', buildQueueEmpty: null, openCardCount: null, openCardIds: [], error: 'fetch_unavailable' };
  }

  const base = String(board.apiUrl).replace(/\/+$/, '');
  const endpoint = board.companyId
    ? `${base}/companies/${encodeURIComponent(board.companyId)}/issues`
    : `${base}/agents/me/inbox-lite`;
  const headers = token ? { Authorization: `Bearer ${token}` } : {};

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(endpoint, { method: 'GET', headers, signal: controller.signal });
    if (!res || !res.ok) {
      return { configured: true, status: 'unknown', buildQueueEmpty: null, openCardCount: null, openCardIds: [], error: `board_http_${res?.status ?? 'err'}` };
    }
    const payload = await res.json();
    const rawItems = Array.isArray(payload) ? payload : (payload?.items || payload?.issues || []);
    if (!Array.isArray(rawItems)) {
      return { configured: true, status: 'unknown', buildQueueEmpty: null, openCardCount: null, openCardIds: [], error: 'board_invalid_payload' };
    }

    const terminal = Array.isArray(board.terminalStatuses)
      ? new Set(board.terminalStatuses.map((s) => String(s).toLowerCase()))
      : TERMINAL_CARD_STATUSES;

    const openCards = rawItems.filter((it) => {
      if (!it || typeof it !== 'object') return false;
      if (board.agentId && it.assigneeAgentId !== board.agentId) return false;
      const st = String(it.status || '').toLowerCase();
      return st ? !terminal.has(st) : true;
    });

    const openCardIds = openCards.map((it) => it.identifier || it.id).filter(Boolean);
    return {
      configured: true,
      status: openCards.length === 0 ? 'empty' : 'occupied',
      buildQueueEmpty: openCards.length === 0,
      openCardCount: openCards.length,
      openCardIds,
      error: null,
    };
  } catch {
    return { configured: true, status: 'unknown', buildQueueEmpty: null, openCardCount: null, openCardIds: [], error: 'board_fetch_failed' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Evaluate one conversation end-to-end (read-only).
 */
export function evaluateAgent(agent, {
  antigravityRoot = null,
  now = Date.now(),
  previousState = null,
  boardQueue = null,
  bankSentAt = null,
  limits = {},
} = {}) {
  const transcriptPath = resolveTranscriptPath(agent, antigravityRoot);
  const metrics = readTranscriptMetrics(transcriptPath);
  const { inspected, bridgeWakes, paused } = inspectWakers(agent.wakers || []);

  const effectiveBoardQueue = boardQueue || {
    configured: Boolean(agent.board?.apiUrl),
    status: 'unknown',
    buildQueueEmpty: null,
    openCardCount: null,
    openCardIds: [],
    error: null,
  };
  const effectiveBankSentAt = bankSentAt ?? (previousState?.conversationId === agent.conversationId ? previousState?.bankSentAt ?? null : null);
  const bankReadBack = checkBankReadBack(agent.bankedStatePath || null, { bankSentAt: effectiveBankSentAt });

  const bankedTokens = previousState?.conversationId === agent.conversationId
    ? (previousState.bankedTokens || 0)
    : 0;
  const isDirty = previousState?.conversationId === agent.conversationId && previousState?.lastBankTurnAt != null
    ? (metrics.lastTurnAt != null ? metrics.lastTurnAt > previousState.lastBankTurnAt : false)
    : true;
  const hasBankFailed = previousState?.conversationId === agent.conversationId
    ? Boolean(previousState.hasBankFailed)
    : false;

  const decision = evaluateContextPolicy({
    now,
    contextTokens: metrics.contextTokens,
    lastTurnAt: metrics.lastTurnAt,
    lastRealAt: metrics.lastRealAt,
    midTurn: metrics.midTurn,
    isDirty,
    bankedTokens,
    hasBankFailed,
    bridgeWakes,
    paused,
    boardConfigured: effectiveBoardQueue.configured,
    boardQueueEmpty: effectiveBoardQueue.buildQueueEmpty,
  }, { ...DEFAULT_LIMITS, ...agent.thresholds, ...limits, pings: false });

  const buzzEvent = detectThresholdCrossing({
    agentName: agent.name || agent.id,
    conversationId: agent.conversationId,
    metrics,
    decision,
    previousState,
    limitsInput: { ...DEFAULT_LIMITS, ...agent.thresholds, ...limits, pings: false },
  });

  const prevLoggedThreshold = previousState?.conversationId === agent.conversationId
    ? (previousState.lastLoggedAlertThreshold ?? null)
    : null;
  const shouldLogAlert = Boolean(
    buzzEvent.threshold
    && decision.action === 'bank_and_alert'
    && prevLoggedThreshold !== buzzEvent.threshold,
  );

  const idleMs = metrics.lastRealAt != null ? Math.max(0, now - metrics.lastRealAt) : null;
  return {
    updatedAt: new Date(now).toISOString(),
    agent: agent.id || agent.name,
    name: agent.name || agent.id,
    conversationId: agent.conversationId || null,
    transcriptPath,
    transcriptExists: metrics.exists,
    thresholds: { ...DEFAULT_LIMITS, ...agent.thresholds, ...limits, pings: false },
    metrics: {
      contextTokens: metrics.contextTokens,
      inputTokens: metrics.inputTokens,
      cacheReadTokens: metrics.cacheReadTokens,
      outputTokens: metrics.outputTokens,
      cacheHitRate: metrics.cacheHitRate != null ? Number(metrics.cacheHitRate.toFixed(4)) : null,
      model: metrics.model,
      lastTurnAt: metrics.lastTurnIso,
      idleMs,
      midTurn: metrics.midTurn,
      plannerTurns: metrics.plannerTurns,
      transcriptLines: metrics.transcriptLines,
    },
    wakeSafety: decision.safety,
    boardQueue: effectiveBoardQueue,
    bankReadBack,
    decision: {
      action: decision.action,
      reason: decision.reason,
      level: decision.level,
      wouldAction: decision.wouldAction,
      wouldTrigger: decision.wouldTrigger,
      wouldReason: decision.wouldReason,
    },
    wakers: inspected,
    alertConfig: agent.alert ? {
      buzzDir: expandHome(agent.alert.buzzDir || null),
      identityFile: expandHome(agent.alert.identityFile || null),
      recipientPubkey: agent.alert.recipientPubkey || null,
      jsonlPath: expandHome(agent.alert.jsonlPath || null),
    } : null,
    buzzEvent,
    alertJsonlEvent: { log: shouldLogAlert, threshold: buzzEvent.threshold },
    summary: formatStatusSummary({ metrics, decision }),
  };
}

/**
 * Async wrapper that queries the configured board queue read-only before calling evaluateAgent.
 */
export async function evaluateConversation(agent, opts = {}) {
  const boardQueue = opts.boardQueue ?? await fetchBoardQueueStatus(agent.board, { fetchImpl: opts.fetchImpl });
  return evaluateAgent(agent, { ...opts, boardQueue });
}

export function parseCliArgs(argv) {
  const opts = {
    dryRun: false,
    notifyBuzz: false,
    configPath: DEFAULT_CONFIG_PATH,
    conversationFilter: null,
    antigravityRoot: null,
    transcriptPath: null,
    statusDir: join(HERE, 'data'),
    writeStatus: false,
    json: false,
    now: Date.now(),
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--notify-buzz') opts.notifyBuzz = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--write-status') opts.writeStatus = true;
    else if (a === '--config' && argv[i + 1]) opts.configPath = resolve(expandHome(argv[++i]));
    else if ((a === '--conversation' || a === '--agent') && argv[i + 1]) opts.conversationFilter = argv[++i];
    else if (a === '--antigravity-root' && argv[i + 1]) opts.antigravityRoot = resolve(expandHome(argv[++i]));
    else if (a === '--transcript' && argv[i + 1]) opts.transcriptPath = resolve(expandHome(argv[++i]));
    else if (a === '--status-dir' && argv[i + 1]) opts.statusDir = resolve(expandHome(argv[++i]));
    else if (a === '--now' && argv[i + 1]) {
      const raw = argv[++i];
      const parsed = /^\d+$/.test(raw) ? Number(raw) : Date.parse(raw);
      if (!Number.isFinite(parsed)) throw new Error(`Invalid --now value: ${raw}`);
      opts.now = parsed;
    } else if (a === '--help' || a === '-h') {
      opts.help = true;
    } else {
      throw new Error(`Unknown or incomplete argument: ${a}`);
    }
  }
  return opts;
}

/**
 * Sanitize an agent/conversation identifier before using it in a state filename,
 * preventing directory traversal via `../` or path separators.
 */
export function sanitizeStateId(rawId) {
  const cleaned = String(rawId || 'unknown')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/^\.+/, '');
  return cleaned || 'unknown';
}

function resolveContainedStatePath(statusDir, rawId, suffix) {
  const root = resolve(expandHome(statusDir));
  const safeId = sanitizeStateId(rawId);
  const candidate = resolve(root, `${safeId}${suffix}`);
  if (!candidate.startsWith(root + sep)) {
    throw new Error(`Refusing state path outside statusDir: ${candidate}`);
  }
  return candidate;
}

export function loadPreviousGaugeState(statusDir, agentId) {
  const statePath = resolveContainedStatePath(statusDir, agentId, '.gauge-state.json');
  if (!existsSync(statePath)) return null;
  try {
    return JSON.parse(readFileSync(statePath, 'utf-8'));
  } catch {
    return null;
  }
}

export function writeStatusFile(statusDir, status, {
  postedThreshold = null,
  loggedThreshold = null,
  clearAlertState = false,
} = {}) {
  const resolvedDir = resolve(expandHome(statusDir));
  mkdirSync(resolvedDir, { recursive: true });
  const statusFile = resolveContainedStatePath(resolvedDir, status.agent, '.status.json');
  writeFileSync(statusFile + '.tmp', JSON.stringify(status, null, 2) + '\n');
  renameSync(statusFile + '.tmp', statusFile);

  const gaugeStateFile = resolveContainedStatePath(resolvedDir, status.agent, '.gauge-state.json');
  const prev = loadPreviousGaugeState(resolvedDir, status.agent) || {};
  const sameConv = prev.conversationId === status.conversationId;
  const preservedNotified = sameConv && !clearAlertState ? (prev.lastNotifiedThreshold ?? null) : null;
  const preservedLogged = sameConv && !clearAlertState ? (prev.lastLoggedAlertThreshold ?? null) : null;
  const nextState = {
    conversationId: status.conversationId,
    bankedTokens: sameConv ? (prev.bankedTokens || 0) : 0,
    lastBankTurnAt: sameConv ? (prev.lastBankTurnAt ?? null) : null,
    hasBankFailed: sameConv ? Boolean(prev.hasBankFailed) : false,
    // Record lastNotifiedThreshold ONLY when a live Buzz DM succeeded (`postedThreshold`),
    // and lastLoggedAlertThreshold when an alerts.jsonl line was written (`loggedThreshold`).
    // Both reset to null when context drops below 250k (`clearAlertState`) or conversationId changes.
    lastNotifiedThreshold: postedThreshold ?? preservedNotified,
    lastLoggedAlertThreshold: loggedThreshold ?? preservedLogged,
    updatedAt: status.updatedAt,
  };
  writeFileSync(gaugeStateFile + '.tmp', JSON.stringify(nextState, null, 2) + '\n');
  renameSync(gaugeStateFile + '.tmp', gaugeStateFile);
  return statusFile;
}

function formatHumanReport(statuses, { dryRun, statusDir }) {
  const lines = [];
  if (dryRun) lines.push('[dry-run] Read-only gauge check (no model run, no Buzz DM sent, no files modified)');
  for (const s of statuses) {
    lines.push(`=== ${s.name} (${s.conversationId || 'standalone'}) ===`);
    lines.push(`  status: ${s.summary}`);
    lines.push(`  transcript: ${s.transcriptPath || 'none'} (exists=${s.transcriptExists}, lines=${s.metrics.transcriptLines}, plannerTurns=${s.metrics.plannerTurns})`);
    lines.push(`  wakeSafety: safe=${s.wakeSafety.wakeSafe}, midTurn=${s.wakeSafety.midTurn}, settled=${s.wakeSafety.settled}, paused=${s.wakeSafety.paused}, boardBlocked=${s.wakeSafety.boardBlocked}, wakes=${s.wakeSafety.wakesInWindow}/${s.wakeSafety.maxWakes} (10m) ${s.wakeSafety.wakesToday}/${s.wakeSafety.maxPerDay} (24h)`);
    lines.push(`  safetyMeta: boardQueue=${s.boardQueue.status}${s.boardQueue.openCardCount != null ? ` (open=${s.boardQueue.openCardCount})` : ''}${s.boardQueue.error ? ` [${s.boardQueue.error}]` : ''}, bankReadBack=${s.bankReadBack.verified} (${s.bankReadBack.reason})`);
    if (s.buzzEvent?.notify) {
      const recipient = s.alertConfig?.recipientPubkey || 'unconfigured';
      const jsonlTarget = s.alertConfig?.jsonlPath || join(statusDir, 'alerts.jsonl');
      if (dryRun) {
        lines.push(`  buzzAlert: [would send Buzz DM to ${recipient}] ${s.buzzEvent.message}`);
        if (s.alertJsonlEvent?.log) lines.push(`  alertJsonl: [would append JSONL ${jsonlTarget}]`);
      } else {
        lines.push(`  buzzAlert: ${s.buzzDelivery ? JSON.stringify(s.buzzDelivery) : 'pending'} | ${s.buzzEvent.message}`);
      }
    } else {
      lines.push(`  buzzAlert: none (threshold=${s.buzzEvent?.threshold || 'none'})`);
    }
  }
  return lines.join('\n');
}

export async function runCli(argv = process.argv.slice(2), { fetchImpl = globalThis.fetch, libLoader = null, log = console.log } = {}) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    log('Usage: node gauge.mjs --dry-run [--config <path>] [--conversation <id>] [--antigravity-root <dir>] [--transcript <path>] [--status-dir <dir>] [--write-status] [--notify-buzz] [--json] [--now <iso|ms>]');
    return 0;
  }

  let antigravityRoot = opts.antigravityRoot;
  let targets = [];

  if (opts.transcriptPath) {
    targets = [{
      id: opts.conversationFilter || 'standalone',
      name: opts.conversationFilter || 'Standalone',
      conversationId: null,
      transcriptPath: opts.transcriptPath,
      wakers: [],
    }];
  } else {
    const cfg = existsSync(opts.configPath)
      ? JSON.parse(readFileSync(opts.configPath, 'utf-8').replace(/^\uFEFF/, ''))
      : {};
    antigravityRoot = antigravityRoot || cfg.antigravityRoot || null;
    targets = normalizeConversations(cfg);
    if (opts.conversationFilter) {
      const q = opts.conversationFilter;
      const matched = targets.filter((a) =>
        a.id === q || a.name === q || a.conversationId === q || (a.conversationId && a.conversationId.startsWith(q)));
      targets = matched.length > 0
        ? matched
        : [{ id: q, name: q, conversationId: q, wakers: [] }];
    }
  }

  const statuses = [];
  for (const target of targets) {
    const prev = loadPreviousGaugeState(opts.statusDir, target.id || target.name || target.conversationId);
    const status = await evaluateConversation(target, {
      antigravityRoot,
      now: opts.now,
      previousState: prev,
      fetchImpl,
    });

    let postedThreshold = null;
    let loggedThreshold = null;
    const belowAlertThreshold = status.metrics.contextTokens == null
      || status.metrics.contextTokens < status.thresholds.alertAt;

    if (!opts.dryRun && opts.notifyBuzz && status.buzzEvent?.notify) {
      const alert = status.alertConfig;
      if (alert?.buzzDir && alert?.identityFile && alert?.recipientPubkey) {
        try {
          const delivery = await sendBuzzDm({
            buzzDir: alert.buzzDir,
            identityFile: alert.identityFile,
            recipientPubkey: alert.recipientPubkey,
            text: status.buzzEvent.message,
            libLoader,
          });
          status.buzzDelivery = delivery;
          if (delivery.ok) postedThreshold = status.buzzEvent.threshold;
        } catch (err) {
          status.buzzDelivery = { ok: false, msg: String(err?.message || err).slice(0, 200) };
        }
      } else {
        status.buzzDelivery = { ok: false, msg: 'alert_config_incomplete' };
      }
    }

    if (!opts.dryRun && opts.writeStatus) {
      if (status.alertJsonlEvent?.log) {
        const jsonlTarget = status.alertConfig?.jsonlPath || join(opts.statusDir, 'alerts.jsonl');
        appendAlertJsonl(jsonlTarget, {
          at: status.updatedAt,
          agent: status.agent,
          conversationId: status.conversationId,
          threshold: status.alertJsonlEvent.threshold,
          severity: status.buzzEvent.severity,
          contextTokens: status.metrics.contextTokens,
          cacheHitRate: status.metrics.cacheHitRate,
          action: status.decision.action,
          message: status.buzzEvent.message,
          buzzDelivery: status.buzzDelivery || { ok: false, skipped: !opts.notifyBuzz },
        });
        loggedThreshold = status.alertJsonlEvent.threshold;
      }
      writeStatusFile(opts.statusDir, status, {
        postedThreshold,
        loggedThreshold,
        clearAlertState: belowAlertThreshold,
      });
    }

    statuses.push(status);
  }

  if (opts.json) {
    log(JSON.stringify({ dryRun: opts.dryRun, conversations: statuses }, null, 2));
  } else {
    log(formatHumanReport(statuses, { dryRun: opts.dryRun, statusDir: opts.statusDir }));
  }
  return 0;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.exitCode = await runCli();
}
