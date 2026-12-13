import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { apiBase, commentBody, linkThread, linksInText, parseArgs, parseBuzzLink, threadLink } from './buzz-thread-link.mjs';

// Made-up ids: no real channel, message, card or key.
const CH = '11111111-2222-3333-4444-555555555555';
const ROOT = 'a'.repeat(64), REPLY = 'b'.repeat(64);
const LINK = `buzz://message?channel=${CH}&id=${ROOT}&thread=${ROOT}`;
const ISSUE = { id: '99999999-8888-7777-6666-555555555555', identifier: 'STA-7' };
const KEY = 'test-key-not-real';

// A pretend board: records every request, serves one card and its comments.
function board({ comments = [], missing = false, postStatus = 201 } = {}) {
  const calls = [];
  const fetchFn = async (url, opts = {}) => {
    const u = new URL(url), method = opts.method ?? 'GET';
    calls.push({ method, path: u.pathname + u.search, headers: opts.headers, body: opts.body ? JSON.parse(opts.body) : null });
    const reply = (status, json) => new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } });
    if (method === 'GET' && /^\/api\/issues\/(STA-7|99999999-8888-7777-6666-555555555555)$/.test(u.pathname)) return missing ? reply(404, { error: 'Issue not found' }) : reply(200, ISSUE);
    if (method === 'GET' && u.pathname === `/api/issues/${ISSUE.id}/comments`) {
      const after = u.searchParams.get('after'), limit = Number(u.searchParams.get('limit'));
      const start = after ? comments.findIndex(c => c.id === after) + 1 : 0;
      return reply(200, comments.slice(start, start + limit));
    }
    if (method === 'POST' && u.pathname === `/api/issues/${ISSUE.id}/comments`) return reply(postStatus, postStatus < 300 ? { id: 'c-new', body: JSON.parse(opts.body).body } : { error: 'Agent run id required' });
    return reply(404, { error: 'no route' });
  };
  return { fetchFn, calls };
}

test('the link is the canonical form `buzz messages thread --link` takes, built from channel and root', () => {
  assert.equal(threadLink(CH, ROOT), LINK);
  assert.equal(threadLink(CH.toUpperCase(), ROOT.toUpperCase()), LINK);
  assert.equal(parseBuzzLink(`buzz://message?id=${REPLY}&thread=${ROOT}&channel=${CH}`), LINK, 'a reply link names its thread root');
  assert.equal(parseBuzzLink(`buzz://message?channel=${CH}&id=${ROOT}`), LINK, 'a root message link with no thread');
  assert.throws(() => threadLink('general', ROOT), /channel UUID/);
  assert.throws(() => threadLink(CH, 'abc'), /64-character/);
  assert.throws(() => parseBuzzLink('https://example.com/?channel=x'), /buzz:\/\/message/);
  assert.equal(commentBody(LINK), `Buzz thread: ${LINK}`);
});

test('dry run by default: checks the card, reads its comments, posts nothing', async () => {
  const b = board();
  const r = await linkThread({ card: 'STA-7', link: LINK, key: KEY, fetchFn: b.fetchFn });
  assert.deepEqual(r, { action: 'dry-run', card: 'STA-7', body: `Buzz thread: ${LINK}` });
  assert.deepEqual(b.calls.map(c => `${c.method} ${c.path}`), ['GET /api/issues/STA-7', `GET /api/issues/${ISSUE.id}/comments?order=asc&limit=500`]);
  assert.ok(b.calls.every(c => c.headers.authorization === `Bearer ${KEY}`));
});

test('--live posts exactly one comment with the agent key and run id', async () => {
  const b = board({ comments: [{ id: 'c1', body: 'Started work.' }] });
  const r = await linkThread({ card: 'STA-7', link: LINK, key: KEY, runId: 'run-1', live: true, fetchFn: b.fetchFn });
  assert.equal(r.action, 'posted');
  const posts = b.calls.filter(c => c.method === 'POST');
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].body, { body: `Buzz thread: ${LINK}` });
  assert.equal(posts[0].headers['x-paperclip-run-id'], 'run-1');
  assert.equal(posts[0].path, `/api/issues/${ISSUE.id}/comments`);
});

test('the same thread already on the card, however it was written, means nothing is posted', async () => {
  for (const body of [
    `Buzz thread: ${LINK}`,
    `See [the thread](buzz://message?thread=${ROOT}&channel=${CH}&id=${REPLY}) for context`,
    `buzz://message?channel=${CH.toUpperCase()}&amp;id=${ROOT.toUpperCase()}`,
  ]) {
    const b = board({ comments: [{ id: 'c1', body }] });
    const r = await linkThread({ card: 'STA-7', link: LINK, key: KEY, runId: 'run-1', live: true, fetchFn: b.fetchFn });
    assert.equal(r.action, 'exists', body);
    assert.ok(!b.calls.some(c => c.method === 'POST'));
  }
  const other = board({ comments: [{ id: 'c1', body: `Buzz thread: ${threadLink(CH, REPLY)}` }] });
  assert.equal((await linkThread({ card: 'STA-7', link: LINK, key: KEY, fetchFn: other.fetchFn })).action, 'dry-run', 'another thread is not a match');
  assert.deepEqual(linksInText(null), []);
});

test('comments are read page by page, so a link on a later page still counts', async () => {
  const comments = Array.from({ length: 501 }, (_, i) => ({ id: `c${i}`, body: i === 500 ? `Buzz thread: ${LINK}` : 'note' }));
  const b = board({ comments });
  const r = await linkThread({ card: 'STA-7', link: LINK, key: KEY, runId: 'run-1', live: true, fetchFn: b.fetchFn });
  assert.equal(r.action, 'exists');
  assert.deepEqual(b.calls.filter(c => c.path.includes('/comments')).map(c => c.path), [
    `/api/issues/${ISSUE.id}/comments?order=asc&limit=500`, `/api/issues/${ISSUE.id}/comments?order=asc&limit=500&after=c499`]);
});

test('a missing card, a missing key, --live without a run id, and a refused post all fail with a clear message', async () => {
  await assert.rejects(linkThread({ card: 'STA-7', link: LINK, key: KEY, fetchFn: board({ missing: true }).fetchFn }), /card STA-7 not found/);
  await assert.rejects(linkThread({ card: 'STA-7', link: LINK, key: '', fetchFn: board().fetchFn }), /no key/);
  const b = board();
  await assert.rejects(linkThread({ card: 'STA-7', link: LINK, key: KEY, live: true, fetchFn: b.fetchFn }), /needs a run id/);
  assert.equal(b.calls.length, 0, 'nothing is read or written before the arguments are sound');
  await assert.rejects(linkThread({ card: 'STA-7', link: LINK, key: KEY, runId: 'r', live: true, fetchFn: board({ postStatus: 401 }).fetchFn }), /401 Agent run id required/);
  await assert.rejects(linkThread({ card: 'drop table', link: LINK, key: KEY, fetchFn: board().fetchFn }), /identifier like STA-72/);
});

test('the key is never printed in errors, and arguments come from flags or the environment', async () => {
  const err = await linkThread({ card: 'STA-7', link: LINK, key: KEY, runId: 'r', live: true, fetchFn: board({ postStatus: 403 }).fetchFn }).catch(e => e);
  assert.ok(!err.message.includes(KEY));
  const dir = mkdtempSync(join(tmpdir(), 'buzz-thread-link-'));
  try {
    writeFileSync(join(dir, 'key'), `${KEY}\n`);
    const a = parseArgs(['STA-7', '--channel', CH, '--root', ROOT, '--key-file', join(dir, 'key'), '--api', 'http://127.0.0.1:3200/api/', '--live'], {});
    assert.deepEqual(a, { card: 'STA-7', link: LINK, api: 'http://127.0.0.1:3200/api/', key: KEY, runId: null, live: true });
    assert.equal(apiBase(a.api), 'http://127.0.0.1:3200');
    const e = parseArgs(['STA-7', '--link', `buzz://message?channel=${CH}&id=${REPLY}&thread=${ROOT}`], { PAPERCLIP_API_KEY: KEY, PAPERCLIP_RUN_ID: 'run-9', PAPERCLIP_API_URL: 'http://x:1' });
    assert.deepEqual(e, { card: 'STA-7', link: LINK, api: 'http://x:1', key: KEY, runId: 'run-9', live: false });
  } finally { rmSync(dir, { recursive: true, force: true }); }
  assert.throws(() => parseArgs(['STA-7', '--link', LINK, '--channel', CH], {}), /not both/);
  assert.throws(() => parseArgs(['--live'], {}), /usage/);
  assert.throws(() => parseArgs(['STA-7', '--root'], {}), /needs a value/);
  assert.throws(() => apiBase('file:///etc'), /http/);
});
