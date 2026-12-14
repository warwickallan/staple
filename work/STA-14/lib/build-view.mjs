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

export function buildBuildView(snapshot, identifier, options = {}) {
  const ui = sanitizeUiBase(options.boardUiBaseUrl || DEFAULT_BOARD_UI_BASE);
  const issues = Array.isArray(snapshot?.issues) ? snapshot.issues : [];
  const parent = issues.find((c) => c?.identifier === identifier);
  if (!isBuild(parent)) return null;

  const byId = new Map(issues.filter((c) => c?.id).map((c) => [c.id, c]));
  const comments = snapshot?.commentsByIssueId || {};
  const cardUrl = (c) => `${ui}/STA/issues/${encodeURIComponent(c.identifier)}`;

  const steps = issues
    .filter((c) => c?.parentId === parent.id && c.status !== 'cancelled')
    .map((c) => {
      const status = effectiveIssueStatus(c);
      return {
        identifier: c.identifier,
        title: truncateText(c.title, 160),
        status,
        url: cardUrl(c),
        evidenceUrl: firstPrUrl(c, comments[c.id]) || cardUrl(c),
        waitingOn: status === 'blocked' ? waitingOn(c, byId) : [],
      };
    });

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
