import test from 'node:test';
import assert from 'node:assert/strict';
import http, { createServer } from 'node:http';
import { createStapleServer } from '../server.mjs';
import { STAPLE_COMPANY_ID, loadStapleBoardSnapshot } from '../lib/paperclip-client.mjs';
import { buildBoardView } from '../lib/board-view.mjs';

const SECRET_TOKEN = 'pcp_test_secret_token_do_not_leak_987654';
const memReadFile = () => JSON.stringify({ token: SECRET_TOKEN });

function startMockPaperclip(handler) {
  const methodsSeen = [];
  const server = createServer((req, res) => {
    methodsSeen.push(req.method);
    handler(req, res);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        server,
        methodsSeen,
        apiBase: `http://127.0.0.1:${port}/api`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function listenApp(app) {
  return new Promise((resolve) => {
    app.server.listen(0, app.host, () => {
      const { port } = app.server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => app.server.close(r)),
      });
    });
  });
}

function rawHttpGet(port, path) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path, method: 'GET' }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('server refuses non-loopback host bind and non-Staple companyId overrides', async () => {
  assert.throws(() => createStapleServer({ host: '0.0.0.0' }), /Refusing non-loopback/);
  assert.throws(() => createStapleServer({ companyId: 'other-company' }), /Only the Staple company/);
  await assert.rejects(
    () => loadStapleBoardSnapshot({ companyId: 'other-company', readFile: memReadFile }),
    /Only the Staple company/,
  );
});

test('live, degraded, malformed URL, method-guard, token-redaction, and offline fallback flows', async () => {
  let mode = 'live';

  const mock = await startMockPaperclip((req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${SECRET_TOKEN}`);
    if (mode === 'offline') {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: `Down with token ${SECRET_TOKEN}` }));
    }
    if (mode === 'wrong_company') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/api/agents/me') {
        return res.end(JSON.stringify({ id: 'x', name: 'Bossman', companyId: 'other-company-id' }));
      }
      return res.end('[]');
    }

    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/agents/me') {
      return res.end(JSON.stringify({ id: 'g1', name: 'Gravity', companyId: STAPLE_COMPANY_ID }));
    }
    if (req.url === `/api/companies/${STAPLE_COMPANY_ID}/agents`) {
      return res.end(JSON.stringify([
        {
          id: 'm1',
          name: 'Marley',
          role: 'ceo',
          title: 'CEO',
          status: 'idle',
          errorReason: `Synthetic agent error Bearer ${SECRET_TOKEN} at C:\\Paperclip\\Agents\\Marley\\claim-response.json`,
          lastHeartbeatAt: '2026-12-11T02:50:00Z',
        },
      ]));
    }
    if (req.url === `/api/companies/${STAPLE_COMPANY_ID}/issues`) {
      if (mode === 'issues_down') {
        res.writeHead(500);
        return res.end('issues err');
      }
      return res.end(JSON.stringify([
        { id: 'i1', identifier: 'STA-1', title: 'Hello', status: 'done', displayStatus: 'done', completedAt: '2026-12-10T01:00:00Z', updatedAt: '2026-12-10T01:00:00Z' },
      ]));
    }
    if (req.url === `/api/companies/${STAPLE_COMPANY_ID}/approvals`) {
      if (mode === 'degraded') {
        res.writeHead(500);
        return res.end(JSON.stringify({ error: `approvals broke ${SECRET_TOKEN}` }));
      }
      return res.end('[]');
    }
    if (req.url === `/api/companies/${STAPLE_COMPANY_ID}/activity`) {
      return res.end('[]');
    }
    if (req.url === '/api/issues/i1/comments') {
      if (mode === 'degraded') {
        res.writeHead(500);
        return res.end('err');
      }
      return res.end(JSON.stringify([
        { id: 'c1', createdAt: '2026-12-10T01:00:00Z', authorAgentId: 'm1', body: 'Verified ok.' },
      ]));
    }
    res.writeHead(404);
    res.end('{}');
  });

  const app = createStapleServer({
    apiBase: mock.apiBase,
    keyFile: 'in-memory-key',
    readFile: memReadFile,
    timeoutMs: 1500,
  });
  const liveApp = await listenApp(app);
  const port = new URL(liveApp.baseUrl).port;

  try {
    // 1. HTML, favicon & security headers
    const htmlRes = await fetch(`${liveApp.baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get('cache-control'), 'no-store');
    assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
    const html = await htmlRes.text();
    assert.match(html, /STAPLE/);
    assert.equal(html.includes(SECRET_TOKEN), false);

    const favRes = await fetch(`${liveApp.baseUrl}/favicon.ico`);
    assert.equal(favRes.status, 204);

    // 2. Malformed URL returns 400 cleanly instead of crashing
    const badUrlRes = await rawHttpGet(Number(port), '//[');
    assert.equal(badUrlRes.status, 400);

    // 3. Method guard (read-only)
    for (const m of ['POST', 'PATCH', 'DELETE']) {
      const r = await fetch(`${liveApp.baseUrl}/api/screen`, { method: m });
      assert.equal(r.status, 405);
      assert.equal(r.headers.get('allow'), 'GET, HEAD');
    }

    // 4. Health check
    const healthRes = await fetch(`${liveApp.baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.readOnly, true);
    assert.equal(JSON.stringify(health).includes(SECRET_TOKEN), false);

    // 5. Live screen payload & token/key-path redaction
    const liveRes = await fetch(`${liveApp.baseUrl}/api/screen`);
    assert.equal(liveRes.status, 200);
    const liveBody = await liveRes.json();
    assert.equal(liveBody.ok, true);
    assert.equal(liveBody.status, 'live');
    assert.equal(liveBody.recentlyFinished[0].lastComment, 'Verified ok.');
    assert.equal(JSON.stringify(liveBody).includes(SECRET_TOKEN), false);
    assert.equal(JSON.stringify(liveBody).includes('claim-response'), false);

    // 6. Degraded partial failure keeps lastGood clean & reports failed comments honestly
    mode = 'degraded';
    const degRes = await fetch(`${liveApp.baseUrl}/api/screen`);
    assert.equal(degRes.status, 200);
    const degBody = await degRes.json();
    assert.equal(degBody.ok, true);
    assert.equal(degBody.status, 'degraded');
    assert.equal(degBody.recentlyFinished[0].lastComment, 'Comments could not be loaded.');
    assert.ok(degBody.warnings.some((w) => /approvals/i.test(w)));
    assert.ok(degBody.warnings.some((w) => /comments/i.test(w)));
    assert.equal(JSON.stringify(degBody).includes(SECRET_TOKEN), false);

    // 7. Missing issues returns null counts (never 0) and does NOT overwrite lastGood
    mode = 'issues_down';
    const noIssRes = await fetch(`${liveApp.baseUrl}/api/screen`);
    assert.equal(noIssRes.status, 200);
    const noIssBody = await noIssRes.json();
    assert.equal(noIssBody.status, 'degraded');
    assert.equal(noIssBody.availability.issues, false);
    assert.equal(noIssBody.counts.needsYou, null);
    assert.equal(noIssBody.counts.openTotal, null);

    // 8. Paperclip offline returns 503 with honest error + live lastGood fallback (not the degraded one!)
    mode = 'offline';
    const offRes = await fetch(`${liveApp.baseUrl}/api/screen`);
    assert.equal(offRes.status, 503);
    const offBody = await offRes.json();
    assert.equal(offBody.ok, false);
    assert.equal(offBody.status, 'offline');
    assert.ok(offBody.lastGood);
    assert.equal(offBody.lastGood.status, 'live');
    assert.equal(offBody.lastGood.recentlyFinished[0].lastComment, 'Verified ok.');
    assert.equal(JSON.stringify(offBody).includes(SECRET_TOKEN), false);

    // 9. Wrong company fails closed
    mode = 'wrong_company';
    const wrongRes = await fetch(`${liveApp.baseUrl}/api/screen`);
    assert.equal(wrongRes.status, 503);
    const wrongBody = await wrongRes.json();
    assert.equal(wrongBody.ok, false);
    assert.match(wrongBody.error, /not scoped to the Staple company/i);

    // Confirm mock Paperclip ONLY ever received GET requests
    assert.ok(mock.methodsSeen.every((m) => m === 'GET'));
  } finally {
    await liveApp.close();
    await mock.close();
  }
});

test('capped comments mark commentsPartial=true and needsComplete=false instead of claiming complete zero', async () => {
  const now = '2026-12-11T03:00:00Z';
  const issues = Array.from({ length: 51 }, (_, i) => ({
    id: `i${i}`,
    identifier: `STA-${i + 1}`,
    title: `Card ${i + 1}`,
    status: i === 50 ? 'done' : 'todo',
    updatedAt: new Date(Date.parse(now) - i * 1000).toISOString(),
  }));

  const fetchImpl = async (u) => {
    const p = new URL(u).pathname;
    if (p.endsWith('/agents/me')) return new Response(JSON.stringify({ companyId: STAPLE_COMPANY_ID }));
    if (p.endsWith('/agents')) return new Response(JSON.stringify([{ id: 'a1', name: 'Tester', status: 'idle' }]));
    if (p.endsWith('/issues')) return new Response(JSON.stringify(issues));
    if (p === '/api/issues/i49/comments') {
      return new Response(JSON.stringify([{ body: 'Waiting for Warwick to approve.', authorAgentId: 'a1', createdAt: now }]));
    }
    return new Response(JSON.stringify([]));
  };

  const snap = await loadStapleBoardSnapshot({
    readFile: memReadFile,
    keyFile: 'in-memory',
    fetchImpl,
    now,
    commentLimit: 50,
  });
  const view = buildBoardView(snap, { now });

  assert.equal(view.status, 'degraded');
  assert.equal(view.availability.commentsPartial, true);
  assert.equal(view.availability.needsComplete, false);
  assert.equal(view.counts.needsComplete, false);
});
