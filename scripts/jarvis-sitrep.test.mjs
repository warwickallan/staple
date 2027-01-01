// GH-321, STA-143. Everything here is made up: no real card, name or key, and nothing leaves this machine.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { boardGet } from '../scripts/sitrep.mjs';
import { asFetch, forJarvis, guarded, main, publicCopy, publicIssues, shorter } from '../jarvis/sitrep.mjs';

const NOW = Date.parse('2030-01-10T12:00:00Z'), LIVE = 'a'.repeat(40), OLD = 'b'.repeat(40), STAPLE = 'warwickallan/staple';
const MAP = { number: 6, body: '- **First in the order: the shed.** Paint it.', html_url: 'https://github.example/6' };
const card = (n, status, more) => ({ id: `c${n}`, identifier: `STA-${n}`, title: `Shed job ${n}`, status, visibility: 'open', projectId: 'p-shed', assigneeAgentId: 'ann', updatedAt: '2030-01-10T08:00:00Z', completedAt: '2030-01-10T08:00:00Z', unblockDescriptor: null, ...more });
const ask = (id, on, by = 'ann', more) => ({ id, type: 'request_board_approval', status: 'pending', requestedByAgentId: by, createdAt: '2030-01-10T08:00:00Z', payload: { title: `May we ${id}?` }, on: [on].flat().filter(Boolean), ...more });
const question = (id, on, more) => ({ id, state: 'open', private: false, issueId: `c${on}`, card: `STA-${on}`, cardTitle: `Shed job ${on}`, question: `Shall I ${id}?`, askedBy: { id: 'ann', name: 'Ann' }, askedAt: '2030-01-10T08:00:00Z', ...more });

/** Reads what the cockpit's own reader reads (it isn't in this repo), in the same order, and joins the same ask on two cards as it does. */
const boardReader = (_settings, { fetchImpl }) => {
  const get = async (path) => { const r = await fetchImpl(`https://board.example/api${path}`, { headers: { Authorization: 'Bearer stand-in' } }); if (!r.ok) throw new Error(`answered ${r.status}`); return JSON.parse(await r.text()); };
  const needsYou = async () => {
    const [approvals, blocked, { questions }] = await Promise.all([get('/companies/co/approvals?status=pending'), get('/companies/co/issues?status=blocked&limit=1000&offset=0'), get('/companies/co/owner-questions')]);
    const items = await Promise.all(approvals.map(async a => ({ id: a.id, kind: 'approval', title: a.payload.title, who: 'Ann', card: (await get(`/approvals/${a.id}/issues`))[0]?.identifier, since: a.createdAt, link: `https://board.example/${a.id}` })));
    for (const c of blocked) {
      const why = c.unblockDescriptor?.action ?? (await get(`/issues/${c.id}/comments`)).find(n => /waiting on warwick/i.test(n.body))?.body, same = items.find(i => i.kind === 'blocked' && i.title === why);
      if (why && same) same.also = [{ card: c.identifier }]; else if (why) items.push({ id: c.id, kind: 'blocked', title: why, card: c.identifier, link: 'https://board.example/x' });
    }
    for (const q of questions) { await get(`/issues/${q.issueId}`); items.push({ id: q.id, kind: 'question', title: q.question, who: q.askedBy.name, card: q.card, link: 'https://board.example/x' }); }
    return { items, notRead: [] };
  };
  return { needsYou, happening: async () => { await get('/companies/co/live-runs?limit=50'); return { agents: (await get('/companies/co/agents')).map(a => ({ name: a.name, state: 'working' })) }; } };
};

async function told({ cards = [], needs = [], questions = [], notes = {}, over = {}, copy = {}, issue, page } = {}) {
  const asked = [], people = [['ann', 'Ann'], ['cru', 'Crumpet']].map(([id, name]) => ({ id, name, status: 'idle' }));
  const get = async (path) => {
    asked.push(path);
    const list = /\/issues\?(?:status=(\w+)&)?limit=(\d+)&offset=(\d+)$/.exec(path), one = /^\/(issues|approvals)\/([^/]+)(?:\/(\w+))?$/.exec(path);
    const all = () => cards.filter(c => !list[1] || c.status === list[1]), size = page ?? Number(list?.[2]), find = (id) => cards.find(c => [c.id, c.identifier].includes(id));
    const v = path in over ? over[path] : path === '/agents/me' ? { companyId: 'co', name: 'JARVIS' } : path === '/companies/co/agents' ? people
      : path.startsWith('/companies/co/projects') ? [{ id: 'p-cap', name: 'CAP', visibility: 'open' }, { id: 'p-shed', name: 'Shed', visibility: 'open' }, { id: 'p-shut', name: 'Shut', visibility: 'private' }]
      : path === '/health' ? { version: '9.9', commit: LIVE } : list ? all().slice(Number(list[3]), Number(list[3]) + size)
      : path === '/companies/co/approvals?status=pending' ? needs : path === '/companies/co/owner-questions' ? { questions } : path.startsWith('/companies/co/live-runs') ? []
      : one?.[1] === 'approvals' ? (one[3] === 'issues' ? needs.find(a => a.id === one[2]).on.map(n => ({ id: `c${n}`, identifier: `STA-${n}`, title: `Shed job ${n}` })) : one[3] ? notes[one[2]] ?? [] : needs.find(a => a.id === one[2]))
      : one?.[3] === 'comments' ? notes[find(one[2]).id] ?? [] : one?.[3] ? needs.filter(a => a.on.includes(Number(one[2].slice(1)))) : find(one?.[2]);
    if (v instanceof Error) throw v;
    if (v === undefined) throw new Error('the board answered 404');
    return v;
  };
  const text = await forJarvis({
    cockpit: {
      boardReader, githubReader: () => assert.fail('the cockpit\'s own GitHub reader needs a key'), londonMidnight: (t) => new Date(Math.floor(t / 86_400_000) * 86_400_000),
      panel: ({ read }) => ({ get: async () => { try { return { state: 'ok', data: await read() }; } catch (e) { return { state: 'down', why: e.message }; } } }),
    },
    board: { url: 'https://board.example', prefix: 'STA' }, keyFile: 'made-up', get, now: () => NOW,
    copy: { merges: async () => [], files: async () => ['app/server/a.ts'], compare: async () => 'ahead', ...copy }, issue: issue ?? (async () => MAP),
  });
  return { text, asked };
}
const waits = (action, more) => ({ unblockDescriptor: { owner: 'board', action }, ...more });

test('jarvis sitrep: a private card is only counted, wherever it turns up, and none of its pages are opened', async () => {
  const shut = (n, status, more) => card(n, status, { title: 'SECRET', visibility: 'private', ...waits('SECRET'), ...more });
  const { text, asked } = await told({ cards: [card(1, 'blocked'), card(9, 'todo'), shut(2, 'blocked'), shut(3, 'done'), shut(4, 'in_review'), shut(5, 'in_progress'), shut(6, 'todo'), card(7, 'done', { title: 'SECRET', visibility: undefined })], needs: [ask('paint', 2)] });
  assert.doesNotMatch(text, /SECRET|paint|undefined|STA-[2-7]\b/); assert.match(text, /STA-1 Shed job 1/);
  assert.match(text, /NOT KNOWN: 6 more cards that JARVIS may only count/); assert.match(text, /EVERY OTHER CARD, ONLY COUNTED \(1\)/);
  assert.match(text, /NOT KNOWN: 1 more waiting that JARVIS may only count/); assert.match(text, /NOT KNOWN: 2 more blocked or in review that JARVIS may only count/);
  assert.ok(!asked.some(p => /c[2-7]\/comments/.test(p)));
});

test('jarvis sitrep: a card is as private as its project, its channel and every card above it, but an ordinary sub-card is still named', async () => {
  const under = (n, up, more) => card(n, 'in_progress', { title: 'SECRET', privacyParentIssueId: `c${up}`, ...more });
  const { text } = await told({ cards: [card(1, 'in_progress'), card(2, 'in_progress', { privacyParentIssueId: 'c1' }), card(3, 'in_progress', { privacyParentIssueId: 'c2' }),
    card(10, 'in_progress', { title: 'SECRET', visibility: 'private' }), under(11, 10), under(12, 11), card(13, 'in_progress', { title: 'SECRET', projectId: 'p-shut' }), under(14, 13), under(15, 99),
    card(16, 'in_progress', { title: 'SECRET', privacyRootIssueId: 'c10' }), card(17, 'in_progress', { title: 'SECRET', projectId: 'p-gone' }), card(18, 'in_progress', { title: 'SECRET', channelId: 'ch' }), under(19, 20), under(20, 19), card(21, 'in_progress', { title: 'SECRET', parentId: 'c10' }), card(22, 'in_progress', { parentId: 'c1' })],
    needs: [ask('fence', 2), ask('SECRET1', 12), ask('SECRET2', [1, 14])], questions: [question('SECRET', 11)] });
  assert.doesNotMatch(text, /SECRET|STA-1\d\b|STA-2[01]/); for (const n of [1, 2, 3, 22]) assert.match(text, new RegExp(`STA-${n} Shed job ${n}`));
  assert.match(text, /May we fence\?/); assert.match(text, /3 more waiting/); assert.match(text, /12 more cards that JARVIS may only count/);
});

test('jarvis sitrep: a card Crumpet has anything to do with is only counted, without its number, and so is one an unknown agent holds', async () => {
  const hers = (n, status, more) => card(n, status, { title: 'SECRET', ...waits('SECRET'), ...more }), said = [{ authorAgentId: 'cru', body: 'unblock owner: Warwick. Waiting on Warwick: SECRET', createdAt: '2030-01-10T09:00:00Z' }];
  const { text } = await told({ cards: [card(1, 'todo'), hers(2, 'blocked', { assigneeAgentId: 'cru' }), hers(3, 'in_progress', { assigneeAgentId: 'cru' }), hers(4, 'in_review', { assigneeAgentId: 'cru' }), hers(5, 'done', { assigneeAgentId: 'cru' }),
    hers(6, 'blocked', { assigneeAgentId: null, assigneeUserId: 'w', createdByAgentId: 'cru' }), hers(7, 'in_review', { assigneeAgentId: null, assigneeUserId: 'w', createdByAgentId: 'cru' }), hers(8, 'blocked', { conversationAgentId: 'cru' }), hers(9, 'blocked', { assigneeAgentId: 'zz' }), hers(10, 'blocked', { createdByAgentId: 'zz' }), hers(11, 'in_progress', { privacyParentIssueId: 'c2' }), hers(12, 'blocked', { unblockDescriptor: { owner: { agentId: 'cru' }, action: 'SECRET' } }), hers(13, 'in_review', { executionState: { status: 'pending', currentParticipant: { agentId: 'cru' } } })],
    notes: { c2: said, c6: said }, needs: [ask('paint', 1), ask('dentist', 1, 'cru'), ask('gift', [1, 3])], questions: [question('SECRET', 7)] });
  assert.doesNotMatch(text, /SECRET|dentist|gift/); assert.match(text, /May we paint\?/); assert.match(text, /3 more waiting that JARVIS may only count/);
  assert.doesNotMatch(text, /Crumpet|STA-(?:[2-9]|1\d)\b/); assert.match(text, /NOT KNOWN: 12 more cards that JARVIS may only count/); assert.match(text, /BLOCKED ON SOMEBODY ELSE \(0\)/);
});

test('jarvis sitrep: a question or approval is named only if it is plainly not private, its cards are open and its asker is known', async () => {
  const cards = [card(1, 'todo'), card(2, 'todo', { visibility: 'private' }), card(3, 'todo', { assigneeAgentId: 'cru' })], { private: _, ...unmarked } = question('unmarked', 1);
  const { text } = await told({ cards, needs: [ask('fine', 1), ask('alsoshut', [1, 2]), ask('nocard', null), ask('nobody', 1, 'zz'), ask('unread', 1), ask('hers', 3)], over: { '/approvals/unread/issues': new Error('no') },
    questions: [question('sweep', 1), question('marked', 1, { private: true }), unmarked, question('odd', 1, { private: null }), question('stranger', 1, { askedBy: { id: 'zz', name: 'Ann' } }), question('crumpets', 1, { askedBy: { id: 'cru', name: 'Ann' } }), question('noasker', 1, { askedBy: null }), question('shut', 2), question('personal', 3), question('swapped', 1, { card: 'STA-2' }), question('old', 1, { state: 'answered' })] });
  assert.deepEqual([...text.matchAll(/(?:May we|Shall I) (\w+)\?/g)].map(m => m[1]), ['fine', 'sweep']); assert.match(text, /NOT KNOWN: 14 more waiting/);
});

test('jarvis sitrep: what one part holds back can\'t turn up in another', async () => {
  // The same ask on an open card and a private one, and a card held by nobody: each open card is named in its own words, once.
  const { text } = await told({ cards: [card(1, 'blocked', waits('pick a colour')), card(2, 'blocked', { visibility: 'private', ...waits('pick a colour') }), card(3, 'blocked', { assigneeAgentId: null, ...waits('choose a lock') }), card(4, 'blocked', { assigneeAgentId: null, assigneeUserId: 'w', visibility: 'private', ...waits('SECRET') })] });
  assert.equal(text.match(/pick a colour/gi).length, 1); assert.equal(text.match(/choose a lock/gi).length, 1); assert.doesNotMatch(text, /SECRET|STA-2\b|STA-4\b/); assert.match(text, /BLOCKED ON SOMEBODY ELSE \(0\)/);
});

test('jarvis sitrep: what Crumpet wrote on an open card or question isn\'t quoted, but still counts as a later note', async () => {
  const at = (h, authorAgentId, body) => ({ authorAgentId, body, createdAt: `2030-01-10T${h}:00:00Z` });
  const yes = { ...ask('abcdefgh', 1), status: 'approved', decidedByUserId: 'w', decidedAt: '2030-01-10T09:00:00Z' };
  const go = (who) => told({ cards: [card(1, 'blocked', waits('see abcdefgh')), card(2, 'todo')], needs: [ask('mow', 2)], over: { '/issues/c1/approvals': [yes] }, notes: { c1: [at('10', who, 'NOTE one')], mow: [at('09', 'ann', 'already answered: MOWN'), at('10', who, 'NOTE two')] } });
  const hers = (await go('cru')).text; assert.doesNotMatch(hers, /NOTE|Crumpet/); assert.match(hers, /since then, .*"A personal note"/); assert.match(hers, /May we mow\?.*has a later note/); assert.doesNotMatch(hers, /MOWN/);
  assert.doesNotMatch((await go('zz')).text, /NOTE/); assert.match((await go('ann')).text, /since then, Ann, .*"NOTE one"/);
});

test('jarvis sitrep: an open card can\'t point at one that may only be counted', async () => {
  const stuck = (n, on, more) => card(n, 'blocked', { blockedBy: on.map(b => ({ id: `c${b}`, identifier: `STA-${b}`, title: 'SECRET', status: 'todo' })), ...more });
  const { text } = await told({ cards: [stuck(1, [2, 3, 4, 99]), card(2, 'todo'), card(3, 'todo', { visibility: 'private' }), card(4, 'todo', { createdByAgentId: 'cru' }), card(5, 'in_progress', { title: 'Paint after sta-4 and STA-2, not STA-40' })] });
  assert.match(text, /waits for STA-2(?:, a card JARVIS may only count){3}/); assert.match(text, /Paint after a card JARVIS may only count and STA-2, not STA-40/); assert.doesNotMatch(text, /SECRET|STA-(?:[34]|99)\b/i);
});

test('jarvis sitrep: hidden cards don\'t end the list early', async () => {
  const cards = Array.from({ length: 2300 }, (_, n) => card(n + 1, 'todo', n % 2 ? {} : { visibility: 'private' }));
  assert.match((await told({ cards })).text, /EVERY OTHER CARD, ONLY COUNTED \(1150\)/);
  const stuck = await told({ cards, over: Object.fromEntries(Array.from({ length: 4 }, (_, n) => [`/companies/co/issues?limit=1000&offset=${n * 1000}`, cards.slice(0, 1000)])) });
  assert.match(stuck.text, /UNKNOWN: .*same page twice/);
});

test('jarvis sitrep: only public repos are read, the private ones are named as not read, and live stays a plain fact', async () => {
  const seen = [], opened = [], merge = (number, oid) => ({ number, oid, title: `Change ${number}`, at: '2030-01-10T07:00:00Z' });
  const copy = { merges: async (r) => { seen.push(r); return r === STAPLE ? [merge(1, LIVE), merge(2, OLD), { ...merge(3, OLD), at: '2030-01-08T07:00:00Z' }] : []; }, files: async (_r, oid) => { opened.push(oid); return ['app/server/a.ts']; }, compare: async (_r, oid) => (oid === LIVE ? 'ahead' : 'behind') };
  const done = (n, repo) => card(n, 'done', { description: `https://github.com/${repo}/issues/${n}` }), wanted = [];
  const { text } = await told({ copy, cards: [done(1, STAPLE), done(2, 'FusionOSv2/mabel')], issue: async (r, n) => { wanted.push(`${r}#${n}`); if (r !== STAPLE) throw new Error('private'); return n === 6 ? MAP : { body: '' }; } });
  assert.deepEqual([...new Set(seen)].sort(), ['FusionOSv2/staple-app', STAPLE]);
  assert.match(text, /staple#1 Change 1 .*\| LIVE \|/); assert.match(text, /staple#2 Change 2 .*NOT live yet/); assert.doesNotMatch(text, /Change 3/); assert.equal(opened.length, 2);
  assert.match(text, /NOT KNOWN: brain, cockpit, mabel, vault: private/); assert.match(text, /NOT KNOWN: cap and commercial: not read here/); assert.match(text, /STA-2 .*proof unknown/);
});

test('jarvis sitrep: what can\'t be read is unknown, never nothing', async () => {
  const no = new Error('the board didn\'t answer'), dead = await told({ over: { '/agents/me': no, '/health': no }, copy: { merges: async () => { throw new Error('it is down'); } }, issue: async () => { throw new Error('GitHub\'s hourly limit is used up'); } });
  assert.doesNotMatch(dead.text, /- None\./); assert.equal(dead.text.match(/- UNKNOWN: /g).length, 11);
  assert.match(dead.text, /PROVED WHEN WARWICK NEXT USES IT\n- UNKNOWN:/); assert.match(dead.text, /hourly limit/);
  const half = await told({ copy: { merges: async (r) => { if (r === STAPLE) throw new Error('it is down'); return []; } } });
  assert.match(half.text, /NOT KNOWN: staple: it is down, so what merged there is unknown/);
});

test('jarvis sitrep: a merge is fetched once and kept; files, title and live come from the copy; a cut-off copy is not used', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'js-')), src = join(dir, 'src'), store = join(dir, 'store'), from = () => src;
  const git = (...a) => execFileSync('git', ['-C', src, '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8' }).trim();
  const merge = (n) => { git('checkout', '-qb', `b${n}`); writeFileSync(join(src, `é ${n}.txt`), 'x'); git('add', '.'); git('commit', '-qm', 'work'); git('checkout', '-q', 'main'); git('merge', '-q', '--no-ff', '-m', `Merge pull request #${n} from x/b${n}\n\nChange ${n}`, `b${n}`); return git('rev-parse', 'HEAD'); };
  try {
    mkdirSync(src); git('init', '-qb', 'main'); git('commit', '-q', '--allow-empty', '-m', 'start');
    const one = merge(1), first = publicCopy({ store, from });
    assert.deepEqual((await first.merges(STAPLE)).map(m => [m.number, m.title, m.oid]), [[1, 'Change 1', one]]);
    const two = merge(2); writeFileSync(join(src, 's.txt'), 'x'); git('add', '.'); git('commit', '-qm', 'Squashed (#3)');
    const again = publicCopy({ store, from });
    assert.deepEqual((await again.merges(STAPLE)).map(m => [m.number, m.title]), [[3, 'Squashed'], [2, 'Change 2'], [1, 'Change 1']]);
    assert.deepEqual(await again.files(STAPLE, two), ['é 2.txt']);
    assert.equal(await again.compare(STAPLE, one, two), 'ahead'); assert.equal(await again.compare(STAPLE, two, one), 'behind');
    await assert.rejects(again.compare(STAPLE, one, LIVE), /couldn't be read/, 'a version the copy lacks is no answer');
    await assert.rejects(again.merges('FusionOSv2/mabel'), /isn't public/);
    rmSync(src, { recursive: true });
    await assert.rejects(publicCopy({ store, from }).merges(STAPLE), /couldn't be read/, 'an old copy is never passed off as today\'s');
    const none = join(dir, 'none'); await assert.rejects(publicCopy({ store: none, from }).merges(STAPLE)); assert.ok(!existsSync(join(none, 'warwickallan--staple.git')));
    const half = publicCopy({ store: none, from, git: async (a) => { mkdirSync(a.at(-1)); throw new Error('cut off'); } }); await assert.rejects(half.merges(STAPLE), /cut off/); assert.deepEqual(readdirSync(none), [], 'half a copy is cleared away');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('jarvis sitrep: issues come a hundred to a read, with no key sent, and the hourly limit is named', async () => {
  const calls = [], ok = (v) => ({ ok: true, json: async () => v });
  const issue = publicIssues({ fetchImpl: async (u, o) => { calls.push(u); assert.ok(!Object.keys(o.headers).some(h => /auth/i.test(h))); return /\?/.test(u) ? ok([MAP, { number: 7, body: 'seven' }]) : ok({ number: 2, body: 'two' }); } });
  const got = await Promise.all([issue(STAPLE, 6), issue(STAPLE, 7), issue(STAPLE, 2), issue(STAPLE, 2)]);
  assert.deepEqual(got.map(i => i.number), [6, 7, 2, 2]); assert.equal(calls.length, 2);
  await assert.rejects(issue('FusionOSv2/mabel', 1), /isn't public/); assert.equal(calls.length, 2);
  await assert.rejects(publicIssues({ fetchImpl: async () => ({ ok: false, status: 403 }) })(STAPLE, 6), /hourly limit/);
});

test('jarvis sitrep: it stops and says why without its settings or the cockpit\'s files', async () => {
  await assert.rejects(main({}), /JB_DIR isn't set/);
  await assert.rejects(main({ JB_DIR: 'x', JB_BOARD: 'https://board.example', JS_COCKPIT: '/no-such-folder', JS_STORE: 'x' }), /reader files can't be loaded/);
});

test('jarvis sitrep: the board key is sent only to the board, only to read, and is never written anywhere else', async () => {
  const url = 'https://board.example', sent = [], get = boardGet({ url, token: 'real', fetchImpl: async (u, o) => { sent.push([u, o.headers.Authorization, o.redirect, o.method]); return u.endsWith('/gone') ? { ok: false, status: 404 } : { ok: true, json: async () => ({ a: 1 }) }; } }), go = asFetch({ url, get });
  assert.equal(await (await go(`${url}/api/health`, { headers: { Authorization: 'Bearer stand-in' } })).text(), '{"a":1}');
  assert.deepEqual(sent, [[`${url}/api/health`, 'Bearer real', 'error', 'GET']]);
  for (const [u, o] of [['https://board.example.evil/api/x'], ['https://api.github.com/x'], [`${url}/api/x`, { method: 'POST' }]]) await assert.rejects(go(u, o), /only the board is read/);
  assert.equal(sent.length, 1); const gone = await go(`${url}/api/gone`); assert.deepEqual([gone.ok, gone.status], [false, 404]);
  const dir = mkdtempSync(join(tmpdir(), 'js-')), put = (f, t) => writeFileSync(join(dir, f), t);
  try {
    mkdirSync(join(dir, 'src/sources'), { recursive: true }); mkdirSync(join(dir, 'jb')); put('package.json', '{"type":"module"}'); put('jb/board.key', 'real-key\n');
    put('src/panel.mjs', 'export const panel = () => ({}); export const londonMidnight = (t) => new Date(t);'); put('src/sources/github.mjs', 'export const githubReader = 1;');
    put('src/sources/board.mjs', 'export const boardReader = ({ keyFile }) => { throw new Error(`given ${keyFile}`); };');
    await assert.rejects(main({ JB_DIR: join(dir, 'jb'), JB_BOARD: 'https://board.example', JS_COCKPIT: dir, JS_STORE: join(dir, 'store') }), /given .*stand-in\.json/);
    for (const f of readdirSync(join(dir, 'store'))) assert.doesNotMatch(readFileSync(join(dir, 'store', f), 'utf8'), /real-key/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('jarvis sitrep: a board page nobody planned for is refused, not passed on', async () => {
  const get = async (p) => (p === '/agents/me' ? { companyId: 'co' } : assert.fail(`asked for ${p}`)), { get: safe } = guarded(get);
  for (const p of ['/companies/co/secrets', '/companies/other/issues?limit=10&offset=0', '/companies/xx/agents', '/issues/c1/documents', '/companies/co/issues?q=x&limit=10&offset=0', '/agents/ann', '/approvals/a/x']) await assert.rejects(safe(p), /not something JARVIS's sitrep reads/, p);
});

test('jarvis sitrep: a question that may only be counted can\'t be opened by its number, and what isn\'t needed isn\'t handed on', async () => {
  const note = { authorAgentId: 'cru', body: 'SECRET' }, board = { '/agents/me': { companyId: 'co' }, '/companies/co/agents': [{ id: 'ann', name: 'Ann' }, { id: 'cru', name: 'Crumpet' }], '/companies/co/projects?includeArchived=true': [{ id: 'p-shed', visibility: 'open' }], '/issues/c1': card(1, 'todo'),
    '/issues/c1/approvals': [{ id: 'hers', status: 'pending', payload: { title: 'SECRET' } }], '/companies/co/live-runs?limit=50': [{ agentId: 'ann', status: 'running', issueTitle: 'SECRET' }], '/approvals/fine': ask('fine', 1), '/approvals/fine/issues': [{ id: 'c1' }], '/approvals/fine/comments': [note, { ...note, authorAgentId: null, derivedAuthorAgentId: 'cru' }], '/approvals/hers': ask('SECRET', 1, 'cru'), '/approvals/hers/issues': [{ id: 'c1' }], '/approvals/hers/comments': [note] };
  const { get } = guarded(async (p) => board[p] ?? assert.fail(`asked for ${p}`));
  for (const p of ['/approvals/hers', '/approvals/hers/issues', '/approvals/hers/comments']) await assert.rejects(get(p), /may only be counted/);
  assert.deepEqual((await get('/approvals/fine/comments')).map(n => n.body), ['A personal note', 'A personal note']);
  assert.deepEqual([(await get('/issues/c1/approvals')).map(a => Object.keys(a).sort()), await get('/companies/co/live-runs?limit=50')], [[['decidedAt', 'decidedByUserId', 'id', 'status']], [{ agentId: 'ann', status: 'running' }]]);
});

test('jarvis sitrep: only what every line repeats is cut, and a different time or link stays', () => {
  const u = 'https://board.example', cut = shorter(`WHERE WE ARE: since 9 Jan 00:00, read 10 Jan 12:00 (London time), as JARVIS\n- STA-1 Paint | read 11:00 | ${u}/STA/issues/STA-1 | read 12:00\n- Ask? | STA-2 | ${u}/STA/approvals/x | read 12:00\n- Odd, near STA-33 | ${u}/STA/issues/STA-3\n- 5 todo | ${u}/STA/issues | read 11:59`, u, 'STA').split('\n');
  assert.deepEqual(cut.slice(2), ['- STA-1 Paint | read 11:00', `- Ask? | STA-2 | ${u}/STA/approvals/x`, `- Odd, near STA-33 | ${u}/STA/issues/STA-3`, '- 5 todo | read 11:59']);
  assert.match(cut[1], /STA\/issues\/<its number>.*read at 12:00/);
});
