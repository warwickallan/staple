import { readFileSync } from 'node:fs';

export const DEFAULT_API_BASE = 'http://127.0.0.1:3100/api';
export const DEFAULT_KEY_FILE = 'C:\\Paperclip\\Agents\\Gravity-STA\\claim-response.json';
export const STAPLE_COMPANY_ID = 'e77fd69d-582d-4f49-9d45-6561b1b704a6';
export const DEFAULT_TIMEOUT_MS = 4000;
export const BUILD_COMMENT_LIMIT = 100;

export function redactSecret(text, token) {
  let out = String(text ?? '');
  if (token && token.length >= 6) {
    out = out.split(token).join('[REDACTED]');
  }
  out = out.replace(/Bearer\s+[^\s"'`,;)}\]]+/gi, 'Bearer [REDACTED]');
  out = out.replace(/\bpcp_[A-Za-z0-9._+/=-]{6,}/g, '[REDACTED]');
  out = out.replace(/\bsk-[A-Za-z0-9._+/=-]{12,}/g, '[REDACTED]');
  out = out.replace(/(?:[A-Za-z]:)?[\\/]*Paperclip[\\/]+Agents[\\/]+[^\s"'`,;)}\]]+/gi, '[REDACTED_KEY_PATH]');
  out = out.replace(/[^\s"'`,;)}\]]*claim-response\.json\b/gi, '[REDACTED_KEY_PATH]');
  out = out.replace(/[^\s"'`,;)}\]]*buzz-identity\.txt\b/gi, '[REDACTED_KEY_PATH]');
  return out;
}

export function readKeyToken(keyFile = DEFAULT_KEY_FILE, readFile = readFileSync) {
  let raw;
  try {
    raw = readFile(keyFile, 'utf8');
  } catch (err) {
    throw new Error(`Paperclip key file could not be read (${err?.code || 'IO_ERROR'}).`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Paperclip key file is not valid JSON.');
  }
  const token = typeof parsed?.token === 'string' ? parsed.token.trim() : '';
  if (!token) {
    throw new Error('Paperclip key file does not contain a token.');
  }
  return token;
}

function normalizeArray(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') return [value];
  return [];
}

async function getJson(apiBase, path, token, { fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const base = String(apiBase || DEFAULT_API_BASE).replace(/\/+$/, '');
  const cleanPath = '/' + String(path || '').replace(/^\/+/, '');
  const url = `${base}${cleanPath}`;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
      signal: ac.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} on ${cleanPath}`);
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`Invalid JSON from ${cleanPath}`);
    }
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error(`Timed out after ${timeoutMs}ms on ${cleanPath}`);
    }
    const rawMsg = err?.cause?.code === 'ECONNREFUSED' || err?.message === 'fetch failed'
      ? `Cannot connect to Paperclip at ${base} (${err?.cause?.code || 'unreachable'})`
      : (err?.message || `Request failed on ${cleanPath}`);
    throw new Error(redactSecret(rawMsg, token));
  } finally {
    clearTimeout(timer);
  }
}

async function mapConcurrent(items, limit, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;
  async function runWorker() {
    while (true) {
      const idx = nextIndex++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  }
  const count = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: count }, () => runWorker()));
  return results;
}

// When a currently blocked issue last moved INTO blocked, from its activity log (ISO string or null).
// Walks status-bearing entries (issue.created / issue.updated with details.status) newest first:
// the run of "blocked" entries ends at a non-blocked status, or at the entry whose _previous.status
// shows the change from something else. Re-sending status "blocked" with no change carries no
// _previous, so it does not restart the clock. Same-instant entries put "blocked" first, so a
// transition logged in the same millisecond as an earlier status still counts. Not every status
// change is logged, which is why _previous, not the entry before, decides where the run starts.
export function blockedSinceFromActivity(entries) {
  if (!Array.isArray(entries)) return null;
  const rows = entries
    .map((e, i) => ({ e, i, t: Date.parse(e?.createdAt ?? ''), status: e?.details?.status }))
    .filter((r) => Number.isFinite(r.t) && typeof r.status === 'string')
    .sort((a, b) => b.t - a.t || (a.status === 'blocked' ? 0 : 1) - (b.status === 'blocked' ? 0 : 1) || a.i - b.i);
  let since = null;
  for (const r of rows) {
    if (r.status !== 'blocked') break;
    since = r.t;
    const prev = r.e.details?._previous?.status;
    if (typeof prev === 'string' && prev !== 'blocked') break;
  }
  return since === null ? null : new Date(since).toISOString();
}

export async function loadStapleBoardSnapshot(options = {}) {
  if (options.companyId && options.companyId !== STAPLE_COMPANY_ID) {
    throw new Error('Only the Staple company is allowed.');
  }

  const apiBase = options.apiBase || DEFAULT_API_BASE;
  const keyFile = options.keyFile || DEFAULT_KEY_FILE;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl || fetch;
  const readFile = options.readFile || readFileSync;
  const commentLimit = options.commentLimit ?? 50;
  const now = options.now ? new Date(options.now) : new Date();

  const token = readKeyToken(keyFile, readFile);
  const reqOpts = { fetchImpl, timeoutMs };

  const me = await getJson(apiBase, '/agents/me', token, reqOpts);
  if (!me || me.companyId !== STAPLE_COMPANY_ID) {
    throw new Error('Key is not scoped to the Staple company.');
  }

  const [agentsRes, issuesRes, approvalsRes, activityRes] = await Promise.allSettled([
    getJson(apiBase, `/companies/${STAPLE_COMPANY_ID}/agents`, token, reqOpts),
    getJson(apiBase, `/companies/${STAPLE_COMPANY_ID}/issues`, token, reqOpts),
    getJson(apiBase, `/companies/${STAPLE_COMPANY_ID}/approvals`, token, reqOpts),
    getJson(apiBase, `/companies/${STAPLE_COMPANY_ID}/activity`, token, reqOpts),
  ]);

  if (agentsRes.status === 'rejected' && issuesRes.status === 'rejected') {
    throw new Error(`Paperclip did not answer (${redactSecret(agentsRes.reason?.message || 'agents & issues unavailable', token)}).`);
  }

  const warnings = [];
  const agentsLoaded = agentsRes.status === 'fulfilled';
  const issuesLoaded = issuesRes.status === 'fulfilled';
  const approvalsLoaded = approvalsRes.status === 'fulfilled';
  const activityLoaded = activityRes.status === 'fulfilled';

  const agents = agentsLoaded
    ? normalizeArray(agentsRes.value)
    : (warnings.push(`Could not load agents (${redactSecret(agentsRes.reason?.message, token)}).`), []);
  let issues = issuesLoaded
    ? normalizeArray(issuesRes.value)
    : (warnings.push(`Could not load cards (${redactSecret(issuesRes.reason?.message, token)}).`), []);
  const approvals = approvalsLoaded
    ? normalizeArray(approvalsRes.value)
    : (warnings.push(`Could not load approvals (${redactSecret(approvalsRes.reason?.message, token)}).`), []);
  const activity = activityLoaded
    ? normalizeArray(activityRes.value)
    : (warnings.push(`Could not load recent activity (${redactSecret(activityRes.reason?.message, token)}).`), []);

  // The list endpoint omits blockedBy, so fetch the single-issue view for blocked cards only
  // (GET /issues/:id, app/server/src/routes/issues.ts:10013; it returns blockedBy at :10134).
  // One failed fetch leaves that card without blockers; it never fails the snapshot.
  // Blocked clock: the issue's activity log (GET /issues/:id/activity, app/server/src/routes/activity.ts:367)
  // gives when it last moved INTO blocked, so a comment or edit on a blocked card no longer restarts it.
  // Each fetch fails alone: no blockedBy means no "waiting on"; no blockedSince means updatedAt is used.
  const blockedCards = issues.filter((x) => x && x.id && x.status === 'blocked');
  const extraById = new Map();
  await mapConcurrent(blockedCards, 5, async (issue) => {
    const id = encodeURIComponent(issue.id);
    const extra = {};
    try {
      const one = await getJson(apiBase, `/issues/${id}`, token, reqOpts);
      if (Array.isArray(one?.blockedBy)) extra.blockedBy = one.blockedBy;
    } catch {
      // keep going: this card just shows no "waiting on"
    }
    try {
      const since = blockedSinceFromActivity(await getJson(apiBase, `/issues/${id}/activity`, token, reqOpts));
      if (since) extra.blockedSince = since;
    } catch {
      // keep going: the clock falls back to updatedAt
    }
    if (Object.keys(extra).length > 0) extraById.set(issue.id, extra);
  });
  if (extraById.size > 0) {
    issues = issues.map((x) => (x && extraById.has(x.id) ? { ...x, ...extraById.get(x.id) } : x));
  }

  const rankStatus = (s) => {
    if (s === 'done') return 0;
    if (s === 'blocked' || s === 'in_review') return 1;
    if (s === 'in_progress') return 2;
    if (s === 'todo') return 3;
    return 4;
  };
  const nonCancelled = issues.filter((x) => x && x.status !== 'cancelled' && x.id);
  // Build scope: comments for that build's parent and its non-cancelled steps only, so PR links in
  // comments are not crowded out by the board-wide top-N. Bounded by BUILD_COMMENT_LIMIT.
  const scoped = typeof options.buildIdentifier === 'string' && options.buildIdentifier !== '';
  let commentTargets;
  if (scoped) {
    const parent = nonCancelled.find((x) => x.identifier === options.buildIdentifier);
    commentTargets = parent
      ? [parent, ...nonCancelled.filter((x) => x.parentId === parent.id)].slice(0, options.buildCommentLimit ?? BUILD_COMMENT_LIMIT)
      : [];
  } else {
    commentTargets = [...nonCancelled]
      .sort((a, b) => {
        const dr = rankStatus(a.status) - rankStatus(b.status);
        if (dr !== 0) return dr;
        return Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0);
      })
      .slice(0, commentLimit);
  }
  const targetIds = new Set(commentTargets.map((t) => t.id));

  const omittedCommentIssueIds = scoped
    ? []
    : nonCancelled.filter((x) => !targetIds.has(x.id)).map((x) => x.id);
  const commentsCapped = omittedCommentIssueIds.length > 0;

  if (commentsCapped) {
    warnings.push(`Comments loaded for top ${commentLimit} cards only (${omittedCommentIssueIds.length} omitted).`);
  }

  const failedCommentIssueIds = [];
  const commentsByIssueId = {};
  await mapConcurrent(commentTargets, 5, async (issue) => {
    try {
      const raw = await getJson(apiBase, `/issues/${issue.id}/comments`, token, reqOpts);
      commentsByIssueId[issue.id] = normalizeArray(raw);
    } catch {
      failedCommentIssueIds.push(issue.id);
      commentsByIssueId[issue.id] = [];
    }
  });

  if (failedCommentIssueIds.length > 0) {
    warnings.push(`Could not load comments for ${failedCommentIssueIds.length} card${failedCommentIssueIds.length === 1 ? '' : 's'}.`);
  }

  return {
    ok: true,
    degraded: warnings.length > 0,
    warnings,
    availability: {
      agents: agentsLoaded,
      issues: issuesLoaded,
      approvals: approvalsLoaded,
      activity: activityLoaded,
      failedCommentIssueIds,
      omittedCommentIssueIds,
      commentsCapped,
    },
    fetchedAt: now.toISOString(),
    companyId: STAPLE_COMPANY_ID,
    me: {
      id: me.id || null,
      name: me.name || 'Gravity',
      role: me.role || null,
      title: me.title || null,
    },
    agents,
    issues,
    commentsByIssueId,
    approvals,
    activity,
  };
}
