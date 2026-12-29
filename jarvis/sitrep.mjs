#!/usr/bin/env node
// GH-321, STA-143: the sitrep (scripts/sitrep.mjs) as JARVIS may see it. Read only, code only, no AI.
//
//   node jarvis/sitrep.mjs      JARVIS's board service runs this, with the board key it already holds. JARVIS never holds it.
//
// Settings: JB_DIR (holds board.key), JB_BOARD, JB_PREFIX (STA), JS_COCKPIT (the cockpit's reader files), JS_STORE (a folder it may write in).
//
// GitHub is read without a key, so only our public repos are, and 60 times an hour at most. So what merged, the files in it and
// whether it is live all come from a public copy of the code kept in JS_STORE: a merge is fetched once and then kept for good.
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseBoardUrl, readToken } from '../scripts/board-read.mjs';
import { boardGet, print, sitrep } from '../scripts/sitrep.mjs';

export const PUBLIC = ['warwickallan/staple', 'FusionOSv2/staple-app'];
/** Said by the sitrep itself, so not said twice. */
const SAID = ['FusionOSv2/cap', 'FusionOSv2/commercial'];
const PERSONAL = 'A personal card', SHA = /^[0-9a-f]{40}$/;
// Crumpet looks after Warwick's personal life, so what Crumpet asks or holds stays between them (STA-275).
const personal = (name) => /crumpet/i.test(name ?? '');

/** The board, as JARVIS may see it. A card that isn't plainly open to all is left out and counted; one of Crumpet's keeps its number only. */
export function guarded(get) {
  const hidden = new Set(), cards = new Map(), lists = new Map(); let people;
  const names = () => (people ??= (async () => {
    const { companyId } = await get('/agents/me'), all = await get(`/companies/${encodeURIComponent(companyId)}/agents`);
    return new Map(all.map(a => [a.id, a.name]));
  })());
  const mine = async (c) => personal((await names()).get(c.assigneeAgentId));
  const look = async (id) => {
    if (!cards.has(id)) cards.set(id, get(`/issues/${encodeURIComponent(id)}`));
    const c = await cards.get(id);
    if (c?.visibility !== 'open') throw new Error('that card isn\'t open to all');
    return c;
  };
  const read = async (path) => {
    const one = /^\/issues\/([^/?]+)(\/.*)?$/.exec(path);
    if (one) {
      const c = await look(decodeURIComponent(one[1]));
      if (await mine(c)) throw new Error('that card is personal');
      return one[2] ? get(path) : c;
    }
    const list = /^(\/companies\/[^/]+\/issues\?.*?)limit=(\d+)&offset=(\d+)$/.exec(path);
    if (!list) return get(path);
    // The pages are read here and cut again without the hidden cards, or the sitrep would take a page made shorter for the last one.
    const [, base, limit, offset] = list, size = Number(limit);
    if (!lists.has(base)) lists.set(base, (async () => {
      const all = new Map();
      for (let at = 0; ; at += size) {
        const got = await get(`${base}limit=${size}&offset=${at}`), before = all.size;
        if (!Array.isArray(got)) throw new Error('the board gave no list');
        for (const c of got) all.set(c.id, c);
        if (got.length < size) break;
        if (all.size === before) throw new Error('the board gave the same page twice');
      }
      const shown = [];
      for (const c of all.values()) {
        if (c.visibility !== 'open') hidden.add(c.id);
        else shown.push(await mine(c) ? { ...c, title: PERSONAL, description: null, unblockDescriptor: null } : c);
      }
      return shown;
    })());
    return (await lists.get(base)).slice(Number(offset), Number(offset) + size);
  };
  /** Named only if every card it's on is plainly open to all, and whoever asked is known and isn't Crumpet. */
  const mayName = async (i) => {
    try {
      const on = [i.card, ...(i.also ?? []).map(a => a.card)].filter(Boolean); let who = i.who;
      if (i.kind === 'approval') {
        const [asked, its] = await Promise.all([get(`/approvals/${encodeURIComponent(i.id)}`), get(`/approvals/${encodeURIComponent(i.id)}/issues`)]);
        who = (await names()).get(asked.requestedByAgentId);
        on.push(...its.map(c => c.identifier));
      }
      if (!on.length || !who?.trim() || personal(who)) return false;
      for (const c of await Promise.all(on.map(look))) if (await mine(c)) return false;
      return true;
    } catch { return false; }
  };
  return { get: read, mayName, hidden };
}

/** The cockpit's board reader, with the questions JARVIS may not name taken out and counted. */
export const quietReader = (boardReader, mayName, deps) => (settings) => {
  const its = boardReader(settings, deps);
  return { ...its, needsYou: async (...a) => {
    const got = await its.needsYou(...a), ok = await Promise.all(got.items.map(mayName)), more = ok.filter(x => !x).length;
    return { ...got, items: got.items.filter((_, n) => ok[n]), notRead: [...got.notRead, ...(more ? [`${more} more waiting that JARVIS may only count, not name. The Staple App shows them.`] : [])] };
  } };
};

/** The cockpit's reader wants the key in a file of its own shape. The real one isn't copied: that file holds a stand-in, and the key goes on here. */
export function withKey({ url, token, fetchImpl = fetch }) {
  return (to, o = {}) => {
    if (!String(to).startsWith(`${url}/api/`) || (o.method ?? 'GET') !== 'GET') return Promise.reject(new Error('only the board is read'));
    return fetchImpl(to, { ...o, redirect: 'error', headers: { ...o.headers, Authorization: `Bearer ${token}` } });
  };
}

const run = (args) => new Promise((yes, no) => {
  execFile('git', args, { timeout: 45_000, maxBuffer: 64 * 1024 * 1024, env: { PATH: process.env.PATH, HOME: '/nonexistent', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' } }, (e, out) => (e ? no(Object.assign(new Error('the public copy of the code couldn\'t be read'), { code: e.code })) : yes(out)));
});

/** Our public repos' merges, from a copy of the code. Fetching adds only what is new; what is there stays. */
export function publicCopy({ store, git = run, from = (repo) => `https://github.com/${repo}` }) {
  const ready = new Map();
  const at = (repo) => join(store, `${repo.replace('/', '--')}.git`);
  const fresh = (repo) => {
    if (!PUBLIC.includes(repo)) return Promise.reject(new Error('that repo isn\'t public'));
    if (!ready.has(repo)) {
      ready.set(repo, (async () => {
        const dir = at(repo);
        if (existsSync(dir)) { await git(['-C', dir, 'fetch', '-q', 'origin', '+refs/heads/main:refs/heads/main']); return dir; }
        mkdirSync(store, { recursive: true });
        const part = `${dir}.${process.pid}`;   // so a copy cut off half-way is never taken for a whole one
        try { await git(['clone', '-q', '--bare', '--filter=blob:none', '--single-branch', '--branch', 'main', from(repo), part]); renameSync(part, dir); } finally { rmSync(part, { recursive: true, force: true }); }
        return dir;
      })());
    }
    return ready.get(repo);
  };
  const merges = async (repo) => {
    const out = await git(['-C', await fresh(repo), 'log', 'main', '--first-parent', '--format=%H%x1f%cI%x1f%s%x1f%b%x1e']);
    return out.split('\x1e').map(r => r.trim().split('\x1f')).flatMap(([oid, when, subject, body]) => {
      const merge = /^Merge pull request #(\d+) /.exec(subject ?? ''), squash = /^(.*) \(#(\d+)\)$/.exec(subject ?? '');
      if (!merge && !squash) return [];
      return [{ oid, at: when, number: Number(merge ? merge[1] : squash[2]), title: merge ? (body ?? '').trim().split('\n')[0] || subject : squash[1] }];
    });
  };
  const files = async (repo, oid) => (await git(['-C', await fresh(repo), 'diff', '--name-only', '--no-renames', '-z', `${oid}^1`, oid])).split('\0').filter(Boolean);
  /** Is `oid` in what is live? Only a plain yes or no counts: a version this copy doesn't hold is an error, never a no. */
  const compare = async (repo, oid, live) => {
    const dir = await fresh(repo);
    if (![oid, live].every(c => SHA.test(c))) throw new Error('not a commit');
    try { await git(['-C', dir, 'merge-base', '--is-ancestor', oid, live]); return 'ahead'; } catch (e) { if (e.code === 1) return 'behind'; throw e; }
  };
  return { merges, files, compare };
}

/** Issues in our public repos. The newest hundred come in one read, and only one that isn't among them costs a read of its own. */
export function publicIssues({ fetchImpl = fetch } = {}) {
  const newest = new Map(), one = new Map();
  const read = async (path) => {
    let r;
    try { r = await fetchImpl(`https://api.github.com/${path}`, { redirect: 'error', signal: AbortSignal.timeout(20_000), headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'staple-jarvis-sitrep' } }); } catch { throw new Error('GitHub didn\'t answer'); }
    if (!r.ok) throw new Error([403, 429].includes(r.status) ? 'GitHub\'s hourly limit for reading without a key is used up' : `GitHub answered ${r.status}`);
    return r.json();
  };
  return async (repo, number) => {
    if (!PUBLIC.includes(repo)) throw new Error('that repo isn\'t public');
    if (!newest.has(repo)) newest.set(repo, read(`repos/${repo}/issues?state=all&sort=updated&direction=desc&per_page=100`));
    const got = (await newest.get(repo)).find(i => i.number === number);
    if (got) return got;
    const key = `${repo}#${number}`;
    if (!one.has(key)) one.set(key, read(`repos/${repo}/issues/${number}`));
    return one.get(key);
  };
}

/** Stands in for `gh` in the sitrep: the three questions it asks, and nothing else. */
export function publicGh({ copy, issue }) {
  return async (args) => {
    const repo = args[args.indexOf('--repo') + 1], [what, how, n] = args;
    if (what === 'issue' && how === 'view') { const i = await issue(repo, Number(n)); return JSON.stringify({ body: i.body ?? '', url: i.html_url }); }
    if (what === 'pr' && how === 'view') {
      const m = (await copy.merges(repo)).find(p => p.number === Number(n));
      if (!m) throw new Error('that merge isn\'t in the public copy');
      const files = await copy.files(repo, m.oid);
      return JSON.stringify({ files: files.map(path => ({ path })), changedFiles: files.length, mergeCommit: { oid: m.oid } });
    }
    const c = what === 'api' && /^repos\/([^/]+\/[^/]+)\/compare\/(\w+)\.\.\.(\w+)$/.exec(how ?? '');
    if (c) return JSON.stringify({ status: await copy.compare(c[1], c[2], c[3]) });
    throw new Error('not something JARVIS\'s sitrep reads');
  };
}

/** Stands in for the cockpit's GitHub reader, and gives its answer in the same shape. The sitrep itself keeps only its own days. */
export const publicMerges = (copy) => ({ repos }) => async () => {
  const short = (r) => r.split('/')[1], open = repos.filter(r => PUBLIC.includes(r)), shut = repos.filter(r => !PUBLIC.includes(r) && !SAID.includes(r)), merged = [], notRead = [];
  await Promise.all(open.map(async (repo) => {
    try {
      for (const m of await copy.merges(repo)) merged.push({ repo: short(repo), number: m.number, title: m.title, link: `https://github.com/${repo}/pull/${m.number}`, at: m.at });
    } catch (e) { notRead.push(`${short(repo)}: ${e.message}, so what merged there is unknown.`); }
  }));
  if (notRead.length === open.length) throw new Error('none of the public repos could be read');
  if (shut.length) notRead.push(`${shut.map(short).join(', ')}: private, so JARVIS doesn't read what merged there. Their finished cards are below.`);
  return { open: [], merged: merged.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)), notRead };
};

/** The same words without what every line repeats: a card's link, which its number gives, and the time, when it's the one at the top. */
export function shorter(text, url, prefix) {
  const top = /, read \d+ \w+ (\d\d:\d\d) /.exec(text)?.[1], link = `${url}/${prefix}/issues`;
  const [first, ...rest] = text.split('\n');
  const cut = (line) => {
    const parts = line.split(' | '), said = parts.filter(x => !x.startsWith(link)).join(' ').split(/[^\w-]+/);
    return parts.filter((x, n) => !n || !(x === `read ${top}` || x === link || (x.startsWith(`${link}/`) && said.includes(x.slice(link.length + 1))))).join(' | ');
  };
  return [first, `A card's page is ${link}/<its number>. Lines were read at ${top} unless they say otherwise.`, ...rest.map(cut)].join('\n');
}

export async function forJarvis({ cockpit, board, keyFile, boardFetch, get, copy, issue, now = Date.now }) {
  const { get: safe, mayName, hidden } = guarded(get);
  const got = await sitrep({
    cockpit: { ...cockpit, boardReader: quietReader(cockpit.boardReader, mayName, { fetchImpl: boardFetch, now }), githubReader: publicMerges(copy) },
    settings: { board }, keyFile, get: safe, gh: publicGh({ copy, issue }), now,
  });
  // The last part counts every other card, so what was left out is said there.
  if (hidden.size) got.parts.at(-1).unknown.push(`${hidden.size} more that aren't open to all, so JARVIS may only count them.`);
  return shorter(print(got, now()), board.url, board.prefix);
}

export async function main(env = process.env, { say = console.log, ...deps } = {}) {
  for (const k of ['JB_DIR', 'JB_BOARD', 'JS_COCKPIT', 'JS_STORE']) if (!env[k]) throw new Error(`${k} isn't set`);
  let cockpit;
  try { cockpit = Object.assign({}, ...await Promise.all(['src/sources/board.mjs', 'src/sources/github.mjs', 'src/panel.mjs'].map(f => import(pathToFileURL(join(env.JS_COCKPIT, f)))))); } catch { throw new Error('the cockpit\'s reader files can\'t be loaded'); }
  const url = parseBoardUrl(env.JB_BOARD), token = readToken({ keyFile: join(env.JB_DIR, 'board.key') }), keyFile = join(env.JS_STORE, 'stand-in.json');
  mkdirSync(env.JS_STORE, { recursive: true });
  writeFileSync(keyFile, JSON.stringify({ token: 'stand-in-not-a-key' }));
  const text = await forJarvis({ cockpit, board: { url, prefix: env.JB_PREFIX ?? 'STA' }, keyFile, boardFetch: withKey({ url, token }), get: boardGet({ url, token }), copy: publicCopy({ store: env.JS_STORE }), issue: publicIssues(), ...deps });
  say(text);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((e) => { console.error(`sitrep: ${e.message}`); process.exitCode = 1; });
