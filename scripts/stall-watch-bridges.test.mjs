// GH-21 (part of #21). stall-watch --bridge: one notice when a Buzz bridge has not been listening for 10 minutes, one when it
// recovers, held while Buzz itself is down. Temp dirs, a recording sender and --now as the clock.
// Run: node --test scripts/stall-watch-bridges.test.mjs
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { run } from './stall-watch.mjs';
import { readTail } from './stall-watch-bridges.mjs';

const CRUMPET = 'c'.repeat(64), OWNER = 'a0'.repeat(32);
const T0 = Date.parse('2026-12-15T12:00:00.000Z');
const at = (min) => new Date(T0 + min * 60000).toISOString();
const up = (min) => ({ at: at(min), ev: 'listening', rooms: 2 });
const down = (min, why = 'relay not open after 4s') => ({ at: at(min), ev: 'disconnected', why });
const refused = (min) => ({ at: at(min), ev: 'not-listening', why: 'the relay refused the room subscription: rate-limited: shared admission unavailable' });
const DOWN_BUZZ = () => new Error('relay not open after 4s');

// One temp folder per test: a bridge log you append to, and go(minute) to run the watcher at that time.
async function withWatcher(first, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'stall-bridges-')), file = join(dir, 'carbon.jsonl'), shadow = join(dir, 'shadow-log.jsonl');
  const say = (...rows) => appendFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  writeFileSync(join(dir, 'cards.json'), '[]'); writeFileSync(file, '');
  if (first.length) say(...first);
  const calls = [];
  const w = { dir, file, say, calls, buzzDown: false, failNext: 0,
    lines: () => (existsSync(shadow) ? readFileSync(shadow, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
    go: async (minute, { notify = true, owner = true, extra = [`--bridge`, `Carbon=${file}`] } = {}) => {
      const out = [];
      await run(['--cards', join(dir, 'cards.json'), '--out', shadow, '--now', at(minute), ...extra,
        ...(notify ? ['--notify-buzz', '--crumpet-pubkey', CRUMPET, '--buzz-identity', 'id.txt', '--buzz-dir', 'buzz'] : []),
        ...(notify && owner ? ['--owner-pubkey', OWNER] : [])],
      { log: (l) => out.push(l), cwd: dir, env: {}, sender: async (a) => { calls.push(a); if (w.buzzDown || w.failNext-- > 0) throw DOWN_BUZZ(); return { ok: true, msg: '' }; } });
      return out.join('\n');
    } };
  try { await fn(w); } finally { rmSync(dir, { recursive: true, force: true }); }
}
const conditions = (w) => w.lines().map((l) => `${l.condition} ${l.sent ? 'sent' : 'not sent'}`);

test('one alert at 10 minutes however many lines the outage logs, then one when it recovers, both to the owner only', async () => {
  await withWatcher([up(-60), down(0)], async (w) => {
    for (let i = 1; i < 9; i++) w.say(down(i));
    assert.match(await w.go(9), /; bridges: Carbon down 9m$/);
    assert.equal(w.calls.length, 0);
    w.say(down(9.5));
    assert.match(await w.go(10), /; bridges: Carbon DEAF 10m$/);
    for (const m of [15, 20, 25]) { w.say(down(m - 1)); await w.go(m); }
    assert.equal(w.calls.length, 1);
    assert.equal(w.calls[0].text, `Staple bridge for owner: Carbon has not been listening to Buzz for 10m (since ${at(0)}): relay not open after 4s. Messages to Carbon are not getting through.`);
    w.say(up(26));
    assert.match(await w.go(30), /; bridges: Carbon listening$/);
    for (const m of [35, 40]) await w.go(m);
    assert.equal(w.calls.length, 2);
    assert.equal(w.calls[1].text, `Staple bridge for owner: Carbon is listening to Buzz again after 26m (${at(0)} to ${at(26)}).`);
    assert.ok(w.calls.every((c) => c.recipientPubkey === OWNER));
    assert.deepEqual(conditions(w), ['bridge-deaf sent', 'bridge-recovered sent']);
  });
});

test('a refused subscription counts as deaf, and the relay\'s reason is in the alert', async () => {
  await withWatcher([up(-60), refused(0)], async (w) => {
    await w.go(12);
    assert.match(w.calls[0].text, /for 12m .*refused the room subscription: rate-limited: shared admission unavailable/);
  });
});

test('short drops never alert, and a later outage is a new episode with its own alert', async () => {
  await withWatcher([up(-60), down(0), up(1), down(5), up(14)], async (w) => {
    await w.go(15);
    w.say(down(20)); await w.go(31);
    w.say(up(32)); await w.go(35);
    w.say(down(40)); await w.go(51);
    assert.deepEqual(conditions(w), ['bridge-deaf sent', 'bridge-recovered sent', 'bridge-deaf sent']);
    assert.ok(w.calls[2].text.includes(at(40)));
  });
});

test('Buzz down: the alert is held and retried; when the bridge recovers, one message covers the whole outage', async () => {
  await withWatcher([up(-60), down(0)], async (w) => {
    w.buzzDown = true;
    for (const m of [10, 15, 20]) await w.go(m);
    assert.equal(w.calls.length, 3, 'tried on every run');
    assert.deepEqual(conditions(w), ['bridge-deaf not sent'], 'logged once, not once per try');
    assert.equal(w.lines()[0].error, 'send-threw');
    w.say(up(22)); await w.go(25);   // the bridge is back before the DM can go out
    w.buzzDown = false; await w.go(30); await w.go(35);
    const arrived = w.calls.slice(4);
    assert.equal(arrived.length, 1, 'one message, not an alert and a recovery');
    assert.equal(arrived[0].text, `Staple bridge for owner: Carbon was not listening to Buzz for 22m (${at(0)} to ${at(22)}): relay not open after 4s. It is listening again. No alert reached you at the time.`);
    assert.deepEqual(conditions(w), ['bridge-deaf not sent', 'bridge-recovered not sent', 'bridge-recovered sent']);
  });
});

test('Buzz back while the bridge is still deaf (15 Dec): the held alert goes out then, and the recovery follows', async () => {
  await withWatcher([up(-60), down(0)], async (w) => {
    w.buzzDown = true; await w.go(10);
    w.buzzDown = false; w.say(refused(14)); await w.go(20);
    w.say(up(84)); await w.go(85);
    assert.match(w.calls[1].text, /for 20m .*rate-limited/);
    assert.match(w.calls[2].text, /listening to Buzz again after 1h 24m/);
    assert.equal(w.calls.length, 3);
  });
});

test('two outages while Buzz is down: both are reported, in order', async () => {
  await withWatcher([up(-60), down(0)], async (w) => {
    w.buzzDown = true; await w.go(10);
    w.say(up(20), down(30)); await w.go(45);
    w.say(up(50)); await w.go(51);
    const before = w.calls.length;
    w.buzzDown = false; await w.go(55); await w.go(60);
    const texts = w.calls.slice(before).map((c) => c.text);
    assert.equal(texts.length, 2);
    assert.ok(texts[0].includes(`${at(0)} to ${at(20)}`) && texts[1].includes(`${at(30)} to ${at(50)}`), texts.join('\n'));
  });
});

test('Buzz fails for one message only: the earlier outage is still reported, not skipped because a later one got through', async () => {
  await withWatcher([up(-60), down(0)], async (w) => {
    w.buzzDown = true; await w.go(10);
    w.say(up(20), down(30), up(50)); await w.go(51);
    const before = w.calls.length;
    w.buzzDown = false; w.failNext = 1; await w.go(55); await w.go(60); await w.go(65);
    const texts = w.calls.slice(before).map((c) => c.text);
    assert.deepEqual(texts.map((x) => (x.includes(at(20)) ? 'first' : 'second')), ['first', 'first', 'second']);
  });
});

test('shadow mode (no --notify-buzz, as the scheduled watcher runs): the same two notices are logged once each and nothing is sent', async () => {
  await withWatcher([up(-60), down(0)], async (w) => {
    for (const m of [5, 10, 15, 20]) await w.go(m, { notify: false });
    w.say(up(21));
    for (const m of [25, 30]) await w.go(m, { notify: false });
    assert.equal(w.calls.length, 0);
    assert.deepEqual(conditions(w), ['bridge-deaf not sent', 'bridge-recovered not sent']);
    assert.ok(w.lines().every((l) => l.bridge === 'Carbon' && l.episode === at(0) && !('error' in l)));
    await w.go(35);   // switched on later: what is over stays over
    assert.equal(w.calls.length, 0);
  });
});

test('switched on in the middle of an outage: the owner is told', async () => {
  await withWatcher([up(-60), down(0)], async (w) => {
    await w.go(10, { notify: false }); await w.go(15);
    assert.equal(w.calls.length, 1);
    assert.match(w.calls[0].text, /for 15m/);
  });
});

test('no owner pubkey: logged only, never sent to Crumpet instead', async () => {
  await withWatcher([up(-60), down(0)], async (w) => {
    await w.go(10, { owner: false });
    assert.equal(w.calls.length, 0);
    assert.deepEqual(conditions(w), ['bridge-deaf not sent']);
  });
});

test('first run: old outages in the log are history and stay quiet; one still going on alerts', async () => {
  await withWatcher([up(-600), down(-500), up(-400)], async (w) => {
    await w.go(0);
    assert.equal(w.calls.length, 0);
  });
  await withWatcher([up(-600), down(-500), up(-400), down(-30)], async (w) => {
    await w.go(0);
    assert.equal(w.calls.length, 1);
    assert.match(w.calls[0].text, /for 30m/);
  });
});

test('a log that is cut or replaced during an outage is still the same outage', async () => {
  await withWatcher([up(-60), down(0)], async (w) => {
    await w.go(10);
    writeFileSync(w.file, ''); await w.go(12);
    w.say(down(13)); await w.go(25);
    assert.equal(w.calls.length, 1, 'no second alert');
    w.say(up(30)); await w.go(31);
    assert.match(w.calls[1].text, /again after 30m/);
  });
});

test('an unreadable log is reported and stops neither the cards nor the other bridges', async () => {
  await withWatcher([up(-60), down(0)], async (w) => {
    const line = await w.go(10, { extra: ['--bridge', `Gravity=${join(w.dir, 'missing.jsonl')}`, '--bridge', `Carbon=${w.file}`] });
    assert.match(line, /^shadow: 0 would-wake, 0 sent; bridges: Gravity log unreadable, Carbon DEAF 10m$/);
    assert.equal(w.calls.length, 1);
  });
});

test('only the end of a very large log is read, from a whole line', async () => {
  await withWatcher([up(-60), down(0), down(1)], async (w) => {
    const lastTwo = readFileSync(w.file, 'utf8').split('\n').slice(1).join('\n');
    assert.equal(readTail(w.file, lastTwo.length + 5), lastTwo);
    assert.equal(readTail(join(w.dir, 'missing.jsonl')), null);
  });
});

test('without --bridge nothing changes: same line, no extra state file', async () => {
  await withWatcher([up(-60), down(0)], async (w) => {
    assert.equal(await w.go(60, { extra: [], notify: false }), 'shadow: 0 would-wake, 0 sent');
    assert.equal(existsSync(join(w.dir, 'shadow-log.jsonl.bridges.json')), false);
    assert.deepEqual(w.lines(), []);
  });
});

test('the time limit is a flag, and a badly written --bridge stops the run', async () => {
  await withWatcher([up(-60), down(0)], async (w) => {
    await w.go(10, { extra: ['--bridge', `Carbon=${w.file}`, '--bridge-deaf-minutes', '30'] });
    assert.equal(w.calls.length, 0);
    await assert.rejects(w.go(10, { extra: ['--bridge', w.file.replaceAll('=', '')] }), /NAME=LOG/);
    await assert.rejects(w.go(10, { extra: ['--bridge', `Carbon=${w.file}`, '--bridge', `Carbon=${w.file}`] }), /given twice/);
  });
});

const refusedRoll = (min, got = 'MODEL_PLACEHOLDER_M404') => ({ at: at(min), ev: 'rollover-rejected', from: 'conv-1', chat: 'conv-2', want: 'MODEL_PLACEHOLDER_M534', got });
const started = (min) => ({ at: at(min), ev: 'start', pid: 1, queued: 0, pending: 0 });

test('a refused chat rollover gives one notice to the owner, with both models, however often the watcher runs', async () => {
  await withWatcher([started(-70), up(-60), refusedRoll(0)], async (w) => {
    assert.match(await w.go(5), /; bridges: Carbon listening, rollover refused$/);
    await w.go(10); await w.go(15);
    assert.equal(w.calls.length, 1); assert.equal(w.calls[0].recipientPubkey, OWNER);
    assert.equal(w.calls[0].text, `Staple bridge for owner: Carbon stayed on its old chat at ${at(0)}. A new chat was made, but it came up on MODEL_PLACEHOLDER_M404, not MODEL_PLACEHOLDER_M534. Carbon still answers, and won't try a new chat again until its bridge is restarted. Check rollover.model and rollover.planModel.`);
    assert.deepEqual(conditions(w), ['bridge-rollover-refused sent']);
    w.say(started(20), up(21)); assert.match(await w.go(25), /; bridges: Carbon listening$/); assert.equal(w.calls.length, 1, 'settled by the restart');
    w.say(refusedRoll(30, null)); await w.go(35);
    assert.equal(w.calls.length, 2, 'a new refusal is a new notice'); assert.match(w.calls[1].text, /its model could not be confirmed \(expected MODEL_PLACEHOLDER_M534\)/);
    w.say({ ...refusedRoll(40, null), chat: null, why: 'a new chat could not be made', tries: 3 }); await w.go(45);
    assert.equal(w.calls.length, 3); assert.match(w.calls[2].text, /stayed on its old chat at .* A new chat could not be made\. Carbon still answers/);
  });
});

test('a refused rollover while Buzz is down is logged once and sent when Buzz is back; in shadow mode it is only logged', async () => {
  await withWatcher([up(-60), refusedRoll(0)], async (w) => {
    w.buzzDown = true; await w.go(5); await w.go(10);
    assert.deepEqual(conditions(w), ['bridge-rollover-refused not sent']);
    w.buzzDown = false; await w.go(15); await w.go(20);
    assert.equal(w.calls.length, 3); assert.deepEqual(conditions(w), ['bridge-rollover-refused not sent', 'bridge-rollover-refused sent']);
  });
  await withWatcher([up(-60), refusedRoll(0)], async (w) => {
    await w.go(5, { notify: false }); await w.go(10, { notify: false });
    assert.equal(w.calls.length, 0); assert.deepEqual(conditions(w), ['bridge-rollover-refused not sent']);
  });
});
