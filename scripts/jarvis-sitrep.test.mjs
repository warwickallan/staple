// GH-321, STA-143. Everything here is made up: no real card, name or key, and nothing leaves this machine.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { forJarvis, main, publicCopy, publicIssues, shorter, withKey } from '../jarvis/sitrep.mjs';

const NOW = Date.parse('2030-01-10T12:00:00Z'), LIVE = 'a'.repeat(40), OLD = 'b'.repeat(40), STAPLE = 'warwickallan/staple';
const MAP = { number: 6, body: '- **First in the order: the shed.** Paint it.', html_url: 'https://github.example/6' };
const card = (n, status, more) => ({ id: `c${n}`, identifier: `STA-${n}`, title: `Shed job ${n}`, status, visibility: 'open', projectId: 'p-shed', assigneeAgentId: 'ann', updatedAt: '2030-01-10T08:00:00Z', completedAt: '2030-01-10T08:00:00Z', ...more });
const ask = (id, on, who = 'Ann') => ({ id, kind: 'approval', title: `May we ${id}?`, who, card: on, since: '2030-01-10T08:00:00Z', link: `https://board.example/${id}` });

async function told({ cards = [], needs = [], askers = {}, on = {}, over = {}, copy = {}, issue, page } = {}) {
  const asked = [], people = [['ann', 'Ann'], ['cru', 'Crumpet']].map(([id, name]) => ({ id, name }));
  const get = async (path) => {
    asked.push(path);
    const list = /\/issues\?(?:status=(\w+)&)?limit=(\d+)&offset=(\d+)$/.exec(path), one = /^\/(issues|approvals)\/([^/]+)(?:\/(\w+))?$/.exec(path);
    const all = () => cards.filter(c => !list[1] || c.status === list[1]), size = page ?? Number(list?.[2]);
    const v = path in over ? over[path] : path === '/agents/me' ? { companyId: 'co', name: 'JARVIS' } : path === '/companies/co/agents' ? people
      : path.startsWith('/companies/co/projects') ? [{ id: 'p-cap', name: 'CAP' }] : path === '/health' ? { version: '9.9', commit: LIVE } : list ? all().slice(Number(list[3]), Number(list[3]) + size)
      : one?.[1] === 'approvals' ? (one[3] === 'issues' ? (on[one[2]] ?? []).map(identifier => ({ identifier })) : one[3] ? [] : { requestedByAgentId: askers[one[2]] ?? 'ann' })
      : one?.[3] ? [] : cards.find(c => [c.id, c.identifier].includes(one?.[2]));
    if (v instanceof Error) throw v;
    if (v === undefined) throw new Error('the board answered 404');
    return v;
  };
  const text = await forJarvis({
    cockpit: {
      boardReader: () => ({ needsYou: async () => { if (needs instanceof Error) throw needs; return { items: needs, notRead: [] }; }, happening: async () => ({ agents: [{ name: 'Ann', state: 'working' }, { name: 'Crumpet', state: 'working' }] }) }),
      githubReader: () => assert.fail('the cockpit\'s own GitHub reader needs a key'), londonMidnight: (t) => new Date(Math.floor(t / 86_400_000) * 86_400_000),
      panel: ({ read }) => ({ get: async () => { try { return { state: 'ok', data: await read() }; } catch (e) { return { state: 'down', why: e.message }; } } }),
    },
    board: { url: 'https://board.example', prefix: 'STA' }, keyFile: 'made-up', get, now: () => NOW,
    copy: { merges: async () => [], files: async () => ['app/server/a.ts'], compare: async () => 'ahead', ...copy }, issue: issue ?? (async () => MAP),
  });
  return { text, asked };
}

test('jarvis sitrep: a private card is only counted, wherever it turns up, and none of its pages are opened', async () => {
  const shut = (n, status, more) => card(n, status, { title: 'SECRET', visibility: 'private', ...more });
  const { text, asked } = await told({ cards: [card(1, 'blocked'), card(9, 'todo'), shut(2, 'blocked'), shut(3, 'done'), shut(4, 'in_review'), shut(5, 'in_progress'), shut(6, 'todo'), card(7, 'done', { title: 'SECRET', visibility: undefined })], needs: [ask('paint', 'STA-2')] });
  assert.doesNotMatch(text, /SECRET|paint|undefined|STA-[2-7]\b/); assert.match(text, /STA-1 Shed job 1/);
  assert.match(text, /NOT KNOWN: 6 more that aren't open to all/); assert.match(text, /EVERY OTHER CARD, ONLY COUNTED \(1\)/);
  assert.match(text, /NOT KNOWN: 1 more waiting that JARVIS may only count/);
  assert.ok(!asked.some(p => /c[2-7]\/comments/.test(p)));
});

test('jarvis sitrep: Crumpet\'s questions and cards are never named, but still counted', async () => {
  const held = (n, status) => card(n, status, { title: 'SECRET', assigneeAgentId: 'cru', unblockDescriptor: { owner: 'board', action: 'SECRET' } });
  const { text } = await told({ cards: [card(1, 'todo'), held(2, 'blocked'), held(3, 'in_progress'), held(4, 'in_review'), held(5, 'done')], askers: { dentist: 'cru', gift: 'cru' }, over: { '/issues/c2/comments': [{ authorAgentId: 'cru', body: 'unblock owner: SECRET', createdAt: '2030-01-10T09:00:00Z' }] },
    needs: [ask('paint', 'STA-1'), ask('dentist', 'STA-1', 'Crumpet'), ask('gift', 'STA-1', 'Ann'), { ...ask('c2', 'STA-2', 'Crumpet'), kind: 'blocked', title: 'SECRET', why: 'SECRET' }] });
  assert.doesNotMatch(text, /SECRET|dentist|gift/); assert.match(text, /May we paint\?/); assert.match(text, /3 more waiting that JARVIS may only count/);
  for (const n of [2, 3, 4, 5]) assert.match(text, new RegExp(`STA-${n} A personal card`)); assert.doesNotMatch(text, /No card in progress: .*Crumpet/);
});

test('jarvis sitrep: a question is named only if every card it is on is open, and whoever asked is known', async () => {
  const cards = [card(1, 'todo'), card(2, 'todo', { visibility: 'private' }), card(3, 'todo', { assigneeAgentId: 'cru' })];
  const { text } = await told({ cards, needs: [ask('fine', 'STA-1'), ask('alsoshut', 'STA-1'), ask('nocard', null), ask('nobody', 'STA-1'), ask('unread', 'STA-1'), { ...ask('beside', 'STA-1'), also: [{ card: 'STA-2' }] }, ask('hers', 'STA-3')], on: { alsoshut: ['STA-1', 'STA-2'] }, askers: { nobody: 'zz' }, over: { '/approvals/unread/issues': new Error('no') } });
  assert.deepEqual([...text.matchAll(/May we (\w+)\?/g)].map(m => m[1]), ['fine']); assert.match(text, /6 more waiting/);
});

test('jarvis sitrep: hidden cards don\'t end the list early', async () => {
  const cards = Array.from({ length: 2300 }, (_, n) => card(n + 1, 'todo', n % 2 ? {} : { visibility: 'private' }));
  assert.match((await told({ cards })).text, /EVERY OTHER CARD, ONLY COUNTED \(1150\)/);
  const stuck = await told({ cards, over: Object.fromEntries(Array.from({ length: 40 }, (_, n) => [100, 200, 500, 1000].map(l => [`/companies/co/issues?limit=${l}&offset=${n * l}`, cards.slice(0, l)])).flat()) });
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
  const no = new Error('the board didn\'t answer'), dead = await told({ over: { '/agents/me': no, '/health': no }, needs: no, copy: { merges: async () => { throw new Error('it is down'); } }, issue: async () => { throw new Error('GitHub\'s hourly limit is used up'); } });
  assert.doesNotMatch(dead.text, /- None\./); assert.equal(dead.text.match(/- UNKNOWN: /g).length, 10); assert.match(dead.text, /hourly limit/);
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
  const sent = [], go = withKey({ url: 'https://board.example', token: 'real', fetchImpl: async (u, o) => { sent.push([u, o.headers.Authorization, o.redirect]); } });
  await go('https://board.example/api/health', { headers: { Authorization: 'Bearer stand-in' } });
  assert.deepEqual(sent, [['https://board.example/api/health', 'Bearer real', 'error']]);
  for (const [u, o] of [['https://board.example.evil/api/x'], ['https://api.github.com/x'], ['https://board.example/api/x', { method: 'POST' }]]) await assert.rejects(go(u, o), /only the board is read/);
  assert.equal(sent.length, 1);
  const dir = mkdtempSync(join(tmpdir(), 'js-')), put = (f, t) => writeFileSync(join(dir, f), t);
  try {
    mkdirSync(join(dir, 'src/sources'), { recursive: true }); mkdirSync(join(dir, 'jb')); put('package.json', '{"type":"module"}'); put('jb/board.key', 'real-key\n');
    put('src/panel.mjs', 'export const panel = () => ({}); export const londonMidnight = (t) => new Date(t);'); put('src/sources/github.mjs', 'export const githubReader = 1;');
    put('src/sources/board.mjs', 'export const boardReader = ({ keyFile }) => { throw new Error(`given ${keyFile}`); };');
    await assert.rejects(main({ JB_DIR: join(dir, 'jb'), JB_BOARD: 'https://board.example', JS_COCKPIT: dir, JS_STORE: join(dir, 'store') }), /given .*stand-in\.json/);
    for (const f of readdirSync(join(dir, 'store'))) assert.doesNotMatch(readFileSync(join(dir, 'store', f), 'utf8'), /real-key/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('jarvis sitrep: only what every line repeats is cut, and a different time or link stays', () => {
  const u = 'https://board.example', cut = shorter(`WHERE WE ARE: since 9 Jan 00:00, read 10 Jan 12:00 (London time), as JARVIS\n- STA-1 Paint | read 11:00 | ${u}/STA/issues/STA-1 | read 12:00\n- Ask? | STA-2 | ${u}/STA/approvals/x | read 12:00\n- Odd, near STA-33 | ${u}/STA/issues/STA-3\n- 5 todo | ${u}/STA/issues | read 11:59`, u, 'STA').split('\n');
  assert.deepEqual(cut.slice(2), ['- STA-1 Paint | read 11:00', `- Ask? | STA-2 | ${u}/STA/approvals/x`, `- Odd, near STA-33 | ${u}/STA/issues/STA-3`, '- 5 todo | read 11:59']);
  assert.match(cut[1], /STA\/issues\/<its number>.*read at 12:00/);
});
