import { isGithubOwnerRepo } from './github-url.mjs';
import { DEFAULT_BOARD_UI_BASE, effectiveIssueStatus, sanitizeUiBase, truncateText } from './board-view.mjs';

// A "build" is a parent card (no parentId) whose description links a GitHub issue,
// the same rule scripts/github-card-sync.mjs uses. Sub-cards act as the steps/milestones.
const GH_ISSUE_RE = /https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/issues\/([1-9]\d*)(?!\d)/g;
const GH_PR_RE = /https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/pull\/([1-9]\d*)(?!\d)/g;

function isSafePositiveInt(digits) {
  const n = Number(digits);
  return Number.isSafeInteger(n) && n > 0;
}

// First PR URL in the text whose owner/repo and number pass strict checks.
function matchPrUrl(text) {
  for (const m of String(text ?? '').matchAll(GH_PR_RE)) {
    if (isGithubOwnerRepo(m[1], m[2]) && isSafePositiveInt(m[3])) return m[0];
  }
  return null;
}

// First issue URL in the text whose owner/repo and number pass strict checks.
function matchIssueUrl(text) {
  for (const m of String(text ?? '').matchAll(GH_ISSUE_RE)) {
    if (isGithubOwnerRepo(m[1], m[2]) && isSafePositiveInt(m[3])) return m[0];
  }
  return null;
}

const isClosed = (s) => s === 'done' || s === 'cancelled';

function githubIssueUrl(card) {
  return matchIssueUrl(card?.description);
}

function isBuild(card) {
  return Boolean(card && !card.parentId && card.status !== 'cancelled' && githubIssueUrl(card));
}

function firstPrUrl(card, comments) {
  const fromText = matchPrUrl(`${card?.title ?? ''}\n${card?.description ?? ''}`);
  if (fromText) return fromText;
  const sorted = [...(Array.isArray(comments) ? comments : [])]
    .sort((a, b) => Date.parse(a?.createdAt || 0) - Date.parse(b?.createdAt || 0));
  for (const c of sorted) {
    const m = matchPrUrl(c?.body);
    if (m) return m;
  }
  return null;
}

// Blockers: prefer blockedBy (TaskDependencyItemView[]: id, identifier, title, status);
// else resolve blockedByIssueIds (string[]) against the snapshot. Closed blockers are dropped.
function waitingOn(card, byId) {
  const items = [];
  if (Array.isArray(card.blockedBy)) {
    for (const b of card.blockedBy) items.push({ id: b?.id, identifier: b?.identifier, title: b?.title, status: b?.status });
  } else if (Array.isArray(card.blockedByIssueIds)) {
    for (const id of card.blockedByIssueIds) {
      const hit = byId.get(id);
      items.push(hit
        ? { id, identifier: hit.identifier, title: hit.title, status: hit.status }
        : { id, identifier: null, title: 'a card not on this board view', status: 'unknown' });
    }
  }
  return items
    .filter((b) => !isClosed(b.status))
    .map((b) => ({ identifier: b.identifier, title: truncateText(b.title, 160), status: b.status }));
}

export function listBuilds(snapshot) {
  const issues = Array.isArray(snapshot?.issues) ? snapshot.issues : [];
  return issues.filter(isBuild).map((c) => ({ identifier: c.identifier, title: truncateText(c.title, 160), githubIssueUrl: githubIssueUrl(c) }));
}

// Non-cancelled sub-cards of a build are its steps. The raw card travels with each step so the
// summary can read times; buildBuildView only ever exposes the step part.
function stepCards(parent, issues, byId, comments, cardUrl) {
  return issues
    .filter((c) => c?.parentId === parent.id && c.status !== 'cancelled')
    .map((c) => {
      const status = effectiveIssueStatus(c);
      return {
        card: c,
        step: {
          identifier: c.identifier,
          title: truncateText(c.title, 160),
          status,
          url: cardUrl(c),
          evidenceUrl: firstPrUrl(c, comments[c.id]) || cardUrl(c),
          waitingOn: status === 'blocked' ? waitingOn(c, byId) : [],
        },
      };
    });
}

export function buildBuildView(snapshot, identifier, options = {}) {
  const ui = sanitizeUiBase(options.boardUiBaseUrl || DEFAULT_BOARD_UI_BASE);
  const issues = Array.isArray(snapshot?.issues) ? snapshot.issues : [];
  const parent = issues.find((c) => c?.identifier === identifier);
  if (!isBuild(parent)) return null;

  const byId = new Map(issues.filter((c) => c?.id).map((c) => [c.id, c]));
  const comments = snapshot?.commentsByIssueId || {};
  const cardUrl = (c) => `${ui}/STA/issues/${encodeURIComponent(c.identifier)}`;

  const steps = stepCards(parent, issues, byId, comments, cardUrl).map((x) => x.step);

  const done = steps.filter((s) => s.status === 'done').length;
  return {
    ok: true,
    identifier: parent.identifier,
    title: truncateText(parent.title, 160),
    githubIssueUrl: githubIssueUrl(parent),
    url: cardUrl(parent),
    evidenceUrl: firstPrUrl(parent, comments[parent.id]) || cardUrl(parent),
    // counts only: no percentage, which would imply steps are equal-sized
    progress: { done, total: steps.length, label: `${done} of ${steps.length} steps done` },
    current: steps.filter((s) => s.status === 'in_progress'),
    blocked: steps.filter((s) => s.status === 'blocked'),
    steps,
    fetchedAt: snapshot?.fetchedAt || null,
  };
}

// A build with no completed step in this window, and nothing blocked, is "stalled".
export const BUILD_STALL_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;

const HEALTH_RANK = { blocked: 0, stalled: 1, moving: 2, 'not started': 3, done: 4 };

function timeMs(value) {
  const t = Date.parse(value ?? '');
  return Number.isFinite(t) ? t : null;
}

// When a DONE step finished: completedAt if the board gave one, else updatedAt. The updatedAt
// fallback is for done steps only; an open step's updatedAt is activity, never an outcome.
function doneAtMs(card) {
  return timeMs(card.completedAt) ?? timeMs(card.updatedAt);
}

// Outcome-based delivery health. Only done times and blocked status count: comments, heartbeats
// and updatedAt on open steps are activity and never change the health.
export function summarizeBuilds(snapshot, options = {}) {
  const nowMs = options.now === undefined ? Date.now() : new Date(options.now).getTime();
  const ui = sanitizeUiBase(options.boardUiBaseUrl || DEFAULT_BOARD_UI_BASE);
  const issues = Array.isArray(snapshot?.issues) ? snapshot.issues : [];
  const byId = new Map(issues.filter((c) => c?.id).map((c) => [c.id, c]));
  const comments = snapshot?.commentsByIssueId || {};
  const cardUrl = (c) => `${ui}/STA/issues/${encodeURIComponent(c.identifier)}`;

  const rows = issues.filter(isBuild).map((parent) => {
    const steps = stepCards(parent, issues, byId, comments, cardUrl);
    const done = steps.filter((x) => x.step.status === 'done');
    const total = steps.length;
    const doneTimes = done.map((x) => doneAtMs(x.card)).filter((t) => t !== null);
    const lastOutcomeMs = doneTimes.length ? Math.max(...doneTimes) : null;

    const row = {
      identifier: parent.identifier,
      title: truncateText(parent.title, 160),
      url: `/build/${encodeURIComponent(parent.identifier)}`,
      githubIssueUrl: githubIssueUrl(parent),
      progress: { done: done.length, total, label: `${done.length} of ${total} steps done` },
      health: 'stalled',
      lastOutcomeAt: lastOutcomeMs === null ? null : new Date(lastOutcomeMs).toISOString(),
    };

    const blocked = steps.filter((x) => x.step.status === 'blocked');
    if (total === 0) {
      row.health = 'not started';
    } else if (done.length === total) {
      row.health = 'done';
    } else if (blocked.length > 0) {
      row.health = 'blocked';
      // "Blocked since" is blockedSince, the time the step last moved into blocked (from its
      // activity log, see paperclip-client.mjs); updatedAt only when the log could not say. The
      // oldest blocked step sets how long the build has been blocked; no usable time sorts last.
      const dated = blocked
        .map((x) => ({ x, since: timeMs(x.card.blockedSince) ?? timeMs(x.card.updatedAt) }))
        .sort((a, b) => (a.since ?? Infinity) - (b.since ?? Infinity) || String(a.x.step.identifier).localeCompare(String(b.x.step.identifier), 'en', { numeric: true }));
      const oldest = dated[0];
      row.blockedFor = oldest.since === null ? null : Math.max(0, nowMs - oldest.since);
      row.waitingOn = oldest.x.step.waitingOn;
    } else if (lastOutcomeMs !== null && nowMs - lastOutcomeMs <= BUILD_STALL_WINDOW_MS) {
      row.health = 'moving';
    }
    return row;
  });

  const ident = (r) => String(r.identifier);
  return rows.sort((a, b) =>
    HEALTH_RANK[a.health] - HEALTH_RANK[b.health]
    || (a.health === 'blocked' ? (b.blockedFor ?? -1) - (a.blockedFor ?? -1) : 0)
    || ident(a).localeCompare(ident(b), 'en', { numeric: true }));
}
