// Pure context-gauge policy, wake-safety checks, threshold crossing detection,
// and shared-conversation config-change proposal builders (GH-84 Part 1).
// Zero I/O, zero model calls, never emits keep-alive pings.

export const DEFAULT_LIMITS = Object.freeze({
  bankAt: 200_000,
  rebankAt: 230_000,
  resetAt: 250_000,
  coldCompactAt: 150_000,
  coldIdleMs: 10 * 60_000,
  settleMs: 60_000,
  pings: false,
});

export const DEFAULT_BRIDGE_CAPS = Object.freeze({
  maxWakes: 4,
  wakeWindowMs: 600_000,
  maxPerDay: 30,
  dayMs: 86_400_000,
});

/**
 * Evaluate whether waking the conversation now is safe.
 * Never wakes mid-turn, while settling, when PAUSED, or when bridge wake caps are hit.
 */
export function evaluateWakeSafety({
  midTurn = false,
  now,
  lastTurnAt = null,
  settleMs = DEFAULT_LIMITS.settleMs,
  bridgeWakes = [],
  caps = DEFAULT_BRIDGE_CAPS,
  paused = false,
}) {
  const mergedCaps = { ...DEFAULT_BRIDGE_CAPS, ...caps };
  const validWakes = Array.isArray(bridgeWakes)
    ? bridgeWakes.filter((t) => typeof t === 'number' && Number.isFinite(t))
    : [];
  const wakesInWindow = validWakes.filter((t) => t > now - mergedCaps.wakeWindowMs && t <= now).length;
  const wakesToday = validWakes.filter((t) => t > now - mergedCaps.dayMs && t <= now).length;
  const wakeCapped = wakesInWindow >= mergedCaps.maxWakes || wakesToday >= mergedCaps.maxPerDay;
  const idleFromTurnMs = lastTurnAt != null ? Math.max(0, now - lastTurnAt) : null;
  const settled = idleFromTurnMs !== null && idleFromTurnMs >= settleMs;

  let blockedReason = null;
  if (paused) blockedReason = 'paused';
  else if (midTurn) blockedReason = 'mid_turn';
  else if (!settled) blockedReason = 'settling';
  else if (wakeCapped) blockedReason = 'wake_capped';

  return {
    wakeSafe: blockedReason === null,
    blockedReason,
    midTurn: Boolean(midTurn),
    settled,
    paused: Boolean(paused),
    wakesInWindow,
    maxWakes: mergedCaps.maxWakes,
    wakesToday,
    maxPerDay: mergedCaps.maxPerDay,
    wakeCapped,
  };
}

/**
 * Validate resetMethod for Part 1. Only `new-conversation` is enabled;
 * `compact` via send-message was tested on a throwaway conversation and arrived
 * as plain text inside <SYSTEM_MESSAGE> (no compaction), so it is disabled.
 */
export function validateResetMethod(resetMethod = 'new-conversation') {
  if (resetMethod === 'compact') {
    throw new Error('resetMethod "compact" is disabled in Part 1 (send-message /compact arrived as plain text with no compaction); use "new-conversation"');
  }
  if (resetMethod !== 'new-conversation') {
    throw new Error(`Unsupported resetMethod "${resetMethod}"; only "new-conversation" is enabled in Part 1`);
  }
  return 'new-conversation';
}

/**
 * Pure policy decision for an Antigravity conversation.
 * Thresholds:
 *   - bank at 200k, re-bank at 230k
 *   - compact/reset at 250k (banking first if dirty)
 *   - cold-compact at 150k after 10 min idle (banking first if dirty)
 *   - no keep-alive pings, ever
 */
export function evaluateContextPolicy(facts, limitsInput = {}) {
  // Invariant: pings are always disabled regardless of caller input.
  const limits = { ...DEFAULT_LIMITS, ...limitsInput, pings: false };
  const resetMethod = validateResetMethod(facts.resetMethod ?? 'new-conversation');
  const safety = evaluateWakeSafety({
    midTurn: Boolean(facts.midTurn),
    now: facts.now,
    lastTurnAt: facts.lastTurnAt ?? null,
    settleMs: limits.settleMs,
    bridgeWakes: facts.bridgeWakes || [],
    caps: facts.wakeCaps,
    paused: Boolean(facts.paused),
  });

  const tokens = facts.contextTokens;
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || facts.lastTurnAt == null) {
    return {
      action: 'none',
      reason: 'no_data',
      level: null,
      wouldTrigger: null,
      wouldReason: null,
      resetMethod: null,
      wakeSafe: safety.wakeSafe,
      blockedReason: safety.blockedReason,
      safety,
    };
  }

  const lastRealAt = facts.lastRealAt ?? facts.lastTurnAt;
  const idleMs = Math.max(0, facts.now - lastRealAt);
  const isDirty = facts.isDirty ?? true;
  const bankedTokens = Number.isFinite(facts.bankedTokens) ? facts.bankedTokens : 0;
  const hasBankFailed = Boolean(facts.hasBankFailed);
  const buildQueueEmpty = facts.buildQueueEmpty; // true = empty, false = occupied, null/undefined = unknown (fail-closed)
  const bankReadBackVerified = facts.bankReadBackVerified === true;

  let candidate = { action: 'none', reason: 'below_threshold', level: null };

  const evaluateResetGate = (targetReason, targetLevel, preBankReason) => {
    if (buildQueueEmpty !== true) {
      // Queue is occupied or unknown: fail closed on reset, but still safety-bank if below rebank threshold.
      const queueReason = buildQueueEmpty === false ? 'build_queue_not_empty' : 'build_queue_unknown';
      if (isDirty && bankedTokens < limits.rebankAt && targetLevel >= limits.rebankAt) {
        return { action: 'bank', reason: 'rebank_230k', level: limits.rebankAt };
      }
      return {
        action: 'none',
        reason: queueReason,
        level: targetLevel,
        gateBlocked: { wouldTrigger: 'reset', wouldReason: targetReason },
      };
    }
    if (isDirty) {
      return { action: 'bank', reason: preBankReason, level: targetLevel };
    }
    if (!bankReadBackVerified) {
      return {
        action: 'none',
        reason: 'bank_readback_unverified',
        level: targetLevel,
        gateBlocked: { wouldTrigger: 'reset', wouldReason: targetReason },
      };
    }
    return { action: 'reset', reason: targetReason, level: targetLevel };
  };

  if (hasBankFailed) {
    candidate = { action: 'none', reason: 'bank_failed', level: null };
  } else if (tokens >= limits.resetAt) {
    candidate = evaluateResetGate('reset_250k', limits.resetAt, 'pre_reset_bank');
  } else if (idleMs >= limits.coldIdleMs && tokens >= limits.coldCompactAt) {
    candidate = evaluateResetGate('cold_compact_150k', limits.coldCompactAt, 'pre_cold_compact_bank');
  } else {
    const level = tokens >= limits.rebankAt
      ? limits.rebankAt
      : tokens >= limits.bankAt
        ? limits.bankAt
        : 0;
    if (level > 0 && isDirty && bankedTokens < level) {
      candidate = {
        action: 'bank',
        reason: level === limits.rebankAt ? 'rebank_230k' : 'bank_200k',
        level,
      };
    } else if (level > 0) {
      candidate = {
        action: 'none',
        reason: isDirty ? 'already_banked' : 'clean',
        level,
      };
    }
  }

  if (candidate.gateBlocked) {
    return {
      action: 'none',
      reason: candidate.reason,
      level: candidate.level,
      wouldTrigger: candidate.gateBlocked.wouldTrigger,
      wouldReason: candidate.gateBlocked.wouldReason,
      resetMethod: resetMethod,
      wakeSafe: safety.wakeSafe,
      blockedReason: candidate.reason,
      safety,
    };
  }

  if (candidate.action !== 'none' && !safety.wakeSafe) {
    return {
      action: 'none',
      reason: safety.blockedReason,
      level: candidate.level,
      wouldTrigger: candidate.action,
      wouldReason: candidate.reason,
      resetMethod: candidate.action === 'reset' ? resetMethod : null,
      wakeSafe: false,
      blockedReason: safety.blockedReason,
      safety,
    };
  }

  return {
    action: candidate.action,
    reason: candidate.reason,
    level: candidate.level,
    wouldTrigger: null,
    wouldReason: null,
    resetMethod: candidate.action === 'reset' ? resetMethod : null,
    wakeSafe: safety.wakeSafe,
    blockedReason: safety.blockedReason,
    safety,
  };
}

/**
 * Determine which threshold band (if any) is currently crossed, and emit a
 * Buzz notification payload only when transitioning into a new threshold band.
 */
export function detectThresholdCrossing({
  agentName,
  conversationId,
  metrics,
  decision,
  previousState = null,
  limitsInput = {},
}) {
  const limits = { ...DEFAULT_LIMITS, ...limitsInput, pings: false };
  const tokens = metrics?.contextTokens;
  if (typeof tokens !== 'number' || !Number.isFinite(tokens)) {
    return { notify: false, threshold: null, message: null };
  }

  const effectiveReason = decision?.wouldReason || decision?.reason || '';
  let threshold = null;
  if (tokens >= limits.resetAt) {
    threshold = 'reset_250k';
  } else if (effectiveReason === 'cold_compact_150k' || effectiveReason === 'pre_cold_compact_bank') {
    threshold = 'cold_compact_150k';
  } else if (tokens >= limits.rebankAt) {
    threshold = 'rebank_230k';
  } else if (tokens >= limits.bankAt) {
    threshold = 'bank_200k';
  }

  const sameConversation = previousState?.conversationId === conversationId;
  const prevThreshold = sameConversation ? previousState?.lastNotifiedThreshold ?? null : null;

  if (!threshold || threshold === prevThreshold) {
    return { notify: false, threshold, message: null };
  }

  const hitPct = Math.round((metrics.cacheHitRate || 0) * 100);
  const k = Math.round(tokens / 1000);
  const shortId = String(conversationId || 'unknown').slice(0, 8);
  const actionNote = decision?.wouldTrigger
    ? `${decision.wouldTrigger} blocked (${decision.blockedReason})`
    : decision?.action || 'none';
  const message = `[antigravity-gauge] ${agentName} (${shortId}): context ${k}k (${hitPct}% hit) crossed ${threshold} -> ${actionNote}`;

  return { notify: true, threshold, message };
}

/**
 * Build the seeded `new-conversation` plan used as the main reset path (one fresh
 * conversation per job or per day, seeded from a short brief + banked state).
 * Does not execute any CLI or model call.
 */
export function buildSeededResetPlan({
  agent,
  currentConversationId,
  model = 'gemini-4-neon-high',
  title,
  briefText = '',
  briefPath = null,
  bankedStatePath = null,
  jobLabel = null,
}) {
  const parts = [];
  if (briefText && briefText.trim()) parts.push(briefText.trim());
  else if (briefPath) parts.push(`Read your brief at: ${briefPath}`);
  if (bankedStatePath) parts.push(`Restore banked context state from: ${bankedStatePath}`);
  if (jobLabel) parts.push(`Job / session scope: ${jobLabel}`);
  if (currentConversationId) parts.push(`Supersedes conversation: ${currentConversationId}`);

  const seedPrompt = parts.join('\n\n');
  const convTitle = title || `${agent} (fresh session)`;

  return {
    method: 'new-conversation',
    model,
    title: convTitle,
    commandArgs: ['agentapi', 'new-conversation', `--model=${model}`, `--title=${convTitle}`, '--', seedPrompt],
    seedPromptLength: seedPrompt.length,
  };
}

/**
 * Build read-only proposals for every config file holding a shared conversationId.
 * Never edits files; Mack (infrastructure owner) applies the proposed edits.
 */
export function buildConfigChangeProposals({
  currentConversationId,
  nextConversationId = '<NEW_CONVERSATION_ID>',
  wakers = [],
  resetRecommended = false,
}) {
  const proposals = [];
  const seenIds = new Set();

  for (const w of wakers) {
    if (w.observedConversationId) seenIds.add(w.observedConversationId);
  }
  const hasDrift = seenIds.size > 1 || (currentConversationId && seenIds.size === 1 && !seenIds.has(currentConversationId));

  if (!resetRecommended && !hasDrift) {
    return { hasDrift: false, proposals: [] };
  }

  const targetId = resetRecommended ? nextConversationId : currentConversationId;

  for (const w of wakers) {
    const fromId = w.observedConversationId ?? null;
    if (resetRecommended || (fromId !== null && fromId !== targetId)) {
      proposals.push({
        waker: w.name,
        kind: w.kind || 'config',
        path: w.path,
        field: w.field || 'conversationId',
        currentValue: fromId,
        proposedValue: targetId,
        exists: Boolean(w.exists),
        note: resetRecommended
          ? 'Apply after new-conversation returns the new ID; restart sidecar if cached in memory.'
          : 'Observed conversationId differs from primary conversationId; align waker config.',
      });
    }
  }

  return { hasDrift, proposals };
}

/**
 * Format a compact single-line status summary suitable for status files and CLI output.
 */
export function formatStatusSummary({ metrics, decision }) {
  if (!metrics || metrics.contextTokens == null) {
    return `context: n/a, action: ${decision?.action || 'none'} (${decision?.reason || 'no_data'})`;
  }
  const k = Math.round(metrics.contextTokens / 1000);
  const hitPct = Math.round((metrics.cacheHitRate || 0) * 100);
  const lastTurn = metrics.lastTurnIso ? metrics.lastTurnIso.slice(11, 19) + 'Z' : 'unknown';
  const act = decision?.wouldTrigger
    ? `none (${decision.blockedReason}; would ${decision.wouldTrigger}:${decision.wouldReason})`
    : `${decision?.action || 'none'} (${decision?.reason || 'ok'})`;
  return `context: ${k}k, hit ${hitPct}%, last turn ${lastTurn}, action: ${act}`;
}
