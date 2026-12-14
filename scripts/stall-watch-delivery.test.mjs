// GH-21 (part of #21). Two-tier delivery alerts: an UNANSWERED or NOT-TAKEN row still open after 30 min DMs the owner,
// and after 120 min DMs Warwick (Crumpet). All fake ids, temp dirs, a recording sender and --now as the clock.
// Run: node --test scripts/stall-watch-delivery.test.mjs
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { run } from './stall-watch.mjs';

const CRUMPET = 'c'.repeat(64);
const OWNER = 'a0'.repeat(32);
const FROM = '9f'.repeat(32);
const CHANNEL = '5e'.repeat(32);
const WAKE = '7d'.repeat(32);
const T0 = Date.parse('2026-12-14T08:00:00.000Z');
const at = (min) => new Date(T0 + min * 60000).toISOString();
const SECRET = 'MESSAGE-TEXT-must-never-appear';
const CONFIG = ['--crumpet-pubkey', CRUMPET, '--buzz-identity', 'id.txt', '--buzz-dir', 'buzz'];

const tempDir = () => mkdtempSync(join(tmpdir(), 'stall-delivery-'));
const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const unanswered = (extra = {}) => ({ at: at(10), ev: 'UNANSWERED', id: WAKE, minutes: 10, agent: 'Carbon', channel: CHANNEL, root: WAKE, from: FROM, wokeAt: at(0), ...extra });

function setup(dir, { bridge = [unanswered()], gateway = null } = {}) {
  writeFileSync(join(dir, 'cards.json'), '[]');
  writeFileSync(join(dir, 'bridge.jsonl'), jsonl(bridge));
  if (gateway != null) writeFileSync(join(dir, 'gateway.log'), gateway);
}
function recorder(results = []) {
  const calls = [];
  const sender = async (args) => { calls.push(args); const r = results.shift(); if (r instanceof Error) throw r; return r ?? { ok: true, msg: '' }; };
  return { calls, sender };
}
async function go(dir, minute, { sender, notify = true, owner = true, extra = [] } = {}) {
  const out = [];
  const argv = ['--cards', join(dir, 'cards.json'), '--out', join(dir, 'shadow-log.jsonl'), '--now', at(minute), '--bridge-log', join(dir, 'bridge.jsonl'),
    ...(existsSync(join(dir, 'gateway.log')) ? ['--gateway-log', join(dir, 'gateway.log')] : []),
    ...(notify ? ['--notify-buzz', ...CONFIG] : []), ...(notify && owner ? ['--owner-pubkey', OWNER] : []), ...extra];
  const result = await run(argv, { log: (l) => out.push(l), cwd: dir, sender, env: {} });
  return { ...result, stdout: out.join('\n') };
}
const to = (calls, pk) => calls.filter((c) => c.recipientPubkey === pk);
const state = (dir) => JSON.parse(readFileSync(join(dir, 'shadow-log.jsonl.notified.json'), 'utf8'));
const ownerText = (age) => `Staple delivery for owner: Carbon has not answered a message for ${age} (channel 5e5e5e5e, from 9f9f9f9f, wake 7d7d7d7d).`;
const warwickText = (age) => `Staple delivery for Warwick: Carbon has not answered a message for ${age} (channel 5e5e5e5e, from 9f9f9f9f, wake 7d7d7d7d).`;

test('D2: open 31 min sends exactly one owner DM and none to Crumpet; at 121 min Crumpet gets one more', async () => {
  const dir = tempDir();
  try {
    setup(dir);
    const { calls, sender } = recorder();
    await go(dir, 31, { sender });
    assert.equal(to(calls, OWNER).length, 1);
    assert.equal(to(calls, CRUMPET).length, 0);
    assert.equal(to(calls, OWNER)[0].text, ownerText('31m'));
    await go(dir, 121, { sender });
    assert.equal(to(calls, OWNER).length, 1, 'the owner is not told twice');
    assert.equal(to(calls, CRUMPET).length, 1);
    assert.equal(to(calls, CRUMPET)[0].text, warwickText('2h 1m'));
    for (const c of calls) { assert.equal(c.text.includes(WAKE), false); assert.equal(c.text.includes(FROM), false); assert.equal(c.text.includes(CHANNEL), false); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('D3: five more runs send nothing; an answer after the UNANSWERED line stops every further DM, the Warwick tier included', async () => {
  const dir = tempDir();
  try {
    setup(dir);
    const { calls, sender } = recorder();
    await go(dir, 31, { sender });
    await go(dir, 121, { sender });
    for (const m of [122, 123, 124, 125, 126]) await go(dir, m, { sender });
    assert.equal(calls.length, 2);

    const dir2 = tempDir();
    try {
      setup(dir2);
      const r2 = recorder();
      await go(dir2, 31, { sender: r2.sender });
      appendFileSync(join(dir2, 'bridge.jsonl'), jsonl([{ at: at(40), ev: 'posted', id: 'e1', replyTo: WAKE }]));
      await go(dir2, 121, { sender: r2.sender });
      await go(dir2, 300, { sender: r2.sender });
      assert.equal(r2.calls.length, 1, 'only the owner DM from before the answer');
    } finally { rmSync(dir2, { recursive: true, force: true }); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('D4: open 20 min sends nothing; NOT-TAKEN at 31 min goes to the owner; a later TAKEN stops everything', async () => {
  const dir = tempDir();
  try {
    setup(dir, { bridge: [], gateway: `${at(0)} NOT-TAKEN id=${WAKE} agent=rook\n` });
    const { calls, sender } = recorder();
    await go(dir, 20, { sender });
    assert.equal(calls.length, 0);
    await go(dir, 31, { sender });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].recipientPubkey, OWNER);
    assert.equal(calls[0].text, 'Staple delivery for owner: rook has not taken a message for 31m (channel unknown, from unknown, wake 7d7d7d7d).');
    appendFileSync(join(dir, 'gateway.log'), `${at(50)} TAKEN id=${WAKE} agent=rook\n`);
    await go(dir, 121, { sender });
    await go(dir, 400, { sender });
    assert.equal(calls.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('D5: a relay failure on the owner tier is recorded as sent:false, retried on the next run, and sent exactly once on success', async () => {
  const dir = tempDir();
  try {
    setup(dir);
    const { calls, sender } = recorder([{ ok: false, msg: 'rejected' }]);
    const first = await go(dir, 31, { sender });
    assert.equal(calls.length, 1);
    assert.equal(first.deliveryNotices.length, 1);
    assert.equal(first.deliveryNotices[0].tier, 'owner');
    assert.equal(first.deliveryNotices[0].sent, false);
    const key = `delivery|bridge-log|${WAKE}|owner`;
    assert.equal(state(dir)[key].notifiedAt, undefined);
    assert.equal(state(dir)[key].error, 'relay-rejected');
    const second = await go(dir, 32, { sender });
    assert.equal(calls.length, 2, 'retried');
    assert.equal(second.deliveryNotices[0].sent, true);
    assert.ok(state(dir)[key].notifiedAt);
    await go(dir, 33, { sender });
    assert.equal(calls.length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('D6: an old UNANSWERED line without the fields still alerts, with "unknown", ageing from its own time minus the window', async () => {
  const dir = tempDir();
  try {
    setup(dir, { bridge: [{ at: at(10), ev: 'UNANSWERED', id: WAKE, minutes: 10 }] });
    const { calls, sender } = recorder();
    await go(dir, 31, { sender });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].text, 'Staple delivery for owner: unknown has not answered a message for 31m (channel unknown, from unknown, wake 7d7d7d7d).');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('D7: without --notify-buzz the output is the same as before and nothing is sent or written', async () => {
  const dir = tempDir();
  try {
    setup(dir);
    const { calls, sender } = recorder();
    const r = await go(dir, 300, { sender, notify: false });
    assert.equal(r.stdout, 'shadow: 0 would-wake, 0 sent; delivery: 1 UNANSWERED, 0 NOT-TAKEN, 0 wakes');
    assert.equal(calls.length, 0);
    assert.equal(existsSync(join(dir, 'shadow-log.jsonl.notified.json')), false);
    assert.equal(r.deliveryNotices, undefined);
    const on = await go(dir, 300, { sender });
    assert.equal(on.stdout, r.stdout, 'the printed line does not change with the flag either');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('no owner pubkey: the owner tier is skipped, nothing reaches Crumpet at 31 min, and Crumpet gets one at 121 min', async () => {
  const dir = tempDir();
  try {
    setup(dir);
    const { calls, sender } = recorder();
    await go(dir, 31, { sender, owner: false });
    assert.equal(calls.length, 0);
    await go(dir, 121, { sender, owner: false });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].recipientPubkey, CRUMPET);
    await go(dir, 122, { sender, owner: false });
    assert.equal(calls.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the sender shows the configured name from the bridge config, else the first 8 hex; no network lookup', async () => {
  const dir = tempDir();
  try {
    setup(dir);
    writeFileSync(join(dir, 'bridge-config.json'), JSON.stringify({ name: 'Carbon', names: { [FROM]: 'Marley' }, identity: SECRET }));
    const { calls, sender } = recorder();
    await go(dir, 31, { sender, extra: ['--bridge-config', join(dir, 'bridge-config.json')] });
    assert.equal(calls[0].text, 'Staple delivery for owner: Carbon has not answered a message for 31m (channel 5e5e5e5e, from Marley, wake 7d7d7d7d).');
    assert.equal(calls[0].text.includes(SECRET), false);
    const dir2 = tempDir();
    try {
      setup(dir2);
      writeFileSync(join(dir2, 'bridge-config.json'), JSON.stringify({ names: { ['11'.repeat(32)]: 'Someone' } }));
      const r2 = recorder();
      await go(dir2, 31, { sender: r2.sender, extra: ['--bridge-config', join(dir2, 'bridge-config.json')] });
      assert.equal(r2.calls[0].text, ownerText('31m'));
    } finally { rmSync(dir2, { recursive: true, force: true }); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the thresholds are flags, and a missing Crumpet setting still stops the run at the start', async () => {
  const dir = tempDir();
  try {
    setup(dir);
    const { calls, sender } = recorder();
    await go(dir, 6, { sender, extra: ['--delivery-owner-minutes', '5', '--delivery-warwick-minutes', '8'] });
    assert.equal(calls.length, 1);
    await go(dir, 9, { sender, extra: ['--delivery-owner-minutes', '5', '--delivery-warwick-minutes', '8'] });
    assert.equal(calls.length, 2);
    await assert.rejects(run(['--cards', join(dir, 'cards.json'), '--notify-buzz', '--owner-pubkey', OWNER], { env: {}, cwd: dir, log() {}, sender }), /--notify-buzz needs/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
