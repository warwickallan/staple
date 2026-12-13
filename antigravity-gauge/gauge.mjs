// Read-only Antigravity context gauge CLI & evaluator (GH-84 Part 1).
// Inspects transcript_full.jsonl (token + timing fields only) and shared waker configs,
// evaluates policy, proposes shared-conversation config edits, and formats threshold events.
// Runs no model and never edits live config/state files.
//
// Usage:
//   node antigravity-gauge/gauge.mjs --dry-run [--config <path>] [--conversation <id>] [--json]
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_LIMITS,
  buildConfigChangeProposals,
  buildSeededResetPlan,
  detectThresholdCrossing,
  evaluateContextPolicy,
  formatStatusSummary,
  validateResetMethod,
} from './policy.mjs';
import { readTranscriptMetrics } from './transcript.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_CONFIG_PATH = join(HERE, 'conversations.example.json');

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
  if (!filePath || !existsSync(filePath)) {
    return { exists: false, value: null };
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8').replace(/^\uFEFF/, ''));
    const val = parsed && typeof parsed === 'object' ? parsed[fieldName] : undefined;
    return { exists: true, value: val ?? null };
  } catch {
    return { exists: true, value: null, parseError: true };
  }
}

/**
 * Resolve transcript_full.jsonl path for an agent.
 */
export function resolveTranscriptPath(agent, antigravityRoot) {
  if (agent.transcriptPath) return agent.transcriptPath;
  const root = antigravityRoot || process.env.ANTIGRAVITY_HOME || join(homedir(), '.gemini', 'antigravity');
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
    const convRes = readAllowlistedJsonField(w.path, field);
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

    const wakerPaused = Boolean(w.pauseFile && existsSync(w.pauseFile));
    if (wakerPaused) paused = true;

    inspected.push({
      name: w.name || w.path,
      kind: w.kind || 'config',
      path: w.path,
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
 * Evaluate one agent end-to-end (read-only).
 */
export function evaluateAgent(agent, {
  antigravityRoot = null,
  now = Date.now(),
  previousState = null,
  resetMethod = 'new-conversation',
  limits = {},
} = {}) {
  const validResetMethod = validateResetMethod(resetMethod);
  const transcriptPath = resolveTranscriptPath(agent, antigravityRoot);
  const metrics = readTranscriptMetrics(transcriptPath);
  const { inspected, bridgeWakes, paused } = inspectWakers(agent.wakers || []);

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
    resetMethod: validResetMethod,
  }, limits);

  const resetNeeded = decision.action === 'reset'
    || decision.reason === 'pre_reset_bank'
    || decision.reason === 'pre_cold_compact_bank'
    || decision.wouldTrigger === 'reset'
    || decision.wouldReason === 'pre_reset_bank'
    || decision.wouldReason === 'pre_cold_compact_bank';

  const proposalReport = buildConfigChangeProposals({
    currentConversationId: agent.conversationId,
    wakers: inspected,
    resetRecommended: resetNeeded,
  });

  const resetPlan = resetNeeded
    ? buildSeededResetPlan({
        agent: agent.name || agent.id,
        currentConversationId: agent.conversationId,
        model: agent.model || 'gemini-4-neon-high',
        title: agent.title,
        briefPath: agent.briefPath || null,
        bankedStatePath: agent.bankedStatePath || null,
        jobLabel: agent.jobLabel || null,
      })
    : null;

  const buzzEvent = detectThresholdCrossing({
    agentName: agent.name || agent.id,
    conversationId: agent.conversationId,
    metrics,
    decision,
    previousState,
    limitsInput: limits,
  });

  const idleMs = metrics.lastRealAt != null ? Math.max(0, now - metrics.lastRealAt) : null;
  const status = {
    updatedAt: new Date(now).toISOString(),
    agent: agent.id || agent.name,
    name: agent.name || agent.id,
    conversationId: agent.conversationId || null,
    transcriptPath,
    transcriptExists: metrics.exists,
    thresholds: { ...DEFAULT_LIMITS, ...limits, pings: false },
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
    decision: {
      action: decision.action,
      reason: decision.reason,
      level: decision.level,
      wouldTrigger: decision.wouldTrigger,
      wouldReason: decision.wouldReason,
      resetMethod: decision.resetMethod,
    },
    wakers: inspected,
    configDrift: proposalReport.hasDrift,
    proposedConfigChanges: proposalReport.proposals,
    resetPlan,
    buzzEvent,
    summary: formatStatusSummary({ metrics, decision }),
  };

  return status;
}

export function parseCliArgs(argv) {
  const opts = {
    dryRun: false,
    configPath: DEFAULT_CONFIG_PATH,
    conversationFilter: null,
    antigravityRoot: null,
    transcriptPath: null,
    statusDir: join(HERE, 'data'),
    writeStatus: false,
    json: false,
    now: Date.now(),
    resetMethod: 'new-conversation',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--write-status') opts.writeStatus = true;
    else if (a === '--config' && argv[i + 1]) opts.configPath = resolve(argv[++i]);
    else if ((a === '--conversation' || a === '--agent') && argv[i + 1]) opts.conversationFilter = argv[++i];
    else if (a === '--antigravity-root' && argv[i + 1]) opts.antigravityRoot = resolve(argv[++i]);
    else if (a === '--transcript' && argv[i + 1]) opts.transcriptPath = resolve(argv[++i]);
    else if (a === '--status-dir' && argv[i + 1]) opts.statusDir = resolve(argv[++i]);
    else if (a === '--reset-method' && argv[i + 1]) opts.resetMethod = argv[++i];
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
  opts.resetMethod = validateResetMethod(opts.resetMethod);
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
  const root = resolve(statusDir);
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

export function writeStatusFile(statusDir, status, { postedThreshold = null } = {}) {
  mkdirSync(statusDir, { recursive: true });
  const statusFile = resolveContainedStatePath(statusDir, status.agent, '.status.json');
  writeFileSync(statusFile + '.tmp', JSON.stringify(status, null, 2) + '\n');
  renameSync(statusFile + '.tmp', statusFile);

  const gaugeStateFile = resolveContainedStatePath(statusDir, status.agent, '.gauge-state.json');
  const prev = loadPreviousGaugeState(statusDir, status.agent) || {};
  const preservedNotified = prev.conversationId === status.conversationId
    ? (prev.lastNotifiedThreshold ?? null)
    : null;
  const nextState = {
    conversationId: status.conversationId,
    bankedTokens: prev.conversationId === status.conversationId ? (prev.bankedTokens || 0) : 0,
    lastBankTurnAt: prev.conversationId === status.conversationId ? (prev.lastBankTurnAt ?? null) : null,
    hasBankFailed: prev.conversationId === status.conversationId ? Boolean(prev.hasBankFailed) : false,
    // Part 1 never posts to Buzz: preserve prior value unless an actual post (Part 1b) confirms postedThreshold.
    lastNotifiedThreshold: postedThreshold ?? preservedNotified,
    updatedAt: status.updatedAt,
  };
  writeFileSync(gaugeStateFile + '.tmp', JSON.stringify(nextState, null, 2) + '\n');
  renameSync(gaugeStateFile + '.tmp', gaugeStateFile);
  return statusFile;
}

function formatHumanReport(statuses, { dryRun }) {
  const lines = [];
  if (dryRun) lines.push('[dry-run] Read-only gauge check (no model run, no Buzz post, no files modified)');
  for (const s of statuses) {
    lines.push(`=== ${s.name} (${s.conversationId || 'standalone'}) ===`);
    lines.push(`  status: ${s.summary}`);
    lines.push(`  transcript: ${s.transcriptPath || 'none'} (exists=${s.transcriptExists}, lines=${s.metrics.transcriptLines}, plannerTurns=${s.metrics.plannerTurns})`);
    lines.push(`  wakeSafety: safe=${s.wakeSafety.wakeSafe}, midTurn=${s.wakeSafety.midTurn}, settled=${s.wakeSafety.settled}, paused=${s.wakeSafety.paused}, wakes=${s.wakeSafety.wakesInWindow}/${s.wakeSafety.maxWakes} (10m) ${s.wakeSafety.wakesToday}/${s.wakeSafety.maxPerDay} (24h)`);
    if (s.buzzEvent?.notify) {
      lines.push(`  buzzEvent: [would post] ${s.buzzEvent.message}`);
    } else {
      lines.push(`  buzzEvent: none (threshold=${s.buzzEvent?.threshold || 'none'})`);
    }
    if (s.proposedConfigChanges.length > 0) {
      lines.push(`  proposedConfigChanges (${s.proposedConfigChanges.length}, Mack applies; gauge never edits):`);
      for (const p of s.proposedConfigChanges) {
        lines.push(`    - ${p.waker}: ${p.path} -> ${p.field}: ${JSON.stringify(p.currentValue)} => ${JSON.stringify(p.proposedValue)}`);
      }
    }
    if (s.resetPlan) {
      lines.push(`  resetPlan: ${s.resetPlan.method} (model=${s.resetPlan.model}, title=${JSON.stringify(s.resetPlan.title)}, seedBytes=${s.resetPlan.seedPromptLength})`);
    }
  }
  return lines.join('\n');
}

export function runCli(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    console.log('Usage: node gauge.mjs --dry-run [--config <path>] [--conversation <id>] [--antigravity-root <dir>] [--transcript <path>] [--status-dir <dir>] [--write-status] [--json] [--now <iso|ms>]');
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

  const statuses = targets.map((target) => {
    const prev = loadPreviousGaugeState(opts.statusDir, target.id || target.name || target.conversationId);
    return evaluateAgent(target, {
      antigravityRoot,
      now: opts.now,
      previousState: prev,
      resetMethod: opts.resetMethod,
    });
  });

  if (opts.writeStatus && !opts.dryRun) {
    for (const s of statuses) writeStatusFile(opts.statusDir, s);
  }

  if (opts.json) {
    console.log(JSON.stringify({ dryRun: opts.dryRun, conversations: statuses }, null, 2));
  } else {
    console.log(formatHumanReport(statuses, { dryRun: opts.dryRun }));
  }
  return 0;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.exitCode = runCli();
}
