// Pure context-gauge policy, wake-safety checks, and threshold-crossing
// alert detection (GH-84 Part 1).
// Zero I/O, zero model calls, never emits keep-alive pings, no reset path.

export const DEFAULT_LIMITS = Object.freeze({
  bankAt: 200_000,
  rebankAt: 230_000,
  alertAt: 250_000,
  coldBankAt: 150_000,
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
 * Pure policy decision for an Antigravity conversation (bank-and-alert only; no reset path).
 * Thresholds:
 *   - bank at 200k, re-bank at 230k
 *   - bank + alert at 250k (`bank_and_alert`)
 *   - cold-idle bank at 150k after 10 min idle (`bank`)
 *   - no keep-alive pings, ever
 */
export function evaluateContextPolicy(facts, limitsInput = {}) {
  // Invariant: pings are always disabled regardless of caller input.
  const limits = { ...DEFAULT_LIMITS, ...limitsInput, pings: false };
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

  let candidate = { action: 'none', reason: 'below_threshold', level: null };

  if (hasBankFailed) {
    candidate = { action: 'none', reason: 'bank_failed', level: null };
  } else if (tokens >= limits.alertAt) {
    candidate = { action: 'bank_and_alert', reason: 'threshold_250k', level: limits.alertAt };
  } else if (idleMs >= limits.coldIdleMs && tokens >= limits.coldBankAt) {
    if (isDirty && bankedTokens < limits.coldBankAt) {
      candidate = { action: 'bank', reason: 'cold_bank_150k', level: limits.coldBankAt };
    } else {
      candidate = { action: 'none', reason: isDirty ? 'already_banked' : 'clean', level: limits.coldBankAt };
    }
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

  if (candidate.action !== 'none' && !safety.wakeSafe) {
    return {
      action: 'none',
      reason: safety.blockedReason,
      level: candidate.level,
      wouldTrigger: candidate.action,
      wouldReason: candidate.reason,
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
    wakeSafe: safety.wakeSafe,
    blockedReason: safety.blockedReason,
    safety,
  };
}

/**
 * Determine which threshold band (if any) is currently crossed, and emit a
 * Buzz DM / JSONL alert payload only when transitioning into a new threshold band.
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
    return { notify: false, threshold: null, severity: null, message: null };
  }

  const effectiveReason = decision?.wouldReason || decision?.reason || '';
  let threshold = null;
  if (tokens >= limits.alertAt) {
    threshold = 'alert_250k';
  } else if (effectiveReason === 'cold_bank_150k') {
    threshold = 'cold_bank_150k';
  } else if (tokens >= limits.rebankAt) {
    threshold = 'rebank_230k';
  } else if (tokens >= limits.bankAt) {
    threshold = 'bank_200k';
  }

  const sameConversation = previousState?.conversationId === conversationId;
  const prevThreshold = sameConversation ? previousState?.lastNotifiedThreshold ?? null : null;

  if (!threshold || threshold === prevThreshold) {
    return { notify: false, threshold, severity: threshold === 'alert_250k' ? 'alert' : null, message: null };
  }

  const hitPct = Math.round((metrics.cacheHitRate || 0) * 100);
  const k = Math.round(tokens / 1000);
  const shortId = String(conversationId || 'unknown').slice(0, 8);
  const severity = threshold === 'alert_250k' ? 'alert' : 'info';
  const actionNote = decision?.wouldTrigger
    ? `${decision.wouldTrigger} deferred (${decision.blockedReason})`
    : decision?.action || 'none';
  const message = threshold === 'alert_250k'
    ? `[antigravity-gauge] ALERT ${agentName} (${shortId}): context ${k}k (${hitPct}% hit) reached 250k -> ${actionNote} (manual UI /compact needed)`
    : `[antigravity-gauge] ${agentName} (${shortId}): context ${k}k (${hitPct}% hit) crossed ${threshold} -> ${actionNote}`;

  return { notify: true, threshold, severity, message };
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
