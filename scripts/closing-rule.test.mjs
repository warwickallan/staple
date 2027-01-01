// GH-443: what a closing note says is still off. Every card and sentence here is made up, in the shape of real ones.
import assert from 'node:assert/strict';
import test from 'node:test';
import { closingTexts, hasWords, leftOff, live, saysOff, whyNotClosed } from './closing-rule.mjs';

test('it hears that something is still off, and not what a thing does when it is, a wait for the check, a quote or code', () => {
  for (const yes of ["It stays off until the board's settings turn it on.", 'The doorbell is off on purpose.', 'Not live yet.', 'Links to them are not live.', "What's left is the go-live yes, for Tuesday.", 'Left before the go-live request: two checks.', 'It is merged but not switched on.', "It hasn't been installed.", 'It now waits for the new disk.', 'Waiting on Moss: the key.', 'Built. It’s switched off for now.', 'It is **not in use**.']) assert.equal(saysOff(yes).length, 1, yes);
  for (const no of ['All of it is live.', 'It says so when it is switched off.', 'The list shows what waits on Warwick.', 'The switch can be turned off.', 'It waits for the check and the merge.', '> It stays off.', 'The word `not live` is found.', 'He wrote "not live yet" on it.', 'The name stays off GitHub.', 'It was off last week.', 'Signed off by Moss.', 'A one-off job.', '']) assert.deepEqual(saysOff(no), [], no);
});
test('naming the card answers it, on the same line or on its own; the card itself, a cancelled one and one that is not there do not', () => {
  const cards = [{ identifier: 'STA-1', status: 'todo' }, { identifier: 'STA-2', status: 'todo' }, { identifier: 'STA-3', status: 'cancelled' }], off = (...texts) => leftOff({ id: 'STA-1', texts, counts: live(cards) });
  assert.equal(off('Not live yet. STA-2 switches it on.'), null); assert.equal(off('Not live yet.', 'Switched on by: STA-2'), null); assert.equal(off('Not live yet; the other board has it, GAR-7.'), null);
  for (const bad of ['Not live yet, STA-1.', 'Not live yet, STA-3 does it.', 'Not live yet, STA-9 does it.', 'Not live yet.\nSwitched on by: nobody needed', 'Not live yet.\nSTA-2 is about something else.']) assert.ok(off(bad), bad);
  assert.equal(off('Not live yet.\n**Switched on by:** nobody needed, it is a note'), null);
});
test('only what was written around the closing counts, and one comment is the same as a list of one', () => {
  const c = (body, minute, x = {}) => ({ body, createdAt: new Date(Date.UTC(2026, 0, 1, 12, minute)).toISOString(), ...x }), at = Date.UTC(2026, 0, 1, 12, 30);
  assert.deepEqual(closingTexts([c('old', 1), c('before', 25), c('with it', 30), c('just after', 34), c('later', 50)], at), ['just after', 'with it', 'before']); assert.deepEqual(closingTexts([c('one', 1), c('gone', 2, { deletedAt: 'x' }), c(' ', 3)]), ['one']);
  assert.deepEqual([hasWords(c('x', 1)), hasWords([c('x', 1)]), hasWords([]), hasWords(null), hasWords([c('', 1)])], [true, true, false, false, false]); assert.deepEqual(closingTexts(c('x', 1)), ['x']);
  const card = { identifier: 'STA-1' }; assert.match(whyNotClosed({ card, comments: [], elsewhere: [] }), /nothing is written/); assert.equal(whyNotClosed({ card, comments: [], elsewhere: ['Seen working.'] }), null); assert.equal(whyNotClosed({ card, comments: [] }), null, 'not looked is not the same as nothing there');
});

test('a wait is over once somebody writes after it; "not live" is not', () => {
  const at = min => new Date(Date.parse('2026-12-20T10:00:00Z') + min * 60_000).toISOString(), card = { identifier: 'STA-1' }, cards = [card];
  const why = (first, last) => whyNotClosed({ card, cards, comments: [{ body: first, createdAt: at(0) }, { body: last, createdAt: at(2) }], closedAt: Date.parse(at(3)) });
  assert.equal(why('Not stuck, waiting on one answer from Moss.', 'Closing, on a yes from Moss.'), null);
  assert.match(why('Built. Not live yet.', 'Closing.'), /still off/); assert.match(why('Built.', 'This waits on Moss.'), /still off/);
});
test('GH-620: a line that only says how something was tried is not taken for one that is off, and one that says it is off still is', () => {
  for (const no of ['Through the same code, not live:', '- **Through the same code, not live:**', 'Tested on a practice board, not live.', 'We ran all of it against the test copy, not on live.', '- **Left off, all 5 that should be:** carried out; named and fully proved.']) assert.deepEqual(saysOff(no), [], no);
  for (const yes of ['Staged and backed up, not live.', 'Through the same code, not live yet.', 'Built on the same code, not live.', 'Merged on the same code, not live.', 'It is on the practice board, not live.', 'Through the same code, not live until Moss installs it.', 'Finished and merged, not live.', 'Tested on the test copy, not live: it is switched off.', 'Left off, and somebody should turn it on.', 'Left off until Moss is back.', 'It goes through the same code, and is not live.', 'Left off, all 5 that should be, and the pump is switched off.']) assert.equal(saysOff(yes).length, 1, yes);
});
