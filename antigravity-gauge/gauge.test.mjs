import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  appendAlertJsonl,
  expandHome,
  resolveRecipientPubkey,
  sendBuzzDm,
  sendSignedEvent,
} from './buzz.mjs';
import {
  DEFAULT_LIMITS,
  detectThresholdCrossing,
  evaluateContextPolicy,
} from './policy.mjs';
import {
  parseTranscriptLine,
  readTranscriptMetrics,
  summarizeTranscriptLines,
} from './transcript.mjs';
import {
  checkBankReadBack,
  evaluateAgent,
  evaluateConversation,
  fetchBoardQueueStatus,
  loadPreviousGaugeState,
  normalizeConversations,
  runCli,
  sanitizeStateId,
  writeStatusFile,
} from './gauge.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const M = 60_000;
const NOW = Date.parse('2026-12-13T12:00:00Z');
const PUBKEY_HEX = 'a'.repeat(64);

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

test('policy: banks at 200k, re-banks at 230k, and banks+alerts at 250k (no reset)', () => {
  assert.equal(evaluateContextPolicy(baseFacts({ contextTokens: 199_999 })).action, 'none');

  const at200 = evaluateContextPolicy(baseFacts({ contextTokens: 200_000 }));
  assert.equal(at200.action, 'bank');
  assert.equal(at200.reason, 'bank_200k');
  assert.equal(at200.level, 200_000);

  const at220 = evaluateContextPolicy(baseFacts({ contextTokens: 220_000, bankedTokens: 205_000 }));
  assert.equal(at220.action, 'none');
  assert.equal(at220.reason, 'already_banked');

  const at230 = evaluateContextPolicy(baseFacts({ contextTokens: 230_000, bankedTokens: 205_000 }));
  assert.equal(at230.action, 'bank');
  assert.equal(at230.reason, 'rebank_230k');
  assert.equal(at230.level, 230_000);

  const at245 = evaluateContextPolicy(baseFacts({ contextTokens: 245_000, bankedTokens: 235_000 }));
  assert.equal(at245.action, 'none');

  const at250 = evaluateContextPolicy(baseFacts({ contextTokens: 250_000, bankedTokens: 235_000, isDirty: true }));
  assert.equal(at250.action, 'bank_and_alert');
  assert.equal(at250.reason, 'threshold_250k');
  assert.equal(at250.level, 250_000);

  // Even when already clean at 250k, policy emits bank_and_alert (never a reset)
  const at250Clean = evaluateContextPolicy(baseFacts({ contextTokens: 250_000, bankedTokens: 250_000, isDirty: false }));
  assert.equal(at250Clean.action, 'bank_and_alert');
  assert.equal(at250Clean.reason, 'threshold_250k');
});

test('policy: cold-banks at 150k after 10 minutes idle, and never pings', () => {
  const notIdleEnough = evaluateContextPolicy(baseFacts({
    contextTokens: 160_000,
    lastRealAt: NOW - (10 * M - 1_000),
    lastTurnAt: NOW - (10 * M - 1_000),
  }));
  assert.equal(notIdleEnough.action, 'none');

  const tooSmall = evaluateContextPolicy(baseFacts({
    contextTokens: 149_999,
    lastRealAt: NOW - 10 * M,
    lastTurnAt: NOW - 10 * M,
  }));
  assert.equal(tooSmall.action, 'none');

  const coldDirty = evaluateContextPolicy(baseFacts({
    contextTokens: 150_000,
    lastRealAt: NOW - 10 * M,
    lastTurnAt: NOW - 2 * M,
    isDirty: true,
  }));
  assert.equal(coldDirty.action, 'bank');
  assert.equal(coldDirty.reason, 'cold_bank_150k');

  const coldAlreadyBanked = evaluateContextPolicy(baseFacts({
    contextTokens: 150_000,
    lastRealAt: NOW - 10 * M,
    lastTurnAt: NOW - 2 * M,
    bankedTokens: 150_000,
    isDirty: false,
  }));
  assert.equal(coldAlreadyBanked.action, 'none');

  assert.equal(DEFAULT_LIMITS.pings, false);
  const forcedPingAttempt = evaluateContextPolicy(baseFacts({
    contextTokens: 100_000,
    lastRealAt: NOW - 5 * M,
  }), { pings: true });
  assert.notEqual(forcedPingAttempt.action, 'ping');
  assert.equal(forcedPingAttempt.action, 'none');
});

test('policy: respects failed bank, mid-turn, settle, paused, and wake caps', () => {
  const failed = evaluateContextPolicy(baseFacts({
    contextTokens: 260_000,
    hasBankFailed: true,
  }));
  assert.equal(failed.action, 'none');
  assert.equal(failed.reason, 'bank_failed');

  const mid = evaluateContextPolicy(baseFacts({
    contextTokens: 260_000,
    midTurn: true,
  }));
  assert.equal(mid.action, 'none');
  assert.equal(mid.reason, 'mid_turn');
  assert.equal(mid.wouldTrigger, 'bank_and_alert');
  assert.equal(mid.wakeSafe, false);

  const settling = evaluateContextPolicy(baseFacts({
    contextTokens: 260_000,
    lastTurnAt: NOW - 15_000,
  }));
  assert.equal(settling.action, 'none');
  assert.equal(settling.reason, 'settling');
  assert.equal(settling.wouldTrigger, 'bank_and_alert');

  const paused = evaluateContextPolicy(baseFacts({
    contextTokens: 260_000,
    paused: true,
  }));
  assert.equal(paused.action, 'none');
  assert.equal(paused.reason, 'paused');

  const cappedWindow = evaluateContextPolicy(baseFacts({
    contextTokens: 210_000,
    bridgeWakes: [NOW - 60_000, NOW - 120_000, NOW - 180_000, NOW - 240_000],
  }));
  assert.equal(cappedWindow.action, 'none');
  assert.equal(cappedWindow.reason, 'wake_capped');
  assert.equal(cappedWindow.wouldTrigger, 'bank');

  const thirtyToday = Array.from({ length: 30 }, (_, i) => NOW - (i + 1) * 20 * M);
  const cappedDay = evaluateContextPolicy(baseFacts({
    contextTokens: 260_000,
    bridgeWakes: thirtyToday,
  }));
  assert.equal(cappedDay.action, 'none');
  assert.equal(cappedDay.reason, 'wake_capped');
  assert.equal(cappedDay.wouldTrigger, 'bank_and_alert');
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

  const runningSummary = summarizeTranscriptLines([
    JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-13T10:59:20Z', input_tokens: 4000, cache_read_tokens: 200000 }),
    JSON.stringify({ step_index: 4, type: 'GENERIC', status: 'RUNNING', created_at: '2026-12-13T11:00:00Z' }),
  ]);
  assert.equal(runningSummary.midTurn, true);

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

test('policy & alerts: 200k, 230k, and 150k idle are bank-only (0 alerts); only 250k triggers alert', async () => {
  const bank200 = evaluateContextPolicy(baseFacts({ contextTokens: 205_000 }));
  assert.equal(bank200.action, 'bank');
  assert.equal(detectThresholdCrossing({
    agentName: 'Carbon',
    conversationId: 'conv-a',
    metrics: { contextTokens: 205_000, cacheHitRate: 0.96 },
    decision: bank200,
  }).notify, false);

  const bank230 = evaluateContextPolicy(baseFacts({ contextTokens: 235_000, bankedTokens: 205_000 }));
  assert.equal(bank230.action, 'bank');
  assert.equal(detectThresholdCrossing({
    agentName: 'Carbon',
    conversationId: 'conv-a',
    metrics: { contextTokens: 235_000, cacheHitRate: 0.96 },
    decision: bank230,
  }).notify, false);

  const cold150 = evaluateContextPolicy(baseFacts({
    contextTokens: 155_000,
    lastRealAt: NOW - 10 * M,
    lastTurnAt: NOW - 2 * M,
  }));
  assert.equal(cold150.action, 'bank');
  assert.equal(cold150.reason, 'cold_bank_150k');
  assert.equal(detectThresholdCrossing({
    agentName: 'Carbon',
    conversationId: 'conv-a',
    metrics: { contextTokens: 155_000, cacheHitRate: 0.95 },
    decision: cold150,
  }).notify, false);

  const at250 = evaluateContextPolicy(baseFacts({ contextTokens: 252_000, bankedTokens: 235_000 }));
  assert.equal(at250.action, 'bank_and_alert');
  assert.equal(at250.reason, 'threshold_250k');

  const alert250 = detectThresholdCrossing({
    agentName: 'Carbon',
    conversationId: 'conv-a',
    metrics: { contextTokens: 252_000, cacheHitRate: 0.95 },
    decision: at250,
    previousState: null,
  });
  assert.equal(alert250.notify, true);
  assert.equal(alert250.threshold, 'threshold_250k');
  assert.equal(alert250.severity, 'alert');
  assert.match(alert250.message, /manual UI \/compact needed/);

  const repeat250 = detectThresholdCrossing({
    agentName: 'Carbon',
    conversationId: 'conv-a',
    metrics: { contextTokens: 258_000, cacheHitRate: 0.95 },
    decision: at250,
    previousState: { conversationId: 'conv-a', lastNotifiedThreshold: 'threshold_250k' },
  });
  assert.equal(repeat250.notify, false);

  const newConv = detectThresholdCrossing({
    agentName: 'Carbon',
    conversationId: 'conv-b',
    metrics: { contextTokens: 252_000, cacheHitRate: 0.95 },
    decision: at250,
    previousState: { conversationId: 'conv-a', lastNotifiedThreshold: 'threshold_250k' },
  });
  assert.equal(newConv.notify, true);

  // End-to-end CLI check: at 235k with --write-status --notify-buzz, 0 DMs and 0 alerts.jsonl lines
  const dir = mkdtempSync(join(tmpdir(), 'ag-gauge-bankonly-'));
  try {
    const convId = 'conv-235k';
    const tDir = join(dir, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(tDir, { recursive: true });
    writeFileSync(join(tDir, 'transcript_full.jsonl'), JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-13T11:55:00Z',
      input_tokens: 5000,
      cache_read_tokens: 230000,
    }) + '\n');
    const cfgPath = join(dir, 'conversations.json');
    const jsonlPath = join(dir, 'alerts.jsonl');
    const statusDir = join(dir, 'status');
    writeFileSync(cfgPath, JSON.stringify({
      antigravityRoot: dir,
      conversations: [{
        id: 'carbon',
        name: 'Carbon',
        conversationId: convId,
        alert: { buzzDir: dir, identityFile: join(dir, 'id.txt'), recipientPubkey: PUBKEY_HEX, jsonlPath },
      }],
    }));
    let dmCalls = 0;
    await runCli([
      '--config', cfgPath,
      '--status-dir', statusDir,
      '--write-status',
      '--notify-buzz',
      '--now', '2026-12-13T12:00:00Z',
    ], {
      libLoader: async () => {
        dmCalls += 1;
        return {};
      },
      log: () => {},
    });
    assert.equal(dmCalls, 0);
    assert.equal(existsSync(jsonlPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buzz.mjs: validates pubkey, signs kind 1059 DM, awaits relay OK/failure, and appends JSONL', async () => {
  assert.equal(resolveRecipientPubkey(PUBKEY_HEX.toUpperCase()), PUBKEY_HEX);
  assert.equal(
    resolveRecipientPubkey('npub1valid', {
      nip19Impl: { decode: () => ({ type: 'npub', data: PUBKEY_HEX }) },
    }),
    PUBKEY_HEX,
  );
  assert.throws(() => resolveRecipientPubkey('not-hex'), /64-hex pubkey/);

  const makeMockWs = (replyOk, replyMsg = '') => {
    const ws = new EventEmitter();
    ws.sent = [];
    ws.closed = false;
    ws.send = (raw) => {
      const msg = JSON.parse(raw);
      ws.sent.push(msg);
      if (msg[0] === 'EVENT') {
        queueMicrotask(() => ws.emit('message', Buffer.from(JSON.stringify(['OK', msg[1].id, replyOk, replyMsg]))));
      }
    };
    ws.close = () => { ws.closed = true; };
    return ws;
  };

  let dmPayloadSeen = null;
  const okWs = makeMockWs(true, '');
  const okResult = await sendBuzzDm({
    buzzDir: '~/mock-buzz',
    identityFile: '~/mock-id.txt',
    recipientPubkey: PUBKEY_HEX,
    text: 'Alert 250k',
    libLoader: async () => ({
      loadIdentity: () => ({ sk: new Uint8Array(32), pk: 'b'.repeat(64) }),
      wrapDmNow: (_sk, recipientPk, text) => {
        dmPayloadSeen = { recipientPk, text };
        return { id: 'ev-1059-ok', kind: 1059, tags: [['p', recipientPk]], content: 'enc' };
      },
      connect: async () => okWs,
    }),
  });
  assert.equal(okResult.ok, true);
  assert.equal(okResult.id, 'ev-1059-ok');
  assert.deepEqual(dmPayloadSeen, { recipientPk: PUBKEY_HEX, text: 'Alert 250k' });
  assert.equal(okWs.sent[0][0], 'EVENT');
  assert.equal(okWs.sent[0][1].kind, 1059);
  assert.equal(okWs.closed, true);

  const failWs = makeMockWs(false, 'rate-limited');
  const failRes = await sendSignedEvent(failWs, { id: 'ev-fail', kind: 1059 });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.msg, 'rate-limited');

  const dir = mkdtempSync(join(tmpdir(), 'ag-gauge-jsonl-'));
  try {
    const logPath = join(dir, 'nested', 'alerts.jsonl');
    appendAlertJsonl(logPath, { threshold: 'alert_250k', ok: true });
    appendAlertJsonl(logPath, { threshold: 'bank_200k', ok: false });
    const rows = readFileSync(logPath, 'utf-8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rows.length, 2);
    assert.equal(rows[0].threshold, 'alert_250k');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI --dry-run & live --notify-buzz: dry-run writes/sends nothing; live updates state only on OK', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ag-gauge-cli-'));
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

    const cfgPath = join(dir, 'conversations.json');
    const jsonlPath = join(dir, 'alerts.jsonl');
    const statusDir = join(dir, 'status');
    writeFileSync(cfgPath, JSON.stringify({
      antigravityRoot: dir,
      conversations: [{
        id: 'carbon',
        name: 'Carbon',
        conversationId: convId,
        alert: {
          buzzDir: dir,
          identityFile: join(dir, 'id.txt'),
          recipientPubkey: PUBKEY_HEX,
          jsonlPath,
        },
      }],
    }));

    // 1. --dry-run overrides --write-status and --notify-buzz: writes nothing, sends nothing
    const dryOut = execFileSync(process.execPath, [
      join(HERE, 'gauge.mjs'),
      '--dry-run',
      '--write-status',
      '--notify-buzz',
      '--config', cfgPath,
      '--status-dir', statusDir,
      '--now', '2026-12-13T12:00:00Z',
      '--json',
    ], { encoding: 'utf-8' });

    assert.equal(dryOut.includes('TOP_SECRET_SHOULD_NEVER_APPEAR'), false);
    assert.equal(existsSync(statusDir), false);
    assert.equal(existsSync(jsonlPath), false);

    const parsedDry = JSON.parse(dryOut);
    assert.equal(parsedDry.dryRun, true);
    assert.equal(parsedDry.conversations[0].decision.action, 'bank_and_alert');
    assert.equal(parsedDry.conversations[0].buzzEvent.notify, true);
    assert.equal(parsedDry.conversations[0].buzzEvent.threshold, 'threshold_250k');

    // 2. Repeated --write-status WITHOUT --notify-buzz appends alerts.jsonl EXACTLY ONCE,
    //    leaves lastNotifiedThreshold null, and does not duplicate on subsequent runs or failed DMs
    let relayOk = false;
    let dmAttempts = 0;
    const mockLibLoader = async () => ({
      loadIdentity: () => ({ sk: new Uint8Array(32), pk: 'b'.repeat(64) }),
      wrapDmNow: (_sk, recipientPk, text) => ({ id: 'dm-1', kind: 1059, tags: [['p', recipientPk]], content: text }),
      connect: async () => {
        dmAttempts += 1;
        const ws = new EventEmitter();
        ws.send = (raw) => {
          const m = JSON.parse(raw);
          if (m[0] === 'EVENT') {
            queueMicrotask(() => ws.emit('message', Buffer.from(JSON.stringify(['OK', m[1].id, relayOk, relayOk ? '' : 'relay-down']))));
          }
        };
        ws.close = () => {};
        return ws;
      },
    });

    await runCli([
      '--config', cfgPath,
      '--status-dir', statusDir,
      '--write-status',
      '--now', '2026-12-13T11:58:00Z',
      '--json',
    ], { libLoader: mockLibLoader, log: () => {} });
    assert.equal(dmAttempts, 0);
    assert.equal(loadPreviousGaugeState(statusDir, 'carbon').lastLoggedAlertThreshold, 'threshold_250k');
    assert.equal(loadPreviousGaugeState(statusDir, 'carbon').lastNotifiedThreshold, null);
    assert.equal(readFileSync(jsonlPath, 'utf-8').trim().split('\n').length, 1);

    // Second --write-status without --notify-buzz -> still 1 line in alerts.jsonl
    await runCli([
      '--config', cfgPath,
      '--status-dir', statusDir,
      '--write-status',
      '--now', '2026-12-13T11:59:00Z',
      '--json',
    ], { libLoader: mockLibLoader, log: () => {} });
    assert.equal(readFileSync(jsonlPath, 'utf-8').trim().split('\n').length, 1);

    // 3. Live --write-status --notify-buzz when relay returns OK=false -> leaves lastNotifiedThreshold null, still 1 JSONL line
    await runCli([
      '--config', cfgPath,
      '--status-dir', statusDir,
      '--write-status',
      '--notify-buzz',
      '--now', '2026-12-13T12:00:00Z',
      '--json',
    ], { libLoader: mockLibLoader, log: () => {} });

    const stateAfterFail = loadPreviousGaugeState(statusDir, 'carbon');
    assert.equal(dmAttempts, 1);
    assert.equal(stateAfterFail.lastNotifiedThreshold, null);
    assert.equal(stateAfterFail.lastLoggedAlertThreshold, 'threshold_250k');
    assert.equal(readFileSync(jsonlPath, 'utf-8').trim().split('\n').length, 1);

    // 4. Retry when relay returns OK=true -> sends DM once, records lastNotifiedThreshold = 'threshold_250k', still 1 JSONL line
    relayOk = true;
    await runCli([
      '--config', cfgPath,
      '--status-dir', statusDir,
      '--write-status',
      '--notify-buzz',
      '--now', '2026-12-13T12:01:00Z',
      '--json',
    ], { libLoader: mockLibLoader, log: () => {} });

    const stateAfterOk = loadPreviousGaugeState(statusDir, 'carbon');
    assert.equal(dmAttempts, 2);
    assert.equal(stateAfterOk.lastNotifiedThreshold, 'threshold_250k');
    assert.equal(stateAfterOk.lastLoggedAlertThreshold, 'threshold_250k');
    assert.equal(readFileSync(jsonlPath, 'utf-8').trim().split('\n').length, 1);

    // 5. Subsequent run at same threshold does NOT re-send DM or append JSONL
    await runCli([
      '--config', cfgPath,
      '--status-dir', statusDir,
      '--write-status',
      '--notify-buzz',
      '--now', '2026-12-13T12:02:00Z',
      '--json',
    ], { libLoader: mockLibLoader, log: () => {} });
    assert.equal(dmAttempts, 2);
    assert.equal(readFileSync(jsonlPath, 'utf-8').trim().split('\n').length, 1);

    // 6. Context drops below 250k (e.g. 240k or manual /compact) -> clears BOTH lastNotifiedThreshold and lastLoggedAlertThreshold
    writeFileSync(transcriptFile, JSON.stringify({
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-13T12:03:00Z',
      input_tokens: 240000,
      cache_read_tokens: 0,
    }) + '\n');
    await runCli([
      '--config', cfgPath,
      '--status-dir', statusDir,
      '--write-status',
      '--notify-buzz',
      '--now', '2026-12-13T12:05:00Z',
      '--json',
    ], { libLoader: mockLibLoader, log: () => {} });
    const clearedState = loadPreviousGaugeState(statusDir, 'carbon');
    assert.equal(clearedState.lastNotifiedThreshold, null);
    assert.equal(clearedState.lastLoggedAlertThreshold, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('config & homedir expansion: conversations.example.json has Carbon + Gravity and resolves ~/', () => {
  assert.equal(expandHome('~/agents/carbon/bank.md'), join(homedir(), 'agents/carbon/bank.md'));

  const exampleCfg = JSON.parse(readFileSync(join(HERE, 'conversations.example.json'), 'utf-8'));
  const list = normalizeConversations(exampleCfg);
  assert.equal(list.length, 2);
  assert.equal(list[0].id, 'carbon');
  assert.equal(list[1].id, 'gravity');
  assert.deepEqual(list[0].thresholds, list[1].thresholds);
  assert.equal(list[0].alert.recipientPubkey, list[1].alert.recipientPubkey);
  assert.equal(list[0].conversationId, '00000000-0000-0000-0000-000000000000');
  assert.equal(list[1].conversationId, '11111111-1111-1111-1111-111111111111');

  const fromMap = normalizeConversations({
    conversations: { 'conv-map-1': { name: 'Custom', wakers: [] } },
  });
  assert.equal(fromMap.length, 1);
  assert.equal(fromMap[0].conversationId, 'conv-map-1');
});

test('board API queue check, bank read-back, and traversal-safe state paths', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ag-gauge-board-'));
  let mode = 'occupied';
  const server = createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer SECRET_TEST_TOKEN_DO_NOT_LEAK') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    const issues = mode === 'occupied'
      ? [{ id: '1', identifier: 'STA-10', status: 'in_progress', assigneeAgentId: 'agent-carbon' }]
      : [{ id: '2', identifier: 'STA-11', status: 'done', assigneeAgentId: 'agent-carbon' }];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(issues));
  });

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  try {
    const port = server.address().port;
    const tokenFile = join(dir, 'agent-token.json');
    writeFileSync(tokenFile, JSON.stringify({ token: 'SECRET_TEST_TOKEN_DO_NOT_LEAK' }));
    const boardCfg = { apiUrl: `http://127.0.0.1:${port}/api`, companyId: 'comp-1', agentId: 'agent-carbon', tokenFile };

    const occupied = await fetchBoardQueueStatus(boardCfg);
    assert.equal(occupied.buildQueueEmpty, false);
    assert.deepEqual(occupied.openCardIds, ['STA-10']);

    mode = 'empty';
    const empty = await fetchBoardQueueStatus(boardCfg);
    assert.equal(empty.buildQueueEmpty, true);

    const bankPath = join(dir, 'bank.md');
    assert.equal(checkBankReadBack(bankPath).verified, false);
    writeFileSync(bankPath, '# banked');
    assert.equal(checkBankReadBack(bankPath, { bankSentAt: Date.now() - 60_000 }).verified, true);

    const statusDir = join(dir, 'nested', 'status');
    mkdirSync(join(dir, 'nested'), { recursive: true });
    const escapedFile = join(dir, 'nested', 'outside.gauge-state.json');
    writeFileSync(escapedFile, JSON.stringify({ conversationId: 'evil', lastNotifiedThreshold: 'should-not-read' }));
    assert.equal(loadPreviousGaugeState(statusDir, '../outside'), null);
    assert.equal(sanitizeStateId('../outside'), '_outside');
    assert.equal(sanitizeStateId('..'), 'unknown');

    const convId = '22222222-2222-2222-2222-222222222222';
    const transcriptDir = join(dir, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(transcriptDir, { recursive: true });
    writeFileSync(join(transcriptDir, 'transcript_full.jsonl'), JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(Date.now() - 120_000).toISOString(),
      input_tokens: 5000,
      cache_read_tokens: 250000,
    }) + '\n');

    writeStatusFile(statusDir, {
      updatedAt: '2026-12-13T12:00:00.000Z',
      agent: '../outside',
      conversationId: convId,
      buzzEvent: { notify: true, threshold: 'threshold_250k', message: 'reached 250k' },
    });
    assert.equal(loadPreviousGaugeState(statusDir, '../outside').lastNotifiedThreshold, null);
    assert.equal(loadPreviousGaugeState(statusDir, '../outside').lastLoggedAlertThreshold, null);
    assert.equal(JSON.parse(readFileSync(escapedFile, 'utf-8')).lastNotifiedThreshold, 'should-not-read');

    // Configured non-empty queue holds BOTH banking and alerting (0 Buzz DMs, 0 alerts.jsonl)
    mode = 'occupied';
    const heldOccupied = await evaluateConversation({
      id: 'carbon',
      name: 'Carbon',
      conversationId: convId,
      bankedStatePath: bankPath,
      board: boardCfg,
    }, { antigravityRoot: dir, now: Date.now() });
    assert.equal(heldOccupied.boardQueue.buildQueueEmpty, false);
    assert.equal(heldOccupied.wakeSafety.boardBlocked, true);
    assert.equal(heldOccupied.wakeSafety.blockedReason, 'board_queue_not_empty');
    assert.equal(heldOccupied.decision.action, 'none');
    assert.equal(heldOccupied.decision.wouldAction, 'bank_and_alert');
    assert.equal(heldOccupied.decision.reason, 'board_queue_not_empty');
    assert.equal(heldOccupied.buzzEvent.notify, false);
    assert.equal(heldOccupied.alertJsonlEvent.log, false);

    // Configured unreachable/unknown queue fails closed and holds BOTH banking and alerting
    const heldUnknown = await evaluateConversation({
      id: 'carbon',
      name: 'Carbon',
      conversationId: convId,
      bankedStatePath: bankPath,
      board: { ...boardCfg, tokenFile: join(dir, 'missing-token.json') },
    }, { antigravityRoot: dir, now: Date.now() });
    assert.equal(heldUnknown.boardQueue.status, 'unknown');
    assert.equal(heldUnknown.wakeSafety.boardBlocked, true);
    assert.equal(heldUnknown.wakeSafety.blockedReason, 'board_queue_unknown');
    assert.equal(heldUnknown.decision.action, 'none');
    assert.equal(heldUnknown.decision.wouldAction, 'bank_and_alert');
    assert.equal(heldUnknown.buzzEvent.notify, false);
    assert.equal(heldUnknown.alertJsonlEvent.log, false);

    // Configured empty queue allows bank_and_alert + Buzz DM + alerts.jsonl
    mode = 'empty';
    const evaluated = await evaluateConversation({
      id: 'carbon',
      name: 'Carbon',
      conversationId: convId,
      bankedStatePath: bankPath,
      board: boardCfg,
    }, { antigravityRoot: dir, now: Date.now() });
    assert.equal(evaluated.boardQueue.buildQueueEmpty, true);
    assert.equal(evaluated.wakeSafety.boardBlocked, false);
    assert.equal(evaluated.bankReadBack.verified, true);
    assert.equal(evaluated.decision.action, 'bank_and_alert');
    assert.equal(evaluated.buzzEvent.notify, true);
    assert.equal(evaluated.alertJsonlEvent.log, true);

    // Verify CLI with configured occupied queue sends 0 DMs and writes 0 alerts.jsonl lines
    mode = 'occupied';
    const cfgOccupied = join(dir, 'cfg-occupied.json');
    const jsonlOccupied = join(dir, 'occupied-alerts.jsonl');
    writeFileSync(cfgOccupied, JSON.stringify({
      antigravityRoot: dir,
      conversations: [{
        id: 'carbon',
        name: 'Carbon',
        conversationId: convId,
        board: boardCfg,
        alert: { buzzDir: dir, identityFile: join(dir, 'id.txt'), recipientPubkey: PUBKEY_HEX, jsonlPath: jsonlOccupied },
      }],
    }));
    let occupiedDmCalls = 0;
    await runCli([
      '--config', cfgOccupied,
      '--status-dir', join(dir, 'occupied-status'),
      '--write-status',
      '--notify-buzz',
    ], { libLoader: async () => { occupiedDmCalls += 1; return {}; }, log: () => {} });
    assert.equal(occupiedDmCalls, 0);
    assert.equal(existsSync(jsonlOccupied), false);
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose));
    rmSync(dir, { recursive: true, force: true });
  }
});
