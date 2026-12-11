// Pure view logic for STAPLE. No DOM, no network, so it can be tested with node --test.

export const COLUMNS = [
  { key: 'backlog', status: 'backlog', label: 'Backlog' },
  { key: 'todo', status: 'todo', label: 'To do' },
  { key: 'in_progress', status: 'in_progress', label: 'Working' },
  { key: 'in_review', status: 'in_review', label: 'Review' },
  { key: 'blocked', status: 'blocked', label: 'Blocked' },
  { key: 'done', status: 'done', label: 'Done' },
];

export const DONE_LIMIT = 20;
export const MAX_REPLY = 8000;
export const OLD_AFTER_MS = 90 * 1000;

const STATUS_LABELS = {
  backlog: 'Backlog',
  todo: 'To do',
  in_progress: 'Working',
  in_review: 'Review',
  blocked: 'Blocked',
  done: 'Done',
  cancelled: 'Cancelled',
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function statusLabel(status) {
  return STATUS_LABELS[status] || 'Unknown';
}

// ---- time -------------------------------------------------------------

function toMs(value) {
  if (value === null || value === undefined || value === '') return NaN;
  const t = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(t) ? t : NaN;
}

export function relativeTime(then, now = Date.now()) {
  const t = toMs(then);
  if (Number.isNaN(t)) return '';
  const s = Math.floor((now - t) / 1000);
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d}d ago`;
  const date = new Date(t);
  const text = `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]}`;
  return date.getUTCFullYear() === new Date(now).getUTCFullYear() ? text : `${text} ${date.getUTCFullYear()}`;
}

export function isOld(lastOk, now, failed, maxAge = OLD_AFTER_MS) {
  if (!lastOk) return false;
  return Boolean(failed) || now - lastOk > maxAge;
}

export function updatedLabel(lastOk, now, old) {
  if (!lastOk) return '';
  const rel = relativeTime(lastOk, now);
  const text = rel === 'just now' ? 'updated just now' : `updated ${rel}`;
  return old ? `Old data, ${text}` : text;
}

// ---- cards ------------------------------------------------------------

export function activityTime(issue) {
  if (!issue) return 0;
  const t = toMs(issue.lastActivityAt || issue.updatedAt || issue.createdAt);
  return Number.isNaN(t) ? 0 : t;
}

function doneTime(issue) {
  const t = toMs(issue && issue.completedAt);
  return Number.isNaN(t) ? activityTime(issue) : t;
}

function newestFirst(list, timeOf) {
  return list.slice().sort((a, b) => timeOf(b) - timeOf(a));
}

export function needsYou(issues) {
  return newestFirst(
    (issues || []).filter((i) => i && (i.status === 'blocked' || i.status === 'in_review')),
    activityTime,
  );
}

export function initialTab(issues) {
  return needsYou(issues).length > 0 ? 'needs' : 'board';
}

export function groupBoard(issues, doneLimit = DONE_LIMIT) {
  const columns = COLUMNS.map((c) => ({ key: c.key, status: c.status, label: c.label, cards: [], total: 0 }));
  const byStatus = new Map(columns.map((c) => [c.status, c]));
  for (const issue of issues || []) {
    const col = issue && byStatus.get(issue.status);
    if (col) col.cards.push(issue); // cancelled and unknown statuses are not shown
  }
  for (const col of columns) {
    col.cards = newestFirst(col.cards, col.key === 'done' ? doneTime : activityTime);
    col.total = col.cards.length;
    if (col.key === 'done') col.cards = col.cards.slice(0, doneLimit);
  }
  return columns;
}

export function agentMap(agents) {
  const map = {};
  for (const a of agents || []) if (a && a.id) map[a.id] = a;
  return map;
}

export function ownerName(issue, agentsById) {
  if (!issue || !issue.assigneeAgentId) return 'Unassigned';
  const agent = agentsById && agentsById[issue.assigneeAgentId];
  return (agent && agent.name) || 'Agent';
}

export function commentAuthor(comment, agentsById) {
  const agent = comment && comment.authorAgentId && agentsById && agentsById[comment.authorAgentId];
  if (agent && agent.name) return agent.name;
  if (comment && comment.authorUserId) return 'You';
  return 'Paperclip';
}

export function visibleComments(comments) {
  return (comments || [])
    .filter((c) => c && !c.deletedAt)
    .slice()
    .sort((a, b) => (toMs(a.createdAt) || 0) - (toMs(b.createdAt) || 0));
}

export function priorityLabel(issue) {
  if (issue && issue.priority === 'critical') return 'Critical';
  if (issue && issue.priority === 'high') return 'High';
  return null;
}

export function matchesFilter(issue, query, agentsById) {
  const q = String(query || '').trim().toLowerCase().replace(/^#/, '');
  if (!q) return true;
  const hay = [issue.title, issue.identifier, ownerName(issue, agentsById)]
    .map((x) => String(x || '').toLowerCase())
    .join(' ');
  return q
    .split(/\s+/)
    .map((term) => term.replace(/^#/, ''))
    .filter(Boolean)
    .every((term) => hay.includes(term));
}

export function filterIssues(issues, query, agentsById) {
  return (issues || []).filter((i) => i && matchesFilter(i, query, agentsById));
}

// ---- text and links ---------------------------------------------------

export function escapeHtml(text) {
  return String(text === null || text === undefined ? '' : text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function safeUrl(value) {
  try {
    const u = new URL(String(value));
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

// Splits text into plain and link segments. Only http and https become links.
export function linkify(text) {
  const source = String(text === null || text === undefined ? '' : text);
  const out = [];
  const re = /https?:\/\/[^\s<>"']+/gi;
  let last = 0;
  let m;
  while ((m = re.exec(source)) !== null) {
    let url = m[0];
    const trimmed = url.replace(/[.,;:!?)\]}]+$/, '');
    const tail = url.slice(trimmed.length);
    url = trimmed;
    const href = safeUrl(url);
    if (!href) continue;
    if (m.index > last) out.push({ text: source.slice(last, m.index) });
    out.push({ text: url, href });
    last = m.index + url.length;
    re.lastIndex = m.index + url.length + tail.length - tail.length;
  }
  if (last < source.length) out.push({ text: source.slice(last) });
  return out;
}

export function signInUrl(web) {
  const base = safeUrl(web);
  return base ? `${String(web).replace(/\/+$/, '')}/auth` : null;
}

export function paperclipIssueUrl(web, identifier) {
  const base = String(web || '').replace(/\/+$/, '');
  if (!safeUrl(base)) return null;
  const m = /^([A-Za-z0-9]+)-\d+$/.exec(String(identifier || ''));
  return m ? `${base}/${m[1]}/issues/${m[0]}` : base;
}

// ---- hash routing and drafts -----------------------------------------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseHash(hash) {
  const m = /^#\/card\/([^/?#]+)$/.exec(String(hash || ''));
  return m && UUID.test(m[1]) ? m[1].toLowerCase() : null;
}

export function cardHash(id) {
  return `#/card/${id}`;
}

export function createDrafts() {
  const map = new Map();
  return {
    get: (id) => map.get(id) || '',
    set(id, text) {
      if (text) map.set(id, text);
      else map.delete(id);
    },
    clear: (id) => map.delete(id),
    has: (id) => map.has(id),
  };
}

export function canSend(text, sending) {
  const t = String(text || '');
  return !sending && t.trim().length > 0 && t.length <= MAX_REPLY;
}

export function errorMessage(code) {
  switch (code) {
    case 'signin':
      return 'You are signed out of Paperclip. Sign in, then try again. Your reply is kept.';
    case 'offline':
      return 'Cannot reach Paperclip. Your reply is kept. Try again soon.';
    case 'unknown':
      return 'Check the card before sending again. Paperclip took too long, so your reply may have been saved.';
    case 'notfound':
      return 'This card is not available.';
    case 'toolong':
      return `Too long. ${MAX_REPLY} characters at most.`;
    default:
      return 'That did not work. Your reply is kept.';
  }
}
