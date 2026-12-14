import { trace } from '../../../scripts/trace.mjs';
import { redactSecret } from './paperclip-client.mjs';
import { isGithubOwnerRepo, safeGithubUrl } from './github-url.mjs';

export const DEFAULT_TRACE_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_TRACE_MAX_ENTRIES = 100;
export const DEFAULT_TRACE_TIMEOUT_MS = 8000;
// A failed trace (error, non-2xx, rate limit) is remembered this long so a broken issue cannot hammer GitHub.
export const TRACE_FAILURE_TTL_MS = 30_000;

const GH_ISSUE_URL_RE = /https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/issues\/([1-9]\d*)(?!\d)/g;

export function parseGithubIssueUrl(url) {
  for (const m of String(url ?? '').matchAll(GH_ISSUE_URL_RE)) {
    if (!isGithubOwnerRepo(m[1], m[2])) continue;
    const issue = Number(m[3]);
    if (!Number.isSafeInteger(issue) || issue <= 0) continue;
    const repo = `${m[1]}/${m[2]}`;
    return {
      repo,
      issue,
      url: `https://github.com/${repo}/issues/${issue}`,
    };
  }
  return null;
}

export function safeExternalUrl(url) {
  return safeGithubUrl(url);
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function redactTraceError(message, env = {}) {
  let out = String(message ?? '');
  for (const secret of [env?.GITHUB_TOKEN, env?.GH_TOKEN, env?.STAPLE_BOARD_KEY]) {
    if (typeof secret === 'string' && secret.length > 0) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  out = out.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{6,}/g, '[REDACTED]');
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{6,}/g, '[REDACTED]');
  return redactSecret(out);
}

function toEpochMs(value) {
  if (value instanceof Date) return value.getTime();
  const n = Number(value);
  return Number.isFinite(n) ? n : Date.now();
}

function wrapFetchWithTimeout(fetchImpl, timeoutMs) {
  return async (url, init = {}) => {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      return await fetchImpl(url, { ...init, signal: ac.signal });
    } catch (err) {
      if (err?.name === 'AbortError') {
        throw new Error(`GitHub request timed out after ${timeoutMs}ms.`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  };
}

function normalizeTrace(raw, fetchedAtIso) {
  return {
    ok: true,
    status: 'ok',
    repo: String(raw?.repo ?? ''),
    issue: {
      number: raw?.issue?.number ?? null,
      title: String(raw?.issue?.title ?? ''),
      state: String(raw?.issue?.state ?? ''),
      url: safeExternalUrl(raw?.issue?.url),
      decisions: (Array.isArray(raw?.issue?.decisions) ? raw.issue.decisions : []).map((d) => ({
        line: String(d?.line ?? ''),
        url: safeExternalUrl(d?.url),
      })),
    },
    prs: (Array.isArray(raw?.prs) ? raw.prs : []).map((p) => ({
      number: p?.number ?? null,
      title: String(p?.title ?? ''),
      state: String(p?.state ?? ''),
      url: safeExternalUrl(p?.url),
      branch: p?.branch ?? null,
      headSha: String(p?.headSha ?? ''),
      trace: {
        decision: String(p?.trace?.decision ?? 'MISSING'),
        lesson: String(p?.trace?.lesson ?? 'MISSING'),
        builtBy: String(p?.trace?.builtBy ?? 'MISSING'),
      },
      decisions: (Array.isArray(p?.decisions) ? p.decisions : []).map((d) => ({
        line: String(d?.line ?? ''),
        url: safeExternalUrl(d?.url),
      })),
      verdicts: (Array.isArray(p?.verdicts) ? p.verdicts : []).map((v) => ({
        verdict: String(v?.verdict ?? ''),
        sha: v?.sha ?? null,
        recheck: Boolean(v?.recheck),
        stale: v?.stale ?? null,
        date: v?.date ?? null,
        url: safeExternalUrl(v?.url),
      })),
      ci: {
        status: String(p?.ci?.status ?? 'no CI'),
        name: p?.ci?.name ?? null,
        conclusion: p?.ci?.conclusion ?? null,
        url: safeExternalUrl(p?.ci?.url),
        runs: (Array.isArray(p?.ci?.runs) ? p.ci.runs : []).map((r) => ({
          name: String(r?.name ?? ''),
          status: String(r?.status ?? ''),
          conclusion: r?.conclusion ?? null,
          url: safeExternalUrl(r?.url),
        })),
      },
    })),
    apiCalls: Number(raw?.apiCalls ?? 0),
    fetchedAt: fetchedAtIso,
    cached: false,
  };
}

export function createTraceLoader(options = {}) {
  const ttlMs = Number(options.ttlMs ?? DEFAULT_TRACE_TTL_MS);
  const maxEntries = Math.max(1, Number(options.maxEntries ?? DEFAULT_TRACE_MAX_ENTRIES));
  const timeoutMs = Number(options.timeoutMs ?? DEFAULT_TRACE_TIMEOUT_MS);
  // Opt-in (server turns it on): 0 keeps the loader's older "errors are never cached" behaviour.
  const failureTtlMs = Number(options.failureTtlMs ?? 0);
  const fetchImpl = options.fetchImpl || fetch;
  const env = options.env || process.env;
  const nowFn = options.nowFn || (() => Date.now());
  const traceFn = options.traceFn || trace;

  const cache = new Map();
  const inFlight = new Map();
  const failures = new Map();

  async function loadTrace(githubIssueUrl) {
    const nowMs = toEpochMs(nowFn());
    const parsed = parseGithubIssueUrl(githubIssueUrl);
    if (!parsed) {
      return {
        ok: false,
        status: 'unlinked',
        error: 'No GitHub issue linked to this build.',
        fetchedAt: new Date(nowMs).toISOString(),
        cached: false,
      };
    }

    const key = `${parsed.repo.toLowerCase()}#${parsed.issue}`;
    if (ttlMs > 0) {
      const hit = cache.get(key);
      if (hit && nowMs - hit.fetchedAtMs < ttlMs) {
        return { ...hit.data, cached: true };
      }
      if (hit) {
        cache.delete(key);
      }
    }
    if (failureTtlMs > 0) {
      const bad = failures.get(key);
      if (bad && nowMs - bad.failedAtMs < failureTtlMs) {
        return { ...bad.data, cached: true };
      }
      if (bad) failures.delete(key);
    }

    if (inFlight.has(key)) {
      return inFlight.get(key);
    }

    const traceEnv = {
      ...env,
      GITHUB_TOKEN: env?.GITHUB_TOKEN || env?.GH_TOKEN || '',
    };
    const safeFetch = wrapFetchWithTimeout(fetchImpl, timeoutMs);

    const pending = (async () => {
      try {
        const raw = await traceFn(
          { repo: parsed.repo, issue: parsed.issue },
          { fetch: safeFetch, env: traceEnv },
        );
        const doneMs = toEpochMs(nowFn());
        const normalized = normalizeTrace(raw, new Date(doneMs).toISOString());
        failures.delete(key);
        if (ttlMs > 0) {
          if (cache.size >= maxEntries && !cache.has(key)) {
            const oldestKey = cache.keys().next().value;
            if (oldestKey !== undefined) cache.delete(oldestKey);
          }
          cache.set(key, { fetchedAtMs: doneMs, data: normalized });
        }
        return normalized;
      } catch (err) {
        const failMs = toEpochMs(nowFn());
        const failed = {
          ok: false,
          status: err?.code === 2 ? 'rate_limited' : 'error',
          repo: parsed.repo,
          issueNumber: parsed.issue,
          issueUrl: parsed.url,
          error: redactTraceError(err?.message || 'GitHub trace could not be loaded.', traceEnv),
          fetchedAt: new Date(failMs).toISOString(),
          cached: false,
        };
        if (failureTtlMs > 0) {
          if (failures.size >= maxEntries && !failures.has(key)) {
            const oldestKey = failures.keys().next().value;
            if (oldestKey !== undefined) failures.delete(oldestKey);
          }
          failures.set(key, { failedAtMs: failMs, data: failed });
        }
        return failed;
      } finally {
        inFlight.delete(key);
      }
    })();

    inFlight.set(key, pending);
    return pending;
  }

  loadTrace.clearCache = () => { cache.clear(); failures.clear(); };
  loadTrace.cacheSize = () => cache.size;
  return loadTrace;
}

function renderLink(url, text) {
  const safe = safeExternalUrl(url);
  const label = escapeHtml(text);
  if (!safe) return label;
  return `<a href="${escapeHtml(safe)}" rel="noopener noreferrer">${label}</a>`;
}

function renderTraceField(label, value) {
  const raw = String(value ?? 'MISSING');
  if (raw === 'MISSING') {
    return `<div class="trace-line"><span class="trace-key">${escapeHtml(label)}:</span> <span class="badge missing">MISSING</span></div>`;
  }
  return `<div class="trace-line">${escapeHtml(raw)}</div>`;
}

export function renderTraceHtml(traceData) {
  const parts = ['<section class="trace" aria-label="Trace">', '<h2>Trace</h2>'];

  if (!traceData || traceData.status === 'unlinked') {
    parts.push('<p class="trace-empty">No GitHub issue linked to this build.</p>', '</section>');
    return parts.join('');
  }

  if (!traceData.ok) {
    const issueRef = traceData.issueNumber
      ? ` (${renderLink(traceData.issueUrl, `#${traceData.issueNumber}`)})`
      : '';
    parts.push(
      `<p class="trace-error">Trace unavailable${issueRef}: ${escapeHtml(traceData.error || 'Unknown error')}</p>`,
      '</section>',
    );
    return parts.join('');
  }

  const issue = traceData.issue || {};
  parts.push(
    `<p class="trace-issue">${renderLink(issue.url, `#${issue.number}`)} ${escapeHtml(issue.title)} <span class="badge">${escapeHtml(issue.state)}</span></p>`,
  );

  if (Array.isArray(issue.decisions) && issue.decisions.length > 0) {
    parts.push('<ul class="trace-issue-decisions">');
    for (const d of issue.decisions) {
      parts.push(`<li>${renderLink(d.url, d.line)}</li>`);
    }
    parts.push('</ul>');
  }

  const prs = Array.isArray(traceData.prs) ? traceData.prs : [];
  if (prs.length === 0) {
    parts.push('<p class="trace-empty">No PRs found for this issue.</p>', '</section>');
    return parts.join('');
  }

  parts.push('<ul class="trace-prs">');
  for (const pr of prs) {
    parts.push('<li class="trace-pr">');
    parts.push(
      `<div class="trace-pr-head">${renderLink(pr.url, `PR #${pr.number}`)} ${escapeHtml(pr.title)} <span class="badge">${escapeHtml(pr.state)}</span></div>`,
    );
    parts.push(renderTraceField('Decision', pr.trace?.decision));
    parts.push(renderTraceField('Built by', pr.trace?.builtBy));

    const verdicts = Array.isArray(pr.verdicts) ? pr.verdicts : [];
    if (verdicts.length === 0) {
      parts.push('<div class="trace-verdicts"><span class="trace-key">Verdicts:</span> <span class="badge">NONE</span></div>');
    } else {
      parts.push('<div class="trace-verdicts"><span class="trace-key">Verdicts:</span><ul>');
      for (const v of verdicts) {
        const recheck = v.recheck ? ' (re-check)' : '';
        const shaText = v.sha ? ` at ${escapeHtml(v.sha)}` : '';
        const dateText = v.date ? ` ${escapeHtml(v.date)}` : '';
        const staleHtml = v.stale === true
          ? ' <span class="badge stale">STALE</span>'
          : v.stale === false
            ? ' <span class="badge current">current</span>'
            : ' <span class="badge">SHA unknown</span>';
        const label = `${v.verdict}${recheck}`;
        parts.push(`<li>${renderLink(v.url, label)}${shaText}${staleHtml}${dateText}</li>`);
      }
      parts.push('</ul></div>');
    }

    const ci = pr.ci || { status: 'no CI', runs: [] };
    const ciLabel = ci.name ? `${ci.status} (${ci.name})` : ci.status;
    const ciClass = ci.status === 'PASS'
      ? 'ci-pass'
      : ci.status === 'FAIL'
        ? 'ci-fail'
        : ci.status === 'PENDING'
          ? 'ci-pending'
          : '';
    parts.push(
      `<div class="trace-ci"><span class="trace-key">CI:</span> <span class="badge ${ciClass}">${renderLink(ci.url, ciLabel)}</span></div>`,
    );
    if (!ci.name && Array.isArray(ci.runs) && ci.runs.length > 0) {
      parts.push('<ul class="trace-ci-runs">');
      for (const r of ci.runs) {
        parts.push(`<li><span class="badge">${escapeHtml(r.status)}</span> ${renderLink(r.url, r.name)}</li>`);
      }
      parts.push('</ul>');
    }
    parts.push('</li>');
  }
  parts.push('</ul>', '</section>');
  return parts.join('');
}
