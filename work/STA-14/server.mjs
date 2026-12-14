import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_API_BASE,
  DEFAULT_KEY_FILE,
  STAPLE_COMPANY_ID,
  loadStapleBoardSnapshot,
  redactSecret,
} from './lib/paperclip-client.mjs';
import {
  DEFAULT_BOARD_UI_BASE,
  DEFAULT_QUIET_MINUTES,
  DEFAULT_STALE_HOURS,
  buildBoardView,
} from './lib/board-view.mjs';
import { buildBuildView, summarizeBuilds } from './lib/build-view.mjs';
import {
  DEFAULT_TRACE_TIMEOUT_MS,
  DEFAULT_TRACE_TTL_MS,
  TRACE_FAILURE_TTL_MS,
  createTraceLoader,
} from './lib/trace-view.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const INDEX_HTML = readFileSync(join(__dirname, 'public', 'index.html'), 'utf8');
const BUILD_HTML = readFileSync(join(__dirname, 'public', 'build.html'), 'utf8');
const BUILDS_HTML = readFileSync(join(__dirname, 'public', 'builds.html'), 'utf8');
const CHANGED_SINCE_VIEW_JS = readFileSync(join(__dirname, 'public', 'changed-since-view.mjs'), 'utf8');

export const DEFAULT_PORT = 3210;
export const LOOPBACK_HOST = '127.0.0.1';

function isLoopbackHost(host) {
  const h = String(host || LOOPBACK_HOST).trim().toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

function sendJson(res, statusCode, payload, headOnly = false) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'SAMEORIGIN',
  });
  if (headOnly) return res.end();
  res.end(body);
}

function sendHtml(res, html, headOnly = false) {
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'SAMEORIGIN',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'",
  });
  if (headOnly) return res.end();
  res.end(html);
}

function sendJs(res, js, headOnly = false) {
  res.writeHead(200, {
    'Content-Type': 'text/javascript; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  if (headOnly) return res.end();
  res.end(js);
}

export function createStapleServer(options = {}) {
  const host = options.host || LOOPBACK_HOST;
  if (!isLoopbackHost(host)) {
    throw new Error(`Refusing non-loopback bind host "${host}". Localhost only unless Mack & Warwick approve.`);
  }
  if (options.companyId && options.companyId !== STAPLE_COMPANY_ID) {
    throw new Error('Only the Staple company is allowed.');
  }

  const apiBase = options.apiBase || process.env.PAPERCLIP_API_URL || DEFAULT_API_BASE;
  const keyFile = options.keyFile || process.env.STAPLE_KEY_FILE || DEFAULT_KEY_FILE;
  const boardUiBaseUrl = options.boardUiBaseUrl || process.env.PAPERCLIP_UI_URL || DEFAULT_BOARD_UI_BASE;
  const quietMinutes = Number(options.quietMinutes ?? process.env.QUIET_MINUTES ?? DEFAULT_QUIET_MINUTES);
  const staleHours = Number(options.staleHours ?? process.env.STALE_HOURS ?? DEFAULT_STALE_HOURS);
  const timeoutMs = Number(options.timeoutMs ?? 4000);
  const loadSnapshot = options.loadSnapshot || loadStapleBoardSnapshot;
  const nowFn = options.nowFn || (() => new Date());
  const traceTtlMs = Number(options.traceTtlMs ?? process.env.TRACE_CACHE_TTL_MS ?? DEFAULT_TRACE_TTL_MS);
  const traceTimeoutMs = Number(options.traceTimeoutMs ?? DEFAULT_TRACE_TIMEOUT_MS);
  const loadTrace = options.loadTrace || createTraceLoader({
    failureTtlMs: TRACE_FAILURE_TTL_MS,
    ttlMs: Number.isFinite(traceTtlMs) ? traceTtlMs : DEFAULT_TRACE_TTL_MS,
    timeoutMs: Number.isFinite(traceTimeoutMs) ? traceTimeoutMs : DEFAULT_TRACE_TIMEOUT_MS,
    fetchImpl: options.traceFetch || fetch,
    env: options.traceEnv || process.env,
    nowFn,
  });

  let lastGood = null;

  const server = createServer(async (req, res) => {
    try {
      const method = (req.method || 'GET').toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') {
        res.setHeader('Allow', 'GET, HEAD');
        return sendJson(res, 405, { ok: false, error: 'Read-only server: only GET and HEAD are allowed.' });
      }
      const headOnly = method === 'HEAD';

      let url;
      try {
        url = new URL(req.url || '/', `http://${host}`);
      } catch {
        return sendJson(res, 400, { ok: false, error: 'Malformed request URL.' }, headOnly);
      }

      if (url.pathname === '/' || url.pathname === '/index.html') {
        return sendHtml(res, INDEX_HTML, headOnly);
      }

      if (url.pathname === '/changed-since-view.mjs') {
        return sendJs(res, CHANGED_SINCE_VIEW_JS, headOnly);
      }

      if (url.pathname === '/builds') {
        return sendHtml(res, BUILDS_HTML, headOnly);
      }

      if (/^\/build\/[^/]+$/.test(url.pathname)) {
        return sendHtml(res, BUILD_HTML, headOnly);
      }

      if (url.pathname === '/api/builds') {
        const now = nowFn();
        try {
          // Same loader as /api/build, unscoped. Comments are not needed to judge health, so skip them.
          // Like /api/build there is no last-good cache: a board failure is a 503.
          const snapshot = await loadSnapshot({
            apiBase,
            keyFile,
            companyId: STAPLE_COMPANY_ID,
            timeoutMs,
            now,
            fetchImpl: options.fetchImpl,
            readFile: options.readFile,
            commentLimit: 0,
          });
          if (snapshot?.availability && snapshot.availability.issues === false) {
            return sendJson(res, 503, {
              ok: false,
              status: 'offline',
              error: redactSecret((snapshot.warnings || []).join(' ') || 'Paperclip cards could not be loaded.'),
            }, headOnly);
          }
          const builds = summarizeBuilds(snapshot, { now, boardUiBaseUrl });
          return sendJson(res, 200, { ok: true, builds, fetchedAt: snapshot?.fetchedAt || null }, headOnly);
        } catch (err) {
          return sendJson(res, 503, {
            ok: false,
            status: 'offline',
            error: redactSecret(err?.message || 'Paperclip did not answer.'),
          }, headOnly);
        }
      }

      const buildTraceMatch = url.pathname.match(/^\/api\/build\/([^/]+)\/trace$/);
      if (buildTraceMatch) {
        const now = nowFn();
        try {
          let identifier = '';
          try { identifier = decodeURIComponent(buildTraceMatch[1]); } catch { /* not a build */ }
          const snapshot = await loadSnapshot({
            apiBase,
            keyFile,
            companyId: STAPLE_COMPANY_ID,
            timeoutMs,
            now,
            fetchImpl: options.fetchImpl,
            readFile: options.readFile,
            buildIdentifier: identifier,
          });
          if (snapshot?.availability && snapshot.availability.issues === false) {
            return sendJson(res, 503, {
              ok: false,
              status: 'offline',
              error: redactSecret((snapshot.warnings || []).join(' ') || 'Paperclip cards could not be loaded.'),
            }, headOnly);
          }
          const view = buildBuildView(snapshot, identifier, { boardUiBaseUrl });
          if (!view) return sendJson(res, 404, { ok: false, error: 'Not a build.' }, headOnly);
          const traceData = await loadTrace(view.githubIssueUrl);
          return sendJson(res, 200, traceData, headOnly);
        } catch (err) {
          return sendJson(res, 503, {
            ok: false,
            status: 'offline',
            error: redactSecret(err?.message || 'Paperclip did not answer.'),
          }, headOnly);
        }
      }

      const buildMatch = url.pathname.match(/^\/api\/build\/([^/]+)$/);
      if (buildMatch) {
        const now = nowFn();
        try {
          let identifier = '';
          try { identifier = decodeURIComponent(buildMatch[1]); } catch { /* not a build */ }
          const snapshot = await loadSnapshot({
            apiBase,
            keyFile,
            companyId: STAPLE_COMPANY_ID,
            timeoutMs,
            now,
            fetchImpl: options.fetchImpl,
            readFile: options.readFile,
            buildIdentifier: identifier,
          });
          // 404 is only for a successfully loaded board; a failed /issues load is an outage.
          if (snapshot?.availability && snapshot.availability.issues === false) {
            return sendJson(res, 503, {
              ok: false,
              status: 'offline',
              error: redactSecret((snapshot.warnings || []).join(' ') || 'Paperclip cards could not be loaded.'),
            }, headOnly);
          }
          const view = buildBuildView(snapshot, identifier, { boardUiBaseUrl });
          if (!view) return sendJson(res, 404, { ok: false, error: 'Not a build.' }, headOnly);
          if (url.searchParams.get('include') === 'trace') {
            view.trace = await loadTrace(view.githubIssueUrl);
          }
          return sendJson(res, 200, view, headOnly);
        } catch (err) {
          return sendJson(res, 503, {
            ok: false,
            status: 'offline',
            error: redactSecret(err?.message || 'Paperclip did not answer.'),
          }, headOnly);
        }
      }

      if (url.pathname === '/favicon.ico') {
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        return res.end();
      }

      if (url.pathname === '/health') {
        const addr = server.address();
        return sendJson(res, 200, {
          ok: true,
          service: 'staple-screen',
          readOnly: true,
          host,
          port: typeof addr === 'object' && addr ? addr.port : null,
          hasCachedSnapshot: Boolean(lastGood),
        }, headOnly);
      }

      if (url.pathname === '/api/screen') {
        const now = nowFn();
        try {
          const snapshot = await loadSnapshot({
            apiBase,
            keyFile,
            companyId: STAPLE_COMPANY_ID,
            timeoutMs,
            now,
            fetchImpl: options.fetchImpl,
            readFile: options.readFile,
          });
          const view = buildBoardView(snapshot, {
            now,
            boardUiBaseUrl,
            quietMinutes,
            staleHours,
          });
          if (view.status === 'live') {
            lastGood = view;
          }
          return sendJson(res, 200, view, headOnly);
        } catch (err) {
          const safeErr = redactSecret(err?.message || 'Paperclip did not answer.');
          return sendJson(res, 503, {
            ok: false,
            status: 'offline',
            error: safeErr,
            fetchedAt: now.toISOString(),
            lastGood,
          }, headOnly);
        }
      }

      return sendJson(res, 404, { ok: false, error: 'Not found.' }, headOnly);
    } catch {
      if (!res.headersSent) {
        return sendJson(res, 500, { ok: false, error: 'Internal server error.' });
      }
      res.end();
    }
  });

  return { server, host };
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' && argv[i + 1]) out.port = Number(argv[++i]);
    else if (a === '--api-base' && argv[i + 1]) out.apiBase = argv[++i];
    else if (a === '--key-file' && argv[i + 1]) out.keyFile = argv[++i];
    else if (a === '--ui-base' && argv[i + 1]) out.boardUiBaseUrl = argv[++i];
    else if (a === '--host' && argv[i + 1]) out.host = argv[++i];
  }
  return out;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  const port = Number.isFinite(args.port) ? args.port : Number(process.env.PORT || DEFAULT_PORT);
  const { server, host } = createStapleServer(args);
  server.listen(port, host, () => {
    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : port;
    console.log(`STAPLE screen listening read-only at http://${host}:${actualPort}/`);
  });
}
