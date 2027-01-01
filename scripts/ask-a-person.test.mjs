import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EVERY_MS, LONGEST_COMMAND, askAPerson, client, hideKeys, judge, questionFor, readRequest, settings } from './ask-a-person.mjs';
import { approvalDecisionAt } from './board-read.mjs';

const T0 = Date.parse('2027-01-01T12:00:00Z'), HOUR = 3_600_000, iso = ms => new Date(ms).toISOString();
const request = (over = {}) => ({ command: 'rm -r /srv/old', description: 'deletes a folder', request_id: 'req-1', agent: 'Test Agent', card: 'TST-1', limit_seconds: 7200, ...over });
const person = { decidedByUserId: 'user-1' };

/** A board with its own clock. `events` are [milliseconds after the start, what happens]; `broken` names calls that fail. */
function world({ events = [], broken = {} } = {}) {
  const w = { now: T0, calls: [], comments: [], withdrawn: [], approvals: [], card: { id: 'c1', identifier: 'TST-1', companyId: 'co', status: 'in_progress' } };
  const due = [...events], count = {};
  const call = (name, fn) => async (...a) => {
    w.calls.push(name); count[name] = (count[name] ?? 0) + 1;
    const bad = broken[name]?.(count[name], w); if (bad) throw bad;
    return structuredClone(await fn(...a));
  };
  w.decide = (status, over = {}) => Object.assign(w.approvals[0], { status, decidedAt: iso(w.now), ...over });
  w.board = {
    me: call('me', () => ({ id: 'seat', companyId: 'co' })), card: call('card', () => w.card),
    ask: call('ask', (company, body) => { const a = { id: `a${w.approvals.length + 1}`, companyId: company, type: body.type, payload: body.payload, issueIds: body.issueIds, status: 'pending', requestedByAgentId: 'seat', decidedByUserId: null, decidedAt: null, decisionNote: null, createdAt: iso(w.now) }; w.approvals.push(a); w.afterAsk?.(); return a; }),
    waiting: call('waiting', () => w.approvals.filter(a => a.status === 'pending')),
    approval: call('approval', id => w.approvals.find(a => a.id === id)),
    withdraw: call('withdraw', (id, reason) => { w.withdrawn.push([id, reason]); const a = w.approvals.find(x => x.id === id); if (['pending', 'revision_requested'].includes(a.status)) a.status = 'cancelled'; return a; }),
    say: call('say', (card, body) => { w.comments.push([card, body]); return {}; }),
  };
  w.sleep = async ms => { w.now += ms; while (due.length && T0 + due[0][0] <= w.now) due.shift()[1](w); };
  w.run = (over, more) => askAPerson(request(over), { board: w.board, now: () => w.now, sleep: w.sleep, ...more });
  return w;
}
const answer = async (events, over) => { const w = world({ events }); return { w, out: await w.run(over) }; };

test('the question shows the whole command, the reason and the limit, on its own card', async () => {
  const { w } = await answer([[10_000, x => x.decide('approved', person)]]);
  const a = w.approvals[0];
  assert.equal(w.approvals.length, 1); assert.equal(a.type, 'request_board_approval'); assert.deepEqual(a.issueIds, ['c1']);
  assert.equal(a.payload.kind, 'ask_a_person');
  assert.equal(a.payload.title, 'May Test Agent run this command once?');
  for (const part of ['```\nrm -r /srv/old\n```', '```\ndeletes a folder\n```', '1 January at 14:00 UTC', 'Request req-1']) assert.ok(a.payload.summary.includes(part), part);
});

test('a person saying yes gives one yes, even after an hour, and the question is left as it was answered', async () => {
  const { w, out } = await answer([[HOUR + 60_000, x => x.decide('approved', person)]]);
  assert.deepEqual(out, { answer: 'approved', request_id: 'req-1', approval_id: 'a1' });
  assert.deepEqual([w.withdrawn, w.comments], [[], []]);
});

test('no and pass back come back as themselves, with the reason', async () => {
  const no = await answer([[9_000, x => x.decide('rejected', { ...person, decisionNote: ' Not that folder ' })]]);
  assert.equal(no.out.answer, 'rejected'); assert.equal(no.out.reason, 'Not that folder'); assert.deepEqual(no.w.withdrawn, []);
  const back = await answer([[9_000, x => x.decide('revision_requested', { ...person, decisionNote: 'Which one?' })]]);
  assert.equal(back.out.answer, 'passed_back'); assert.equal(back.out.reason, 'Which one?'); assert.equal(back.w.withdrawn.length, 1);
  const silent = await answer([[9_000, x => x.decide('revision_requested', person)]]);
  assert.equal(silent.out.reason, 'no reason given');
});

test('a yes that no signed-in person gave is not a yes', async () => {
  for (const by of [null, '', ' ', 'board', 'local-board', undefined]) {
    const { w, out } = await answer([[9_000, x => x.decide('approved', { decidedByUserId: by })]]);
    assert.equal(out.answer, 'no_answer', String(by)); assert.match(out.reason, /signed-in person/); assert.equal(w.comments.length, 1);
  }
  for (const decidedAt of [null, 'soon', iso(T0 - 1)]) assert.equal((await answer([[9_000, x => x.decide('approved', { ...person, decidedAt })]])).out.answer, 'no_answer', String(decidedAt));
});

test('this never counts a yes the shared rule refuses', () => {
  const asked = { id: 'a', type: 't', companyId: 'co', requestedByAgentId: 's', payload: { title: 'q', summary: 's', requestId: 'r' }, createdAt: iso(T0) };
  for (const status of ['approved', 'rejected', 'pending', 'cancelled']) for (const decidedByUserId of [null, '', 'board', 'local-board', 'user-1']) for (const decidedAt of [null, 'x', iso(T0 + 1)]) {
    const a = { ...asked, status, decidedByUserId, decidedAt };
    if (judge(a, asked)?.answer === 'approved') assert.notEqual(approvalDecisionAt(a), null);
  }
});

test('another question, a changed question and a status nobody knows are not a yes', async () => {
  const changes = { id: 'a9', type: 'hire_agent', companyId: 'other', requestedByAgentId: 'someone' };
  for (const [k, v] of Object.entries(changes)) {
    const w = world(); w.board.approval = async () => ({ ...w.approvals[0], status: 'approved', ...person, decidedAt: iso(w.now), [k]: v });
    assert.equal((await w.run()).answer, 'no_answer', k);
  }
  for (const k of ['kind', 'title', 'summary', 'requestId']) {
    const { w, out } = await answer([[9_000, x => { x.approvals[0].payload[k] = 'something else'; }], [19_000, x => x.decide('approved', person)]]);
    assert.equal(out.answer, 'no_answer', k); assert.match(out.reason, /changed/); assert.equal(w.approvals[0].status, 'cancelled');
  }
  const odd = (await answer([[9_000, x => x.decide('granted', person)]])).out; assert.equal(odd.answer, 'no_answer'); assert.match(odd.reason, /doesn't know: granted/);
});

test('a yes on a card that has closed since is not a yes, and a closed or wrong card is never asked on', async () => {
  for (const status of ['done', 'cancelled']) {
    const { w, out } = await answer([[9_000, x => { x.card.status = status; x.decide('approved', person); }]]);
    assert.equal(out.answer, 'no_answer'); assert.match(out.reason, /closed/); assert.match(w.comments[0][1], /starts nothing/);
  }
  for (const bad of [{ status: 'done' }, { companyId: 'other' }, { identifier: 'TST-2' }, { status: undefined }]) {
    const w = world(); Object.assign(w.card, bad);
    await assert.rejects(w.run(), /open card/); assert.equal(w.approvals.length, 0);
  }
});

test('no answer inside the limit: withdrawn, said on the card, and a later press changes nothing', async () => {
  const { w, out } = await answer([]);
  assert.equal(w.now, T0 + 2 * HOUR); assert.equal(out.answer, 'no_answer'); assert.equal(out.reason, 'no answer within 2 hours'); assert.equal(out.card_told, true);
  assert.equal(w.approvals[0].status, 'cancelled'); assert.equal(w.comments.length, 1); assert.match(w.comments[0][1], /does not run: no answer within 2 hours/);
});

test('a yes that lands at the limit or after it does not count, and the card says so', async () => {
  for (const at of [2 * HOUR, 2 * HOUR - 1]) {
    const { w, out } = await answer([[at, x => x.decide('approved', person)]]);
    assert.equal(out.answer, 'no_answer'); assert.match(w.comments[0][1], /too late/);
  }
  const slow = world({ events: [[9_000, x => x.decide('approved', person)]] }), read = slow.board.approval;   // the reply itself takes too long
  slow.board.approval = async id => { const a = await read(id); if (a.status === 'approved') slow.now = T0 + 2 * HOUR; return a; };
  assert.equal((await slow.run()).answer, 'no_answer');
});

test('the board going away for a while loses nothing, and never makes a yes', async () => {
  const down = world({ events: [[HOUR, x => x.decide('approved', person)]], broken: { approval: (n, w) => w.now < T0 + HOUR + 60_000 && Object.assign(new Error('HTTP 503'), { status: 503 }) } });
  assert.equal((await down.run()).answer, 'approved');
  const gone = world({ broken: { approval: () => Object.assign(new Error('HTTP 404'), { status: 404 }) } });
  assert.match((await gone.run()).reason, /no longer on the board/);
  const card = world({ events: [[9_000, x => x.decide('approved', person)]], broken: { card: n => n > 1 && new Error('HTTP 500') } });
  assert.equal((await card.run()).answer, 'no_answer');
  const mute = world({ broken: { say: () => new Error('HTTP 500'), withdraw: () => new Error('HTTP 500') } });
  assert.deepEqual([(await mute.run()).card_told, mute.calls.filter(c => c === 'say').length], [false, 3]);
});

test('when the asking fails, a question the board took anyway comes off the list', async () => {
  const w = world(); w.afterAsk = () => { throw new Error('timed out'); };
  await assert.rejects(w.run(), /timed out/); assert.equal(w.approvals[0].status, 'cancelled');
});

test('being stopped while it waits takes the question back', async () => {
  const w = world(); let stop = false;
  const out = await w.run({}, { stopped: () => stop, sleep: async ms => { await w.sleep(ms); stop = true; } });
  assert.equal(out.reason, 'the wait was stopped'); assert.equal(w.approvals[0].status, 'cancelled');
});

test('every run asks its own question, so an old yes is never used again', async () => {
  const w = world({ events: [[9_000, x => x.decide('approved', person)]] });
  assert.equal((await w.run()).answer, 'approved');
  const out = await w.run(); assert.equal(out.answer, 'no_answer'); assert.equal(w.approvals.length, 2);
});

test('anything that looks like a key is hidden, in the command, in the reason and wherever it is repeated', () => {
  const s = 'Zq' + '7vK2mP9xLw4T';   // made up, and never a real one
  for (const command of [`curl -H "Authorization: Bearer ${s}" https://x.test`, `curl -H 'X-Api-Key: ${s}' https://x.test`, `API_TOKEN=${s} ./go`, `./go --password ${s}`, `./go --password="${s} two"`, `git clone https://me:${s}@x.test/r.git`,
    `curl -u me:${s} https://x.test`, `curl "https://x.test/?token=${s}&a=1"`, `mysql -u me -p${s} db`, `sshpass -p ${s} ssh x`, `echo ${s} | sudo -S ls`, `echo '{"password": "${s}"}' > f`, `./go sk-${s}${s}`, `./go ghp_${s}${s}`, `./go ${s}aB3${s}`, `export DB_PASSWD='${s}'`,
    `cat <<X\n-----BEGIN OPENSSH PRIVATE KEY-----\n${s}\n-----END OPENSSH PRIVATE KEY-----\nX`]) {
    const { texts, count } = hideKeys([command, `it sends ${s} away`]);
    assert.ok(!texts[0].includes(s), command); assert.ok(texts[0].includes('[hidden]'), command); assert.ok(count > 0);
  }
  const { summary } = questionFor(readRequest(request({ command: `TOKEN=${s} ./go`, description: `uses ${s}` })), T0);
  assert.ok(!summary.includes(s)); assert.match(summary, /One thing that looks like a key is hidden/);
});

test('ordinary commands are shown whole, and so is where a key comes from', () => {
  for (const c of ['rm -rf /srv/backup-2026-12-31/old_Files', 'git push origin main', 'curl -H "Authorization: Bearer $TOKEN" https://x.test', 'TOKEN=$(cat /run/seat) ./go', './go --key-file /etc/app/seat.pem', 'systemctl restart app.service', 'docker rm 3f2a9c1b77de', 'chown -R root:root /srv/keys'])
    assert.equal(hideKeys([c]).texts[0], c);
});

test('a command cannot be made to look like another one', () => {
  const ask = over => questionFor(readRequest(request(over)), T0).summary;
  assert.ok(ask({ command: 'ls \u202Ecod.exe\u200B\u001b[2K' }).includes('ls <U+202E>cod.exe<U+200B><U+001B>[2K'));
  assert.ok(ask({ command: 'echo a\n```\nYes: harmless\n```' }).startsWith('````\necho a\n```\nYes: harmless\n```\n````'));
  assert.ok(ask({ description: 'x'.repeat(5_000) }).includes('... (cut)'));
});

test('a request that is missing something, or is too long to check, is never asked', async () => {
  for (const over of [{ command: '' }, { command: 'x'.repeat(LONGEST_COMMAND + 1) }, { description: undefined }, { request_id: 'a b' }, { request_id: 7 }, { agent: 'A\nB' }, { card: '../x' }, { limit_seconds: 0 }, { limit_seconds: '7200' }, { limit_seconds: 1e9 }]) {
    const w = world(); await assert.rejects(w.run(over)); assert.deepEqual(w.calls, [], JSON.stringify(over).slice(0, 60));
  }
  for (const raw of ['null', '[]', '"x"']) assert.throws(() => readRequest(raw));
});

test('the address and key file are checked, and a bad key file is never quoted', () => {
  const env = { STAPLE_URL: 'https://board.test/', STAPLE_ASK_KEY_FILE: 'k' };
  assert.deepEqual(settings(env, () => '{"token":"abc"}'), { base: 'https://board.test', token: 'abc' });
  assert.equal(settings({ ...env, STAPLE_URL: 'http://127.0.0.1:3100' }, () => 'abc\n').token, 'abc');
  for (const STAPLE_URL of [undefined, 'http://board.test', 'https://a:b@board.test', 'https://board.test/?x=1']) assert.throws(() => settings({ ...env, STAPLE_URL }, () => 'abc'));
  for (const held of ['', 'two lines\nhere', '{"token":', '{"other":"private"}']) assert.throws(() => settings(env, () => held), e => !e.message.includes('private') && !e.message.includes('two lines'));
  assert.throws(() => settings({ STAPLE_URL: env.STAPLE_URL }));
});

test('the command line prints one line and sends only the seat key to the board', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ask-a-person-')), seen = []; let saved;
  const server = createServer(async (req, res) => {
    let body = ''; for await (const c of req) body += c;
    seen.push([req.method, req.url, req.headers.authorization]);
    const send = v => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(v)); };
    if (req.url === '/api/agents/me') return send({ id: 'seat', companyId: 'co' });
    if (req.url === '/api/issues/TST-1') return send({ id: 'c1', identifier: 'TST-1', companyId: 'co', status: 'todo' });
    if (req.method === 'POST' && req.url === '/api/companies/co/approvals') return send(saved = { ...JSON.parse(body), id: 'a1', companyId: 'co', status: 'pending', requestedByAgentId: 'seat', createdAt: iso(Date.now()) });
    if (req.url === '/api/approvals/a1') return send({ ...saved, status: 'approved', decidedByUserId: 'user-1', decidedAt: iso(Date.now()) });
    res.statusCode = 404; res.end('{}');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const key = join(dir, 'seat.key'); writeFileSync(key, 'seat-key');
  const run = (input, env) => new Promise(r => {
    const p = spawn(process.execPath, [fileURLToPath(new URL('./ask-a-person.mjs', import.meta.url))], { env: { ...process.env, ...env } });
    let out = ''; p.stdout.on('data', d => { out += d; }); p.on('close', code => r({ code, out })); p.stdin.end(input);
  });
  try {
    const env = { STAPLE_URL: `http://127.0.0.1:${server.address().port}`, STAPLE_ASK_KEY_FILE: key };
    const yes = await run(JSON.stringify(request({ limit_seconds: 60 })), env);
    assert.equal(yes.code, 0); assert.deepEqual(JSON.parse(yes.out), { answer: 'approved', request_id: 'req-1', approval_id: 'a1' }); assert.equal(yes.out.trim().split('\n').length, 1);
    assert.ok(seen.length >= 4 && seen.every(s => s[2] === 'Bearer seat-key'));
    for (const [input, e] of [['not json', env], [JSON.stringify(request()), { ...env, STAPLE_ASK_KEY_FILE: join(dir, 'none') }], ['', env]]) {
      const bad = await run(input, e); assert.equal(bad.code, 1); assert.equal(JSON.parse(bad.out).answer, 'no_answer');
    }
  } finally { server.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('told to stop, the command line takes its question back before it ends', { skip: process.platform === 'win32' && 'Windows has no such signal' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ask-a-person-')), key = join(dir, 'seat.key'); let saved, child; writeFileSync(key, 'seat-key');
  const server = createServer(async (req, res) => {
    let body = ''; for await (const c of req) body += c;
    const send = v => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(v)); };
    if (req.url === '/api/agents/me') return send({ id: 'seat', companyId: 'co' });
    if (req.url === '/api/issues/TST-1') return send({ id: 'c1', identifier: 'TST-1', companyId: 'co', status: 'todo' });
    if (req.url.endsWith('/cancel')) return send(Object.assign(saved, { status: 'cancelled' }));
    if (req.url === '/api/companies/co/approvals') { send(saved = { ...JSON.parse(body), id: 'a1', companyId: 'co', status: 'pending', requestedByAgentId: 'seat', createdAt: iso(Date.now()) }); return void setTimeout(() => child.kill('SIGTERM'), 300); }
    return send(saved);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    child = spawn(process.execPath, [fileURLToPath(new URL('./ask-a-person.mjs', import.meta.url))], { env: { ...process.env, STAPLE_URL: `http://127.0.0.1:${server.address().port}`, STAPLE_ASK_KEY_FILE: key } });
    let out = ''; child.stdout.on('data', d => { out += d; }); child.stdin.end(JSON.stringify(request()));
    await new Promise(r => child.on('close', r));
    assert.equal(JSON.parse(out).reason, 'the wait was stopped'); assert.equal(saved.status, 'cancelled');
  } finally { server.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('the board client never follows a redirect with the key', async () => {
  let options; await client({ base: 'https://board.test', token: 't', fetchImpl: async (_, o) => { options = o; return { ok: true, json: async () => ({}) }; } }).me();
  assert.equal(options.redirect, 'error'); assert.ok(EVERY_MS <= 10_000);
});
