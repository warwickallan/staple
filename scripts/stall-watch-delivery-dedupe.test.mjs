// GH-21 (part of #21). Delivery alert dedupe keys on (id, tier) without source, so adding a second source
// does not re-alert an open NOT-TAKEN item, tiers stay independent, and legacy notified.json keys still count.
// Run: node --test scripts/stall-watch-delivery-dedupe.test.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { run } from './stall-watch.mjs';

const CRUMPET = 'c'.repeat(64);
const OWNER = 'a0'.repeat(32);
const WAKE_Q = 'q2';
const WAKE_B = '7d'.repeat(32);
const T0 = Date.parse('2026-12-14T08:00:00.000Z');
const at = (min) => new Date(T0 + min * 60000).toISOString();
const CONFIG = ['--crumpet-pubkey', CRUMPET, '--owner-pubkey', OWNER, '--buzz-identity', 'id.txt', '--buzz-dir', 'buzz'];

const tempDir = () => mkdtempSync(join(tmpdir(), 'stall-delivery-dedupe-'));

function recorder(results = []) {
  const calls = [];
  const sender = async (args) => {
    calls.push(args);
    const next = results.shift();
    if (next instanceof Error) throw next;
    return next ?? { ok: true, msg: '' };
  };
  return { calls, sender };
}

function writeInputs(dir, { gateway = null, deliveryStatus = null, bridge = null } = {}) {
  writeFileSync(join(dir, 'cards.json'), '[]');
  if (gateway != null) writeFileSync(join(dir, 'gateway.log'), gateway);
  if (deliveryStatus != null) writeFileSync(join(dir, 'delivery-status.json'), JSON.stringify(deliveryStatus));
  if (bridge != null) writeFileSync(join(dir, 'bridge.jsonl'), bridge.map((row) => JSON.stringify(row)).join('\n') + '\n');
}

async function go(dir, minute, { sender, gateway = false, deliveryStatus = false, bridge = false } = {}) {
  const argv = [
    '--cards', join(dir, 'cards.json'),
    '--out', join(dir, 'shadow-log.jsonl'),
    '--now', at(minute),
    '--notify-buzz', ...CONFIG,
    ...(gateway ? ['--gateway-log', join(dir, 'gateway.log')] : []),
    ...(deliveryStatus ? ['--delivery-status', join(dir, 'delivery-status.json')] : []),
    ...(bridge ? ['--bridge-log', join(dir, 'bridge.jsonl')] : []),
  ];
  return run(argv, { log() {}, cwd: dir, sender, env: {} });
}

const readState = (dir) => JSON.parse(readFileSync(join(dir, 'shadow-log.jsonl.notified.json'), 'utf8'));

test('NOT-TAKEN alerted under gateway-log is not re-alerted when source changes to gateway-log+delivery-status', async () => {
  const dir = tempDir();
  try {
    writeInputs(dir, {
      gateway: `${at(0)} NOT-TAKEN id=${WAKE_Q} agent=rook\n`,
      deliveryStatus: { items: [{ id: WAKE_Q, status: 'NOT-TAKEN', agent: 'rook', at: at(0) }] },
    });
    const { calls, sender } = recorder();
    const first = await go(dir, 31, { sender, gateway: true });
    assert.equal(first.delivery.notTaken[0].source, 'gateway-log');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].recipientPubkey, OWNER);
    assert.equal(first.deliveryNotices[0].key, `delivery|${WAKE_Q}|owner`);
    assert.ok(readState(dir)[`delivery|${WAKE_Q}|owner`].notifiedAt);

    const second = await go(dir, 40, { sender, gateway: true, deliveryStatus: true });
    assert.equal(second.delivery.notTaken[0].source, 'gateway-log+delivery-status');
    assert.equal(calls.length, 1, 'changing source to gateway-log+delivery-status does not re-alert owner');
    assert.deepEqual(second.deliveryNotices, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a failed owner send under gateway-log retries and preserves attempts when source becomes gateway-log+delivery-status', async () => {
  const dir = tempDir();
  try {
    writeInputs(dir, {
      gateway: `${at(0)} NOT-TAKEN id=${WAKE_Q} agent=rook\n`,
      deliveryStatus: { items: [{ id: WAKE_Q, status: 'NOT-TAKEN', agent: 'rook', at: at(0) }] },
    });
    const { calls, sender } = recorder([{ ok: false, msg: 'no' }, { ok: false, msg: 'still-no' }]);
    await go(dir, 31, { sender, gateway: true });
    assert.equal(readState(dir)[`delivery|${WAKE_Q}|owner`].attempts, 1);

    await go(dir, 35, { sender, gateway: true, deliveryStatus: true });
    assert.equal(readState(dir)[`delivery|${WAKE_Q}|owner`].attempts, 2);

    await go(dir, 40, { sender, gateway: true, deliveryStatus: true });
    assert.equal(calls.length, 3);
    assert.ok(readState(dir)[`delivery|${WAKE_Q}|owner`].notifiedAt);

    await go(dir, 45, { sender, gateway: true, deliveryStatus: true });
    assert.equal(calls.length, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('distinct tiers (owner vs warwick) remain independently alerted and deduped across source changes', async () => {
  const dir = tempDir();
  try {
    writeInputs(dir, {
      gateway: `${at(0)} NOT-TAKEN id=${WAKE_Q} agent=rook\n`,
      deliveryStatus: { items: [{ id: WAKE_Q, status: 'NOT-TAKEN', agent: 'rook', at: at(0) }] },
    });
    const { calls, sender } = recorder();
    await go(dir, 31, { sender, gateway: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].recipientPubkey, OWNER);

    await go(dir, 121, { sender, gateway: true, deliveryStatus: true });
    assert.equal(calls.length, 2, 'warwick tier alerts independently even after owner tier notified');
    assert.equal(calls[1].recipientPubkey, CRUMPET);

    await go(dir, 130, { sender, gateway: true, deliveryStatus: true });
    assert.equal(calls.length, 2, 'both tiers stay deduped on subsequent runs');
    assert.deepEqual(Object.keys(readState(dir)).sort(), [`delivery|${WAKE_Q}|owner`, `delivery|${WAKE_Q}|warwick`]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('backward compatibility: legacy notified.json entries with source prevent re-alerting, keep tiers independent, and preserve failure retries', async () => {
  const dir = tempDir();
  try {
    const prefixId = `prefix-${WAKE_Q}`;
    writeInputs(dir, {
      gateway: `${at(0)} NOT-TAKEN id=${WAKE_Q} agent=rook\n${at(0)} NOT-TAKEN id=q4 agent=elon\n`,
      deliveryStatus: { items: [{ id: WAKE_Q, status: 'NOT-TAKEN', agent: 'rook', at: at(0) }] },
      bridge: [{ at: at(10), ev: 'UNANSWERED', id: WAKE_B, minutes: 10, agent: 'Carbon', wokeAt: at(0) }],
    });
    writeFileSync(join(dir, 'shadow-log.jsonl.notified.json'), JSON.stringify({
      [`delivery|gateway-log|${WAKE_Q}|owner`]: { notifiedAt: at(31) },
      [`delivery|bridge-log|${WAKE_B}|owner`]: { notifiedAt: at(31) },
      [`delivery|gateway-log|${prefixId}|warwick`]: { notifiedAt: at(31) },
      'delivery|gateway-log|q4|owner': { failedAt: at(31), error: 'relay-rejected', attempts: 2 },
    }, null, 2));

    const { calls, sender } = recorder([{ ok: false, msg: 'rejected' }]);
    // At 35 min: q2 (now gateway-log+delivery-status) and WAKE_B must not re-alert owner; q4 retries once (fails -> attempts: 3).
    await go(dir, 35, { sender, gateway: true, deliveryStatus: true, bridge: true });
    assert.equal(calls.length, 1);
    assert.match(calls[0].text, /elon has not taken/);
    let state = readState(dir);
    assert.equal(state['delivery|q4|owner'].attempts, 3);
    assert.equal(state['delivery|gateway-log|q4|owner'], undefined);
    assert.ok(state[`delivery|gateway-log|${WAKE_Q}|owner`].notifiedAt);

    // Next run succeeds for q4 owner tier, and still does not re-alert q2 or WAKE_B owner tier.
    await go(dir, 36, { sender, gateway: true, deliveryStatus: true, bridge: true });
    assert.equal(calls.length, 2);
    assert.ok(readState(dir)['delivery|q4|owner'].notifiedAt);

    // At 121 min: warwick tier alerts independently for q2, WAKE_B, and q4 (legacy prefix-q2 entry must not match q2).
    await go(dir, 121, { sender, gateway: true, deliveryStatus: true, bridge: true });
    assert.equal(calls.length, 5);
    assert.equal(calls.slice(2).every((c) => c.recipientPubkey === CRUMPET), true);

    await go(dir, 125, { sender, gateway: true, deliveryStatus: true, bridge: true });
    assert.equal(calls.length, 5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
