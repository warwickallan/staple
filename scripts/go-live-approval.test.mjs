import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { client } from './ask-a-person.mjs';
import { answeredYes, changeQuestion, checkGoLiveApproval } from './go-live-approval.mjs';

const change = { number: 13, needs: ['who can do what'] }, other = { ...change, needs: ['the database'] };
const SAYS = 'PR 13 goes on the live Staple board. It changes who can do what.';
const company = 'staple', requester = 'marley', warwick = 'warwick-user';
const approvedAt = '2026-12-31T23:57:41.373Z';
const later = '2027-01-01T00:02:00.000Z', earlier = '2026-12-31T23:41:00.000Z';
const question = (over = {}) => ({
  id: 'change-question', type: 'request_board_approval', companyId: company, requestedByAgentId: requester,
  createdAt: '2026-12-31T23:22:01.123Z', decidedAt: approvedAt, status: 'approved', decidedByUserId: 'warwick-user',
  payload: changeQuestion(change), ...over,
});
const note = (over = {}) => ({
  id: '2026-12-31-pr-13', kind: 'go live', state: 'for that one time', answer: 'yes', date: approvedAt,
  covers: SAYS, proof: '12345678-1234-1234-1234-123456789abc abcdefab-abcd-abcd-abcd-abcdefabcdef', ...over,
});

function fixture(rows, notes = [], overrides = {}, asked = change) {
  const takenBack = [], byId = new Map(rows.map(a => [a.id, a]));
  const board = {
    me: async () => ({ id: requester, companyId: company }),
    approvals: async id => { assert.equal(id, company); return [...byId.values()]; },
    approval: async id => byId.get(id),
    withdraw: async (id, reason) => {
      takenBack.push({ id, reason });
      const withdrawn = { ...byId.get(id), status: 'cancelled', decisionNote: reason };
      byId.set(id, withdrawn);
      return withdrawn;
    },
    ...overrides,
  };
  return { takenBack, run: () => checkGoLiveApproval(asked, { board, company, requester, warwick, decisions: async () => notes }) };
}

test('GH-619: the running approval reader identifies Warwick’s Staple App answer', async () => {
  const { run, takenBack } = fixture([question()]);
  assert.deepEqual(await run(), { source: 'Staple App approval change-question from Warwick' });
  assert.deepEqual(takenBack, []);
});

test('GH-639: the question names one change and what it needs a yes for, and nothing about a release', () => {
  assert.deepEqual(changeQuestion({ number: 628, needs: ['who can do what'] }), { title: 'May PR 628 go live?', summary: 'PR 628 goes on the live Staple board. It changes who can do what.' });
  assert.match(changeQuestion({ number: 7, needs: ['the database', 'packages', 'who can do what'] }).summary, /It changes the database, packages and who can do what\.$/);
});

test('GH-639: a yes covers only what it named, so a new kind of change needs its own', async () => {
  const both = { ...change, needs: ['who can do what', 'the database'] };
  assert.match((await fixture([question()], [], {}, both).run()).reason, /does not cover everything this change now needs/);
  assert.match((await fixture([], [note()], {}, both).run()).reason, /does not cover everything this change now needs/);
  assert.match((await fixture([question({ payload: changeQuestion(both) })]).run()).source, /Staple App/, 'a wider yes covers less');
  const asked = question(); asked.payload.summary += '\nOnly a person can answer.';
  assert.match((await fixture([asked]).run()).source, /Staple App/, 'the plain words under the line are the asker\'s own');
  await assert.rejects(fixture([question()], [], {}, { number: 13, needs: [] }).run(), /needs a yes for/);
});

test('GH-639: a plain question counts, if it names the change and what it changes', async () => {
  const ask = (title, summary) => fixture([question({ payload: { title, summary } })]).run();
  const plain = 'This is one change by itself (PR 13). Today more than you could answer it. I ask because it changes who can answer. Yes: it goes live by itself once another agent has checked it.';
  assert.match((await ask('May the change that lets only a signed-in person answer go live?', plain)).source, /Staple App/);
  const two = 'Your browser gets its own key for that. Yes covers the key and both changes (PRs 12 and 13) going live by themselves.';
  assert.match((await ask("May JARVIS's screen save your answers?", two)).source, /Staple App/, 'one question may cover two changes that only work together');
  for (const [title, summary, why] of [
    ['May it go live?', 'It changes who can answer.', /no go-live yes/],
    ['May it go live?', `${plain.replace('PR 13', 'PR 12')} PR 13 comes later.`, /no go-live yes/],
    ['May PR 13 wait?', 'It changes who can answer.', /no go-live yes/],
    ['May PR 13 go live?', "It doesn't change who can answer.", /does not cover everything/],
    ['May PR 13 go live?', 'It is quicker.', /does not cover everything/],
  ]) assert.match((await ask(title, summary)).reason, why, summary);
});

test("GH-639: the list's copy of the App's yes is not a second, unclear answer", async () => {
  const copy = id => note({ kind: 'direction', state: 'stands', words: 'Yes (pressed, with nothing typed)', covers: 'The key, and PRs 12 and 13 going live by themselves', proof: `answered in the Staple App: approval ${id}` });
  assert.match((await fixture([question()], [copy('change-question')]).run()).source, /Staple App/);
  assert.match((await fixture([question()], [copy('another-question')]).run()).reason, /does not give a clear answer/);
});

test('GH-639: the question Warwick said yes to is found for the checker to read', () => {
  const asked = note({ question: 'May only a signed-in person answer?', covers: 'PR 13 going live by itself. It changes who can answer' });
  assert.deepEqual(answeredYes(13, [asked, note({ ...asked, answer: 'no' }), note({ ...asked, state: 'replaced by x' }), note({ ...asked, covers: 'PR 13 is merged' })]), ['May only a signed-in person answer?\nIt covers: PR 13 going live by itself. It changes who can answer']);
  assert.deepEqual(answeredYes(12, [asked]), []);
});

test('GH-619: only GPT and Crumpet may say yes on the PR, for this change', async () => {
  for (const who of ['GPT', 'Crumpet']) {
    const yes = `${who}, a chat, 2026-12-31 23:57Z, for PR 13: who can do what`, asked = { ...change, yes };
    assert.match((await fixture([], [], {}, asked).run()).source, new RegExp(`PR's Yes: line from ${who}`));
    for (const wrong of [yes.replace('PR 13', 'PR 12'), yes.replace('who can do what', 'the database')]) assert.match((await fixture([], [], {}, { ...change, yes: wrong }).run()).reason, /doesn't cover this change/);
    assert.match((await fixture([], [], {}, { ...change, yes: yes.replace('a chat', 'a chat, only after Warwick looks') }).run()).reason, /contains a condition/);
    assert.match((await fixture([], [], {}, { ...change, yes: yes.replace(': who can do what', '') }).run()).reason, /no go-live yes/);
    const laterNo = note({ id: 'no-after-yes', answer: 'no', state: 'stands', date: later, covers: 'PR 13 stays off live.' });
    assert.match((await fixture([], [laterNo], {}, asked).run()).reason, /no-after-yes records a refusal/);
  }
  for (const who of ['Warwick', 'Marley']) assert.match((await fixture([], [], {}, { ...change, yes: `${who}, a chat, 2026-12-31 23:57Z, for PR 13: who can do what` }).run()).reason, /no go-live yes/);
});

test('GH-619: each non-approval has a plain refusal', async () => {
  for (const [fields, expected] of [
    [{ decidedByUserId: 'board' }, /signed-in person/],
    [{ decidedByUserId: requester }, /did not come from Warwick/],
    [{ decidedByUserId: 'other-human' }, /did not come from Warwick/],
    [{ decidedByUserId: 'gpt-user' }, /did not come from Warwick/],
    [{ decidedAt: '2026-12-30T23:57:41.373Z' }, /signed-in person/],
    [{ decisionNote: 'Yes, but not until tonight.' }, /"Yes, but not until tonight\."/],
    [{ decisionNote: 'Yes' }, /contains words somebody must read: "Yes"/],
    [{ status: 'cancelled' }, /withdrawn/],
    [{ status: 'revision_requested' }, /passed back/],
    [{ status: 'rejected' }, /answered no/],
    [{ status: 'pending' }, /waiting/],
    [{ payload: changeQuestion(other) }, /does not cover everything/],
    [{ payload: changeQuestion({ ...change, number: 12 }) }, /no go-live yes/],
  ]) {
    const { run, takenBack } = fixture([question(fields)]);
    assert.match((await run()).reason, expected);
    assert.deepEqual(takenBack, []);
  }
  const { run } = fixture([question()], [], { approval: async () => question({ payload: changeQuestion(other) }) });
  assert.match((await run()).reason, /changed after it was asked/);
});

test('GH-619: a verified, exact decision is sufficient and identifies its note', async () => {
  const { run } = fixture([], [note()]);
  assert.deepEqual(await run(), { source: `decision ${note().id} (Warwick)` });
  const recorded = note({ proof: 'recorded by GPT from ChatGPT, not read in the chat: comment abcdefab-abcd-abcd-abcd-abcdefabcdef' });
  assert.match((await fixture([], [recorded]).run()).source, /Warwick, recorded by GPT/);
  for (const [fields, expected] of [
    [{ answer: 'no' }, /records a refusal/],
    [{ proof: 'quoted by an agent' }, /no verified direct yes/],
    [{ proof: 'quoted by Crumpet, not read in the chat: comment abcdefab-abcd-abcd-abcd-abcdefabcdef' }, /no verified direct yes/],
    [{ proof: 'answered in the Staple App: approval change-question' }, /no verified direct yes/],
    [{ state: 'replaced by 2027-01-01-revoked' }, /no go-live yes/],
    [{ covers: SAYS.replace('who can do what', 'packages') }, /does not cover everything/],
    [{ covers: SAYS.replace('13', '12') }, /no go-live yes/],
    [{ covers: SAYS.replace('goes', 'never goes') }, /no go-live yes/],
    [{ covers: `Putting an older version back after ${SAYS}` }, /no go-live yes/],
  ]) assert.match((await fixture([], [note(fields)]).run()).reason, expected);
});

test('GH-619: a later refusal of this change overrides a yes from either source', async () => {
  const stop = note({ id: 'hold-13', answer: 'no', state: 'stands', kind: 'direction', date: later,
    covers: 'Hold PR 13 until further notice.', words: 'Do not release this one yet.' });
  for (const candidate of [fixture([question()], [stop]), fixture([], [note(), stop])]) {
    assert.match((await candidate.run()).reason, /refusal for this change/);
    assert.deepEqual(candidate.takenBack, []);
  }
  assert.match((await fixture([question()], [note({ ...stop, date: '2026-12-31' })]).run()).reason, /does not say which came last/);
  assert.match((await fixture([question()], [note({ ...stop, date: earlier })]).run()).source, /Staple App/);
  assert.match((await fixture([question()], [note({ ...stop, covers: 'Hold PR 12 until further notice.' })]).run()).source, /Staple App/);
  const duplicateQuestion = note({ ...stop, question: 'PR 13 is waiting on an approval link. Should Warwick open it after saying yes?',
    words: 'I have already approved it. I am not opening another link.', covers: 'Warwick does not have to approve something twice.' });
  assert.match((await fixture([], [note(), duplicateQuestion]).run()).source, /decision .*Warwick/);
  assert.match((await fixture([], [note({ date: later }), note({ ...stop, date: earlier })]).run()).source, /decision .*Warwick/);
  const unformed = note({ ...stop, id: 'unclear-note', answer: 'other', words: 'One more thing about this.', covers: 'PR 13' });
  assert.match((await fixture([question()], [unformed]).run()).reason, /unclear-note names this change.*clear answer/);
  const olderQuestion = question({ id: 'earlier-question', status: 'rejected', createdAt: earlier, decidedAt: later });
  const newerQuestion = question({ id: 'later-question', status: 'pending', createdAt: approvedAt });
  assert.match((await fixture([olderQuestion, newerQuestion], [note()]).run()).reason, /earlier-question was answered no/);
});

test('GH-619: a conditional decision is quoted and refused', async () => {
  const conditional = note({ date: later, covers: SAYS.replace('board.', 'board only after Warwick has looked at it.') });
  assert.match((await fixture([], [conditional]).run()).reason, /only after Warwick has looked at it/);
  assert.match((await fixture([question()], [conditional]).run()).reason, /only after Warwick has looked at it/);
  const tested = note({ covers: SAYS.replace('board.', 'board once its checks are clean.'), words: 'Release when ready' });
  assert.match((await fixture([], [tested]).run()).reason, /"Release when ready"/);
  assert.match((await fixture([question({ decisionNote: 'Decided via paired phone: test handset' })]).run()).source, /Staple App/);
});

test('GH-619: later App refusals count beyond the exact approval question', async t => {
  for (const [name, fields] of [
    ['asked by another seat', { requestedByAgentId: 'another-seat' }],
    ['worded differently', { payload: { title: 'Hold PR #13?', summary: 'Keep this off the live board.' } }],
    ['about another part of this change', { payload: changeQuestion(other) }],
    ['passed back on an older question', { status: 'revision_requested', createdAt: earlier }],
  ]) {
    await t.test(name, async () => {
      const refusal = question({ id: 'later-refusal', status: 'rejected', createdAt: approvedAt, decidedAt: later, ...fields });
      const yes = question({ createdAt: '2026-12-31T23:50:00.000Z' });
      const candidate = fixture([yes, refusal], [note()]);
      assert.match((await candidate.run()).reason, /later-refusal was answered no or passed back/);
      assert.deepEqual(candidate.takenBack, []);
      const earlierRefusal = { ...refusal, decidedAt: '2026-12-31T23:55:00.000Z' };
      assert.match((await fixture([yes, earlierRefusal], [note()]).run()).source, /Warwick/);
    });
  }
});

test('GH-619: later register refusals count with different ways of naming the change', async t => {
  for (const [name, fields, expected] of [
    ['the second in a list', { question: 'May PRs 12 and 13 go live?' }, /records a refusal/],
    ['a number with a hash', { question: 'May #13 go live?' }, /records a refusal/],
    ['in full', { question: 'May pull request 13 go live?' }, /records a refusal/],
    ['a direction to stop asking that names the change', {
      kind: 'direction', question: 'Should this go live?', words: 'No to PR 13, and don’t ask again.',
    }, /names this change but does not give a clear answer/],
  ]) {
    await t.test(name, async () => {
      const laterNo = note({ id: 'later-register-refusal', answer: 'no', state: 'stands', date: later, covers: 'Keep this off live.', ...fields });
      const candidate = fixture([question()], [laterNo]);
      const result = await candidate.run();
      assert.match(result.reason, /later-register-refusal/);
      assert.match(result.reason, expected);
      assert.deepEqual(candidate.takenBack, []);
    });
  }
});

test('GH-619: chat yes with a wait or a negated time is quoted and refused', async t => {
  for (const words of ['Yes but wait till tonight', 'Yes, not tonight though']) {
    await t.test(words, async () => {
      const result = await fixture([question()], [note({ date: later, words })]).run();
      assert.equal(result.reason, `decision ${note().id} contains words somebody must read: ${JSON.stringify(words)}`);
    });
  }
});

test('GH-619: the existing board client takes back the matching open question and leaves unrelated ones alone', async () => {
  const live = question({ status: 'pending' });
  const unrelated = question({ id: 'unrelated', status: 'pending', payload: changeQuestion({ ...change, number: 12 }) });
  let current = live;
  const requests = [];
  const server = createServer(async (req, res) => {
    requests.push(`${req.method} ${req.url}`);
    assert.equal(req.headers.authorization, 'Bearer fixture-key');
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/agents/me') return res.end(JSON.stringify({ id: requester, companyId: company }));
    if (req.url === '/api/companies/staple/approvals') return res.end(JSON.stringify([current, unrelated]));
    if (req.url === '/api/approvals/change-question') return res.end(JSON.stringify(current));
    if (req.method === 'POST' && req.url === '/api/approvals/change-question/cancel') {
      let body = '';
      for await (const part of req) body += part;
      current = { ...live, status: 'cancelled', decisionNote: JSON.parse(body).reason };
      return res.end(JSON.stringify(current));
    }
    res.writeHead(404).end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const board = client({ base: `http://127.0.0.1:${server.address().port}`, token: 'fixture-key' });
    const options = { board, company, requester, warwick, decisions: async () => [note()] };
    for (let n = 0; n < 2; n++) assert.match((await checkGoLiveApproval(change, options)).source, /decision .*Warwick/);
    assert.equal(current.decisionNote, `Already answered in decision ${note().id} (Warwick).`);
    assert.deepEqual(requests.filter(r => r.startsWith('POST')), ['POST /api/approvals/change-question/cancel']);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('GH-619: a seat without withdrawal permission keeps the verified yes and reports the pending question', async () => {
  const pending = question({ status: 'pending' });
  const denied = fixture([pending], [note()], { withdraw: async () => { throw Object.assign(new Error('the board answered HTTP 403'), { status: 403 }); } });
  const result = await denied.run();
  assert.equal(result.source, `decision ${note().id} (Warwick)`);
  assert.match(result.warnings[0], /change-question is still open.*Already answered in decision 2026-12-31-pr-13/);
  assert.deepEqual(denied.takenBack, []);
  for (const me of [{ id: 'installer', companyId: company }, { id: requester, companyId: 'another-company' }]) {
    const otherSeat = fixture([pending], [note()], { me: async () => me });
    assert.match((await otherSeat.run()).warnings[0], /change-question is still open/);
    assert.deepEqual(otherSeat.takenBack, []);
  }
  for (const status of [403, 409]) {
    let readings = 0;
    const race = fixture([pending], [note()], {
      approval: async () => ++readings <= 2 ? pending : { ...pending, status: 'revision_requested' },
      withdraw: async () => { throw Object.assign(new Error('already answered'), { status }); },
    });
    assert.match((await race.run()).reason, /passed back/);
  }
});
