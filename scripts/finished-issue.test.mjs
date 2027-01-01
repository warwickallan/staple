// GH-526: a card finished with proof for every point closes its own GitHub issue, and nothing else does.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acceptedFinish, parseFinishPoints, runFinish } from './brief.mjs';
import { boardClient, branchReader, nextStatus, pass, report } from './board-sync.mjs';

const S = 'warwickallan/staple', M = 'FusionOSv2/mabel', C = 'FusionOSv2/cap', B = 'FusionOSv2/brain', repos = [S, M, C], T0 = Date.parse('2026-12-29T12:00:00Z');
const BODY = '**Outcome:** a green shed\n\n## Done when\n1. The shed is green.\n2. The gate shuts.\n\n## Limits\nNo pink.\n', PROOFS = '- Proof 1: I opened https://example.com/shed.png and saw a green shed\n- Proof 2: I ran the gate check in work/gate.txt and saw it shut';
const AGENTS = [{ id: 'fern', name: 'Fern' }, { id: 'moss', name: 'Moss' }];

/** A board and a GitHub that keep what they are given. Card A is for staple#5. */
function world({ body = BODY, proofs = PROOFS, repo = S } = {}) {
  let tick = 0; const at = () => new Date(T0 + ++tick * 60_000).toISOString(), link = (r, n) => `https://github.com/${r}/issues/${n}\n`;
  const card = (id, r, n, x = {}) => ({ id, identifier: id, title: id, description: link(r, n), status: 'in_progress', parentId: null, assigneeAgentId: 'fern', assigneeUserId: null, projectId: 'p1', companyId: 'co', updatedAt: at(), ...x });
  const issue = (number, x = {}) => ({ number, title: `Issue ${number}`, state: 'open', state_reason: null, labels: [], body: '', ...x });
  const w = { writes: [], gh: [], log: [], issues: { [S]: [issue(900)], [M]: [issue(901)], [C]: [issue(902)] }, prs: {}, notes: { A: [] }, activity: { A: [] }, talk: [], failBoard: null, failGh: null,
    cards: [card('A', repo, 5), card('X1', S, 900, { status: 'backlog' }), card('X2', M, 901, { status: 'backlog' }), card('X3', C, 902, { status: 'backlog' })], card, link };
  w.issues[repo].push(issue(5, { body })); w.issue = () => w.issues[repo].find(i => i.number === 5); w.A = w.cards[0];
  w.say = (text, by = 'fern', x = {}) => w.notes.A.push({ id: `c${tick}`, body: text, authorAgentId: by, createdAt: at(), ...x });
  w.move = (status) => { w.activity.A.push({ createdAt: at(), details: { status, _previous: { status: w.A.status } } }); w.A.status = status; };
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname.replace('/api', ''), method = init.method ?? 'GET', reply = (s, b) => new Response(JSON.stringify(b), { status: s }), [, , id, what] = path.split('/');
    if (w.failBoard?.(method, path)) return reply(403, { error: 'no' });
    if (method !== 'GET') w.writes.push([method, path, JSON.parse(init.body)]);
    if (path === '/agents/me') return reply(200, { ...AGENTS.find(a => a.id === w.me), companyId: 'co' });
    if (path === '/companies/co/agents') return reply(200, AGENTS); if (path === '/companies/co/goals') return reply(200, []); if (path === '/companies/co/labels') return reply(200, []);
    if (path === '/companies/co/projects') return reply(200, [{ id: 'p1', name: 'Staple Platform', leadAgentId: 'moss', status: 'in_progress', goalId: 'g' }]); if (path === '/projects/p1') return reply(200, { id: 'p1', name: 'Garden' });
    if (path === '/companies/co/issues') return reply(200, new URL(url).searchParams.get('offset') > 0 ? [] : w.cards.map(c => ({ ...c })));
    if (what === 'comments' && method === 'POST') { w.say(JSON.parse(init.body).body, w.me); return reply(201, w.notes.A.at(-1)); }
    if (what === 'comments') return reply(200, w.notes[id] ?? []); if (what === 'activity') return reply(200, w.activity[id] ?? []); if (what === 'approvals') return reply(200, []);
    const c = w.cards.find(x => x.id === id); return c ? reply(200, w.lastLook ? { ...c, ...w.lastLook } : c) : reply(404, {});
  };
  // Through the real reader and writer, so the calls GitHub would get are the ones that are checked.
  const open = r => ({
    get: p => { const n = Number(/^issues\/(\d+)$/.exec(p)?.[1]), i = w.issues[r]?.find(x => x.number === n); assert.ok(i, p); return { ...i, ...w.lastGh }; },
    list: p => { if (w.failGh === r) throw new Error('GitHub: HTTP 404'); if (/^pulls\?state=open/.test(p)) return w.prs[r] ?? []; if (/comments$/.test(p)) return w.talk; return []; },
    write: a => { if (w.failWrite) throw new Error('GitHub: HTTP 403'); w.gh.push(a); if (a.includes('POST')) w.talk.push({ body: a.at(-1).slice(5) }); if (a.includes('state=closed')) w.issues[r].find(x => a[3].endsWith(`/${x.number}`)).state = 'closed'; },
  });
  const board = boardClient({ base: 'http://board', company: 'co', token: 'k', fetchImpl }), readIssues = r => w.issues[r].map(i => ({ ...i }));
  w.finish = async (me = 'fern', more = {}) => { w.me = me; return runFinish('A', { fetchImpl, ghReader: async () => ({ ok: true, issue: w.issue() }), token: 'k', board: 'http://127.0.0.1:1', env: {}, clock: { now: () => T0 }, ...more }); };
  w.pass = (apply = true) => pass({ board, github: branchReader(open, [], { find: () => ({ messages: [] }) }), readIssues, repos, apply, now: T0 + 3_600_000, log: l => w.log.push(l) });
  w.report = () => report({ board, github: branchReader(open, [], { find: () => ({ messages: [] }) }), readIssues, repos, now: T0 + 3_600_000 });
  if (proofs) w.say(proofs);
  return w;
}
const about = r => r.found.filter(f => /#5$/.test(f.key)).map(f => f.says), OPEN = 'staple#5 is open but its card is finished (A)';
/** A world where the finish check passed and the card is done, changed in one way, then passed over: what was closed, and what is said. */
async function after(change = () => {}, options) { const w = world(options); await w.finish(); w.move('done'); await change(w); const r = await w.pass(); return { w, r, closed: r.closed, says: about(r) }; }

test('a card finished with proof for every point closes its issue, and the comment names the card and who finished it', async () => {
  const w = world(), res = await w.finish(); assert.equal(res.ok, true); assert.match(res.text, /warwickallan\/staple#5 closes by itself once this card is done/); assert.match(w.notes.A.at(-1).body, /^Finish check passed: all 2 finish points have a proof line \(points [0-9a-f]{12}\)/);
  assert.deepEqual((await w.pass()).closed, [], 'the card is not done yet'); w.move('done');
  const dry = await w.pass(false); assert.deepEqual([dry.closed, w.gh, about(dry)], [[], [], [`${OPEN}. The next pass closes it`]]); assert.ok(w.log.includes('would close staple#5: A is finished'));
  assert.deepEqual(about(await w.report()), [`${OPEN}. The next pass closes it`]); assert.deepEqual(w.gh, [], 'a report changes nothing');
  const r = await w.pass(); assert.deepEqual([r.closed, r.lines, about(r)], [['staple#5'], [], []]);
  assert.deepEqual(w.gh, [['api', '-X', 'POST', `repos/${S}/issues/5/comments`, '-f', 'body=Done. Card A is finished, and all 2 finish points here have proof on it. Finished by Fern. (Closed by the board check.)'], ['api', '-X', 'PATCH', `repos/${S}/issues/5`, '-f', 'state=closed', '-f', 'state_reason=completed']]);
  assert.deepEqual(w.writes.map(x => x[1]), ['/issues/A/comments'], 'the board gets only the finish note'); assert.deepEqual((await w.pass()).closed, []); assert.equal(w.gh.length, 2);
  assert.deepEqual(nextStatus(null, { now: '2026-12-29T13:00:00Z', ...r }).status.closed, ['staple#5']);
});

test("another repo's issue closes there, and one point is said as one", async () => {
  const { w, closed } = await after(undefined, { repo: M, body: '## Done when\n- The shed is green.' }); assert.deepEqual(closed, ['mabel#5']); assert.match(w.gh[0].at(-1), /the finish point here has proof/); assert.equal(w.gh[1][3], `repos/${M}/issues/5`);
});

test('a card marked done by hand never closes its issue, even with proof on it, and is reported as before', async () => {
  const w = world(); w.move('done'); let r = await w.pass(); assert.deepEqual([r.closed, about(r)], [[], [OPEN]]);
  const bare = world({ proofs: null }); assert.equal((await bare.finish()).ok, false); assert.equal(bare.notes.A.length, 0, 'a refused check leaves no note'); bare.move('done'); assert.deepEqual((await bare.pass()).closed, []);
  // Opened again after it was accepted, then marked done by hand: the old note no longer counts. Running the check again does.
  const again = world(); await again.finish(); again.move('done'); again.move('in_progress'); again.move('done'); r = await again.pass(); assert.deepEqual([r.closed, about(r)], [[], [OPEN]]);
  await again.finish('moss'); assert.equal(again.notes.A.length, 3); assert.deepEqual((await again.pass()).closed, ['staple#5']); assert.match(again.gh[0].at(-1), /Finished by Moss/);
});

test('a card closed as partial never closes its issue, and leaves no note that the check passed', async (t) => {
  const projectsDir = mkdtempSync(join(tmpdir(), 'partial-')); t.after(() => rmSync(projectsDir, { recursive: true, force: true })); mkdirSync(join(projectsDir, 'Garden')); writeFileSync(join(projectsDir, 'Garden', 'Log.md'), '- old\n');
  const w = world({ proofs: `${PROOFS.split('\n')[0]}\n- Proof 2: Partial. I ran work/gate.txt and saw it shut once` });
  assert.equal((await w.finish()).ok, false); const res = await w.finish('fern', { log: 'A shed | Partial: green, and the gate shut once | the gate', projectsDir });
  assert.equal(res.ok, true, res.text); assert.match(res.text, /Its issue warwickallan\/staple#5 stays open, because not every point is proven\.$/); assert.equal(w.notes.A.length, 1, 'no note'); w.move('done');
  const r = await w.pass(); assert.deepEqual([r.closed, w.gh, about(r)], [[], [], [OPEN]]);
});

test('one finished on different or fewer points than the issue has now stays open, and says so', async () => {
  const other = `${OPEN}. Left open: the card was finished on other points than the issue has now`;
  for (const body of [BODY.replace('green.', 'green and dry.'), BODY.replace('2. The gate shuts.', '2. The gate shuts.\n3. The pond is clean.'), BODY.replace('\n2. The gate shuts.', '')]) { const x = await after(w => { w.issue().body = body; }); assert.deepEqual([x.closed, x.says], [[], [other]]); }
  assert.deepEqual((await after(w => { w.issue().body = BODY.replace('No pink.', 'No pink or blue.').replaceAll('\n', '\r\n'); })).closed, ['staple#5'], 'its limits and line endings are not its points');
  assert.deepEqual((await after(w => { w.issue().body = BODY.replace('shed is green', 'shed is\n   green'); })).closed, ['staple#5'], 'a point wrapped over two lines is the same point');
  assert.deepEqual((await after(w => { w.issue().body = 'No list any more.'; })).says, [OPEN]);
  assert.deepEqual((await after(w => { w.notes.A[0].deletedAt = '2026-12-29T13:00:00Z'; })).says, [`${OPEN}. Left open: a point no longer has its proof on the card`]);
  const w = world(); w.me = 'moss'; await w.finish('fern', { ghReader: async () => ({ ok: false, kind: 'no_access', message: "I can't read it" }) }); w.move('done'); assert.deepEqual((await w.pass()).closed, [], 'nobody could read the points');
});

test('an issue with an open PR, one opened again, or one with other open work is left alone, and each says why', async () => {
  const pr = (x) => ({ number: 7, title: 'x', body: '', head: { ref: 'x', sha: 's' }, draft: true, created_at: '2026-12-29T11:00:00Z', ...x });
  for (const [from, x, name] of [[S, { title: 'GH-5: paint' }, 'staple#7'], [S, { body: 'Part of #4. Closes #5' }, 'staple#7'], [B, { body: `Part of ${S}#4, part of ${S}#5` }, 'brain#7'], [B, { body: `Part of https://github.com/${S}/issues/5` }, 'brain#7'], [M, { body: `Part of #1. Fixes ${S}#5` }, 'mabel#7']]) {
    const r = await after(w => { w.prs[from] = [pr(x)]; }); assert.deepEqual([r.closed, r.says], [[], [`${OPEN}. Left open: ${name} for it is still open`]], x.body || x.title);
  }
  for (const [from, x] of [[S, { title: 'GH-51: paint', body: 'Part of #51' }], [M, { body: 'Part of #5' }], [S, { body: 'Part of #4. It looks like #5 did' }], [B, { body: `Part of ${M}#5` }]]) assert.deepEqual((await after(w => { w.prs[from] = [pr(x)]; })).closed, ['staple#5'], x.body);
  assert.deepEqual((await after(w => { w.issue().state_reason = 'reopened'; })).says, [`${OPEN}. Left open: somebody opened it again after it was closed`]);
  assert.deepEqual((await after(w => { w.cards.push(w.card('A2', S, 5, { parentId: 'A' })); })).says, [`${OPEN}. Left open: A2 for it is still open`]);
  for (const change of [w => { w.cards.push(w.card('A2', S, 5)); }, w => { w.cards.push(w.card('A2', S, 5, { status: 'done' })); }, w => { w.issue().labels = [{ name: 'no-card' }]; }]) assert.deepEqual((await after(change)).closed, []);
});

test('it looks once more just before closing, and leaves an issue or a card that has changed', async () => {
  for (const lastGh of [{ state: 'closed' }, { state_reason: 'reopened' }, { body: `${BODY}more` }]) { const { w, closed } = await after(x => { x.lastGh = lastGh; }); assert.deepEqual([closed, w.gh], [[], []], JSON.stringify(lastGh)); }
  const { w, closed } = await after(x => { x.lastLook = { status: 'in_progress' }; }); assert.deepEqual([closed, w.gh], [[], []]);
});

test('what cannot be read or written closes nothing, holds up nothing else, and is tried again without a second comment', async () => {
  const no = `${OPEN}. Left open: something about it could not be read or written this time`;
  let x = await after(w => { w.failGh = B; }); assert.deepEqual([x.closed, x.says, x.w.gh], [[], [no], []], "a repo whose PRs can't be read");
  x = await after(w => { w.failWrite = true; }); assert.deepEqual([x.closed, x.says], [[], [no]]); x.w.failWrite = false; assert.deepEqual((await x.w.pass()).closed, ['staple#5']);
  x = await after(w => { w.talk.push({ body: 'Done. Card A is finished, and all 2 finish points here have proof on it. Finished by Fern. (Closed by the board check.)' }); }); assert.deepEqual([x.closed, x.w.gh.length], [['staple#5'], 1]);
});

test('the finish check says its piece once, and says so when it cannot', async () => {
  const w = world(); await w.finish(); await w.finish(); assert.equal(w.notes.A.length, 2); w.issue().body = BODY.replace('green.', 'blue.'); await w.finish(); assert.equal(w.notes.A.length, 3, 'new points, new note');
  const no = world(); no.failBoard = (m, p) => m === 'POST' && /comments$/.test(p); const r = await no.finish(); assert.equal(r.ok, true); assert.match(r.text, /couldn't write on the card .*staple#5 won't close by itself\. Run this again/);
  const loose = world(); loose.A.description = `No link here.\n\n${BODY}`; assert.equal((await loose.finish()).ok, true); assert.equal(loose.notes.A.length, 1, 'no issue, nothing to close');
  const { points } = parseFinishPoints('1. a'), note = (x) => ({ body: `Finish check passed: x (points ${'0'.repeat(12)})`, createdAt: '2026-12-29T12:00:00Z', authorAgentId: 'fern', ...x }), read = c => acceptedFinish({ comments: [c], activity: [], points });
  assert.equal(read(note()).same, false); for (const x of [{ deletedAt: 'x' }, { authorAgentId: null }, { body: `> ${note().body}` }]) assert.equal(read(note(x)), null);
});

// The fault of 29 Dec 2026: five proofs of a card's own five points were taken, by number, as proof of its issue's five.
const OWN = '## Done when\n1. The fence is up.\n2. The post is straight.\n';
/** A world whose card has finish points of its own, beside its link to the issue. */
const withOwn = (own, options) => { const w = world(options); w.A.description += `\n${own}`; return w; };

test("a card with points of its own is checked on those, says so, and never counts as proof of its issue's", async () => {
  const w = withOwn(OWN), r = await w.finish(); assert.equal(r.ok, true); assert.deepEqual(r.points.map(p => p.text), ['The fence is up.', 'The post is straight.']);
  assert.match(r.text, /Checked against the card's own points:/); assert.match(r.text, /not those of its issue warwickallan\/staple#5, so they prove nothing there and it won't close by itself/); assert.doesNotMatch(r.text, /closes by itself/);
  assert.equal(w.notes.A.length, 1, 'no note for the board check to act on'); w.move('done'); const p = await w.pass(); assert.deepEqual([p.closed, w.gh, about(p)], [[], [], [OPEN]]);
  // More points than the issue has: proof of the issue's two is not enough for the card's three.
  const more = withOwn(`${OWN}3. The latch clicks.\n`), short = await more.finish(); assert.equal(short.ok, false); assert.deepEqual(short.missingPoints, [3]); assert.equal(more.notes.A.length, 1);
  // Fewer: the card can finish, and its issue still isn't proved.
  const fewer = withOwn('## Done when\n1. The shed is green.\n'); assert.equal((await fewer.finish()).ok, true); fewer.move('done'); assert.deepEqual((await fewer.pass()).closed, []);
});

test("a card whose own points are the same as its issue's still closes it, and so does one with none", async () => {
  for (const own of [BODY, BODY.replaceAll('\n', '\r\n').replace('shed is green', 'shed is\r\n   green'), BODY.replace('No pink.', 'No blue.')]) {
    const w = withOwn(own), r = await w.finish(); assert.match(r.text, /the card's own points, which are the same as those of its issue warwickallan\/staple#5:/); w.move('done'); assert.deepEqual((await w.pass()).closed, ['staple#5']);
  }
  const none = world(), r = await none.finish(); assert.match(r.text, /Checked against the points of its issue warwickallan\/staple#5:/); none.move('done'); assert.deepEqual((await none.pass()).closed, ['staple#5']);
});

test("a note already left for the issue's points closes nothing when the card has others, even where the list cuts its text short", async () => {
  const left = `${OPEN}. Left open: the card has its own points, which aren't the issue's`;
  let x = await after(w => { w.A.description += `\n${OWN}`; }); assert.deepEqual([x.closed, x.w.gh, x.says], [[], [], [left]]);
  x = await after(w => { w.A.descriptionTruncated = true; w.lastLook = { description: `${w.A.description}\n${OWN}` }; }); assert.deepEqual([x.closed, x.says], [[], [left]]);
});

test('when the issue cannot be read, the note is left with an if, and only the same points close it', async () => {
  const unread = { ghReader: async () => ({ ok: false, kind: 'no_access', message: "I can't read it" }) };
  for (const [own, closed] of [[BODY, ['staple#5']], [OWN, []]]) {
    const w = withOwn(own), r = await w.finish('fern', unread); assert.equal(r.ok, true); assert.match(r.text, /closes by itself once this card is done, if its points are the same as these/); assert.match(w.notes.A.at(-1).body, /closes warwickallan\/staple#5, if its points are the same as these\.$/);
    w.move('done'); assert.deepEqual((await w.pass()).closed, closed);
  }
});
