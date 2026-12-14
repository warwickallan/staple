import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULTS, collectDelivery, evaluate, isLivenessKind, isProgressEvent, readKey, run, summarise, summariseDelivery,
} from './stall-watch.mjs';

const script = fileURLToPath(new URL('./stall-watch.mjs', import.meta.url));
// 12 Dec 2026 is GMT in Europe/London, so these instants are the local times.
const DUE = '2026-12-12T06:00:00.000Z';
const PROMISE_AT = '2026-12-12T05:50:00.000Z';
const FLAG_AT = '2026-12-12T06:05:00.000Z';
const DEPUTY_AT = '2026-12-12T06:35:00.000Z';
const WARWICK_AT = '2026-12-12T07:05:00.000Z';
const PROGRESS_AT = '2026-12-12T13:19:00.000Z';

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'stall-watch-'));
}

function writeJson(dir, name, value) {
  const file = join(dir, name);
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  return file;
}

function at(iso) {
  return new Date(iso);
}

function promise(extra = {}) {
  return { owner: 'marley', action: 'back in 10 minutes', dueAt: DUE, workRef: 'mack-verdict', ...extra };
}

function liveness(iso, kind) {
  return { at: iso, kind };
}

function morningEvents() {
  const events = [{ at: PROMISE_AT, kind: 'progress' }];
  events.push(liveness('2026-12-12T06:04:00.000Z', 'heartbeat'));
  events.push(liveness('2026-12-12T06:10:00.000Z', 'ping'));
  events.push(liveness('2026-12-12T06:20:00.000Z', 'listener'));
  events.push(liveness('2026-12-12T06:34:00.000Z', 'heartbeat.run.progress'));
  events.push(liveness('2026-12-12T07:04:00.000Z', 'cache-ping'));
  for (let t = Date.parse('2026-12-12T07:30:00.000Z'); t <= Date.parse('2026-12-12T13:00:00.000Z'); t += 30 * 60_000) {
    events.push(liveness(new Date(t).toISOString(), t % (60 * 60_000) === 0 ? 'doorbell' : 'heartbeat'));
  }
  events.push({ at: PROGRESS_AT, kind: 'progress' });
  return events;
}

function verdictCard(nowMs, events = morningEvents()) {
  const visible = events.filter(event => Date.parse(event.at) <= nowMs);
  return {
    id: 'mack-verdict',
    identifier: 'STA-VERDICT',
    title: 'Mack verdict',
    status: 'in_progress',
    assignee: 'marley',
    assigneeAgentId: '11111111-1111-4111-8111-111111111111',
    deputy: 'rook',
    createdAt: '2026-12-12T05:43:00.000Z',
    assignedAt: '2026-12-12T05:44:00.000Z',
    startedAt: PROMISE_AT,
    updatedAt: visible.at(-1)?.at ?? PROMISE_AT,
    events,
  };
}

function step(fromIso, toIso, cardsFor, promises, config = DEFAULTS) {
  const prior = [];
  const start = Date.parse(fromIso);
  const end = Date.parse(toIso);
  for (let t = start; t <= end; t += 60_000) {
    const alerts = evaluate({
      cards: cardsFor(t), promises, now: new Date(t), config, prior: [...prior],
    });
    prior.push(...alerts);
  }
  return prior;
}

test('liveness names are not progress, including heartbeat.run.progress', () => {
  for (const kind of ['ping', 'cache-ping', 'cache_ping', 'heartbeat', 'heartbeat.run.progress', 'listener', 'listener-alive', 'doorbell', 'liveness', 'process']) {
    assert.equal(isLivenessKind(kind), true, kind);
    assert.equal(isProgressEvent({ at: FLAG_AT, kind, progress: true }), false, kind);
  }
  assert.equal(isProgressEvent({ at: PROMISE_AT, kind: 'progress' }), true);
  assert.equal(isProgressEvent({ at: FLAG_AT, kind: 'comment', text: 'work is ongoing' }), false);
  assert.equal(isProgressEvent({ at: FLAG_AT, kind: 'comment', evidence: 'commit abc' }), true);
  assert.equal(isProgressEvent({ at: FLAG_AT, kind: 'ack' }), false);
  assert.equal(isProgressEvent({ at: FLAG_AT, kind: 'ack', nextAction: 'post the verdict', dueAt: DUE }), true);
});

test('12 Dec replay flags the ten-minute promise at 06:05, then escalates, not six hours later', () => {
  const events = morningEvents();
  const log = step(PROMISE_AT, '2026-12-12T13:20:00.000Z', now => [verdictCard(now, events), {
    id: 'done-card', status: 'done', assignee: 'marley', updatedAt: '2026-12-12T05:00:00.000Z',
  }], [promise()]);

  assert.equal(log[0].at, FLAG_AT);
  assert.equal(log[0].wouldWake, 'marley');
  assert.equal(log[0].sent, false);
  assert.match(log[0].why, /back in 10 minutes/);
  assert.match(log[0].why, /overdue/);
  assert.equal(log[0].dueAt, DUE);
  assert.equal(log[0].lastProgressAt, PROMISE_AT);
  assert.equal(log.find(entry => entry.wouldWake === 'rook').at, DEPUTY_AT);
  assert.match(log.find(entry => entry.wouldWake === 'rook').why, /deputy rook/);
  assert.equal(log.find(entry => entry.wouldWake === 'Warwick').at, WARWICK_AT);
  assert.equal(log.filter(entry => entry.wouldWake === 'marley').length, 1);
  assert.equal(log.length, 3);
  assert.ok(log.every(entry => entry.at < PROGRESS_AT));
  assert.ok(log.every(entry => entry.workRef === 'mack-verdict' && entry.sent === false));
  const first = Date.parse(log[0].at);
  const discovered = Date.parse(PROGRESS_AT);
  assert.ok(discovered - first > 6 * 60 * 60_000);
});

test('a check at 12:00 still flags when updatedAt only moved because of a heartbeat', () => {
  const now = at('2026-12-12T12:00:00.000Z');
  const card = verdictCard(now.getTime());
  assert.equal(card.updatedAt > FLAG_AT, true);
  const alerts = evaluate({ cards: [card], promises: [promise()], now, config: DEFAULTS, prior: [] });
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].wouldWake, 'Warwick');
  assert.equal(alerts[0].at, '2026-12-12T12:00:00.000Z');
  assert.equal(alerts[0].lastProgressAt, PROMISE_AT);
  assert.ok(alerts[0].at < PROGRESS_AT);
});

test('the minute before 06:05 is quiet, and a second check inside the cooldown adds nothing', () => {
  const events = morningEvents();
  const justBefore = evaluate({
    cards: [verdictCard(Date.parse('2026-12-12T06:04:59.000Z'), events)],
    promises: [promise()],
    now: at('2026-12-12T06:04:59.000Z'),
    config: DEFAULTS,
    prior: [],
  });
  assert.deepEqual(justBefore, []);
  const first = evaluate({
    cards: [verdictCard(Date.parse(FLAG_AT), events)],
    promises: [promise()],
    now: at(FLAG_AT),
    config: DEFAULTS,
    prior: [],
  });
  assert.equal(first.length, 1);
  const again = evaluate({
    cards: [verdictCard(Date.parse('2026-12-12T06:06:00.000Z'), events)],
    promises: [promise()],
    now: at('2026-12-12T06:06:00.000Z'),
    config: DEFAULTS,
    prior: first,
  });
  assert.deepEqual(again, []);
});

test('real progress after the due time stops escalation; a heartbeat or an ongoing comment does not', () => {
  const base = { id: 'mack-verdict', status: 'in_progress', assignee: 'marley', deputy: 'rook', updatedAt: '2026-12-12T06:20:00.000Z' };
  const kept = evaluate({
    cards: [{
      ...base,
      events: [
        { at: PROMISE_AT, kind: 'progress' },
        { at: '2026-12-12T06:20:00.000Z', kind: 'comment', text: 'work is ongoing' },
        { at: '2026-12-12T06:30:00.000Z', kind: 'heartbeat' },
      ],
    }],
    promises: [promise()],
    now: at(DEPUTY_AT),
    config: DEFAULTS,
    prior: [],
  });
  assert.equal(kept.some(entry => entry.wouldWake === 'rook'), true);

  const returned = evaluate({
    cards: [{
      ...base,
      events: [
        { at: PROMISE_AT, kind: 'progress' },
        { at: '2026-12-12T06:20:00.000Z', kind: 'progress' },
      ],
    }],
    promises: [promise()],
    now: at(DEPUTY_AT),
    config: DEFAULTS,
    prior: [],
  });
  assert.deepEqual(returned, []);

  const acked = evaluate({
    cards: [{
      ...base,
      events: [
        { at: PROMISE_AT, kind: 'progress' },
        { at: '2026-12-12T06:10:00.000Z', kind: 'ack' },
      ],
    }],
    promises: [promise()],
    now: at(DEPUTY_AT),
    config: DEFAULTS,
    prior: [],
  });
  assert.deepEqual(acked, []);
});

test('assigned work with no progress flags at 15 minutes, and a heartbeat does not reset the clock', () => {
  const card = {
    id: 'STA-43',
    status: 'todo',
    assignee: 'marley',
    deputy: 'rook',
    assignedAt: '2026-12-12T05:00:00.000Z',
    updatedAt: '2026-12-12T05:20:00.000Z',
    events: [
      liveness('2026-12-12T05:10:00.000Z', 'heartbeat'),
      liveness('2026-12-12T05:14:00.000Z', 'listener'),
      liveness('2026-12-12T05:20:00.000Z', 'ping'),
    ],
  };
  assert.equal(evaluate({ cards: [card], promises: [], now: at('2026-12-12T05:14:59.000Z'), config: DEFAULTS, prior: [] }).length, 0);
  const flagged = evaluate({ cards: [card], promises: [], now: at('2026-12-12T05:15:00.000Z'), config: DEFAULTS, prior: [] });
  assert.equal(flagged.length, 1);
  assert.equal(flagged[0].wouldWake, 'marley');
  assert.match(flagged[0].why, /assigned with no progress for 15 min/);
  assert.equal(flagged[0].lastProgressAt, '2026-12-12T05:00:00.000Z');
  const escalated = evaluate({ cards: [card], promises: [], now: at('2026-12-12T05:45:00.000Z'), config: DEFAULTS, prior: flagged });
  assert.equal(escalated.length, 1);
  assert.equal(escalated[0].wouldWake, 'rook');

  const acknowledged = {
    ...card,
    events: [...card.events, { at: '2026-12-12T05:10:00.000Z', kind: 'ack' }],
  };
  assert.deepEqual(evaluate({
    cards: [acknowledged], promises: [], now: at('2026-12-12T05:15:00.000Z'), config: DEFAULTS, prior: [],
  }), []);
});

test('in-progress work flags at 2 hours, sooner when its own due time is sooner, and a bare ack does not reset the 2 hour clock', () => {
  const card = {
    id: 'STA-7',
    status: 'in_progress',
    assignee: 'marley',
    deputy: 'rook',
    updatedAt: '2026-12-12T06:59:00.000Z',
    events: [
      { at: '2026-12-12T05:00:00.000Z', kind: 'progress' },
      { at: '2026-12-12T06:30:00.000Z', kind: 'ack' },
      liveness('2026-12-12T06:59:00.000Z', 'heartbeat.run.progress'),
    ],
  };
  assert.equal(evaluate({ cards: [card], promises: [], now: at('2026-12-12T06:59:59.000Z'), config: DEFAULTS, prior: [] }).length, 0);
  const flagged = evaluate({ cards: [card], promises: [], now: at('2026-12-12T07:00:00.000Z'), config: DEFAULTS, prior: [] });
  assert.equal(flagged[0].wouldWake, 'marley');
  assert.match(flagged[0].why, /no change for 2 h/);
  assert.equal(flagged[0].lastProgressAt, '2026-12-12T05:00:00.000Z');

  const dueSooner = {
    id: 'STA-8',
    status: 'in_progress',
    assignee: 'marley',
    deputy: 'rook',
    nextActionDueAt: DUE,
    updatedAt: '2026-12-12T12:00:00.000Z',
    events: [
      { at: PROMISE_AT, kind: 'progress' },
      liveness('2026-12-12T12:00:00.000Z', 'listener'),
    ],
  };
  const early = evaluate({ cards: [dueSooner], promises: [], now: at(FLAG_AT), config: DEFAULTS, prior: [] });
  assert.equal(early.length, 1);
  assert.match(early[0].why, /due sooner/);
  assert.equal(evaluate({ cards: [dueSooner], promises: [], now: at('2026-12-12T06:04:59.000Z'), config: DEFAULTS, prior: [] }).length, 0);
});

test('grace, cooldown, and the Warwick name are configurable', () => {
  const config = { ...DEFAULTS, promiseGraceMinutes: 1, escalateMinutes: 10, cooldownMinutes: 10, warwick: 'W' };
  const events = [{ at: PROMISE_AT, kind: 'progress' }];
  const card = () => verdictCard(Date.parse('2026-12-12T06:01:00.000Z'), events);
  const flagged = evaluate({ cards: [card()], promises: [promise()], now: at('2026-12-12T06:01:00.000Z'), config, prior: [] });
  assert.equal(flagged[0].wouldWake, 'marley');
  const quiet = evaluate({ cards: [card()], promises: [promise()], now: at('2026-12-12T06:00:59.000Z'), config, prior: [] });
  assert.deepEqual(quiet, []);
  const escalated = evaluate({
    cards: [verdictCard(Date.parse('2026-12-12T06:21:00.000Z'), events)],
    promises: [promise()],
    now: at('2026-12-12T06:21:00.000Z'),
    config,
    prior: flagged,
  });
  assert.equal(escalated.at(-1).wouldWake, 'W');
});

test('summary is one line and says nothing was sent', () => {
  const summary = summarise([{ wouldWake: 'marley', why: 'promise more than 5 min overdue: "back in 10 minutes" due ' + DUE }]);
  assert.equal(summary.includes('\n'), false);
  assert.match(summary, /^shadow: 1 would-wake, 0 sent — marley: /);
  assert.equal(summarise([]), 'shadow: 0 would-wake, 0 sent');
});

test('the command reads a saved card file and does not call the API', async () => {
  const dir = tempDir();
  try {
    const events = morningEvents();
    const cards = writeJson(dir, 'cards.json', [verdictCard(Date.parse(FLAG_AT), events)]);
    const promises = writeJson(dir, 'promises.json', promise());
    const out = join(dir, 'shadow-log.jsonl');
    let called = false;
    const fetcher = async () => { called = true; throw new Error('live API called'); };
    const first = await run([
      '--cards', cards, '--promises', promises, '--now', FLAG_AT, '--out', out, '--key', join(dir, 'unused.key'),
    ], { fetcher, cwd: dir, log() {} });
    assert.equal(called, false);
    assert.equal(first.alerts.length, 1);
    assert.equal(first.alerts[0].wouldWake, 'marley');
    assert.match(first.summary, /0 sent/);
    const lines = readFileSync(out, 'utf8').trim().split(/\r?\n/);
    assert.equal(lines.length, 1);
    const second = await run(['--cards', cards, '--promises', promises, '--now', '2026-12-12T06:06:00.000Z', '--out', out], { fetcher, cwd: dir, log() {} });
    assert.equal(second.alerts.length, 0);
    assert.equal(readFileSync(out, 'utf8').trim().split(/\r?\n/).length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('API mode sends only GET with the key from the file, and the key stays out of the output', async () => {
  const dir = tempDir();
  const key = 'super-secret-stall-key';
  try {
    const keyFile = writeJson(dir, 'paperclip.key', key);
    writeFileSync(keyFile, `${key}\n`);
    const calls = [];
    const page = (items, more) => ({
      ok: true,
      status: 200,
      headers: { get: name => (name === 'X-Paperclip-Has-More' ? more : null) },
      json: async () => items,
    });
    const fetcher = async (url, init) => {
      calls.push({ href: String(url), method: init?.method ?? 'GET', authorization: init?.headers?.Authorization, body: init?.body ?? null });
      if (calls.length === 1) return page(Array.from({ length: 100 }, (_, index) => ({
        id: `card-${index}`, status: 'backlog', updatedAt: PROMISE_AT,
      })), 'true');
      return page([{
        id: 'STA-1', status: 'todo', assigneeAgentId: 'marley', assignedAt: '2026-12-12T05:00:00.000Z', updatedAt: '2026-12-12T05:00:00.000Z',
      }], 'false');
    };
    const logs = [];
    const result = await run([
      '--company', 'company/1', '--key', keyFile, '--paperclip', 'http://127.0.0.1:9',
      '--now', '2026-12-12T05:15:00.000Z', '--out', join(dir, 'shadow-log.jsonl'),
    ], { fetcher, cwd: dir, log: line => logs.push(line) });
    assert.equal(calls.length, 2);
    assert.deepEqual(calls.map(call => call.method), ['GET', 'GET']);
    assert.ok(calls.every(call => call.body == null));
    assert.ok(calls.every(call => call.authorization === `Bearer ${key}`));
    assert.equal(new URL(calls[0].href).pathname, '/api/companies/company%2F1/issues');
    assert.equal(result.alerts.length, 1);
    assert.equal(result.alerts[0].wouldWake, 'marley');
    const shown = `${logs.join('\n')}\n${JSON.stringify(result.alerts)}`;
    assert.equal(shown.includes(key), false);

    const refused = async () => ({ ok: false, status: 401, headers: { get: () => null }, json: async () => ({ token: key }) });
    await assert.rejects(
      run(['--company', 'company', '--key', keyFile, '--paperclip', 'http://127.0.0.1:9', '--out', join(dir, 'other.jsonl')], { fetcher: refused, cwd: dir, log() {} }),
      error => {
        assert.match(error.message, /HTTP 401/);
        assert.equal(error.message.includes(key), false);
        return true;
      },
    );
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a missing key file fails without pretending the key was read', () => {
  const dir = tempDir();
  try {
    assert.throws(() => readKey(join(dir, 'missing.key')), /Cannot read the API key file/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the command writes the 06:05 line and a one-line summary', () => {
  const dir = tempDir();
  try {
    const events = morningEvents();
    writeJson(dir, 'cards.json', [verdictCard(Date.parse(FLAG_AT), events)]);
    writeJson(dir, 'promises.json', promise());
    const out = join(dir, 'shadow-log.jsonl');
    const first = spawnSync(process.execPath, [
      script, '--cards', 'cards.json', '--promises', 'promises.json', '--now', FLAG_AT, '--out', out,
    ], { cwd: dir, encoding: 'utf8' });
    assert.equal(first.status, 0, first.stderr);
    assert.equal(first.stdout.trim().includes('\n'), false);
    assert.match(first.stdout, /^shadow: 1 would-wake, 0 sent — marley: promise more than 5 min overdue: "back in 10 minutes"/);
    const logged = JSON.parse(readFileSync(out, 'utf8'));
    assert.equal(logged.at, FLAG_AT);
    assert.equal(logged.wouldWake, 'marley');
    assert.equal(logged.sent, false);
    const second = spawnSync(process.execPath, [
      script, '--cards', 'cards.json', '--promises', 'promises.json', '--now', '2026-12-12T06:10:00.000Z', '--out', out,
    ], { cwd: dir, encoding: 'utf8' });
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /^shadow: 0 would-wake, 0 sent\r?\n$/);
    assert.equal(readFileSync(out, 'utf8').trim().split(/\r?\n/).length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Paperclip monitorNextCheckAt + monitorNotes trigger sooner on in_progress and overdue on in_review, staying quiet without a due time', () => {
  const inProgressMonitored = {
    id: 'STA-52',
    status: 'in_progress',
    assigneeAgentId: 'marley',
    deputy: 'rook',
    monitorNextCheckAt: DUE,
    monitorNotes: 'back in 10 minutes',
    updatedAt: PROMISE_AT,
  };
  assert.deepEqual(
    evaluate({ cards: [inProgressMonitored], promises: [], now: at('2026-12-12T06:04:59.000Z'), config: DEFAULTS, prior: [] }),
    [],
  );
  const flaggedInProgress = evaluate({
    cards: [inProgressMonitored], promises: [], now: at(FLAG_AT), config: DEFAULTS, prior: [],
  });
  assert.equal(flaggedInProgress.length, 1);
  assert.equal(flaggedInProgress[0].wouldWake, 'marley');
  assert.equal(flaggedInProgress[0].action, 'back in 10 minutes');
  assert.equal(flaggedInProgress[0].dueAt, DUE);
  assert.match(flaggedInProgress[0].why, /due sooner.*"back in 10 minutes"/);

  const inReviewQuiet = {
    id: 'STA-53',
    status: 'in_review',
    assigneeAgentId: 'marley',
    monitorNextCheckAt: null,
    updatedAt: '2026-12-12T01:00:00.000Z',
  };
  assert.deepEqual(
    evaluate({ cards: [inReviewQuiet], promises: [], now: at('2026-12-12T12:00:00.000Z'), config: DEFAULTS, prior: [] }),
    [],
  );

  const inReviewMonitored = {
    id: 'STA-54',
    status: 'in_review',
    assigneeAgentId: 'marley',
    deputy: 'rook',
    monitorNextCheckAt: DUE,
    monitorNotes: 'check PR CI',
    updatedAt: PROMISE_AT,
  };
  assert.deepEqual(
    evaluate({ cards: [inReviewMonitored], promises: [], now: at('2026-12-12T06:04:59.000Z'), config: DEFAULTS, prior: [] }),
    [],
  );
  const flaggedInReview = evaluate({
    cards: [inReviewMonitored], promises: [], now: at(FLAG_AT), config: DEFAULTS, prior: [],
  });
  assert.equal(flaggedInReview.length, 1);
  assert.equal(flaggedInReview[0].condition, 'monitor-overdue');
  assert.equal(flaggedInReview[0].wouldWake, 'marley');
  assert.equal(flaggedInReview[0].action, 'check PR CI');
  assert.equal(flaggedInReview[0].dueAt, DUE);
  assert.match(flaggedInReview[0].why, /check PR CI/);

  const escalatedInReview = evaluate({
    cards: [inReviewMonitored], promises: [], now: at(DEPUTY_AT), config: DEFAULTS, prior: flaggedInReview,
  });
  assert.equal(escalatedInReview.length, 1);
  assert.equal(escalatedInReview[0].wouldWake, 'rook');

  const progressedAfterDue = {
    ...inReviewMonitored,
    events: [{ at: '2026-12-12T06:02:00.000Z', kind: 'progress' }],
  };
  assert.deepEqual(
    evaluate({ cards: [progressedAfterDue], promises: [], now: at(FLAG_AT), config: DEFAULTS, prior: [] }),
    [],
  );
});

function jsonl(events) {
  return `${events.map((event) => JSON.stringify(event)).join('\n')}\n`;
}

test('delivery signals: UNANSWERED from the bridge log, NOT-TAKEN from the gateway log and delivery-status.json', () => {
  const bridgeLog = jsonl([
    { at: '2026-12-13T12:00:00.000Z', ev: 'woke', id: 'w1' },
    { at: '2026-12-13T12:10:00.000Z', ev: 'UNANSWERED', id: 'w1', minutes: 10 },
    { at: '2026-12-13T12:11:00.000Z', ev: 'UNANSWERED', id: 'w-late', minutes: 10 },
    { at: '2026-12-13T12:12:00.000Z', ev: 'posted', id: 'p-late', replyTo: 'w-late' },
    { at: '2026-12-13T12:00:00.000Z', ev: 'woke', id: 'w2' },
    { at: '2026-12-13T12:01:00.000Z', ev: 'posted', id: 'p2', replyTo: 'w2' },
  ]);
  const gatewayLog = [
    '2026-12-13T16:42:00.000Z NOT-TAKEN id=q1 agent=rook',
    '2026-12-13T16:50:00.000Z TAKEN id=q1 agent=rook',
    '{"at":"2026-12-13T17:00:00.000Z","ev":"NOT-TAKEN","id":"q2","agent":"rook"}',
    'heartbeat ok',
    'NOT-TAKENNESS is not a signal',
  ].join('\n');
  const deliveryStatus = {
    items: [
      { id: 'q2', status: 'NOT-TAKEN', agent: 'rook', at: '2026-12-13T17:00:00.000Z' },
      { id: 'q3', status: 'NOT-TAKEN', agent: 'elon', at: '2026-12-13T18:00:00.000Z' },
      { id: 'q4', status: 'TAKEN', agent: 'obi', at: '2026-12-13T18:05:00.000Z' },
      { id: 'q1', status: 'TAKEN', agent: 'rook' },
    ],
  };
  const report = collectDelivery({ bridgeLog, gatewayLog, deliveryStatus });
  assert.equal(report.sent, false);
  assert.equal(report.wakes, 0);
  assert.deepEqual(report.unanswered, [
    { source: 'bridge-log', id: 'w1', at: '2026-12-13T12:10:00.000Z', minutes: 10 },
  ]);
  assert.deepEqual(report.notTaken, [
    { source: 'gateway-log+delivery-status', id: 'q2', at: '2026-12-13T17:00:00.000Z', agent: 'rook' },
    { source: 'delivery-status', id: 'q3', at: '2026-12-13T18:00:00.000Z', agent: 'elon' },
  ]);
  assert.equal(summariseDelivery(report), 'delivery: 1 UNANSWERED, 2 NOT-TAKEN, 0 wakes');
});

test('a later TAKEN in delivery-status clears a gateway NOT-TAKEN, and a bare array is accepted', () => {
  const report = collectDelivery({
    gatewayLog: 'NOT-TAKEN id=q9 agent=gravity\n',
    deliveryStatus: [{ id: 'q9', state: 'TAKEN', agent: 'gravity' }, { id: 'q8', ev: 'NOT-TAKEN', agent: 'obi', at: '2026-12-13T19:00:00.000Z' }],
  });
  assert.deepEqual(report.notTaken, [
    { source: 'delivery-status', id: 'q8', at: '2026-12-13T19:00:00.000Z', agent: 'obi' },
  ]);
  assert.deepEqual(report.unanswered, []);
  assert.equal(report.wakes, 0);
});

test('an empty delivery read reports both counts at zero and still sends nothing', () => {
  const report = collectDelivery({ bridgeLog: '', gatewayLog: '', deliveryStatus: { items: [] } });
  assert.deepEqual(report, { unanswered: [], notTaken: [], sent: false, wakes: 0 });
  assert.equal(summariseDelivery(report), 'delivery: 0 UNANSWERED, 0 NOT-TAKEN, 0 wakes');
});

test('the command reports UNANSWERED and NOT-TAKEN in shadow mode and writes no wake', async () => {
  const dir = tempDir();
  try {
    const cards = writeJson(dir, 'cards.json', [{ id: 'quiet', status: 'done', assignee: 'marley', updatedAt: '2026-12-12T05:00:00.000Z' }]);
    const bridge = join(dir, 'bridge.jsonl');
    writeFileSync(bridge, jsonl([
      { at: '2026-12-13T12:10:00.000Z', ev: 'UNANSWERED', id: 'w1', minutes: 10 },
    ]));
    const gateway = join(dir, 'gateway.log');
    writeFileSync(gateway, '2026-12-13T16:42:00.000Z NOT-TAKEN id=q1 agent=rook\n2026-12-13T16:50:00.000Z TAKEN id=q1 agent=rook\n');
    const status = writeJson(dir, 'delivery-status.json', {
      items: [{ id: 'q3', status: 'NOT-TAKEN', agent: 'elon', at: '2026-12-13T18:00:00.000Z' }],
    });
    const out = join(dir, 'shadow-log.jsonl');
    let fetches = 0;
    const result = await run([
      '--cards', cards, '--bridge-log', bridge, '--gateway-log', gateway, '--delivery-status', status,
      '--now', '2026-12-13T19:00:00.000Z', '--out', out,
    ], { fetcher: async () => { fetches += 1; throw new Error('delivery read must not fetch'); }, log() {} });
    assert.equal(fetches, 0);
    assert.deepEqual(result.alerts, []);
    assert.equal(result.delivery.sent, false);
    assert.equal(result.delivery.wakes, 0);
    assert.deepEqual(result.delivery.unanswered.map((item) => item.id), ['w1']);
    assert.deepEqual(result.delivery.notTaken.map((item) => item.id), ['q3']);
    assert.equal(result.summary, 'shadow: 0 would-wake, 0 sent; delivery: 1 UNANSWERED, 1 NOT-TAKEN, 0 wakes');
    assert.equal(existsSync(out), false);

    const stalled = writeJson(dir, 'stalled.json', [verdictCard(Date.parse(FLAG_AT), morningEvents())]);
    const promises = writeJson(dir, 'promises.json', promise());
    const stalledOut = join(dir, 'stalled-log.jsonl');
    const stalledResult = await run([
      '--cards', stalled, '--promises', promises, '--bridge-log', bridge, '--gateway-log', gateway, '--delivery-status', status,
      '--now', FLAG_AT, '--out', stalledOut,
    ], { fetcher: async () => { fetches += 1; throw new Error('delivery read must not fetch'); }, log() {} });
    assert.equal(fetches, 0);
    assert.equal(stalledResult.alerts.length, 1);
    assert.equal(stalledResult.alerts[0].wouldWake, 'marley');
    assert.equal(stalledResult.alerts[0].sent, false);
    assert.equal(stalledResult.delivery.wakes, 0);
    assert.match(stalledResult.summary, /^shadow: 1 would-wake, 0 sent — marley: /);
    assert.match(stalledResult.summary, /delivery: 1 UNANSWERED, 1 NOT-TAKEN, 0 wakes$/);
    const logged = readFileSync(stalledOut, 'utf8').trim().split(/\r?\n/);
    assert.equal(logged.length, 1);
    assert.equal(JSON.parse(logged[0]).sent, false);
    assert.equal(JSON.parse(logged[0]).wouldWake, 'marley');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
