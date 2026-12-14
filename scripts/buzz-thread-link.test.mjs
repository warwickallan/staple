import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  MAX_DESCRIPTION_CHARS,
  MAX_TITLE_CHARS,
  apiBase,
  commentBody,
  linkThread,
  linksInText,
  parseArgs,
  parseBuzzLink,
  promoteThread,
  redactSecret,
  threadLink,
} from './buzz-thread-link.mjs';

// Made-up ids: no real channel, message, card, company or key.
const CH = '11111111-2222-3333-4444-555555555555';
const COMPANY_ID = '22222222-3333-4444-5555-666666666666';
const OTHER_COMPANY_ID = '33333333-4444-5555-6666-777777777777';
const ROOT = 'a'.repeat(64), REPLY = 'b'.repeat(64);
const LINK = `buzz://message?channel=${CH}&id=${ROOT}&thread=${ROOT}`;
const ISSUE = { id: '99999999-8888-7777-6666-555555555555', identifier: 'STA-7', companyId: COMPANY_ID };
const PARENT = { id: '77777777-6666-5555-4444-333333333333', identifier: 'STA-17', companyId: COMPANY_ID };
const CREATED = { id: '88888888-7777-6666-5555-444444444444', identifier: 'STA-99', companyId: COMPANY_ID };
const KEY = 'test-key-not-real';

// A pretend board: records every request, serves cards, search, /agents/me, and comments.
function board({
  comments = [],
  commentsByIssue = null,
  issues = null,
  missing = false,
  missingParent = false,
  postStatus = 201,
  createStatus = 201,
  meCompanyId = COMPANY_ID,
  errorText = null,
} = {}) {
  const calls = [];
  const allIssues = issues ?? [ISSUE];
  const commentsMap = commentsByIssue ?? { [ISSUE.id]: comments };
  const fetchFn = async (url, opts = {}) => {
    const u = new URL(url), method = opts.method ?? 'GET';
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ method, path: u.pathname + u.search, headers: opts.headers, body });
    const reply = (status, json) => new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } });

    if (method === 'GET' && u.pathname === '/api/agents/me') {
      return reply(200, { id: 'agent-1', companyId: meCompanyId });
    }
    if (method === 'GET' && /^\/api\/issues\/(STA-7|99999999-8888-7777-6666-555555555555)$/.test(u.pathname)) {
      return missing ? reply(404, { error: 'Issue not found' }) : reply(200, ISSUE);
    }
    if (method === 'GET' && /^\/api\/issues\/(STA-17|77777777-6666-5555-4444-333333333333)$/.test(u.pathname)) {
      return missingParent ? reply(404, { error: 'Issue not found' }) : reply(200, PARENT);
    }
    if (method === 'GET' && u.pathname === `/api/companies/${COMPANY_ID}/issues`) {
      const q = (u.searchParams.get('q') ?? '').toLowerCase();
      const limit = Number(u.searchParams.get('limit') ?? 100);
      const offset = Number(u.searchParams.get('offset') ?? 0);
      const matched = allIssues.filter(issue => {
        if (!q) return true;
        const issueComments = commentsMap[issue.id] ?? [];
        return (issue.title ?? '').toLowerCase().includes(q)
          || (issue.description ?? '').toLowerCase().includes(q)
          || issueComments.some(c => (c.body ?? '').toLowerCase().includes(q));
      });
      return reply(200, matched.slice(offset, offset + limit));
    }
    if (method === 'POST' && u.pathname === `/api/companies/${COMPANY_ID}/issues`) {
      if (createStatus >= 300) return reply(createStatus, { error: errorText ?? 'Create refused' });
      return reply(createStatus, { ...CREATED, ...body });
    }
    const commentsMatch = u.pathname.match(/^\/api\/issues\/([^/]+)\/comments$/);
    if (method === 'GET' && commentsMatch) {
      const list = commentsMap[commentsMatch[1]] ?? [];
      const after = u.searchParams.get('after'), limit = Number(u.searchParams.get('limit'));
      const start = after ? list.findIndex(c => c.id === after) + 1 : 0;
      return reply(200, list.slice(start, start + limit));
    }
    if (method === 'POST' && commentsMatch) {
      return reply(postStatus, postStatus < 300 ? { id: 'c-new', body: body.body } : { error: errorText ?? 'Agent run id required' });
    }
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
  assert.ok(!b.calls.some(c => c.method === 'POST' || c.method === 'PATCH'));
});

test('runless --live link succeeds without --run-id and sends no X-Paperclip-Run-Id header', async () => {
  const b = board({ comments: [{ id: 'c1', body: 'Started work.' }] });
  const r = await linkThread({ card: 'STA-7', link: LINK, key: KEY, live: true, fetchFn: b.fetchFn });
  assert.equal(r.action, 'posted');
  const posts = b.calls.filter(c => c.method === 'POST');
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].body, { body: `Buzz thread: ${LINK}` });
  assert.equal(posts[0].path, `/api/issues/${ISSUE.id}/comments`);
  assert.ok(b.calls.every(c => !('x-paperclip-run-id' in c.headers)), 'no x-paperclip-run-id header when runId is omitted');
});

test('--live with explicit --run-id still attaches X-Paperclip-Run-Id for backward compatibility', async () => {
  const b = board({ comments: [{ id: 'c1', body: 'Started work.' }] });
  const r = await linkThread({ card: 'STA-7', link: LINK, key: KEY, runId: 'run-1', live: true, fetchFn: b.fetchFn });
  assert.equal(r.action, 'posted');
  const posts = b.calls.filter(c => c.method === 'POST');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].headers['x-paperclip-run-id'], 'run-1');
});

test('the same thread already on the card, however it was written, means nothing is posted', async () => {
  for (const body of [
    `Buzz thread: ${LINK}`,
    `See [the thread](buzz://message?thread=${ROOT}&channel=${CH}&id=${REPLY}) for context`,
    `buzz://message?channel=${CH.toUpperCase()}&amp;id=${ROOT.toUpperCase()}`,
  ]) {
    const b = board({ comments: [{ id: 'c1', body }] });
    const r = await linkThread({ card: 'STA-7', link: LINK, key: KEY, live: true, fetchFn: b.fetchFn });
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
  const r = await linkThread({ card: 'STA-7', link: LINK, key: KEY, live: true, fetchFn: b.fetchFn });
  assert.equal(r.action, 'exists');
  assert.deepEqual(b.calls.filter(c => c.path.includes('/comments')).map(c => c.path), [
    `/api/issues/${ISSUE.id}/comments?order=asc&limit=500`, `/api/issues/${ISSUE.id}/comments?order=asc&limit=500&after=c499`]);
});

test('promote dry run checks existing cards and performs zero POST/PATCH', async () => {
  const b = board({ issues: [] });
  const r = await promoteThread({
    link: LINK,
    title: 'Promote thread to card',
    parent: 'STA-17',
    description: 'Scoped summary',
    key: KEY,
    fetchFn: b.fetchFn,
  });
  assert.deepEqual(r, {
    action: 'dry-run',
    companyId: COMPANY_ID,
    parent: 'STA-17',
    title: 'Promote thread to card',
    description: `Buzz thread: ${LINK}\n\nScoped summary`,
    body: `Buzz thread: ${LINK}`,
  });
  assert.ok(!b.calls.some(c => c.method === 'POST' || c.method === 'PATCH'));
  assert.deepEqual(b.calls.map(c => `${c.method} ${c.path}`), [
    'GET /api/issues/STA-17',
    `GET /api/companies/${COMPANY_ID}/issues?q=${ROOT}&limit=100`,
  ]);
});

test('promote --live creates one unassigned card (with parent & description) and posts canonical Buzz thread comment without run id', async () => {
  const b = board({ issues: [] });
  const r = await promoteThread({
    link: `buzz://message?id=${REPLY}&thread=${ROOT}&channel=${CH}`,
    title: '  Follow up on Buzz decision  ',
    parent: 'STA-17',
    description: 'Short context from Warwick.',
    key: KEY,
    live: true,
    fetchFn: b.fetchFn,
  });
  assert.deepEqual(r, {
    action: 'created',
    card: 'STA-99',
    issueId: CREATED.id,
    parent: 'STA-17',
    title: 'Follow up on Buzz decision',
    body: `Buzz thread: ${LINK}`,
    commentId: 'c-new',
  });
  const posts = b.calls.filter(c => c.method === 'POST');
  assert.equal(posts.length, 2);
  assert.equal(posts[0].path, `/api/companies/${COMPANY_ID}/issues`);
  assert.deepEqual(posts[0].body, {
    title: 'Follow up on Buzz decision',
    parentId: PARENT.id,
    assigneeAgentId: null,
    description: `Buzz thread: ${LINK}\n\nShort context from Warwick.`,
  });
  assert.equal(posts[1].path, `/api/issues/${CREATED.id}/comments`);
  assert.deepEqual(posts[1].body, { body: `Buzz thread: ${LINK}` });
  assert.ok(b.calls.every(c => !('x-paperclip-run-id' in c.headers)), 'runless promote sends no x-paperclip-run-id');
});

test('promote --live without --parent or --company resolves companyId via /api/agents/me and sets parentId: null', async () => {
  const b = board({ issues: [] });
  const r = await promoteThread({
    link: LINK,
    title: 'Standalone card',
    key: KEY,
    live: true,
    fetchFn: b.fetchFn,
  });
  assert.equal(r.action, 'created');
  assert.equal(r.parent, null);
  assert.equal(b.calls[0].path, '/api/agents/me');
  const createCall = b.calls.find(c => c.method === 'POST' && c.path === `/api/companies/${COMPANY_ID}/issues`);
  assert.deepEqual(createCall.body, {
    title: 'Standalone card',
    parentId: null,
    assigneeAgentId: null,
    description: `Buzz thread: ${LINK}`,
  });
});

test('promote is idempotent on exact canonical link (zero POSTs), and non-canonical mentions do not block promote', async () => {
  const exact = board({
    issues: [ISSUE],
    commentsByIssue: { [ISSUE.id]: [{ id: 'c1', body: `Buzz thread: ${LINK}` }] },
  });
  const rExact = await promoteThread({
    link: `buzz://message?id=${REPLY}&thread=${ROOT}&channel=${CH}`,
    title: 'Duplicate attempt',
    company: COMPANY_ID,
    key: KEY,
    live: true,
    fetchFn: exact.fetchFn,
  });
  assert.deepEqual(rExact, {
    action: 'exists',
    card: 'STA-7',
    issueId: ISSUE.id,
    body: `Buzz thread: ${LINK}`,
  });
  assert.ok(!exact.calls.some(c => c.method === 'POST' || c.method === 'PATCH'), 'no writes when thread is already promoted');

  // Non-canonical mentions (inline prose, reply-link form, uppercase hex, &amp;) do not block promote.
  for (const mentionComment of [
    `See [thread](buzz://message?thread=${ROOT}&channel=${CH}&id=${REPLY})`,
    `buzz://message?channel=${CH.toUpperCase()}&amp;id=${ROOT.toUpperCase()}`,
    `buzz://message?id=${REPLY.toUpperCase()}&amp;channel=${CH.toUpperCase()}&amp;thread=${ROOT.toUpperCase()}`,
  ]) {
    const b = board({
      issues: [ISSUE],
      commentsByIssue: { [ISSUE.id]: [{ id: 'c1', body: mentionComment }] },
    });
    const r = await promoteThread({
      link: `buzz://message?id=${REPLY}&thread=${ROOT}&channel=${CH}`,
      title: 'Promote despite mention',
      company: COMPANY_ID,
      key: KEY,
      live: true,
      fetchFn: b.fetchFn,
    });
    assert.equal(r.action, 'created', mentionComment);
    assert.equal(b.calls.filter(c => c.method === 'POST').length, 2, mentionComment);
  }

  // A card mentioning a different thread root does not block promotion.
  const other = board({
    issues: [ISSUE],
    commentsByIssue: { [ISSUE.id]: [{ id: 'c1', body: `Buzz thread: ${threadLink(CH, REPLY)}` }] },
  });
  const res = await promoteThread({
    link: LINK,
    title: 'New thread card',
    company: COMPANY_ID,
    key: KEY,
    fetchFn: other.fetchFn,
  });
  assert.equal(res.action, 'dry-run');
});

test('promote scans paginated search results so an existing card on page 2 is still found', async () => {
  const filler = Array.from({ length: 100 }, (_, i) => ({
    id: `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`,
    identifier: `STA-${100 + i}`,
    title: `Mentions ${ROOT} in prose`,
    companyId: COMPANY_ID,
  }));
  const issues = [...filler, ISSUE];
  const commentsByIssue = { [ISSUE.id]: [{ id: 'c1', body: `Buzz thread: ${LINK}` }] };
  const b = board({ issues, commentsByIssue });
  const r = await promoteThread({
    link: LINK,
    title: 'Duplicate on page 2',
    company: COMPANY_ID,
    key: KEY,
    live: true,
    fetchFn: b.fetchFn,
  });
  assert.equal(r.action, 'exists');
  assert.equal(r.card, 'STA-7');
  assert.ok(!b.calls.some(c => c.method === 'POST'));
  assert.ok(b.calls.some(c => c.path === `/api/companies/${COMPANY_ID}/issues?q=${ROOT}&limit=100&offset=100`));
});

test('missing card, missing key, missing/invalid promote args, and refused writes fail cleanly with 0 requests on validation errors', async () => {
  await assert.rejects(linkThread({ card: 'STA-7', link: LINK, key: KEY, fetchFn: board({ missing: true }).fetchFn }), /card STA-7 not found/);
  await assert.rejects(linkThread({ card: 'STA-7', link: LINK, key: '', fetchFn: board().fetchFn }), /no key/);
  await assert.rejects(linkThread({ card: 'STA-7', link: LINK, key: KEY, live: true, fetchFn: board({ postStatus: 401 }).fetchFn }), /401 Agent run id required/);
  await assert.rejects(linkThread({ card: 'drop table', link: LINK, key: KEY, fetchFn: board().fetchFn }), /identifier like STA-72/);

  const b = board();
  await assert.rejects(promoteThread({ link: LINK, title: '   ', key: KEY, fetchFn: b.fetchFn }), /--title is required/);
  await assert.rejects(promoteThread({ link: LINK, title: 'x'.repeat(MAX_TITLE_CHARS + 1), key: KEY, fetchFn: b.fetchFn }), /--title must be at most/);
  await assert.rejects(promoteThread({ link: LINK, title: 'ok', description: 'd'.repeat(MAX_DESCRIPTION_CHARS + 1), key: KEY, fetchFn: b.fetchFn }), /--description must be at most/);
  await assert.rejects(promoteThread({ link: LINK, title: 'ok', parent: 'bad parent', key: KEY, fetchFn: b.fetchFn }), /--parent must be/);
  await assert.rejects(promoteThread({ link: LINK, title: 'ok', company: 'not-a-uuid', key: KEY, fetchFn: b.fetchFn }), /--company must be/);
  await assert.rejects(promoteThread({ link: LINK, title: 'ok', key: '', fetchFn: b.fetchFn }), /no key/);
  assert.equal(b.calls.length, 0, 'nothing is read or written before arguments are sound');

  await assert.rejects(promoteThread({ link: LINK, title: 'ok', parent: 'STA-17', key: KEY, fetchFn: board({ missingParent: true }).fetchFn }), /parent card STA-17 not found/);
  await assert.rejects(promoteThread({ link: LINK, title: 'ok', parent: 'STA-17', company: OTHER_COMPANY_ID, key: KEY, fetchFn: board().fetchFn }), /different company/);
  await assert.rejects(promoteThread({ link: LINK, title: 'ok', key: KEY, fetchFn: board({ meCompanyId: null }).fetchFn }), /no company/);
  await assert.rejects(promoteThread({ link: LINK, title: 'ok', company: COMPANY_ID, key: KEY, live: true, fetchFn: board({ issues: [], createStatus: 403 }).fetchFn }), /403 Create refused/);
});

test('the key is never printed in errors (even if echoed by server), and arguments come from flags or the environment', async () => {
  const err1 = await linkThread({
    card: 'STA-7',
    link: LINK,
    key: KEY,
    live: true,
    fetchFn: board({ postStatus: 403, errorText: `denied for ${KEY}` }).fetchFn,
  }).catch(e => e);
  assert.ok(!err1.message.includes(KEY));
  assert.ok(err1.message.includes('[REDACTED]'));

  const err2 = await promoteThread({
    link: LINK,
    title: 'Test',
    company: COMPANY_ID,
    key: KEY,
    live: true,
    fetchFn: board({ issues: [], createStatus: 403, errorText: `bad key ${KEY}` }).fetchFn,
  }).catch(e => e);
  assert.ok(!err2.message.includes(KEY));
  assert.ok(err2.message.includes('[REDACTED]'));
  assert.equal(redactSecret(`token=${KEY}`, KEY), 'token=[REDACTED]');

  const dir = mkdtempSync(join(tmpdir(), 'buzz-thread-link-'));
  try {
    writeFileSync(join(dir, 'key'), `${KEY}\n`);
    const a = parseArgs(['STA-7', '--channel', CH, '--root', ROOT, '--key-file', join(dir, 'key'), '--api', 'http://127.0.0.1:3200/api/', '--live'], {});
    assert.deepEqual(a, { card: 'STA-7', link: LINK, api: 'http://127.0.0.1:3200/api/', key: KEY, runId: null, live: true });
    assert.equal(apiBase(a.api), 'http://127.0.0.1:3200');

    const e = parseArgs(['STA-7', '--link', `buzz://message?channel=${CH}&id=${REPLY}&thread=${ROOT}`], { PAPERCLIP_API_KEY: KEY, PAPERCLIP_RUN_ID: 'run-9', PAPERCLIP_API_URL: 'http://x:1' });
    assert.deepEqual(e, { card: 'STA-7', link: LINK, api: 'http://x:1', key: KEY, runId: 'run-9', live: false });

    const p = parseArgs(
      ['--create', '--title', 'New card', '--parent', 'STA-17', '--description', 'Context', '--link', `buzz://message?channel=${CH}&id=${REPLY}&thread=${ROOT}`, '--live'],
      { PAPERCLIP_API_KEY: KEY, PAPERCLIP_COMPANY_ID: COMPANY_ID },
    );
    assert.deepEqual(p, {
      create: true,
      title: 'New card',
      description: 'Context',
      parent: 'STA-17',
      company: COMPANY_ID,
      link: LINK,
      api: 'http://127.0.0.1:3100',
      key: KEY,
      runId: null,
      live: true,
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }

  assert.throws(() => parseArgs(['STA-7', '--link', LINK, '--channel', CH], {}), /not both/);
  assert.throws(() => parseArgs(['--live'], {}), /usage/);
  assert.throws(() => parseArgs(['STA-7', '--root'], {}), /needs a value/);
  assert.throws(() => parseArgs(['--create', '--link', LINK], {}), /--create requires --title/);
  assert.throws(() => parseArgs(['STA-7', '--create', '--title', 'x', '--link', LINK], {}), /do not pass a card argument/);
  assert.throws(() => parseArgs(['STA-7', '--title', 'x', '--link', LINK], {}), /--title can only be used with --create/);
  assert.throws(() => apiBase('file:///etc'), /http/);
});
