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
const OTHER = 'a card JARVIS may only count', SHA = /^[0-9a-f]{40}$/;
// Crumpet looks after Warwick's personal life, so what Crumpet asks, makes, holds or says stays between them (STA-275). An agent the
// board doesn't name to us could be Crumpet, so it counts as Crumpet.
const personal = (name) => !name?.trim() || /crumpet/i.test(name);

/** The board, as JARVIS may see it. Every board read goes through here, the cockpit's too, so what is held back in one part can't turn up
 *  in another. A card that isn't plainly open to all, or that Crumpet has anything to do with, is left out and counted, number and all. */
export function guarded(get) {
  const hidden = new Map(), withheld = new Set(), kept = new Map();
  const once = (key, read) => { if (!kept.has(key)) kept.set(key, read()); return kept.get(key); };
  const co = () => once('co', async () => `/companies/${encodeURIComponent((await get('/agents/me')).companyId)}`);
  const names = () => once('names', async () => new Map((await get(`${await co()}/agents`)).map(a => [a.id, a.name])));
  const openProjects = () => once('projects', async () => new Set((await get(`${await co()}/projects?includeArchived=true`)).filter(p => p.visibility === 'open').map(p => p.id)));
  const raw = (id) => once(`card ${id}`, () => get(`/issues/${encodeURIComponent(id)}`));
  /** May it be named? The app's own rule (authorization.ts): a card is as private as its project and the cards above it. An
   *  ordinary sub-card names the card above it too, so that alone hides nothing: the card above is looked at. */
  const may = async (c, seen = []) => {
    if (c?.visibility !== 'open' || c.privacyRootIssueId || c.channelId || (c.projectId && !(await openProjects()).has(c.projectId))) return false;
    const who = await names();
    if ([c.assigneeAgentId, c.createdByAgentId, c.conversationAgentId, c.unblockDescriptor?.owner?.agentId, c.executionState?.currentParticipant?.agentId].some(id => id && personal(who.get(id)))) return false;
    for (const up of new Set([c.parentId, c.privacyParentIssueId].filter(Boolean))) if (seen.includes(up) || !await raw(up).then(p => may(p, [...seen, up]), () => false)) return false;
    return true;
  };
  const look = async (id) => {
    const c = await raw(id);
    if (!await may(c)) throw new Error('that card may only be counted');
    return c;
  };
  /** Kept in its place, as a later note can matter, but without its words. */
  const quiet = async (notes) => { const who = await names(); return notes.map(n => ([n.authorAgentId, n.derivedAuthorAgentId].some(id => id && personal(who.get(id))) ? { ...n, body: 'A personal note' } : n)); };
  /** A question or approval is named only if it's on a card, every card it's on is open, and whoever asked is known and isn't Crumpet. */
  const mayName = async (key, asker, on) => {
    try { if (personal((await names()).get(asker))) throw new Error('personal'); const ids = await on(); if (!ids.length) throw new Error('on no card'); await Promise.all(ids.map(look)); return true; } catch { withheld.add(key); return false; }
  };
  const only = async (all, ok) => { const yes = await Promise.all(all.map(ok)); return all.filter((_, n) => yes[n]); };
  const cardsOf = (id) => once(`on ${id}`, () => get(`/approvals/${encodeURIComponent(id)}/issues`));
  const mayApproval = (a) => once(`may ${a.id}`, () => mayName(a.id, a.requestedByAgentId, async () => (await cardsOf(a.id)).map(c => c.id)));
  const list = (v) => { if (!Array.isArray(v)) throw new Error('the board gave no list'); return v; };

  const read = async (path) => {
    if (path === '/health' || path === '/agents/me') return get(path);
    const one = /^\/issues\/([^/?]+)(?:\/(comments|approvals))?$/.exec(path);
    if (one) {
      const c = await look(decodeURIComponent(one[1]));
      // What it waits for is given by number, so one that may only be counted loses it here too.
      if (!one[2]) return { ...c, blockedBy: await Promise.all((c.blockedBy ?? []).map(b => look(b.id).then(() => b, () => ({ status: b.status, identifier: OTHER })))) };
      const got = list(await get(path));
      return one[2] === 'comments' ? quiet(got) : got.map(({ id, status, decidedAt, decidedByUserId }) => ({ id, status, decidedAt, decidedByUserId }));
    }
    const asked = /^\/approvals\/([^/?]+)(?:\/(issues|comments))?$/.exec(path);
    if (asked) {
      const id = decodeURIComponent(asked[1]), a = await get(`/approvals/${encodeURIComponent(id)}`);
      if (!await mayApproval(a)) throw new Error('that question may only be counted');
      return !asked[2] ? a : asked[2] === 'issues' ? cardsOf(id) : quiet(list(await get(path)));
    }
    if (!path.startsWith(`${await co()}/`)) throw new Error('not something JARVIS\'s sitrep reads');
    const what = path.slice((await co()).length);
    if (what === '/agents') return list(await get(path)).filter(a => !personal(a.name));   // or Crumpet would be said to have no card
    if (what === '/projects?includeArchived=true') return get(path);
    if (/^\/live-runs\?limit=\d+$/.test(what)) return list(await get(path)).map(({ agentId, status }) => ({ agentId, status }));
    if (what === '/approvals?status=pending') return only(list(await get(path)), mayApproval);
    if (what === '/owner-questions') {
      const who = await names(), waiting = list((await get(path))?.questions).filter(q => q.state === 'open');
      const shown = await only(waiting, q => mayName(q.id, q.askedBy?.id, async () => { if (q.private !== false || (await look(q.issueId)).identifier !== q.card) throw new Error('private'); return [q.issueId]; }));
      return { questions: shown.map(q => ({ ...q, askedBy: { id: q.askedBy.id, name: who.get(q.askedBy.id) } })) };
    }
    // The pages are read here and cut again without the hidden cards, or the sitrep would take a page made shorter for the last one.
    const [, base, limit, offset] = /^(\/issues\?(?:status=\w+&)?)limit=(\d+)&offset=(\d+)$/.exec(what) ?? [], size = Number(limit);
    if (!base) throw new Error('not something JARVIS\'s sitrep reads');
    const shown = await once(`list ${base}`, async () => {
      const all = new Map();
      for (let at = 0; ; at += size) {
        const got = list(await get(`${await co()}${base}limit=${size}&offset=${at}`)), before = all.size;
        for (const c of got) all.set(c.id, c);
        if (got.length < size) break;
        if (all.size === before) throw new Error('the board gave the same page twice');
      }
      const cards = [...all.values()], yes = await Promise.all(cards.map(c => may(c)));
      return cards.filter((c, n) => yes[n] || !hidden.set(c.id, c));
    });
    return shown.slice(Number(offset), Number(offset) + size);
  };
  /** An open card's own words can still point at one left out, such as "after STA-9". */
  const unpointed = (text) => { const gone = new Set([...hidden.values()].map(c => c.identifier?.toUpperCase())); return text.replace(/\b[a-z]+-\d+\b/gi, w => (gone.has(w.toUpperCase()) ? OTHER : w)); };
  return { get: read, hidden, withheld, unpointed };
}

/** The cockpit's board reader, with how many questions were kept from it said in its answer. */
export const quietReader = (boardReader, withheld, deps) => (settings) => {
  const its = boardReader(settings, deps);
  return { ...its, needsYou: async (...a) => {
    const got = await its.needsYou(...a);
    return { ...got, notRead: [...got.notRead, ...(withheld.size ? [`${withheld.size} more waiting that JARVIS may only count, not name. The Staple App shows them.`] : [])] };
  } };
};

/** The cockpit's reader asks as if over the web, with a key from a file. It gets the guarded board instead, and the key it sends is a
 *  stand-in that goes nowhere. */
export const asFetch = ({ url, get }) => async (to, o = {}) => {
  if (!String(to).startsWith(`${url}/api/`) || (o.method ?? 'GET') !== 'GET') throw new Error('only the board is read');
  const path = String(to).slice(`${url}/api`.length), answer = (status, v) => ({ ok: status === 200, status, text: async () => JSON.stringify(v) });
  try { return answer(200, await get(path)); } catch (e) {
    const status = /^the board answered (\d+)$/.exec(e.message)?.[1];
    if (status) return answer(Number(status), null);
    throw e;
  }
};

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

export async function forJarvis({ cockpit, board, keyFile, get, copy, issue, now = Date.now }) {
  const { get: safe, hidden, withheld, unpointed } = guarded(get);
  const got = await sitrep({
    cockpit: { ...cockpit, boardReader: quietReader(cockpit.boardReader, withheld, { fetchImpl: asFetch({ url: board.url, get: safe }), now }), githubReader: publicMerges(copy) },
    settings: { board }, keyFile, get: safe, gh: publicGh({ copy, issue }), now,
  });
  // The last part counts every other card, so what was left out is said there.
  const stuck = [...hidden.values()].filter(c => ['blocked', 'in_review'].includes(c.status)).length;
  if (stuck) got.parts[0].unknown.push(`${stuck} more blocked or in review that JARVIS may only count, so whether any waits on Warwick isn't said here.`);
  if (hidden.size) got.parts.at(-1).unknown.push(`${hidden.size} more cards that JARVIS may only count.`);
  return shorter(unpointed(print(got, now())), board.url, board.prefix);
}

export async function main(env = process.env, { say = console.log, ...deps } = {}) {
  for (const k of ['JB_DIR', 'JB_BOARD', 'JS_COCKPIT', 'JS_STORE']) if (!env[k]) throw new Error(`${k} isn't set`);
  let cockpit;
  try { cockpit = Object.assign({}, ...await Promise.all(['src/sources/board.mjs', 'src/sources/github.mjs', 'src/panel.mjs'].map(f => import(pathToFileURL(join(env.JS_COCKPIT, f)))))); } catch { throw new Error('the cockpit\'s reader files can\'t be loaded'); }
  const url = parseBoardUrl(env.JB_BOARD), token = readToken({ keyFile: join(env.JB_DIR, 'board.key') }), keyFile = join(env.JS_STORE, 'stand-in.json');
  mkdirSync(env.JS_STORE, { recursive: true });
  writeFileSync(keyFile, JSON.stringify({ token: 'stand-in-not-a-key' }));
  const text = await forJarvis({ cockpit, board: { url, prefix: env.JB_PREFIX ?? 'STA' }, keyFile, get: boardGet({ url, token }), copy: publicCopy({ store: env.JS_STORE }), issue: publicIssues(), ...deps });
  say(text);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((e) => { console.error(`sitrep: ${e.message}`); process.exitCode = 1; });
