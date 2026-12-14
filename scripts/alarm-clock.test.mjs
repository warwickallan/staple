import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
import {
  DEFAULT_PAPERCLIP_URL,
  parseCardRef,
  parseNote,
  parseOptions,
  parsePaperclipUrl,
  parseServiceName,
  readKeyFile,
  resolveWakeAt,
  setAlarm,
} from './alarm-clock.mjs';
import { DEFAULTS as STALL_DEFAULTS, evaluate as evaluateStall } from './stall-watch.mjs';

const script = fileURLToPath(new URL('./alarm-clock.mjs', import.meta.url));
const NOW = new Date('2026-12-13T14:10:00.000Z');
const AGENT_ID = '11111111-1111-4111-8111-111111111111';
const ISSUE_ID = '22222222-2222-4222-8222-222222222222';
const COMPANY_ID = '33333333-3333-4333-8333-333333333333';
const RUN_ID = '44444444-4444-4444-8444-444444444444';

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'alarm-clock-'));
}

function okResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

test('resolveWakeAt handles relative durations, wall-clock HH:MM, and explicit ISO timestamps', () => {
  assert.equal(resolveWakeAt('10m', { now: NOW, timeZone: 'UTC' }).iso, '2026-12-13T14:20:00.000Z');
  assert.equal(resolveWakeAt('45s', { now: NOW, timeZone: 'UTC' }).iso, '2026-12-13T14:10:45.000Z');
  assert.equal(resolveWakeAt('1.5h', { now: NOW, timeZone: 'UTC' }).iso, '2026-12-13T15:40:00.000Z');
  assert.equal(resolveWakeAt('1h 30m 15s', { now: NOW, timeZone: 'UTC' }).iso, '2026-12-13T15:40:15.000Z');
  assert.equal(resolveWakeAt('2d', { now: NOW, timeZone: 'UTC' }).iso, '2026-12-15T14:10:00.000Z');

  // Same-day wall clock in UTC and offset timezone
  const sameDay = resolveWakeAt('14:20', { now: NOW, timeZone: 'Europe/London' });
  assert.equal(sameDay.iso, '2026-12-13T14:20:00.000Z');
  assert.equal(sameDay.rolledToNextDay, false);

  // Wall clock in non-UTC zone (America/New_York is UTC-5 in December)
  const ny = resolveWakeAt('9:30', { now: NOW, timeZone: 'America/New_York' });
  assert.equal(ny.iso, '2026-12-13T14:30:00.000Z');
  assert.equal(ny.rolledToNextDay, false);

  // Wall clock already passed today rolls cleanly to tomorrow in that timezone
  const nextDay = resolveWakeAt('14:10', { now: NOW, timeZone: 'Europe/London' });
  assert.equal(nextDay.iso, '2026-12-14T14:10:00.000Z');
  assert.equal(nextDay.rolledToNextDay, true);

  // Explicit ISO with Z or offset
  assert.equal(
    resolveWakeAt('2026-12-13T15:20:00+01:00', { now: NOW, timeZone: 'UTC' }).iso,
    '2026-12-13T14:20:00.000Z',
  );
  assert.equal(
    resolveWakeAt('2026-12-13T16:00:00Z', { now: NOW, timeZone: 'UTC' }).iso,
    '2026-12-13T16:00:00.000Z',
  );
});

test('resolveWakeAt handles DST transitions and fails closed on invalid or past times', () => {
  // Spring-forward gap in Europe/London on 2026-03-29 (01:00 -> 02:00)
  assert.throws(
    () => resolveWakeAt('01:30', { now: new Date('2026-03-29T00:30:00.000Z'), timeZone: 'Europe/London' }),
    /does not exist.*DST/,
  );
  // Once past 02:00 BST, 01:30 rolls cleanly to 2026-03-30 01:30 BST (00:30Z)
  const afterGap = resolveWakeAt('01:30', { now: new Date('2026-03-29T01:30:00.000Z'), timeZone: 'Europe/London' });
  assert.equal(afterGap.iso, '2026-03-30T00:30:00.000Z');
  assert.equal(afterGap.rolledToNextDay, true);

  // Fall-back overlap in Europe/London on 2026-10-25 (01:30 occurs at 00:30Z BST and 01:30Z GMT)
  const firstPass = resolveWakeAt('01:30', { now: new Date('2026-10-25T00:10:00.000Z'), timeZone: 'Europe/London' });
  assert.equal(firstPass.iso, '2026-10-25T00:30:00.000Z');
  const secondPass = resolveWakeAt('01:30', { now: new Date('2026-10-25T00:45:00.000Z'), timeZone: 'Europe/London' });
  assert.equal(secondPass.iso, '2026-10-25T01:30:00.000Z');
  const afterBoth = resolveWakeAt('01:30', { now: new Date('2026-10-25T01:40:00.000Z'), timeZone: 'Europe/London' });
  assert.equal(afterBoth.iso, '2026-10-26T01:30:00.000Z');
  assert.equal(afterBoth.rolledToNextDay, true);

  for (const bad of [
    '', '   ', '10', '0m', '-10m', '0.5s', '10ms', '24:00', '14:60', '2:20pm',
    '2026-12-13T14:20:00', // missing TZ
    '2026-12-13',          // date-only ambiguous
    '2026-02-30T10:00:00Z', // nonexistent calendar day
    '2026-12-13T14:10:00Z', // equal to now
    '2026-12-13T14:09:59Z', // in past
    '400d',
    '2028-12-13T14:20:00Z', // > 365 days
  ]) {
    assert.throws(() => resolveWakeAt(bad, { now: NOW, timeZone: 'UTC' }), Error, `Expected failure for "${bad}"`);
  }
  assert.throws(() => resolveWakeAt('14:20', { now: NOW, timeZone: 'Mars/Phobos' }), /Invalid --tz/);
});

test('input validators, URL defaults, and key file reader fail closed', () => {
  assert.equal(DEFAULT_PAPERCLIP_URL, 'http://127.0.0.1:3200');
  assert.equal(parseCardRef('sta-52'), 'STA-52');
  assert.equal(parseCardRef(ISSUE_ID.toUpperCase()), ISSUE_ID);
  assert.throws(() => parseCardRef('../users'), /Invalid card reference/);
  assert.throws(() => parseCardRef('STA-abc'), /Invalid card reference/);
  assert.throws(() => parseNote('  '), /cannot be empty/);
  assert.throws(() => parseNote('x'.repeat(501)), /at most 500/);
  assert.throws(() => parseNote('bad\x00note'), /control characters/);
  assert.throws(() => parseServiceName('AI provider quota'), /reserved/);
  assert.equal(parsePaperclipUrl('http://127.0.0.1:3200').origin, 'http://127.0.0.1:3200');
  assert.throws(() => parsePaperclipUrl('ftp://127.0.0.1:3200'), /HTTP\(S\)/);
  assert.throws(() => parsePaperclipUrl('http://user:pass@127.0.0.1:3200'), /credentials/);
  assert.throws(() => parsePaperclipUrl('http://127.0.0.1:3200?x=1'), /query parameters/);

  const parsed = parseOptions(['--card', 'sta-52', '--at', '10m', '--note', 'recheck', '--now', NOW.toISOString()], { env: {} });
  assert.equal(parsed.paperclip, 'http://127.0.0.1:3200');
  assert.equal(parsed.card, 'STA-52');
  assert.equal(parsed.via, 'monitor');
  assert.equal(parsed.runId, null);

  // Inherits PAPERCLIP_RUN_ID only when --key is omitted
  const withEnvRun = parseOptions(['--card', 'STA-52', '--at', '10m', '--note', 'recheck', '--now', NOW.toISOString()], {
    env: { PAPERCLIP_RUN_ID: RUN_ID },
  });
  assert.equal(withEnvRun.runId, RUN_ID);
  const withExplicitKey = parseOptions([
    '--card', 'STA-52', '--at', '10m', '--note', 'recheck', '--key', 'some.key', '--now', NOW.toISOString(),
  ], { env: { PAPERCLIP_RUN_ID: RUN_ID } });
  assert.equal(withExplicitKey.runId, null);

  const dir = tempDir();
  try {
    const plain = join(dir, 'agent.key');
    writeFileSync(plain, 'plain-secret-key\n');
    assert.equal(readKeyFile(plain), 'plain-secret-key');

    const jsonClaim = join(dir, 'claim-response.json');
    writeFileSync(jsonClaim, JSON.stringify({ agentId: AGENT_ID, token: 'json-secret-key' }));
    assert.equal(readKeyFile(jsonClaim), 'json-secret-key');

    const empty = join(dir, 'empty.key');
    writeFileSync(empty, '   \n');
    assert.throws(() => readKeyFile(empty), /empty/);

    const multi = join(dir, 'multi.key');
    writeFileSync(multi, 'line1\nline2\n');
    assert.throws(() => readKeyFile(multi), /single token/);

    const badJson = join(dir, 'bad.json');
    writeFileSync(badJson, '{not-json');
    assert.throws(() => readKeyFile(badJson), /Invalid JSON/);

    const missingToken = join(dir, 'no-token.json');
    writeFileSync(missingToken, JSON.stringify({ agentId: AGENT_ID }));
    assert.throws(() => readKeyFile(missingToken), /"token"/);

    assert.throws(() => readKeyFile(join(dir, 'missing.key')), /Cannot read the API key file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dry-run validates inputs and prints redacted preview with zero network calls', async () => {
  const dir = tempDir();
  const key = 'secret-dry-run-key';
  try {
    const keyFile = join(dir, 'agent.key');
    writeFileSync(keyFile, `${key}\n`);
    let called = false;
    const logs = [];
    const result = await setAlarm([
      '--card', 'STA-52',
      '--at', '10m',
      '--note', 'back in 10 minutes',
      '--key', keyFile,
      '--now', NOW.toISOString(),
      '--dry-run',
    ], {
      fetcher: async () => { called = true; throw new Error('network should not be called'); },
      env: { PAPERCLIP_API_KEY: 'should-not-use-env' },
      log: line => logs.push(line),
    });
    assert.equal(called, false);
    assert.equal(result.dryRun, true);
    assert.equal(result.wakeAt, '2026-12-13T14:20:00.000Z');
    assert.equal(result.plannedRequest.headers.Authorization, 'Bearer [REDACTED]');
    assert.match(logs[0], /^dry-run: STA-52 \(monitor\) -> 2026-12-13T14:20:00\.000Z — "back in 10 minutes" \(0 requests sent\)$/);
    assert.equal(JSON.stringify(result).includes(key), false);
    assert.equal(logs.join('\n').includes(key), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('monitor mode preserves existing executionPolicy, passes expectedExecutionPolicy, verifies response, and optionally comments', async () => {
  const dir = tempDir();
  const key = 'secret-monitor-key';
  try {
    const keyFile = join(dir, 'claim-response.json');
    writeFileSync(keyFile, JSON.stringify({ token: key }));
    const calls = [];
    const existingPolicy = {
      mode: 'normal',
      commentRequired: true,
      stages: [{ id: '55555555-5555-4555-8555-555555555555', type: 'review', approvalsNeeded: 1, participants: [] }],
      maxReviewRounds: 2,
    };
    const fetcher = async (url, init) => {
      const parsedUrl = new URL(url);
      const body = init.body ? JSON.parse(init.body) : null;
      calls.push({ method: init.method, path: parsedUrl.pathname, headers: init.headers, body });
      if (init.method === 'GET' && parsedUrl.pathname === '/api/issues/STA-52') {
        return okResponse(200, {
          id: ISSUE_ID,
          identifier: 'STA-52',
          companyId: COMPANY_ID,
          status: 'in_progress',
          assigneeAgentId: AGENT_ID,
          assigneeUserId: null,
          executionPolicy: existingPolicy,
          monitorNextCheckAt: null,
        });
      }
      if (init.method === 'PATCH' && parsedUrl.pathname === `/api/issues/${ISSUE_ID}`) {
        return okResponse(200, {
          id: ISSUE_ID,
          identifier: 'STA-52',
          companyId: COMPANY_ID,
          status: 'in_progress',
          assigneeAgentId: AGENT_ID,
          assigneeUserId: null,
          monitorNextCheckAt: body.executionPolicy.monitor.nextCheckAt,
          monitorNotes: body.executionPolicy.monitor.notes,
          monitorScheduledBy: 'assignee',
          executionPolicy: body.executionPolicy,
          updatedAt: NOW.toISOString(),
        });
      }
      if (init.method === 'POST' && parsedUrl.pathname === `/api/issues/${ISSUE_ID}/comments`) {
        return okResponse(201, { id: '66666666-6666-4666-8666-666666666666', body: body.body });
      }
      throw new Error(`Unexpected request: ${init.method} ${parsedUrl.pathname}`);
    };

    const logs = [];
    const result = await setAlarm([
      '--card', 'sta-52',
      '--at', '14:20',
      '--tz', 'Europe/London',
      '--now', NOW.toISOString(),
      '--note', 'back in 10 minutes',
      '--key', keyFile,
      '--run-id', RUN_ID,
      '--paperclip', 'http://127.0.0.1:9',
      '--comment',
    ], { fetcher, env: {}, log: line => logs.push(line) });

    assert.equal(calls.length, 3);
    assert.deepEqual(calls.map(c => c.method), ['GET', 'PATCH', 'POST']);
    assert.equal(calls[0].headers.Authorization, `Bearer ${key}`);
    assert.equal(calls[1].headers['X-Paperclip-Run-Id'], RUN_ID);
    assert.deepEqual(calls[1].body.expectedExecutionPolicy, existingPolicy);
    assert.deepEqual(calls[1].body.executionPolicy.stages, existingPolicy.stages);
    assert.equal(calls[1].body.executionPolicy.mode, 'normal');
    assert.equal(calls[1].body.executionPolicy.maxReviewRounds, 2);
    assert.deepEqual(calls[1].body.executionPolicy.monitor, {
      nextCheckAt: '2026-12-13T14:20:00.000Z',
      notes: 'back in 10 minutes',
      kind: 'external_service',
      serviceName: 'alarm-clock',
      externalRef: null,
      timeoutAt: null,
      maxAttempts: 1,
      recoveryPolicy: 'wake_owner',
    });
    assert.equal(result.ok, true);
    assert.equal(result.via, 'monitor');
    assert.equal(result.wakeAt, '2026-12-13T14:20:00.000Z');
    assert.equal(result.commentId, '66666666-6666-4666-8666-666666666666');
    assert.match(logs[0], /^alarm set: STA-52 \(monitor\) -> 2026-12-13T14:20:00\.000Z/);
    assert.equal(`${logs.join('\n')}${JSON.stringify(result)}`.includes(key), false);

    // Feed the updated card to stall-watch and verify it flags overdue monitor at 14:25 (due + 5m)
    const stallCard = {
      id: ISSUE_ID,
      identifier: 'STA-52',
      status: 'in_progress',
      assigneeAgentId: AGENT_ID,
      monitorNextCheckAt: result.wakeAt,
      monitorNotes: result.note,
      updatedAt: NOW.toISOString(),
    };
    assert.deepEqual(
      evaluateStall({ cards: [stallCard], promises: [], now: new Date('2026-12-13T14:24:59.000Z'), config: STALL_DEFAULTS }),
      [],
    );
    const alerts = evaluateStall({ cards: [stallCard], promises: [], now: new Date('2026-12-13T14:25:00.000Z'), config: STALL_DEFAULTS });
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].wouldWake, AGENT_ID);
    assert.equal(alerts[0].action, 'back in 10 minutes');
    assert.equal(alerts[0].dueAt, '2026-12-13T14:20:00.000Z');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('schedule mode posts to /api/companies/:id/schedules on todo/blocked cards and verifies response', async () => {
  const calls = [];
  const fetcher = async (url, init) => {
    const path = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method: init.method, path, body });
    if (init.method === 'GET') {
      return okResponse(200, {
        id: ISSUE_ID,
        identifier: 'STA-52',
        companyId: COMPANY_ID,
        status: 'todo',
        assigneeAgentId: AGENT_ID,
        assigneeUserId: null,
        executionPolicy: null,
      });
    }
    if (init.method === 'POST' && path === `/api/companies/${COMPANY_ID}/schedules`) {
      return okResponse(201, {
        id: '77777777-7777-4777-8777-777777777777',
        companyId: COMPANY_ID,
        target: body.target,
        message: body.message,
        nextRunAt: body.at,
        status: 'scheduled',
      });
    }
    throw new Error(`Unexpected call: ${init.method} ${path}`);
  };
  const result = await setAlarm([
    '--card', 'STA-52', '--at', '10m', '--note', 'check status', '--via', 'schedule',
    '--paperclip', 'http://127.0.0.1:9', '--now', NOW.toISOString(),
  ], { fetcher, env: { PAPERCLIP_API_KEY: 'env-secret' }, log() {} });

  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].body, {
    target: 'STA-52',
    message: 'check status',
    at: '2026-12-13T14:20:00.000Z',
  });
  assert.equal(result.via, 'schedule');
  assert.equal(result.scheduleId, '77777777-7777-4777-8777-777777777777');
});

test('pre-flight eligibility, silent no-op protection, and secret redaction fail closed', async () => {
  const key = 'ultra-secret-token';
  const baseIssue = {
    id: ISSUE_ID,
    identifier: 'STA-52',
    companyId: COMPANY_ID,
    status: 'in_progress',
    assigneeAgentId: AGENT_ID,
    assigneeUserId: null,
    executionPolicy: null,
  };

  for (const [label, override, expectedPattern] of [
    ['done card', { status: 'done' }, /card status is 'done'/],
    ['cancelled card', { status: 'cancelled' }, /card status is 'cancelled'/],
    ['backlog card', { status: 'backlog' }, /card status is 'backlog'/],
    ['unassigned card', { assigneeAgentId: null }, /no assigned agent/],
    ['user-assigned card', { assigneeUserId: 'user-1' }, /assigned to a user/],
    ['todo card in monitor mode', { status: 'todo' }, /requires status 'in_progress' or 'in_review'/],
  ]) {
    let writeCalls = 0;
    const fetcher = async (_url, init) => {
      if (init.method !== 'GET') {
        writeCalls += 1;
        throw new Error('should not write');
      }
      return okResponse(200, { ...baseIssue, ...override });
    };
    await assert.rejects(
      setAlarm([
        '--card', 'STA-52', '--at', '10m', '--note', 'check', '--paperclip', 'http://127.0.0.1:9', '--now', NOW.toISOString(),
      ], { fetcher, env: { PAPERCLIP_API_KEY: key }, log() {} }),
      expectedPattern,
      label,
    );
    assert.equal(writeCalls, 0, `${label} must not attempt writes`);
  }

  // Server accepts PATCH but clears/omits monitorNextCheckAt -> must fail closed, never report ok
  await assert.rejects(
    setAlarm([
      '--card', 'STA-52', '--at', '10m', '--note', 'check', '--paperclip', 'http://127.0.0.1:9', '--now', NOW.toISOString(),
    ], {
      fetcher: async (_url, init) => (init.method === 'GET'
        ? okResponse(200, baseIssue)
        : okResponse(200, { ...baseIssue, monitorNextCheckAt: null })),
      env: { PAPERCLIP_API_KEY: key },
      log() {},
    }),
    /did not persist cleanly/,
  );

  // Schedule mode fails closed if server does not return status 'scheduled' and matching nextRunAt
  await assert.rejects(
    setAlarm([
      '--card', 'STA-52', '--at', '10m', '--note', 'check', '--via', 'schedule',
      '--paperclip', 'http://127.0.0.1:9', '--now', NOW.toISOString(),
    ], {
      fetcher: async (_url, init) => (init.method === 'GET'
        ? okResponse(200, { ...baseIssue, status: 'todo' })
        : okResponse(201, { id: 'sched-1', status: 'completed', nextRunAt: '2026-12-13T14:20:00.000Z' })),
      env: { PAPERCLIP_API_KEY: key },
      log() {},
    }),
    /did not persist cleanly/,
  );

  // --help prints usage without requiring card/key or touching network
  const helpLogs = [];
  const helpRes = await setAlarm(['--help'], {
    fetcher: async () => { throw new Error('network should not be called'); },
    env: {},
    log: line => helpLogs.push(line),
  });
  assert.deepEqual(helpRes, { help: true });
  assert.match(helpLogs[0], /Usage: node scripts\/alarm-clock\.mjs/);

  // Even if server reflects key in error JSON, thrown error redacts it
  await assert.rejects(
    setAlarm([
      '--card', 'STA-52', '--at', '10m', '--note', 'check', '--paperclip', 'http://127.0.0.1:9', '--now', NOW.toISOString(),
    ], {
      fetcher: async () => okResponse(401, { error: `Bad bearer ${key}` }),
      env: { PAPERCLIP_API_KEY: key },
      log() {},
    }),
    err => {
      assert.match(err.message, /HTTP 401/);
      assert.equal(err.message.includes(key), false);
      assert.match(err.message, /\[REDACTED\]/);
      return true;
    },
  );
});

test('CLI subprocess runs --dry-run and real local HTTP round-trip cleanly', async () => {
  const dir = tempDir();
  const key = 'cli-subprocess-secret';
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const body = rawBody ? JSON.parse(rawBody) : null;
      requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'GET' && req.url === '/api/issues/STA-52') {
        res.end(JSON.stringify({
          id: ISSUE_ID,
          identifier: 'STA-52',
          companyId: COMPANY_ID,
          status: 'in_review',
          assigneeAgentId: AGENT_ID,
          assigneeUserId: null,
          executionPolicy: null,
        }));
        return;
      }
      if (req.method === 'PATCH' && req.url === `/api/issues/${ISSUE_ID}`) {
        res.end(JSON.stringify({
          id: ISSUE_ID,
          identifier: 'STA-52',
          companyId: COMPANY_ID,
          status: 'in_review',
          assigneeAgentId: AGENT_ID,
          assigneeUserId: null,
          monitorNextCheckAt: body.executionPolicy.monitor.nextCheckAt,
          monitorNotes: body.executionPolicy.monitor.notes,
          monitorScheduledBy: 'assignee',
        }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not found' }));
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    const keyFile = join(dir, 'paperclip.key');
    writeFileSync(keyFile, `${key}\n`);

    const dry = await execFileAsync(process.execPath, [
      script, '--card', 'STA-52', '--at', '10m', '--note', 'check CI',
      '--key', keyFile, '--paperclip', baseUrl, '--now', NOW.toISOString(), '--dry-run', '--json',
    ], { encoding: 'utf8' });
    assert.equal(requests.length, 0);
    const dryOut = JSON.parse(dry.stdout);
    assert.equal(dryOut.dryRun, true);
    assert.equal(dryOut.wakeAt, '2026-12-13T14:20:00.000Z');
    assert.equal(dry.stdout.includes(key), false);

    const live = await execFileAsync(process.execPath, [
      script, '--card', 'STA-52', '--at', '10m', '--note', 'check CI',
      '--key', keyFile, '--paperclip', baseUrl, '--now', NOW.toISOString(), '--json',
    ], { encoding: 'utf8' });
    assert.equal(requests.length, 2);
    assert.equal(requests[0].auth, `Bearer ${key}`);
    assert.equal(requests[1].body.expectedExecutionPolicy, null);
    assert.equal(requests[1].body.executionPolicy.monitor.nextCheckAt, '2026-12-13T14:20:00.000Z');
    const liveOut = JSON.parse(live.stdout);
    assert.equal(liveOut.ok, true);
    assert.equal(liveOut.wakeAt, '2026-12-13T14:20:00.000Z');
    assert.equal(live.stdout.includes(key), false);

    // Invalid time exits non-zero and prints no secret
    await assert.rejects(
      execFileAsync(process.execPath, [
        script, '--card', 'STA-52', '--at', '10', '--note', 'bad unit',
        '--key', keyFile, '--paperclip', baseUrl, '--now', NOW.toISOString(), '--dry-run',
      ], { encoding: 'utf8' }),
      err => {
        assert.equal(err.code, 1);
        assert.match(err.stderr, /Cannot resolve --at "10"/);
        assert.equal(err.stderr.includes(key), false);
        return true;
      },
    );
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});
