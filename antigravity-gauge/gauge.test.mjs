import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_LIMITS,
  buildConfigChangeProposals,
  buildSeededResetPlan,
  detectThresholdCrossing,
  evaluateContextPolicy,
} from './policy.mjs';
import {
  parseTranscriptLine,
  readTranscriptMetrics,
  summarizeTranscriptLines,
} from './transcript.mjs';
import {
  evaluateAgent,
  loadPreviousGaugeState,
  normalizeConversations,
  sanitizeStateId,
  writeStatusFile,
} from './gauge.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const M = 60_000;
const NOW = Date.parse('2026-12-13T12:00:00Z');

function baseFacts(overrides = {}) {
  return {
    now: NOW,
    contextTokens: 100_000,
    lastTurnAt: NOW - 3 * M,
    lastRealAt: NOW - 3 * M,
    midTurn: false,
    isDirty: true,
    bankedTokens: 0,
    hasBankFailed: false,
    bridgeWakes: [],
    paused: false,
    ...overrides,
  };
}

test('policy: banks at 200k, re-banks at 230k, and resets at 250k after banking', () => {
  assert.equal(evaluateContextPolicy(baseFacts({ contextTokens: 199_999 })).action, 'none');

  const at200 = evaluateContextPolicy(baseFacts({ contextTokens: 200_000 }));
  assert.equal(at200.action, 'bank');
  assert.equal(at200.reason, 'bank_200k');
  assert.equal(at200.level, 200_000);

  // Already banked at 205k -> no repeat bank at 220k
  const at220 = evaluateContextPolicy(baseFacts({ contextTokens: 220_000, bankedTokens: 205_000 }));
  assert.equal(at220.action, 'none');
  assert.equal(at220.reason, 'already_banked');

  // Crosses 230k -> re-bank
  const at230 = evaluateContextPolicy(baseFacts({ contextTokens: 230_000, bankedTokens: 205_000 }));
  assert.equal(at230.action, 'bank');
  assert.equal(at230.reason, 'rebank_230k');
  assert.equal(at230.level, 230_000);

  // Already banked at 235k -> no repeat bank at 245k
  const at245 = evaluateContextPolicy(baseFacts({ contextTokens: 245_000, bankedTokens: 235_000 }));
  assert.equal(at245.action, 'none');

  // Reaches 250k dirty -> pre-reset bank first
  const at250Dirty = evaluateContextPolicy(baseFacts({ contextTokens: 250_000, bankedTokens: 235_000, isDirty: true }));
  assert.equal(at250Dirty.action, 'bank');
  assert.equal(at250Dirty.reason, 'pre_reset_bank');

  // Reaches 250k clean -> reset via seeded new-conversation
  const at250Clean = evaluateContextPolicy(baseFacts({ contextTokens: 250_000, bankedTokens: 250_000, isDirty: false }));
  assert.equal(at250Clean.action, 'reset');
  assert.equal(at250Clean.reason, 'reset_250k');
  assert.equal(at250Clean.resetMethod, 'new-conversation');
});

test('policy: cold-compacts at 150k after 10 minutes idle, and never pings', () => {
  // 9m59s idle at 160k -> none
  const notIdleEnough = evaluateContextPolicy(baseFacts({
    contextTokens: 160_000,
    lastRealAt: NOW - (10 * M - 1_000),
    lastTurnAt: NOW - (10 * M - 1_000),
  }));
  assert.equal(notIdleEnough.action, 'none');

  // 10m idle at 149,999 -> none
  const tooSmall = evaluateContextPolicy(baseFacts({
    contextTokens: 149_999,
    lastRealAt: NOW - 10 * M,
    lastTurnAt: NOW - 10 * M,
    isDirty: false,
  }));
  assert.equal(tooSmall.action, 'none');

  // 10m idle at 150k dirty -> bank first
  const coldDirty = evaluateContextPolicy(baseFacts({
    contextTokens: 150_000,
    lastRealAt: NOW - 10 * M,
    lastTurnAt: NOW - 2 * M,
    isDirty: true,
  }));
  assert.equal(coldDirty.action, 'bank');
  assert.equal(coldDirty.reason, 'pre_cold_compact_bank');

  // 10m idle at 150k clean -> reset (cold_compact_150k)
  const coldClean = evaluateContextPolicy(baseFacts({
    contextTokens: 150_000,
    lastRealAt: NOW - 10 * M,
    lastTurnAt: NOW - 2 * M,
    isDirty: false,
  }));
  assert.equal(coldClean.action, 'reset');
  assert.equal(coldClean.reason, 'cold_compact_150k');

  // Invariant: pings are never emitted even if caller passes pings: true
  assert.equal(DEFAULT_LIMITS.pings, false);
  const forcedPingAttempt = evaluateContextPolicy(baseFacts({
    contextTokens: 100_000,
    lastRealAt: NOW - 5 * M,
  }), { pings: true });
  assert.notEqual(forcedPingAttempt.action, 'ping');
  assert.equal(forcedPingAttempt.action, 'none');
});

test('policy: never resets after failed bank and respects mid-turn, settle, paused, and wake caps', () => {
  const failed = evaluateContextPolicy(baseFacts({
    contextTokens: 260_000,
    isDirty: false,
    hasBankFailed: true,
  }));
  assert.equal(failed.action, 'none');
  assert.equal(failed.reason, 'bank_failed');

  const mid = evaluateContextPolicy(baseFacts({
    contextTokens: 260_000,
    isDirty: false,
    midTurn: true,
  }));
  assert.equal(mid.action, 'none');
  assert.equal(mid.reason, 'mid_turn');
  assert.equal(mid.wouldTrigger, 'reset');
  assert.equal(mid.wakeSafe, false);

  const settling = evaluateContextPolicy(baseFacts({
    contextTokens: 260_000,
    isDirty: false,
    lastTurnAt: NOW - 15_000,
  }));
  assert.equal(settling.action, 'none');
  assert.equal(settling.reason, 'settling');
  assert.equal(settling.wouldTrigger, 'reset');

  const paused = evaluateContextPolicy(baseFacts({
    contextTokens: 260_000,
    isDirty: false,
    paused: true,
  }));
  assert.equal(paused.action, 'none');
  assert.equal(paused.reason, 'paused');

  // 4 wakes in last 10m hits bridge cap (maxWakes=4)
  const cappedWindow = evaluateContextPolicy(baseFacts({
    contextTokens: 210_000,
    bridgeWakes: [NOW - 60_000, NOW - 120_000, NOW - 180_000, NOW - 240_000],
  }));
  assert.equal(cappedWindow.action, 'none');
  assert.equal(cappedWindow.reason, 'wake_capped');
  assert.equal(cappedWindow.wouldTrigger, 'bank');

  // 30 wakes in last 24h hits daily cap (maxPerDay=30)
  const thirtyToday = Array.from({ length: 30 }, (_, i) => NOW - (i + 1) * 20 * M);
  const cappedDay = evaluateContextPolicy(baseFacts({
    contextTokens: 260_000,
    isDirty: false,
    bridgeWakes: thirtyToday,
  }));
  assert.equal(cappedDay.action, 'none');
  assert.equal(cappedDay.reason, 'wake_capped');
});

test('transcript parser: computes context = input + cache_read, ignores content, detects mid-turn', () => {
  const parsed = parseTranscriptLine(JSON.stringify({
    step_index: 10,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-12-13T11:00:00Z',
    model: 'gemini-4-neon-high',
    input_tokens: 3500,
    cache_read_tokens: 196500,
    output_tokens: 200,
    content: 'SECRET_CONVERSATION_TEXT_SHOULD_NOT_BE_RETAINED',
  }));
  assert.equal('content' in parsed, false);
  assert.equal(parsed.inputTokens, 3500);
  assert.equal(parsed.cacheReadTokens, 196500);

  // Historical GENERIC RUNNING followed by PLANNER_RESPONSE DONE is NOT mid-turn
  const settledSummary = summarizeTranscriptLines([
    JSON.stringify({ step_index: 1, type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-13T10:59:00Z' }),
    JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'RUNNING', created_at: '2026-12-13T10:59:10Z' }),
    JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-13T10:59:20Z', model: 'gemini-4-neon-high', input_tokens: 4000, cache_read_tokens: 200000, output_tokens: 150 }),
    '{truncated-trailing-json',
  ]);
  assert.equal(settledSummary.contextTokens, 204_000);
  assert.equal(settledSummary.malformedLines, 1);
  assert.equal(settledSummary.midTurn, false);
  assert.ok(Math.abs(settledSummary.cacheHitRate - (200000 / 204000)) < 1e-6);

  // Trailing GENERIC RUNNING IS mid-turn
  const runningSummary = summarizeTranscriptLines([
    JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-13T10:59:20Z', input_tokens: 4000, cache_read_tokens: 200000 }),
    JSON.stringify({ step_index: 4, type: 'GENERIC', status: 'RUNNING', created_at: '2026-12-13T11:00:00Z' }),
  ]);
  assert.equal(runningSummary.midTurn, true);

  // Trailing USER_INPUT awaiting PLANNER_RESPONSE IS mid-turn
  const awaitingSummary = summarizeTranscriptLines([
    JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-13T10:59:20Z', input_tokens: 4000, cache_read_tokens: 200000 }),
    JSON.stringify({ step_index: 4, type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-13T11:00:00Z' }),
  ]);
  assert.equal(awaitingSummary.midTurn, true);
});

test('transcript reader: handles tail window fallback on files larger than tailBytes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ag-gauge-tail-'));
  try {
    const file = join(dir, 'transcript_full.jsonl');
    const lines = [
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-13T10:00:00Z', input_tokens: 2000, cache_read_tokens: 148000, output_tokens: 100 }),
    ];
    for (let i = 2; i < 40; i++) {
      lines.push(JSON.stringify({ step_index: i, type: 'GENERIC', status: 'DONE', created_at: '2026-12-13T10:01:00Z' }));
    }
    writeFileSync(file, lines.join('\n') + '\n');
    const metrics = readTranscriptMetrics(file, { tailBytes: 256 });
    assert.equal(metrics.exists, true);
    assert.equal(metrics.contextTokens, 150_000);
    assert.equal(metrics.midTurn, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('policy: rejects unproven resetMethod compact in Part 1', () => {
  assert.throws(
    () => evaluateContextPolicy(baseFacts({ contextTokens: 260_000, isDirty: false, resetMethod: 'compact' })),
    /unproven and disabled/i,
  );
  assert.throws(
    () => evaluateContextPolicy(baseFacts({ contextTokens: 260_000, isDirty: false, resetMethod: 'magic' })),
    /Unsupported resetMethod/i,
  );
});

test('proposals & seeded reset: names all shared waker files without editing them and detects drift', () => {
  const convId = '11111111-1111-1111-1111-111111111111';
  const report = buildConfigChangeProposals({
    currentConversationId: convId,
    nextConversationId: 'new-conv-1234',
    resetRecommended: true,
    wakers: [
      {
        name: 'board-sidecar',
        kind: 'board-state',
        path: 'C:\\path\\to\\waker\\state-STA.json',
        field: 'conversationId',
        observedConversationId: convId,
        exists: true,
      },
      {
        name: 'buzz-bridge',
        kind: 'buzz-bridge',
        path: 'C:\\path\\to\\staple\\carbon-buzz\\config.json',
        field: 'conversationId',
        observedConversationId: convId,
        exists: true,
      },
    ],
  });
  assert.equal(report.proposals.length, 2);
  assert.equal(report.proposals[0].path, 'C:\\path\\to\\waker\\state-STA.json');
  assert.equal(report.proposals[1].path, 'C:\\path\\to\\staple\\carbon-buzz\\config.json');
  assert.equal(report.proposals[1].proposedValue, 'new-conv-1234');

  // Drift without reset: one waker still points at old ID
  const drift = buildConfigChangeProposals({
    currentConversationId: 'new-conv-9999',
    resetRecommended: false,
    wakers: [
      { name: 'board-sidecar', path: 'state-STA.json', field: 'conversationId', observedConversationId: 'new-conv-9999', exists: true },
      { name: 'buzz-bridge', path: 'config.json', field: 'conversationId', observedConversationId: '11111111-old', exists: true },
    ],
  });
  assert.equal(drift.hasDrift, true);
  assert.equal(drift.proposals.length, 1);
  assert.equal(drift.proposals[0].waker, 'buzz-bridge');
  assert.equal(drift.proposals[0].proposedValue, 'new-conv-9999');

  const plan = buildSeededResetPlan({
    agent: 'Carbon',
    currentConversationId: convId,
    briefPath: 'brief.md',
    bankedStatePath: 'bank.md',
    jobLabel: 'STA-84',
  });
  assert.equal(plan.method, 'new-conversation');
  assert.ok(plan.commandArgs.includes('--model=gemini-4-neon-high'));
});

test('buzz threshold crossing: posts only on threshold transition, resets on new conversationId', () => {
  const metrics205 = { contextTokens: 205_000, cacheHitRate: 0.96 };
  const dec205 = { action: 'bank', reason: 'bank_200k' };

  const first = detectThresholdCrossing({
    agentName: 'Carbon',
    conversationId: 'conv-a',
    metrics: metrics205,
    decision: dec205,
    previousState: null,
  });
  assert.equal(first.notify, true);
  assert.equal(first.threshold, 'bank_200k');

  // Same threshold on subsequent poll -> no duplicate Buzz post
  const repeat = detectThresholdCrossing({
    agentName: 'Carbon',
    conversationId: 'conv-a',
    metrics: { contextTokens: 215_000, cacheHitRate: 0.96 },
    decision: { action: 'none', reason: 'already_banked' },
    previousState: { conversationId: 'conv-a', lastNotifiedThreshold: 'bank_200k' },
  });
  assert.equal(repeat.notify, false);

  // Crossing 230k -> notifies once
  const rebank = detectThresholdCrossing({
    agentName: 'Carbon',
    conversationId: 'conv-a',
    metrics: { contextTokens: 235_000, cacheHitRate: 0.95 },
    decision: { action: 'bank', reason: 'rebank_230k' },
    previousState: { conversationId: 'conv-a', lastNotifiedThreshold: 'bank_200k' },
  });
  assert.equal(rebank.notify, true);
  assert.equal(rebank.threshold, 'rebank_230k');

  // Same 205k threshold in a brand-new conversationId -> notifies again
  const newConv = detectThresholdCrossing({
    agentName: 'Carbon',
    conversationId: 'conv-b',
    metrics: metrics205,
    decision: dec205,
    previousState: { conversationId: 'conv-a', lastNotifiedThreshold: 'bank_200k' },
  });
  assert.equal(newConv.notify, true);
});

test('CLI --dry-run: reads fixture files, proposes edits for shared wakers, writes nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ag-gauge-dry-'));
  try {
    const convId = 'conv-test-255k';
    const transcriptDir = join(dir, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(transcriptDir, { recursive: true });

    const transcriptFile = join(transcriptDir, 'transcript_full.jsonl');
    writeFileSync(transcriptFile, [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-13T11:50:00Z' }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-13T11:55:00Z',
        model: 'gemini-4-neon-high',
        input_tokens: 5000,
        cache_read_tokens: 250000,
        output_tokens: 300,
        content: 'TOP_SECRET_SHOULD_NEVER_APPEAR',
      }),
    ].join('\n') + '\n');

    const staStatePath = join(dir, 'state-STA.json');
    const buzzCfgPath = join(dir, 'config.json');
    const buzzStatePath = join(dir, 'bridge-state.json');
    const staOriginal = JSON.stringify({ conversationId: convId, seen: {} }, null, 2);
    const buzzOriginal = JSON.stringify({ conversationId: convId, identity: 'DO_NOT_READ_OR_PRINT_SECRET' }, null, 2);
    writeFileSync(staStatePath, staOriginal);
    writeFileSync(buzzCfgPath, buzzOriginal);
    writeFileSync(buzzStatePath, JSON.stringify({ wakes: [Date.parse('2026-12-13T11:40:00Z')] }));

    const cfgPath = join(dir, 'agents.json');
    writeFileSync(cfgPath, JSON.stringify({
      antigravityRoot: dir,
      conversations: [{
        id: 'carbon',
        name: 'Carbon',
        conversationId: convId,
        model: 'gemini-4-neon-high',
      title: 'Carbon (Staple)',
        wakers: [
          { name: 'board-sidecar', kind: 'board-state', path: staStatePath, field: 'conversationId' },
          { name: 'buzz-bridge', kind: 'buzz-bridge', path: buzzCfgPath, field: 'conversationId', stateFile: buzzStatePath },
        ],
      }],
    }));

    const statusDir = join(dir, 'status');
    const out = execFileSync(process.execPath, [
      join(HERE, 'gauge.mjs'),
      '--dry-run',
      '--write-status', // --dry-run must override --write-status and write nothing
      '--config', cfgPath,
      '--status-dir', statusDir,
      '--now', '2026-12-13T12:00:00Z',
      '--json',
    ], { encoding: 'utf-8' });

    assert.equal(out.includes('TOP_SECRET_SHOULD_NEVER_APPEAR'), false);
    assert.equal(out.includes('DO_NOT_READ_OR_PRINT_SECRET'), false);
    assert.equal(existsSync(statusDir), false);
    assert.equal(readFileSync(staStatePath, 'utf-8'), staOriginal);
    assert.equal(readFileSync(buzzCfgPath, 'utf-8'), buzzOriginal);

    const parsed = JSON.parse(out);
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.conversations.length, 1);
    const carbon = parsed.conversations[0];
    assert.equal(carbon.metrics.contextTokens, 255_000);
    assert.equal(carbon.decision.action, 'bank');
    assert.equal(carbon.decision.reason, 'pre_reset_bank');
    assert.equal(carbon.proposedConfigChanges.length, 2);
    assert.equal(carbon.buzzEvent.notify, true);
    assert.equal(carbon.buzzEvent.threshold, 'reset_250k');

    // Pointing CLI at an ad-hoc conversation UUID via --conversation works without editing config
    const adhocId = 'adhoc-conv-1234';
    const adhocDir = join(dir, 'brain', adhocId, '.system_generated', 'logs');
    mkdirSync(adhocDir, { recursive: true });
    writeFileSync(join(adhocDir, 'transcript_full.jsonl'), JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-13T11:55:00Z',
      input_tokens: 1000,
      cache_read_tokens: 100000,
    }) + '\n');
    const adhocOut = JSON.parse(execFileSync(process.execPath, [
      join(HERE, 'gauge.mjs'),
      '--dry-run',
      '--config', cfgPath,
      '--antigravity-root', dir,
      '--conversation', adhocId,
      '--now', '2026-12-13T12:00:00Z',
      '--json',
    ], { encoding: 'utf-8' }));
    assert.equal(adhocOut.conversations.length, 1);
    assert.equal(adhocOut.conversations[0].conversationId, adhocId);
    assert.equal(adhocOut.conversations[0].metrics.contextTokens, 101_000);

    // Config map format and default Carbon-only example config
    const fromMap = normalizeConversations({
      conversations: {
        'conv-map-1': { name: 'Custom', wakers: [] },
      },
    });
    assert.equal(fromMap.length, 1);
    assert.equal(fromMap[0].conversationId, 'conv-map-1');

    const exampleCfg = JSON.parse(readFileSync(join(HERE, 'conversations.example.json'), 'utf-8'));
    const exampleList = normalizeConversations(exampleCfg);
    assert.equal(exampleList.length, 1);
    assert.equal(exampleList[0].conversationId, '00000000-0000-0000-0000-000000000000');

    // CLI --reset-method compact must fail closed in Part 1
    assert.throws(
      () => execFileSync(process.execPath, [
        join(HERE, 'gauge.mjs'),
        '--dry-run',
        '--config', cfgPath,
        '--reset-method', 'compact',
      ], { encoding: 'utf-8', stdio: 'pipe' }),
      /unproven and disabled/i,
    );

    // Also exercise evaluateAgent directly with clean pre-banked state -> reset action
    const cleanStatus = evaluateAgent({
      id: 'carbon',
      name: 'Carbon',
      conversationId: convId,
      wakers: [{ name: 'board-sidecar', path: staStatePath, field: 'conversationId' }],
    }, {
      antigravityRoot: dir,
      now: Date.parse('2026-12-13T12:00:00Z'),
      previousState: {
        conversationId: convId,
        bankedTokens: 255_000,
        lastBankTurnAt: Date.parse('2026-12-13T11:55:00Z'),
        lastNotifiedThreshold: 'rebank_230k',
      },
    });
    assert.equal(cleanStatus.decision.action, 'reset');
    assert.equal(cleanStatus.decision.reason, 'reset_250k');
    assert.equal(cleanStatus.resetPlan.method, 'new-conversation');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('writeStatusFile: leaves lastNotifiedThreshold unset without real Buzz post and blocks traversal IDs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ag-gauge-state-'));
  try {
    const statusDir = join(dir, 'nested', 'status');
    mkdirSync(join(dir, 'nested'), { recursive: true });
    const escapedFile = join(dir, 'nested', 'outside.gauge-state.json');
    writeFileSync(escapedFile, JSON.stringify({ conversationId: 'evil', lastNotifiedThreshold: 'should-not-read' }));

    // Traversal read must NOT read escapedFile
    assert.equal(loadPreviousGaugeState(statusDir, '../outside'), null);
    assert.equal(sanitizeStateId('../outside'), '_outside');
    assert.equal(sanitizeStateId('..'), 'unknown');

    // Part 1 writeStatusFile with a detected buzzEvent (but no actual Buzz post) must NOT set lastNotifiedThreshold
    const convId = '22222222-2222-2222-2222-222222222222';
    const status = {
      updatedAt: '2026-12-13T12:00:00.000Z',
      agent: '../outside',
      conversationId: convId,
      buzzEvent: { notify: true, threshold: 'bank_200k', message: 'crossed 200k' },
    };
    writeStatusFile(statusDir, status);
    const savedState = loadPreviousGaugeState(statusDir, '../outside');
    assert.equal(savedState.conversationId, convId);
    assert.equal(savedState.lastNotifiedThreshold, null);
    // Escaped file outside statusDir remained untouched
    assert.equal(JSON.parse(readFileSync(escapedFile, 'utf-8')).lastNotifiedThreshold, 'should-not-read');

    // Subsequent threshold check must still fire because Part 1 never posted to Buzz
    const stillNotifies = detectThresholdCrossing({
      agentName: 'Carbon',
      conversationId: convId,
      metrics: { contextTokens: 205_000, cacheHitRate: 0.95 },
      decision: { action: 'bank', reason: 'bank_200k' },
      previousState: savedState,
    });
    assert.equal(stillNotifies.notify, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
