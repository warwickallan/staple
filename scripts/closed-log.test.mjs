// GH-526 point 5. Real files in a temporary folder, a made-up board, and a real process killed halfway.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { closingLine, field, logClosings } from './closed-log.mjs';
import { checkStatus, nextStatus } from './board-sync.mjs';

const NOW = Date.parse('2026-12-20T12:00:00.000Z'), CLOSED = '2026-12-20T11:00:00.000Z', agents = [{ id: 'agent-1', name: 'Fern' }, { id: 'agent-2', name: 'Moss' }];
const OLD = '- 2026-12-19 | Water the beds | Watered | Proof: ABC-1 | Still open: nothing\r\n';

function world(t, { card = {}, comments = [], log = `# Log\r\n\r\n${OLD}` } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'closed-log-')), path = join(dir, 'Garden', 'Log.md');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'Garden'));
  if (log !== null) writeFileSync(path, log);
  const c = { id: 'c-7', identifier: 'ABC-7', title: 'Plant the hedge', description: '', status: 'done', statusVersion: 4, visibility: 'open', projectId: 'p-1', completedAt: CLOSED, ...card }, reads = [];
  // No activity call here on purpose: that list is written apart from the change and can miss one.
  const go = (more = {}) => logClosings({ board: { comments: async id => { reads.push(id); return comments; } }, cards: [c], projects: [{ id: 'p-1', name: 'Garden' }], agents, now: NOW, projectsDir: dir, apply: true, ...more });
  return { dir, path, card: c, go, reads, text: () => readFileSync(path, 'utf8'), lines: () => readFileSync(path, 'utf8').split(/\r?\n/).filter(l => /ABC-7\b/.test(l)) };
}

test('a closed card with no line gets one, newest first, from what the board holds and nothing else', async t => {
  const w = world(t, {
    card: { description: '**Outcome:** a hedge that | keeps the wind out.\n\n**Why:** it is windy.\n\n## Done when\n1. The hedge is planted.' },
    comments: [
      { authorAgentId: 'agent-1', createdAt: '2026-12-20T10:58:00.000Z', body: 'Looks good to me!' },
      { authorAgentId: 'agent-2', createdAt: '2026-12-20T10:00:00.000Z', body: '- Proof 1: saw the hedge planted: https://github.com/acme/garden/pull/4\n\n**Not tested:** a hard frost.\n**Still to do:** water it in spring.' },
      { authorAgentId: 'agent-1', createdAt: '2026-12-20T10:59:30.000Z', body: 'Finish check passed: its one finish point has a proof line (points 0123456789ab). Once this card is done, the board check closes staple#1.' },
    ],
  }), r = await w.go();
  assert.deepEqual([r.wrote, r.found], [['ABC-7'], []]);
  assert.equal(w.lines()[0], '- 2026-12-20 | a hedge that / keeps the wind out. | Closed. Finish check passed: its one finish point has a proof line (Fern, 20 December 2026, 10:59Z) | Proof: ABC-7, https://github.com/acme/garden/pull/4 | Still open: a hard frost. water it in spring. | Written by the board check from the board\'s record, 20 December 2026, 12:00Z (closing 4, 2026-12-20T11:00:00.000Z)');
  assert.equal(w.text(), `# Log\r\n\r\n${w.lines()[0]}\r\n${OLD}`, 'every older byte as it was');
});

test('one closing makes one line, however often it runs and even if the status file is lost', async t => {
  const w = world(t), first = await w.go();
  await w.go({ before: first.logs });
  assert.equal(w.reads.length, 1, 'a closing already dealt with is not read again');
  await w.go(); await w.go({ before: { since: first.logs.since } });
  assert.equal(w.lines().length, 1);
});

test('a pass killed after writing half of it leaves the log whole, and a later pass writes the line once', async t => {
  const w = world(t), was = w.text(), brief = pathToFileURL(join(import.meta.dirname, 'brief.mjs')).href;
  const dies = spawnSync(process.execPath, ['--input-type=module', '-e', `import { addLogLine } from ${JSON.stringify(brief)}; addLogLine(${JSON.stringify(w.path)}, () => '- half', { rename: () => process.exit(9) });`]);
  assert.equal(dies.status, 9, String(dies.stderr));
  assert.ok(existsSync(`${w.path}.new`) && w.text() === was);
  const busy = await w.go();
  assert.deepEqual([busy.wrote, w.text() === was], [[], true], 'the claim may still be somebody\'s, so it is left for now');
  assert.match(busy.found[0].says, /ABC-7 closed with no line in the log of Garden: somebody else is writing it\. Each pass tries again/);
  const old = new Date(Date.now() - 11 * 60_000);
  utimesSync(`${w.path}.new`, old, old);
  const after = await w.go({ before: busy.logs });
  assert.deepEqual([after.wrote, after.found, w.lines().length, /half/.test(w.text())], [['ABC-7'], [], 1, false]);
  assert.deepEqual(readdirSync(join(w.dir, 'Garden')), ['Log.md']);
});

test('a pass killed after the line went in, before it was remembered, writes nothing more', async t => {
  const w = world(t), before = { since: '2026-12-19T00:00:00.000Z', seen: {} };
  await w.go({ before });
  const text = w.text(), again = await w.go({ before });
  assert.deepEqual([again.wrote, again.logs.seen['c-7'], w.text() === text], [[], { version: 4, at: CLOSED, lines: 0 }, true]);
});

test('a line an agent wrote is left alone, and one that only mentions the card is not taken for it', async t => {
  const own = '- 2026-12-18 | Plant the hedge | Planted | Proof: ABC-7 | Still open: nothing\n', has = world(t, { log: own });
  await has.go();
  assert.equal(has.text(), own);
  const other = world(t, { log: '- 2026-12-18 | Dig | Dug | Proof: ABC-70 | Still open: ABC-7\n' });
  assert.deepEqual((await other.go()).wrote, ['ABC-7']);
});

const AGAIN = { statusVersion: 6, completedAt: '2026-12-20T11:40:00.000Z' }, OWN = '- 2026-12-20 | Plant | Planted | Proof: ABC-7 | Still open: nothing\n';
test('a card opened and closed again gets one more line, for the second closing, from what was said since', async t => {
  const w = world(t, { comments: [{ authorAgentId: 'agent-1', createdAt: '2026-12-20T10:00:00.000Z', body: '- Proof 1: saw it.\nStill to do: old words.' }] }), first = await w.go();
  Object.assign(w.card, AGAIN);
  const second = await w.go({ before: first.logs });
  await w.go({ before: second.logs }); await w.go({ before: first.logs }); await w.go();
  assert.deepEqual(w.lines().map(l => /closing (\d+)/.exec(l)[1]), ['6', '4']);
  assert.deepEqual(w.lines().map(l => /old words/.test(l)), [false, true]);
});
test("a line an agent wrote for the second closing is left alone, and the one for the first doesn't count for it", async t => {
  const w = world(t, { log: OWN }), first = await w.go();
  assert.deepEqual([first.wrote, first.logs.seen['c-7'].lines], [[], 1]);
  Object.assign(w.card, AGAIN);
  writeFileSync(w.path, OWN.replace('Planted', 'Planted again') + OWN);
  const theirs = await w.go({ before: first.logs });
  assert.deepEqual([theirs.wrote, theirs.logs.seen['c-7'].lines], [[], 2]);
  writeFileSync(w.path, OWN);
  assert.deepEqual((await w.go({ before: first.logs })).wrote, ['ABC-7']);
});
test('a closed card that only changes hands, or is marked done twice, has not closed again', async t => {
  for (const change of [{ statusVersion: 5 }, { completedAt: AGAIN.completedAt }]) for (const lost of [false, true]) {
    const w = world(t), first = await w.go();
    Object.assign(w.card, change);
    const next = await w.go(lost ? {} : { before: first.logs });
    await w.go({ before: next.logs });
    assert.equal(w.lines().length, 1);
  }
});

test('what could not be written is kept for the daily list, wakes nobody, and is tried again until it can', async t => {
  const w = world(t, { log: null }), first = await w.go();
  assert.match(first.found[0].says, /^ABC-7 closed with no line in the log of Garden: no log was found for it among the project pages/);
  const status = nextStatus(null, { now: '2026-12-20T12:00:00.000Z', found: first.found, logs: first.logs });
  assert.equal(status.post, null);
  assert.deepEqual(Object.values(status.status.findings).map(f => [f.tell, f.says]), [['Marley', first.found[0].says]]);
  assert.equal(nextStatus(status.status, { now: '2026-12-20T12:05:00.000Z', found: first.found, logs: first.logs }).post, null);
  writeFileSync(w.path, OLD);
  assert.deepEqual((await w.go({ before: status.status.logs })).wrote, ['ABC-7']);
  const failed = nextStatus(status.status, { now: '2026-12-20T12:10:00.000Z', error: 'down' }).status;
  assert.deepEqual(failed.logs, first.logs, 'a pass that failed forgets nothing');
});

test('one log or card that fails holds up no other, and the log is as it was', async t => {
  const w = world(t), good = { ...w.card, id: 'c-8', identifier: 'ABC-8' };
  const r = await w.go({ cards: [w.card, good], board: { comments: async id => { if (id === 'c-7') throw new Error('board GET: HTTP 500'); return []; } } });
  assert.deepEqual([r.wrote, Object.keys(r.logs.seen)], [['ABC-8'], ['c-8']]);
  assert.match(r.found[0].says, /^ABC-7 .*HTTP 500/);
  const refused = world(t), was = refused.text();
  const no = await refused.go({ fs: { rename: () => { throw Object.assign(new Error('x'), { code: 'EPERM' }); } } });
  assert.match(no.found[0].says, /it could not be written \(EPERM\)/);
  assert.deepEqual([refused.text() === was, existsSync(`${refused.path}.new`)], [true, false]);
});

test('left out: private, just closed, closed before this began, opened again, and a project that keeps no log', async t => {
  for (const card of [{ visibility: 'private' }, { completedAt: '2026-12-20T11:55:00.000Z' }, { completedAt: '2026-12-10T11:00:00.000Z' }, { status: 'cancelled' }, { status: 'in_progress', completedAt: null }]) {
    const w = world(t, { card }), was = w.text(), r = await w.go();
    assert.deepEqual([r.wrote, r.found, w.text() === was, w.reads.length], [[], [], true, 0]);
  }
  const none = world(t);
  writeFileSync(join(none.dir, 'Garden', 'Garden.md'), '---\nboard: ABC, project Garden\nlog: none\n---\n');
  assert.deepEqual([(await none.go()).wrote, none.lines()], [[], []]);
});

test('without --apply it writes nothing, and says only what is missing', async t => {
  const said = [], w = world(t), was = w.text();
  await w.go({ apply: false, log: x => said.push(x) });
  assert.ok(said.length === 1 && said[0].startsWith('would log ABC-7: - 2026-12-20') && w.text() === was);
  await w.go(); said.length = 0;
  await w.go({ apply: false, log: x => said.push(x) });
  assert.deepEqual(said, []);
});

test('what the record does not say is not made up; words that came with the closing are quoted, with who wrote them', () => {
  const card = { identifier: 'ABC-7', title: 'Plant the hedge', description: '', statusVersion: 4, completedAt: CLOSED }, at = (comments, more = {}) => closingLine({ card: { ...card, ...more.card }, agents, now: NOW, comments, issue: more.issue });
  const old = { authorAgentId: 'agent-1', createdAt: '2026-12-20T10:54:00.000Z', body: 'All done!' };
  assert.match(at([old], { issue: { number: 9, state: 'open', body: '' } }), /\| Plant the hedge \| Closed, with no finish note on the card \| Proof: ABC-7 \| Still open: its issue #9 is still open \|/);
  assert.match(at([old, { authorAgentId: 'agent-2', createdAt: '2026-12-20T11:00:00.120Z', body: 'Closed with #9: "seen" growing.' }]), /\| Closed, with no finish note on the card\. Written with the closing \(Moss\): "Closed with #9: 'seen' growing\." \| Proof: ABC-7 \| Still open: not said on the card \|/);
  // GH-526: proof of a card's own second point is kept, though its issue has only one.
  const own = { card: { description: '## Done when\n1. It is dug.\n2. It is planted.' }, issue: { number: 9, state: 'closed', body: '## Done when\n1. It flowers.' } };
  assert.match(at([{ ...old, body: '- Proof 2: I opened https://github.com/acme/garden/pull/8 and saw the hedge planted' }], own), /Proof: [^|]*pull\/8/);
  const tool = { card: { title: 'A pruning skill' } }, use = { authorAgentId: 'agent-1', createdAt: '2026-12-20T10:50:00.000Z', body: 'In use: opened https://github.com/acme/garden/pull/4 and saw it prune the roses' };
  assert.match(at([], tool), /Still open: the card does not say where it was seen in use \|/);
  assert.match(at([use], tool), /Still open: not said on the card \|/);
  // STA-515: looking only, or marked as research, and no GitHub issue: not asked where it was seen in use.
  assert.match(at([], { card: { title: 'Audit existing tools', description: '## Limits\n- **Looking only.** Change nothing.\n' } }), /Still open: not said on the card \|/);
  assert.match(at([], { card: { title: 'A pruning skill', labels: [{ name: 'research' }] } }), /Still open: not said on the card \|/);
  assert.equal(field('one\ntwo | **three** `four`', 80), 'one two / three four');
});

test('it shows when every closed card was last in its log, and the check rings when that gets old', async t => {
  const w = world(t, { log: null }), good = new Date(NOW - 5 * 60_000).toISOString(), stuck = await w.go({ before: { since: '2026-12-19T00:00:00.000Z', seen: {}, at: good } });
  assert.equal(stuck.logs.at, good, 'a pass with something left over does not count');
  assert.match(stuck.found[0].says, /The last pass with nothing left over was at 20 December 2026, 11:55Z$/);
  writeFileSync(w.path, OLD);
  assert.equal((await w.go({ before: stuck.logs })).logs.at, new Date(NOW).toISOString());
  const status = at => ({ at: new Date(NOW).toISOString(), failures: 0, outOfStep: [], logs: { at } });
  assert.equal(checkStatus(status(good), NOW), null);
  for (const at of [new Date(NOW - 21 * 60_000).toISOString(), null]) assert.match(checkStatus(status(at), NOW), /Closed cards were last all in their projects' logs at/);
});

test('closings written in one pass go in with the newest at the top', async t => {
  const w = world(t), at = (n, h) => ({ ...w.card, id: `c-${n}`, identifier: `ABC-${n}`, completedAt: `2026-12-20T0${h}:00:00.000Z` });
  assert.deepEqual((await w.go({ cards: [at(11, 9), at(12, 3), at(13, 6)] })).wrote, ['ABC-12', 'ABC-13', 'ABC-11']);
  assert.deepEqual(w.text().match(/ABC-1\d/g), ['ABC-11', 'ABC-13', 'ABC-12']);
});
