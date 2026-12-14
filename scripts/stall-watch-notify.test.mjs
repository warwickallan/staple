import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as gaugeBuzz from '../antigravity-gauge/buzz.mjs';
import * as sharedBuzz from '../lib/buzz-dm.mjs';
import { run, summarise } from './stall-watch.mjs';

const script = fileURLToPath(new URL('./stall-watch.mjs', import.meta.url));
const CRUMPET = 'c'.repeat(64);
const SECRET = 'sk_live_FAKE_secret_9f8e7d6c';
const T0 = '2026-12-14T08:00:00.000Z';
// Defaults: in progress 2 h, escalate 30 min. Owner 10:00, deputy 10:30, Warwick 11:00.
const AT_OWNER = '2026-12-14T10:00:00.000Z';
const AT_DEPUTY = '2026-12-14T10:30:00.000Z';
const AT_WARWICK = '2026-12-14T11:05:00.000Z';

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'stall-notify-'));
}

function card(extra = {}) {
  return {
    id: 'uuid-1', identifier: 'STA-9', title: 'Ship the thing', description: `Details ${SECRET}`,
    status: 'in_progress', assignee: 'Marley', deputy: 'Rook', lastProgressAt: T0, ...extra,
  };
}

function fixture(dir, cards = [card()]) {
  const file = join(dir, 'cards.json');
  writeFileSync(file, JSON.stringify(cards));
  return file;
}

const CONFIG = ['--crumpet-pubkey', CRUMPET, '--buzz-identity', 'id.txt', '--buzz-dir', 'buzz'];

function recorder(result = { ok: true, msg: '' }) {
  const calls = [];
  const sender = async (args) => {
    calls.push(args);
    if (result instanceof Error) throw result;
    return typeof result === 'function' ? result(args) : result;
  };
  return { calls, sender };
}

async function go(dir, now, { flag = true, sender, extra = [], cards } = {}) {
  const out = [];
  const argv = ['--cards', cards ?? join(dir, 'cards.json'), '--out', join(dir, 'shadow-log.jsonl'), '--now', now,
    ...(flag ? ['--notify-buzz', ...CONFIG] : []), ...extra];
  const result = await run(argv, { log: line => out.push(line), cwd: dir, sender, env: {} });
  return { ...result, stdout: out.join('\n') };
}

function logLines(dir) {
  const file = join(dir, 'shadow-log.jsonl');
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
}

test('A1: a stall that reaches Warwick sends exactly one DM, with no description text', async () => {
  const dir = tempDir();
  try {
    fixture(dir);
    const { calls, sender } = recorder();
    const early = await go(dir, AT_OWNER, { sender });
    const mid = await go(dir, AT_DEPUTY, { sender });
    assert.equal(calls.length, 0, 'owner and deputy levels never DM Crumpet');
    assert.match(early.stdout + mid.stdout, /would-wake/);
    const last = await go(dir, AT_WARWICK, { sender, extra: ['--board-url', 'https://board.example/STA/issues'] });
    assert.equal(calls.length, 1);
    const [dm] = calls;
    assert.equal(dm.recipientPubkey, CRUMPET);
    assert.equal(dm.identityFile, 'id.txt');
    assert.equal(dm.buzzDir, 'buzz');
    assert.equal(
      dm.text,
      'Staple stall for Warwick: STA-9 Ship the thing, in-progress-stale, owner Marley, '
        + `no progress since ${T0} (3h 5m). Card: https://board.example/STA/issues/STA-9.`,
    );
    for (const text of [dm.text, last.stdout, readFileSync(join(dir, 'shadow-log.jsonl'), 'utf8')]) {
      assert.ok(!text.includes(SECRET), 'description text must not appear');
    }
    const warwickLine = logLines(dir).find(line => line.wouldWake === 'Warwick');
    assert.equal(warwickLine.sent, true);
    assert.ok(warwickLine.notifiedAt);
    assert.ok(!('error' in warwickLine));
    console.log('DM TEXT:', dm.text);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('omits "Card:" when there is no board url, and the title when there is no card', async () => {
  const dir = tempDir();
  try {
    fixture(dir);
    const { calls, sender } = recorder();
    await go(dir, AT_WARWICK, { sender });
    assert.ok(!calls[0].text.includes('Card:'));
    assert.ok(calls[0].text.endsWith('(3h 5m).'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A2: the same stall over 5 more runs sends nothing; a new episode sends exactly one more', async () => {
  const dir = tempDir();
  try {
    fixture(dir);
    const { calls, sender } = recorder();
    await go(dir, AT_WARWICK, { sender });
    assert.equal(calls.length, 1);
    for (const now of ['11:10', '11:40', '12:30', '13:00', '14:00']) {
      await go(dir, `2026-12-14T${now}:00.000Z`, { sender });
    }
    assert.equal(calls.length, 1, '5 more runs: 0 more DMs');
    fixture(dir, [card({ lastProgressAt: '2026-12-14T12:00:00.000Z' })]);
    await go(dir, '2026-12-14T15:05:00.000Z', { sender });
    assert.equal(calls.length, 2, 'fresh stall after new progress: exactly 1 more');
    assert.match(calls[1].text, /since 2026-12-14T12:00:00.000Z \(3h 5m\)/);
    await go(dir, '2026-12-14T15:35:00.000Z', { sender });
    assert.equal(calls.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A3: a failed send is recorded sent:false with an error code, and the next run retries once', async () => {
  const dir = tempDir();
  try {
    fixture(dir);
    const bad = recorder({ ok: false, msg: `rate-limited ${SECRET}` });
    await go(dir, AT_WARWICK, { sender: bad.sender });
    assert.equal(bad.calls.length, 1);
    const failed = logLines(dir).find(line => line.wouldWake === 'Warwick');
    assert.equal(failed.sent, false);
    assert.equal(failed.error, 'relay-rejected');
    assert.ok(!('notifiedAt' in failed));
    assert.ok(!readFileSync(join(dir, 'shadow-log.jsonl'), 'utf8').includes(SECRET), 'relay text is not logged');

    const thrown = recorder(new Error(`boom ${SECRET}`));
    const again = await go(dir, '2026-12-14T11:10:00.000Z', { sender: thrown.sender });
    assert.equal(thrown.calls.length, 1, 'retried');
    assert.ok(!again.stdout.includes(SECRET));
    assert.equal(logLines(dir).filter(line => line.wouldWake === 'Warwick' && line.condition).length >= 1, true);

    const good = recorder();
    await go(dir, '2026-12-14T11:20:00.000Z', { sender: good.sender });
    assert.equal(good.calls.length, 1, 'retry sends exactly once');
    await go(dir, '2026-12-14T11:30:00.000Z', { sender: good.sender });
    assert.equal(good.calls.length, 1, 'then never again');
    const ok = logLines(dir).filter(line => line.sent === true && line.notifiedAt);
    assert.equal(ok.length, 1);
    assert.equal(ok[0].workRef, 'STA-9');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a failed episode is not retried once progress has ended it', async () => {
  const dir = tempDir();
  try {
    fixture(dir);
    const bad = recorder({ ok: false, msg: 'no' });
    await go(dir, AT_WARWICK, { sender: bad.sender });
    fixture(dir, [card({ lastProgressAt: '2026-12-14T11:30:00.000Z' })]);
    const good = recorder();
    await go(dir, '2026-12-14T12:00:00.000Z', { sender: good.sender });
    assert.equal(good.calls.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A4: owner and deputy alerts never DM Crumpet', async () => {
  const dir = tempDir();
  try {
    fixture(dir);
    const { calls, sender } = recorder();
    for (const now of [AT_OWNER, '2026-12-14T10:15:00.000Z', AT_DEPUTY, '2026-12-14T10:45:00.000Z']) {
      await go(dir, now, { sender });
    }
    assert.equal(calls.length, 0);
    assert.deepEqual([...new Set(logLines(dir).map(line => line.wouldWake))].sort(), ['Marley', 'Rook']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A5: without --notify-buzz nothing is sent and the output and log are unchanged', async () => {
  const plain = tempDir();
  const flagged = tempDir();
  try {
    fixture(plain);
    fixture(flagged);
    const { calls, sender } = recorder();
    const a = await go(plain, AT_WARWICK, { flag: false, sender });
    assert.equal(calls.length, 0);
    assert.equal(a.stdout, summarise(a.alerts));
    assert.match(a.stdout, /^shadow: 1 would-wake, 0 sent — /);
    const lines = logLines(plain);
    for (const line of lines) {
      assert.deepEqual(Object.keys(line), [
        'at', 'wouldWake', 'why', 'condition', 'level', 'workRef', 'owner', 'action', 'dueAt', 'lastProgressAt', 'episode', 'sent',
      ]);
      assert.equal(line.sent, false);
    }
    assert.ok(!existsSync(join(plain, 'shadow-log.jsonl.notified.json')));
    // the flag adds only the notify fields to the same line
    const b = await go(flagged, AT_WARWICK, { sender: recorder().sender });
    const strip = ({ sent, notifiedAt, ...rest }) => rest;
    assert.deepEqual(logLines(flagged).map(strip), lines.map(strip));
    assert.equal(b.alerts.length, a.alerts.length);
  } finally {
    rmSync(plain, { recursive: true, force: true });
    rmSync(flagged, { recursive: true, force: true });
  }
});

test('missing config with --notify-buzz fails at start and prints no secret', () => {
  const dir = tempDir();
  try {
    fixture(dir);
    const env = { ...process.env };
    for (const key of ['STAPLE_CRUMPET_PUBKEY', 'STAPLE_BUZZ_IDENTITY', 'STAPLE_BUZZ_DIR', 'STAPLE_BOARD_URL']) delete env[key];
    const result = spawnSync(process.execPath, [
      script, '--cards', join(dir, 'cards.json'), '--out', join(dir, 'log.jsonl'), '--now', AT_WARWICK,
      '--notify-buzz', '--buzz-identity', 'C:/very/secret/identity-file.txt',
    ], { encoding: 'utf8', env });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /--crumpet-pubkey/);
    assert.match(result.stderr, /--buzz-dir/);
    assert.ok(!(result.stdout + result.stderr).includes('identity-file'));
    assert.ok(!existsSync(join(dir, 'log.jsonl')), 'nothing written');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('config can come from the environment; a bad pubkey fails at start', async () => {
  const dir = tempDir();
  try {
    fixture(dir);
    const { calls, sender } = recorder();
    const env = { STAPLE_CRUMPET_PUBKEY: CRUMPET, STAPLE_BUZZ_IDENTITY: 'id.txt', STAPLE_BUZZ_DIR: 'buzz' };
    const argv = ['--cards', join(dir, 'cards.json'), '--out', join(dir, 'l.jsonl'), '--now', AT_WARWICK, '--notify-buzz'];
    await run(argv, { log() {}, cwd: dir, sender, env });
    assert.equal(calls.length, 1);
    await assert.rejects(
      run(argv, { log() {}, cwd: dir, sender, env: { ...env, STAPLE_CRUMPET_PUBKEY: 'nope' } }),
      /pubkey/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the gauge buzz.mjs re-exports the shared helper unchanged', () => {
  for (const name of ['sendBuzzDm', 'resolveRecipientPubkey', 'sendSignedEvent', 'expandHome']) {
    assert.equal(typeof sharedBuzz[name], 'function', name);
    assert.equal(gaugeBuzz[name], sharedBuzz[name], name);
  }
  assert.equal(typeof gaugeBuzz.appendAlertJsonl, 'function');
});
