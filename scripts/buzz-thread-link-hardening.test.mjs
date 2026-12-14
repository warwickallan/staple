import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  MAX_DESCRIPTION_CHARS,
  commentBody,
  hasCanonicalThreadLine,
  linkThread,
  parseArgs,
  promoteThread,
  threadLink,
} from './buzz-thread-link.mjs';

// Made-up ids: no real channel, message, card, company or key.
const CH = '11111111-2222-3333-4444-555555555555';
const OTHER_CH = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const COMPANY_ID = '22222222-3333-4444-5555-666666666666';
const ROOT = 'a'.repeat(64);
const REPLY = 'b'.repeat(64);
const LINK = `buzz://message?channel=${CH}&id=${ROOT}&thread=${ROOT}`;
const CANONICAL_LINE = `Buzz thread: ${LINK}`;
const KEY = 'test-key-not-real';
const SCRIPT_PATH = fileURLToPath(new URL('./buzz-thread-link.mjs', import.meta.url));

function statefulBoard({
  issues = [],
  commentsByIssue = {},
  failNextCommentPosts = 0,
  truncateListDescriptions = false,
} = {}) {
  const calls = [];
  const storedIssues = issues.map(i => ({ ...i }));
  const storedComments = Object.fromEntries(
    Object.entries(commentsByIssue).map(([k, v]) => [k, v.map(c => ({ ...c }))]),
  );
  let remainingCommentFailures = failNextCommentPosts;
  let seq = 100;

  const handle = async (method, path, headers, body) => {
    const u = new URL(path, 'http://127.0.0.1');
    calls.push({ method, path: u.pathname + u.search, headers, body });

    if (method === 'GET' && u.pathname === '/api/agents/me') {
      return { status: 200, json: { id: 'agent-1', companyId: COMPANY_ID } };
    }
    const issueGet = u.pathname.match(/^\/api\/issues\/([^/]+)$/);
    if (method === 'GET' && issueGet) {
      const ref = decodeURIComponent(issueGet[1]);
      const found = storedIssues.find(i => i.id === ref || i.identifier === ref);
      return found ? { status: 200, json: { ...found } } : { status: 404, json: { error: 'Issue not found' } };
    }
    if (method === 'GET' && u.pathname === `/api/companies/${COMPANY_ID}/issues`) {
      const q = (u.searchParams.get('q') ?? '').toLowerCase();
      const limit = Number(u.searchParams.get('limit') ?? 100);
      const offset = Number(u.searchParams.get('offset') ?? 0);
      const matched = storedIssues.filter(issue => {
        if (!q) return true;
        const issueComments = storedComments[issue.id] ?? [];
        return (issue.title ?? '').toLowerCase().includes(q)
          || (issue.description ?? '').toLowerCase().includes(q)
          || issueComments.some(c => (c.body ?? '').toLowerCase().includes(q));
      }).map(issue => {
        if (!truncateListDescriptions || typeof issue.description !== 'string' || issue.description.length <= 1200) {
          return { ...issue };
        }
        return {
          ...issue,
          description: issue.description.slice(0, 1200),
          descriptionTruncated: true,
        };
      });
      return { status: 200, json: matched.slice(offset, offset + limit) };
    }
    if (method === 'POST' && u.pathname === `/api/companies/${COMPANY_ID}/issues`) {
      seq += 1;
      const created = {
        id: `00000000-0000-0000-0000-${String(seq).padStart(12, '0')}`,
        identifier: `STA-${seq}`,
        companyId: COMPANY_ID,
        ...body,
      };
      storedIssues.push(created);
      return { status: 201, json: { ...created } };
    }
    const commentsMatch = u.pathname.match(/^\/api\/issues\/([^/]+)\/comments$/);
    if (method === 'GET' && commentsMatch) {
      const list = storedComments[commentsMatch[1]] ?? [];
      const after = u.searchParams.get('after');
      const limit = Number(u.searchParams.get('limit'));
      const start = after ? list.findIndex(c => c.id === after) + 1 : 0;
      return { status: 200, json: list.slice(start, start + limit) };
    }
    if (method === 'POST' && commentsMatch) {
      if (remainingCommentFailures > 0) {
        remainingCommentFailures -= 1;
        return { status: 500, json: { error: 'Simulated comment failure' } };
      }
      const list = (storedComments[commentsMatch[1]] ??= []);
      const comment = { id: `c-${list.length + 1}`, body: body.body };
      list.push(comment);
      return { status: 201, json: comment };
    }
    return { status: 404, json: { error: 'no route' } };
  };

  const fetchFn = async (url, opts = {}) => {
    const u = new URL(url);
    const body = opts.body ? JSON.parse(opts.body) : null;
    const res = await handle(opts.method ?? 'GET', u.pathname + u.search, opts.headers ?? {}, body);
    return new Response(JSON.stringify(res.json), {
      status: res.status,
      headers: { 'content-type': 'application/json' },
    });
  };

  return { fetchFn, calls, storedIssues, storedComments, handle };
}

test('promote prepends canonical link to description (with, without, or blank --description) and validates combined length upfront', async () => {
  for (const [descArg, expectedDesc] of [
    [undefined, CANONICAL_LINE],
    [null, CANONICAL_LINE],
    ['   \n\t  ', CANONICAL_LINE],
    ['Context from thread.', `${CANONICAL_LINE}\n\nContext from thread.`],
  ]) {
    const b = statefulBoard();
    const dry = await promoteThread({
      link: `buzz://message?id=${REPLY}&thread=${ROOT}&channel=${CH}`,
      title: 'Card title',
      description: descArg,
      company: COMPANY_ID,
      key: KEY,
      fetchFn: b.fetchFn,
    });
    assert.equal(dry.action, 'dry-run');
    assert.equal(dry.description, expectedDesc);
    assert.equal(b.calls.filter(c => c.method === 'POST').length, 0);

    const live = await promoteThread({
      link: `buzz://message?id=${REPLY}&thread=${ROOT}&channel=${CH}`,
      title: 'Card title',
      description: descArg,
      company: COMPANY_ID,
      key: KEY,
      live: true,
      fetchFn: b.fetchFn,
    });
    assert.equal(live.action, 'created');
    assert.equal(b.storedIssues.length, 1);
    assert.equal(b.storedIssues[0].description, expectedDesc);
  }

  // User description <= 4000 chars individually, but combined with canonical link > 4000 chars, fails with 0 requests.
  const bErr = statefulBoard();
  const maxUserChars = MAX_DESCRIPTION_CHARS - CANONICAL_LINE.length - 2;
  await assert.rejects(
    promoteThread({
      link: LINK,
      title: 'Too long combined',
      description: 'x'.repeat(maxUserChars + 1),
      company: COMPANY_ID,
      key: KEY,
      live: true,
      fetchFn: bErr.fetchFn,
    }),
    /--description must be at most 4000 characters/,
  );
  assert.equal(bErr.calls.length, 0);

  // Exact boundary (4000 total chars) succeeds.
  const bMax = statefulBoard();
  const exactMax = await promoteThread({
    link: LINK,
    title: 'Exact boundary',
    description: 'x'.repeat(maxUserChars),
    company: COMPANY_ID,
    key: KEY,
    live: true,
    fetchFn: bMax.fetchFn,
  });
  assert.equal(exactMax.action, 'created');
  assert.equal(bMax.storedIssues[0].description.length, MAX_DESCRIPTION_CHARS);
});

test('simulated comment POST failure after card creation: rerun finds existing card via description, avoids duplicate card, and recovers missing comment', async () => {
  const b = statefulBoard({ failNextCommentPosts: 1 });

  // Run 1: card is created with canonical link in description, then comment POST fails.
  const err = await promoteThread({
    link: `buzz://message?id=${REPLY}&thread=${ROOT}&channel=${CH}`,
    title: 'Decision card',
    description: 'Initial notes',
    company: COMPANY_ID,
    key: KEY,
    live: true,
    fetchFn: b.fetchFn,
  }).catch(e => e);
  assert.match(err.message, /created card STA-101/);
  assert.match(err.message, /500 Simulated comment failure/);
  assert.equal(b.storedIssues.length, 1);
  assert.equal(b.storedIssues[0].description, `${CANONICAL_LINE}\n\nInitial notes`);
  assert.equal((b.storedComments[b.storedIssues[0].id] ?? []).length, 0);

  // Dry-run rerun finds existing card via description and makes 0 POSTs.
  const callsBeforeDry = b.calls.length;
  const dry = await promoteThread({
    link: LINK,
    title: 'Decision card',
    company: COMPANY_ID,
    key: KEY,
    live: false,
    fetchFn: b.fetchFn,
  });
  assert.deepEqual(dry, {
    action: 'exists',
    card: 'STA-101',
    issueId: b.storedIssues[0].id,
    body: CANONICAL_LINE,
  });
  assert.ok(!b.calls.slice(callsBeforeDry).some(c => c.method === 'POST' || c.method === 'PATCH'));

  // Live rerun finds existing card via description, creates 0 duplicate cards, and posts only the missing comment.
  const callsBeforeLive = b.calls.length;
  const recovered = await promoteThread({
    link: LINK,
    title: 'Decision card',
    company: COMPANY_ID,
    key: KEY,
    live: true,
    fetchFn: b.fetchFn,
  });
  assert.deepEqual(recovered, {
    action: 'exists',
    card: 'STA-101',
    issueId: b.storedIssues[0].id,
    body: CANONICAL_LINE,
    commentId: 'c-1',
  });
  assert.equal(b.storedIssues.length, 1, 'must not create a second card on rerun');
  const rerunPosts = b.calls.slice(callsBeforeLive).filter(c => c.method === 'POST');
  assert.equal(rerunPosts.length, 1);
  assert.equal(rerunPosts[0].path, `/api/issues/${b.storedIssues[0].id}/comments`);
  assert.deepEqual(rerunPosts[0].body, { body: CANONICAL_LINE });

  // 3rd run sees canonical comment and performs 0 POSTs.
  const callsBeforeThird = b.calls.length;
  const third = await promoteThread({
    link: LINK,
    title: 'Decision card',
    company: COMPANY_ID,
    key: KEY,
    live: true,
    fetchFn: b.fetchFn,
  });
  assert.deepEqual(third, {
    action: 'exists',
    card: 'STA-101',
    issueId: b.storedIssues[0].id,
    body: CANONICAL_LINE,
  });
  assert.ok(!b.calls.slice(callsBeforeThird).some(c => c.method === 'POST' || c.method === 'PATCH'));

  // Key redaction still holds when comment POST fails with echoed secret.
  const bSecret = statefulBoard();
  const secretErr = await promoteThread({
    link: LINK,
    title: 'Secret check',
    company: COMPANY_ID,
    key: KEY,
    live: true,
    fetchFn: async (url, opts = {}) => {
      const u = new URL(url);
      if (opts.method === 'POST' && /^\/api\/issues\/[^/]+\/comments$/.test(u.pathname)) {
        return new Response(JSON.stringify({ error: `rejected token ${KEY}` }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        });
      }
      return bSecret.fetchFn(url, opts);
    },
  }).catch(e => e);
  assert.match(secretErr.message, /created card STA-101/);
  assert.ok(!secretErr.message.includes(KEY));
  assert.ok(secretErr.message.includes('[REDACTED]'));
});

test('truncated list description falls back to GET /api/issues/:id to verify exact canonical line', async () => {
  const longDesc = `${'prefix '.repeat(200)}\n${CANONICAL_LINE}`;
  const existing = {
    id: '00000000-0000-0000-0000-000000000055',
    identifier: 'STA-55',
    title: 'Long description card',
    description: longDesc,
    companyId: COMPANY_ID,
  };
  const b = statefulBoard({ issues: [existing], truncateListDescriptions: true });
  const r = await promoteThread({
    link: LINK,
    title: 'Should not duplicate',
    company: COMPANY_ID,
    key: KEY,
    live: false,
    fetchFn: b.fetchFn,
  });
  assert.deepEqual(r, {
    action: 'exists',
    card: 'STA-55',
    issueId: existing.id,
    body: CANONICAL_LINE,
  });
  assert.ok(b.calls.some(c => c.method === 'GET' && c.path === `/api/issues/${existing.id}`));
});

test('--runless ignores PAPERCLIP_RUN_ID unless --run-id is explicitly passed, while non-runless behavior stays intact', async () => {
  const envWithRun = {
    PAPERCLIP_API_KEY: KEY,
    PAPERCLIP_RUN_ID: 'run-from-env',
    PAPERCLIP_COMPANY_ID: COMPANY_ID,
  };

  // Runless link & promote ignore PAPERCLIP_RUN_ID.
  const linkRunless = parseArgs(['STA-7', '--link', LINK, '--runless', '--live'], envWithRun);
  assert.equal(linkRunless.runId, null);
  const promoteRunless = parseArgs(['--create', '--title', 'T', '--link', LINK, '--runless', '--live'], envWithRun);
  assert.equal(promoteRunless.runId, null);

  // Runless + explicit --run-id honors explicit --run-id.
  const linkExplicit = parseArgs(['STA-7', '--link', LINK, '--runless', '--run-id', 'run-explicit', '--live'], envWithRun);
  assert.equal(linkExplicit.runId, 'run-explicit');
  const promoteExplicit = parseArgs(['--create', '--title', 'T', '--link', LINK, '--runless', '--run-id', 'run-explicit', '--live'], envWithRun);
  assert.equal(promoteExplicit.runId, 'run-explicit');

  // Non-runless keeps PAPERCLIP_RUN_ID behavior intact.
  const linkNormal = parseArgs(['STA-7', '--link', LINK, '--live'], envWithRun);
  assert.equal(linkNormal.runId, 'run-from-env');
  const promoteNormal = parseArgs(['--create', '--title', 'T', '--link', LINK, '--live'], envWithRun);
  assert.equal(promoteNormal.runId, 'run-from-env');

  // Verify HTTP headers sent by promoteThread / linkThread for each mode.
  const b1 = statefulBoard();
  await promoteThread({ ...promoteRunless, fetchFn: b1.fetchFn });
  assert.ok(b1.calls.length > 0);
  assert.ok(b1.calls.every(c => !('x-paperclip-run-id' in c.headers)));

  const b2 = statefulBoard();
  await promoteThread({ ...promoteExplicit, fetchFn: b2.fetchFn });
  assert.ok(b2.calls.length > 0);
  assert.ok(b2.calls.every(c => c.headers['x-paperclip-run-id'] === 'run-explicit'));

  const b3 = statefulBoard();
  await promoteThread({ ...promoteNormal, fetchFn: b3.fetchFn });
  assert.ok(b3.calls.length > 0);
  assert.ok(b3.calls.every(c => c.headers['x-paperclip-run-id'] === 'run-from-env'));

  const b4 = statefulBoard({
    issues: [{ id: '99999999-8888-7777-6666-555555555555', identifier: 'STA-7', companyId: COMPANY_ID }],
  });
  await linkThread({ ...linkRunless, fetchFn: b4.fetchFn });
  assert.ok(b4.calls.every(c => !('x-paperclip-run-id' in c.headers)));

  const b5 = statefulBoard({
    issues: [{ id: '99999999-8888-7777-6666-555555555555', identifier: 'STA-7', companyId: COMPANY_ID }],
  });
  await linkThread({ ...linkExplicit, fetchFn: b5.fetchFn });
  assert.ok(b5.calls.every(c => c.headers['x-paperclip-run-id'] === 'run-explicit'));
});

test('already promoted check matches normalized dedicated thread-link lines and rejects prose mentions, substrings, raw hex, and other threads', async () => {
  assert.equal(hasCanonicalThreadLine(CANONICAL_LINE, LINK), true);
  assert.equal(hasCanonicalThreadLine(`  ${CANONICAL_LINE}  \r\nMore text`, LINK), true);
  assert.equal(hasCanonicalThreadLine(null, LINK), false);
  assert.equal(hasCanonicalThreadLine('', LINK), false);

  const normalizedLines = [
    CANONICAL_LINE,
    LINK,
    `[thread](${LINK})`,
    `See [thread](${LINK})`,
    `See [thread](buzz://message?thread=${ROOT}&channel=${CH}&id=${REPLY})`,
    `buzz://message?channel=${CH.toUpperCase()}&amp;id=${ROOT.toUpperCase()}`,
    `buzz://message?id=${REPLY.toUpperCase()}&amp;channel=${CH.toUpperCase()}&amp;thread=${ROOT.toUpperCase()}`,
    `Buzz thread: buzz://message?channel=${CH}&id=${REPLY}&thread=${ROOT}`,
    `Buzz thread: buzz://message?thread=${ROOT}&channel=${CH}&id=${ROOT}`,
  ];

  for (const line of normalizedLines) {
    assert.equal(hasCanonicalThreadLine(line, LINK), true, `line should normalize and match: ${line}`);

    // In comment (page 1 or multi-line): 0 duplicate cards, 0 POSTs even in --live.
    const cId = '00000000-0000-0000-0000-000000000001';
    const bComment = statefulBoard({
      issues: [{
        id: cId,
        identifier: 'STA-1',
        title: 'Existing comment',
        description: 'Unrelated description',
        companyId: COMPANY_ID,
      }],
      commentsByIssue: { [cId]: [{ id: 'c1', body: `Summary\r\n  ${line}  \r\nDetails` }] },
    });
    const rComment = await promoteThread({
      link: `buzz://message?id=${REPLY}&thread=${ROOT}&channel=${CH}`,
      title: 'Do not duplicate',
      company: COMPANY_ID,
      key: KEY,
      live: true,
      fetchFn: bComment.fetchFn,
    });
    assert.deepEqual(rComment, {
      action: 'exists',
      card: 'STA-1',
      issueId: cId,
      body: CANONICAL_LINE,
    }, line);
    assert.ok(!bComment.calls.some(c => c.method === 'POST' || c.method === 'PATCH'), line);

    // In description only: 0 duplicate cards; dry-run makes 0 POSTs and --live backfills only missing comment.
    const dId = '00000000-0000-0000-0000-000000000011';
    const bDesc = statefulBoard({
      issues: [{
        id: dId,
        identifier: 'STA-11',
        title: 'Existing description',
        description: `Intro\r\n${line}\r\nOutro`,
        companyId: COMPANY_ID,
      }],
    });
    const rDescDry = await promoteThread({
      link: LINK,
      title: 'Do not duplicate',
      company: COMPANY_ID,
      key: KEY,
      live: false,
      fetchFn: bDesc.fetchFn,
    });
    assert.equal(rDescDry.action, 'exists', line);
    assert.equal(rDescDry.card, 'STA-11', line);
    assert.ok(!bDesc.calls.some(c => c.method === 'POST' || c.method === 'PATCH'), line);

    const rDescLive = await promoteThread({
      link: LINK,
      title: 'Do not duplicate',
      company: COMPANY_ID,
      key: KEY,
      live: true,
      fetchFn: bDesc.fetchFn,
    });
    assert.deepEqual(rDescLive, {
      action: 'exists',
      card: 'STA-11',
      issueId: dId,
      body: CANONICAL_LINE,
      commentId: 'c-1',
    }, line);
    assert.equal(bDesc.storedIssues.length, 1, line);
    assert.equal(bDesc.calls.filter(c => c.method === 'POST').length, 1, line);
  }

  // Paginated comment match (page 2).
  const pId = '00000000-0000-0000-0000-000000000012';
  const bPaged = statefulBoard({
    issues: [{ id: pId, identifier: 'STA-12', title: 'Paged', description: null, companyId: COMPANY_ID }],
    commentsByIssue: {
      [pId]: Array.from({ length: 501 }, (_, i) => ({
        id: `c${i}`,
        body: i === 500 ? `See [thread](buzz://message?thread=${ROOT}&channel=${CH}&id=${REPLY})` : `note ${ROOT}`,
      })),
    },
  });
  const rPaged = await promoteThread({
    link: LINK,
    title: 'Do not duplicate paged',
    company: COMPANY_ID,
    key: KEY,
    live: true,
    fetchFn: bPaged.fetchFn,
  });
  assert.equal(rPaged.action, 'exists');
  assert.ok(!bPaged.calls.some(c => c.method === 'POST' || c.method === 'PATCH'));

  // Negative: mere prose mentions, prefixes/suffixes/substrings, malformed parens, raw hex, and other threads/channels.
  const proseAndNonMatches = [
    `Discussed in ${LINK} yesterday.`,
    `See ${LINK} for context`,
    `See buzz://message?channel=${CH.toUpperCase()}&amp;id=${ROOT.toUpperCase()} for context`,
    `Note: ${CANONICAL_LINE}`,
    `> ${CANONICAL_LINE}`,
    `${CANONICAL_LINE} (context)`,
    `${CANONICAL_LINE}0`,
    `prefix-${CANONICAL_LINE}`,
    `${LINK}0`,
    `[thread](${LINK}`,
    `${LINK})`,
    `(${LINK})`,
    `Thread root ${ROOT} discussed here`,
    `Buzz thread: ${threadLink(CH, REPLY)}`,
    `Buzz thread: ${threadLink(OTHER_CH, ROOT)}`,
  ];

  for (const text of proseAndNonMatches) {
    // Reject when placed in description.
    const bDesc = statefulBoard({
      issues: [{
        id: '00000000-0000-0000-0000-000000000002',
        identifier: 'STA-2',
        title: `Mention ${ROOT}`,
        description: text,
        companyId: COMPANY_ID,
      }],
    });
    const rDesc = await promoteThread({
      link: LINK,
      title: 'Fresh promote',
      company: COMPANY_ID,
      key: KEY,
      live: true,
      fetchFn: bDesc.fetchFn,
    });
    assert.equal(rDesc.action, 'created', `description must reject: ${text}`);
    assert.equal(bDesc.storedIssues.length, 2, `description must not block create: ${text}`);

    // Reject when placed in comment.
    const cIssueId = '00000000-0000-0000-0000-000000000003';
    const bComment = statefulBoard({
      issues: [{
        id: cIssueId,
        identifier: 'STA-3',
        title: 'Comment mention',
        description: null,
        companyId: COMPANY_ID,
      }],
      commentsByIssue: { [cIssueId]: [{ id: 'c1', body: text }] },
    });
    const rComment = await promoteThread({
      link: LINK,
      title: 'Fresh promote',
      company: COMPANY_ID,
      key: KEY,
      live: true,
      fetchFn: bComment.fetchFn,
    });
    assert.equal(rComment.action, 'created', `comment must reject: ${text}`);
    assert.equal(bComment.storedIssues.length, 2, `comment must not block create: ${text}`);
  }

  // Non-regression: linkThread still accepts normalized variants (reply, reordered, uppercase, &amp;).
  const bLink = statefulBoard({
    issues: [{ id: '00000000-0000-0000-0000-000000000004', identifier: 'STA-4', companyId: COMPANY_ID }],
    commentsByIssue: {
      '00000000-0000-0000-0000-000000000004': [
        { id: 'c1', body: `See [thread](buzz://message?thread=${ROOT}&channel=${CH.toUpperCase()}&amp;id=${REPLY})` },
      ],
    },
  });
  const rLink = await linkThread({ card: 'STA-4', link: LINK, key: KEY, live: true, fetchFn: bLink.fetchFn });
  assert.equal(rLink.action, 'exists');
  assert.ok(!bLink.calls.some(c => c.method === 'POST'));
});

function runCliAsync(args, apiUrl) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT_PATH, ...args], {
      env: {
        ...process.env,
        PAPERCLIP_API_KEY: KEY,
        PAPERCLIP_API_URL: apiUrl,
        PAPERCLIP_COMPANY_ID: COMPANY_ID,
        PAPERCLIP_RUN_ID: 'run-env-must-be-ignored-in-runless',
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', status => resolve({ status, stdout, stderr }));
  });
}

test('CLI end-to-end against loopback HTTP server: --runless ignores PAPERCLIP_RUN_ID, explicit --run-id sends it, and rerun recovers failed comment POST', async () => {
  const b = statefulBoard({ failNextCommentPosts: 1 });
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', async () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const parsedBody = rawBody ? JSON.parse(rawBody) : null;
      const reply = await b.handle(req.method, req.url, req.headers, parsedBody);
      res.writeHead(reply.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply.json));
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();
    const apiUrl = `http://127.0.0.1:${port}`;
    const runCli = (args) => runCliAsync(args, apiUrl);

    // 1) First run (--runless --live): ignores PAPERCLIP_RUN_ID, creates card with canonical description, comment POST fails 500.
    const first = await runCli(['--create', '--title', 'CLI card', '--description', 'CLI context', '--link', LINK, '--runless', '--live']);
    assert.equal(first.status, 1, first.stderr);
    assert.match(first.stderr, /created card STA-101/);
    assert.equal(b.storedIssues.length, 1);
    assert.equal(b.storedIssues[0].description, `${CANONICAL_LINE}\n\nCLI context`);
    assert.ok(b.calls.every(c => !('x-paperclip-run-id' in c.headers)));

    // 2) Rerun (--runless --live): finds existing card via description, creates 0 duplicate cards, posts missing comment without run header.
    const callsBeforeSecond = b.calls.length;
    const second = await runCli(['--create', '--title', 'CLI card', '--description', 'CLI context', '--link', LINK, '--runless', '--live']);
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /STA-101: already promoted; posted missing link comment/);
    assert.equal(b.storedIssues.length, 1);
    assert.equal((b.storedComments[b.storedIssues[0].id] ?? []).length, 1);
    assert.ok(b.calls.slice(callsBeforeSecond).every(c => !('x-paperclip-run-id' in c.headers)));

    // 2b) Next rerun (--runless --live): comment already exists -> 0 POSTs and standard exists output.
    const callsBeforeSecondB = b.calls.length;
    const secondB = await runCli(['--create', '--title', 'CLI card', '--description', 'CLI context', '--link', LINK, '--runless', '--live']);
    assert.equal(secondB.status, 0, secondB.stderr);
    assert.match(secondB.stdout, /STA-101: already linked to this thread; nothing created/);
    assert.ok(!b.calls.slice(callsBeforeSecondB).some(c => c.method === 'POST' || c.method === 'PATCH'));
    assert.ok(b.calls.slice(callsBeforeSecondB).every(c => !('x-paperclip-run-id' in c.headers)));

    // 3) Non-runless link check (--live without --runless): sends PAPERCLIP_RUN_ID from env.
    const callsBeforeThird = b.calls.length;
    const third = await runCli(['STA-101', '--link', LINK, '--live']);
    assert.equal(third.status, 0, third.stderr);
    assert.match(third.stdout, /STA-101: already has this link/);
    assert.ok(
      b.calls.slice(callsBeforeThird).every(c => c.headers['x-paperclip-run-id'] === 'run-env-must-be-ignored-in-runless'),
    );

    // 4) --runless + explicit --run-id sends explicit run id on a new thread promote.
    const callsBeforeFourth = b.calls.length;
    const otherThread = threadLink(CH, REPLY);
    const fourth = await runCli(['--create', '--title', 'Explicit run card', '--link', otherThread, '--runless', '--run-id', 'run-cli-explicit', '--live']);
    assert.equal(fourth.status, 0, fourth.stderr);
    assert.match(fourth.stdout, /STA-102: created unassigned card and linked thread/);
    assert.ok(
      b.calls.slice(callsBeforeFourth).every(c => c.headers['x-paperclip-run-id'] === 'run-cli-explicit'),
    );
    assert.equal(commentBody(otherThread), `Buzz thread: ${otherThread}`);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
