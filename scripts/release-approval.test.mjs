import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { client } from './ask-a-person.mjs';
import { checkReleaseApproval, releaseQuestion } from './release-approval.mjs';

const sha = 'a'.repeat(40), old = 'b'.repeat(40);
const release = { number: 13, commit: sha, hotfix: false };
const company = 'staple', requester = 'marley', warwick = 'warwick-user';
const approvedAt = '2026-12-31T23:57:41.373Z';
const later = '2027-01-01T00:02:00.000Z', earlier = '2026-12-31T23:41:00.000Z';
const question = (over = {}) => ({
  id: 'release-question', type: 'request_board_approval', companyId: company, requestedByAgentId: requester,
  createdAt: '2026-12-31T23:22:01.123Z', decidedAt: approvedAt, status: 'approved', decidedByUserId: 'warwick-user',
  payload: releaseQuestion(release, sha), ...over,
});
const note = (over = {}) => ({
  id: '2026-12-31-release-13', kind: 'go live', state: 'for that one time', answer: 'yes', date: approvedAt,
  covers: `Release 13, commit ${sha}, goes on the live board.`, proof: '12345678-1234-1234-1234-123456789abc abcdefab-abcd-abcd-abcd-abcdefabcdef', ...over,
});

function fixture(rows, notes = [], overrides = {}, milestone = release) {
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
  return { takenBack, run: () => checkReleaseApproval(milestone, sha, { board, company, requester, warwick, decisions: async () => notes }) };
}

test('GH-619: the running approval reader identifies Warwick’s Staple App answer', async () => {
  const { run, takenBack } = fixture([question()]);
  assert.deepEqual(await run(), { source: 'Staple App approval release-question from Warwick' });
  assert.deepEqual(takenBack, []);
});

test('GH-619: only GPT and Crumpet retain the exact-commit milestone Yes line', async () => {
  for (const who of ['GPT', 'Crumpet']) {
    const yes = `${who}, release chat, 2026-12-31 23:57Z, for ${sha}`;
    const milestone = { ...release, yes };
    assert.match((await fixture([], [], {}, milestone).run()).source, new RegExp(`milestone Yes: line from ${who}`));
    assert.match((await fixture([], [], {}, { ...release, yes: yes.replace(sha, old) }).run()).reason, /different commit/);
    assert.match((await fixture([], [], {}, { ...release, yes: yes.replace(sha, sha.slice(0, 10)) }).run()).reason, /no go-live yes/);
    const laterNo = note({ id: 'no-after-milestone', answer: 'no', state: 'stands', date: later, covers: 'Release 13 stays off live.' });
    assert.match((await fixture([], [laterNo], {}, milestone).run()).reason, /no-after-milestone records a refusal/);
  }
  for (const who of ['Warwick', 'Marley']) {
    const milestone = { ...release, yes: `${who}, release chat, 2026-12-31 23:57Z, for ${sha}` };
    assert.match((await fixture([], [], {}, milestone).run()).reason, /no go-live yes/);
  }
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
    [{ payload: releaseQuestion(release, old) }, /different commit/],
    [{ payload: releaseQuestion({ ...release, number: 12 }, sha) }, /different release/],
    [{ payload: releaseQuestion({ ...release, hotfix: true }, sha) }, /different release/],
  ]) {
    const { run, takenBack } = fixture([question(fields)]);
    assert.match((await run()).reason, expected);
    assert.deepEqual(takenBack, []);
  }
  const { run } = fixture([question()], [], { approval: async () => question({ payload: releaseQuestion(release, old) }) });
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
    [{ proof: 'answered in the Staple App: approval release-question' }, /no verified direct yes/],
    [{ state: 'replaced by 2027-01-01-revoked' }, /no go-live yes/],
    [{ covers: `Release 13, commit ${old}, goes on the live board.` }, /different commit/],
    [{ covers: `Release 12, commit ${sha}, goes on the live board.` }, /different release/],
    [{ covers: `Release 13, commit ${sha}, never goes on the live board.` }, /no go-live yes/],
    [{ covers: `Putting an older version back after Release 13, commit ${sha}, goes on the live board.` }, /no go-live yes/],
  ]) assert.match((await fixture([], [note(fields)]).run()).reason, expected);
});

test('GH-619: a later release refusal overrides a yes from either source', async () => {
  const stop = note({ id: 'hold-13', answer: 'no', state: 'stands', kind: 'direction', date: later,
    covers: 'Hold release 13 until further notice.', words: 'Do not release this one yet.' });
  for (const candidate of [fixture([question()], [stop]), fixture([], [note(), stop])]) {
    assert.match((await candidate.run()).reason, /refusal for this release/);
    assert.deepEqual(candidate.takenBack, []);
  }
  assert.match((await fixture([question()], [note({ ...stop, date: '2026-12-31' })]).run()).reason, /does not say which came last/);
  assert.match((await fixture([question()], [note({ ...stop, date: earlier })]).run()).source, /Staple App/);
  assert.match((await fixture([question()], [note({ ...stop, covers: 'Hold release 12 until further notice.' })]).run()).source, /Staple App/);
  const duplicateQuestion = note({ ...stop, question: 'Release 13 is waiting on an approval link. Should Warwick open it after saying yes?',
    words: 'I have already approved it. I am not opening another link.', covers: 'Warwick does not have to approve something twice.' });
  assert.match((await fixture([], [note(), duplicateQuestion]).run()).source, /decision .*Warwick/);
  assert.match((await fixture([], [note({ date: later }), note({ ...stop, date: earlier })]).run()).source, /decision .*Warwick/);
  const unformed = note({ ...stop, id: 'unclear-note', answer: 'other', words: 'One more thing about this.', covers: 'Release 13' });
  assert.match((await fixture([question()], [unformed]).run()).reason, /unclear-note names this release.*clear answer/);
  const olderQuestion = question({ id: 'earlier-question', status: 'rejected', createdAt: earlier, decidedAt: later });
  const newerQuestion = question({ id: 'later-question', status: 'pending', createdAt: approvedAt });
  assert.match((await fixture([olderQuestion, newerQuestion], [note()]).run()).reason, /earlier-question was answered no/);
});

test('GH-619: a conditional decision is quoted and refused', async () => {
  const conditional = note({ date: later, covers: `Release 13, commit ${sha}, goes on the live board only after Warwick has looked at it.` });
  assert.match((await fixture([], [conditional]).run()).reason, /only after Warwick has looked at it/);
  assert.match((await fixture([question()], [conditional]).run()).reason, /only after Warwick has looked at it/);
  const twoCommits = note({ covers: `Release 13, commit ${sha}, goes on the live board. The other candidate is ${old}.` });
  assert.match((await fixture([], [twoCommits]).run()).reason, /other candidate/);
  const tested = note({ covers: `Release 13, commit ${sha}, goes on the live board once its checks are clean.`, words: 'Release when ready' });
  assert.match((await fixture([], [tested]).run()).reason, /"Release when ready"/);
  assert.match((await fixture([question({ decisionNote: 'Decided via paired phone: test handset' })]).run()).source, /Staple App/);
});

test('GH-619: later App refusals count beyond the exact approval question', async t => {
  for (const [name, fields] of [
    ['asked by another seat', { requestedByAgentId: 'another-seat' }],
    ['worded differently', { payload: { kind: 'release', title: 'Hold Release #13?', summary: 'Keep this off the live board.' } }],
    ['about another commit of this release', { payload: releaseQuestion(release, old) }],
    ['about the commit only', { payload: { kind: 'release', title: 'Hold this candidate?', summary: sha } }],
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

test('GH-619: later register refusals count with different release references', async t => {
  for (const [name, fields, expected] of [
    ['the second release in a list', { question: 'May Releases 12 and 13 go live?' }, /records a refusal/],
    ['a number with a hash', { question: 'May Release #13 go live?' }, /records a refusal/],
    ['the commit only', { question: `May ${sha} go live?` }, /records a refusal/],
    ['a direction to stop asking that names the release', {
      kind: 'direction', question: 'Should this go live?', words: 'No to Release 13, and don’t ask again.',
    }, /names this release but does not give a clear answer/],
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
  const unrelated = question({ id: 'unrelated', status: 'pending', payload: releaseQuestion(release, old) });
  let current = live;
  const requests = [];
  const server = createServer(async (req, res) => {
    requests.push(`${req.method} ${req.url}`);
    assert.equal(req.headers.authorization, 'Bearer fixture-key');
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/agents/me') return res.end(JSON.stringify({ id: requester, companyId: company }));
    if (req.url === '/api/companies/staple/approvals') return res.end(JSON.stringify([current, unrelated]));
    if (req.url === '/api/approvals/release-question') return res.end(JSON.stringify(current));
    if (req.method === 'POST' && req.url === '/api/approvals/release-question/cancel') {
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
    for (let n = 0; n < 2; n++) assert.match((await checkReleaseApproval(release, sha, options)).source, /decision .*Warwick/);
    assert.equal(current.decisionNote, `Already answered in decision ${note().id} (Warwick).`);
    assert.deepEqual(requests.filter(r => r.startsWith('POST')), ['POST /api/approvals/release-question/cancel']);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('GH-619: a seat without withdrawal permission keeps the verified yes and reports the pending question', async () => {
  const pending = question({ status: 'pending' });
  const denied = fixture([pending], [note()], { withdraw: async () => { throw Object.assign(new Error('the board answered HTTP 403'), { status: 403 }); } });
  const result = await denied.run();
  assert.equal(result.source, `decision ${note().id} (Warwick)`);
  assert.match(result.warnings[0], /release-question is still open.*Already answered in decision 2026-12-31-release-13/);
  assert.deepEqual(denied.takenBack, []);
  for (const me of [{ id: 'installer', companyId: company }, { id: requester, companyId: 'another-company' }]) {
    const otherSeat = fixture([pending], [note()], { me: async () => me });
    assert.match((await otherSeat.run()).warnings[0], /release-question is still open/);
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
