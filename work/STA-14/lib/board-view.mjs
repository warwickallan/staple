import { redactSecret } from './paperclip-client.mjs';

export const DEFAULT_BOARD_UI_BASE = 'http://127.0.0.1:3100';
export const DEFAULT_QUIET_MINUTES = 30;
export const DEFAULT_STALE_HOURS = 12;

export function sanitizeUiBase(url) {
  const raw = String(url || DEFAULT_BOARD_UI_BASE).trim().replace(/\/+$/, '');
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return raw;
    }
  } catch {
    // fall through to default
  }
  return DEFAULT_BOARD_UI_BASE;
}

export function formatRelativeTime(iso, nowMs = Date.now()) {
  if (!iso) return 'never';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return 'unknown';
  const diffSec = Math.round((nowMs - ms) / 1000);
  if (diffSec < 60) return 'just now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export function formatShortDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  return d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
}

export function truncateText(text, maxLen = 220) {
  const safe = redactSecret(String(text ?? '')).replace(/\s+/g, ' ').trim();
  if (!safe) return '';
  if (safe.length <= maxLen) return safe;
  return safe.slice(0, maxLen - 1).trimEnd() + '…';
}

export function effectiveIssueStatus(issue) {
  if (!issue) return 'unknown';
  if (issue.status === 'blocked' || issue.displayStatus === 'blocked') return 'blocked';
  return issue.status || 'unknown';
}

export function parseComment(comment, agentNamesById = new Map()) {
  const rawBody = redactSecret(String(comment?.body ?? '')).trim();
  let author = 'Someone';
  let isReceptionist = false;
  if (comment?.authorAgentId && agentNamesById.has(comment.authorAgentId)) {
    author = agentNamesById.get(comment.authorAgentId);
  } else if (comment?.authorType === 'user') {
    author = 'Board / Warwick';
  }

  let body = rawBody;
  let isStatusLog = false;

  const recUpdate = rawBody.match(/^\*\*\[via receptionist\s*·\s*([^\]]+)\]\s*update:\*\*\s*(.+)$/is);
  const recAssign = rawBody.match(/^\*\*\[via receptionist\s*·\s*([^\]]+)\]\s*assign:\*\*\s*(.+)$/is);
  const recMsg = rawBody.match(/^\*\*\[via receptionist\s*·\s*([^\]]+)\]\*\*\s*([\s\S]*)$/i);

  if (recUpdate) {
    author = `${recUpdate[1].trim()} (via receptionist)`;
    body = recUpdate[2].trim();
    isStatusLog = true;
    isReceptionist = true;
  } else if (recAssign) {
    author = `${recAssign[1].trim()} (via receptionist)`;
    body = recAssign[2].trim();
    isStatusLog = true;
    isReceptionist = true;
  } else if (recMsg) {
    author = `${recMsg[1].trim()} (via receptionist)`;
    body = recMsg[2].trim();
    isReceptionist = true;
  }

  const isAutoExhausted = /exhausted the bounded original-owner disposition repair/i.test(body);
  const isHumanBoardReply = comment?.authorType === 'user' && !isReceptionist && !isAutoExhausted;

  return {
    id: comment?.id || null,
    createdAt: comment?.createdAt || null,
    author,
    body,
    isStatusLog,
    isAutoExhausted,
    isHumanBoardReply,
  };
}

function summarizeCommentForDone(comments, agentNamesById, nowMs, { failed = false, omitted = false } = {}) {
  if (failed || omitted) {
    return {
      text: omitted ? 'Comments not loaded (card limit reached).' : 'Comments could not be loaded.',
      author: null,
      at: null,
      ageLabel: null,
      note: null,
      unavailable: true,
    };
  }
  if (!Array.isArray(comments) || comments.length === 0) {
    return {
      text: 'No comments yet.',
      author: null,
      at: null,
      ageLabel: null,
      note: null,
      unavailable: false,
    };
  }
  const sorted = [...comments].sort((a, b) => Date.parse(b?.createdAt || 0) - Date.parse(a?.createdAt || 0));
  const parsed = sorted.map((c) => parseComment(c, agentNamesById));
  const meaningful = parsed.find((c) => !c.isStatusLog && c.body);
  const newest = parsed[0];
  const chosen = meaningful || newest;
  const note = meaningful && newest !== meaningful ? `Then: ${truncateText(newest.body, 80)}` : null;

  return {
    text: truncateText(chosen.body, 240) || 'No comment text.',
    author: chosen.author,
    at: chosen.createdAt,
    ageLabel: formatRelativeTime(chosen.createdAt, nowMs),
    note,
    unavailable: false,
  };
}

function summarizeBlockerReason(issue, parsedComments) {
  const meaningful = parsedComments.find((c) => !c.isStatusLog && c.body && !c.isAutoExhausted);
  if (meaningful) {
    return truncateText(meaningful.body, 180);
  }
  const autoComment = parsedComments.find((c) => c.isAutoExhausted);
  if (autoComment || issue?.activeRecoveryAction?.kind === 'deliberate_wait_without_target') {
    return 'Paperclip auto-ran this card twice with no change and stopped.';
  }
  const desc = redactSecret(String(issue?.description ?? ''));
  const waitingMatch = desc.match(/(?:^|[.\n]\s*)(waiting (?:for|on) warwick[^.\n]*\.?|warwick chooses[^.\n]*\.?)/i);
  if (waitingMatch) {
    return truncateText(waitingMatch[1], 180);
  }
  if (desc.trim()) {
    return truncateText(desc, 160);
  }
  return 'Marked blocked on the board.';
}

function matchAskInText(text, { allowNeedsWarwick = false } = {}) {
  const src = String(text ?? '');
  const direct = src.match(/(?:^|\n)\s*(?:[-*]\s*)?warwick:\s*(.+)/i);
  if (direct) return truncateText(direct[1], 180);

  const pat = allowNeedsWarwick
    ? /(?:^|[.\n]\s*)(waiting (?:for|on) warwick[^.\n]*\.?|warwick chooses[^.\n]*\.?|needs warwick[^.\n]*\.?)/i
    : /(?:^|[.\n]\s*)(waiting (?:for|on) warwick[^.\n]*\.?|warwick chooses[^.\n]*\.?)/i;
  const m = src.match(pat);
  if (m) return truncateText(m[1], 180);
  return null;
}

function extractWarwickAsk(issue, parsedComments) {
  for (const c of parsedComments) {
    if (c.isStatusLog || c.isAutoExhausted || !c.body) continue;
    const bodyNoLimits = c.body.replace(/\*\*Limits:\*\*[\s\S]*/i, '');
    const ask = matchAskInText(bodyNoLimits, { allowNeedsWarwick: true });
    if (c.isHumanBoardReply) {
      // A newer board/Warwick reply resolves older asks unless it poses a fresh ask itself.
      return ask || null;
    }
    if (ask) return ask;
  }

  const desc = redactSecret(String(issue?.description ?? '')).replace(/\*\*Limits:\*\*[\s\S]*/i, '');
  return matchAskInText(desc, { allowNeedsWarwick: false });
}

function shortenAgentError(agent) {
  if (agent?.errorReason) return truncateText(agent.errorReason, 160);
  if (agent?.pauseReason) return truncateText(agent.pauseReason, 160);
  if (agent?.lifecycleError) {
    if (/execution configuration check failed/i.test(agent.lifecycleError)) {
      return 'Paused — setup check failed in Paperclip.';
    }
    return truncateText(agent.lifecycleError, 160);
  }
  if (agent?.status === 'paused') return 'Agent is paused.';
  if (agent?.status === 'error') return 'Agent is in an error state.';
  return null;
}

function statusOrder(status) {
  const map = { in_review: 0, blocked: 1, in_progress: 2, todo: 3, backlog: 4, done: 5, cancelled: 6 };
  return map[status] ?? 9;
}

function priorityOrder(priority) {
  const map = { critical: 0, high: 1, medium: 2, low: 3 };
  return map[priority] ?? 4;
}

export function buildBoardView(snapshot, options = {}) {
  const nowMs = options.now ? new Date(options.now).getTime() : Date.parse(snapshot?.fetchedAt || Date.now());
  const boardUiBaseUrl = sanitizeUiBase(options.boardUiBaseUrl || DEFAULT_BOARD_UI_BASE);
  const quietMs = (options.quietMinutes ?? DEFAULT_QUIET_MINUTES) * 60 * 1000;
  const staleMs = (options.staleHours ?? DEFAULT_STALE_HOURS) * 60 * 60 * 1000;

  const availRaw = snapshot?.availability || {};
  const availability = {
    agents: availRaw.agents !== false,
    issues: availRaw.issues !== false,
    approvals: availRaw.approvals !== false,
    activity: availRaw.activity !== false,
    failedCommentIssueIds: Array.isArray(availRaw.failedCommentIssueIds) ? availRaw.failedCommentIssueIds : [],
    omittedCommentIssueIds: Array.isArray(availRaw.omittedCommentIssueIds) ? availRaw.omittedCommentIssueIds : [],
    commentsCapped: Boolean(availRaw.commentsCapped),
  };
  const failedCommentSet = new Set(availability.failedCommentIssueIds);
  const omittedCommentSet = new Set(availability.omittedCommentIssueIds);
  const commentsPartial = failedCommentSet.size > 0 || omittedCommentSet.size > 0 || availability.commentsCapped;

  const agentsRaw = Array.isArray(snapshot?.agents) ? snapshot.agents : [];
  const issuesRaw = Array.isArray(snapshot?.issues) ? snapshot.issues : [];
  const approvalsRaw = Array.isArray(snapshot?.approvals) ? snapshot.approvals : [];
  const activityRaw = Array.isArray(snapshot?.activity) ? snapshot.activity : [];
  const commentsByIssueId = snapshot?.commentsByIssueId || {};

  const agentNamesById = new Map();
  for (const a of agentsRaw) {
    if (a?.id) agentNamesById.set(a.id, redactSecret(a.name || a.urlKey || 'Agent'));
  }

  const issueUrl = (identifier) => `${boardUiBaseUrl}/STA/issues/${encodeURIComponent(identifier)}`;

  const parsedCommentsByIssueId = new Map();
  const latestCommentAtByAgentId = new Map();
  for (const issue of issuesRaw) {
    const rawList = Array.isArray(commentsByIssueId[issue.id]) ? commentsByIssueId[issue.id] : [];
    const sorted = [...rawList].sort((a, b) => Date.parse(b?.createdAt || 0) - Date.parse(a?.createdAt || 0));
    parsedCommentsByIssueId.set(issue.id, sorted.map((c) => parseComment(c, agentNamesById)));
    for (const c of rawList) {
      if (c?.authorAgentId && c?.createdAt) {
        const t = Date.parse(c.createdAt);
        const prev = latestCommentAtByAgentId.get(c.authorAgentId) || 0;
        if (Number.isFinite(t) && t > prev) latestCommentAtByAgentId.set(c.authorAgentId, t);
      }
    }
  }

  const latestActivityAtByAgentId = new Map();
  for (const ev of activityRaw) {
    if (ev?.agentId && ev?.createdAt) {
      const t = Date.parse(ev.createdAt);
      const prev = latestActivityAtByAgentId.get(ev.agentId) || 0;
      if (Number.isFinite(t) && t > prev) latestActivityAtByAgentId.set(ev.agentId, t);
    }
  }

  // 1. Build Needs You
  const needsYou = [];

  for (const ap of approvalsRaw) {
    if (!ap || ap.status !== 'pending') continue;
    const ageMs = nowMs - Date.parse(ap.createdAt || nowMs);
    needsYou.push({
      kind: 'approval',
      kindLabel: 'Approval',
      rank: 0,
      id: ap.id || 'approval',
      title: truncateText(ap.title || ap.type || 'Pending approval', 120),
      reason: truncateText(ap.summary || ap.reason || 'Waiting for Warwick to approve or reject.', 180),
      assigneeName: ap.requestedByAgentId ? (agentNamesById.get(ap.requestedByAgentId) || 'Agent') : 'Board',
      ageLabel: formatRelativeTime(ap.createdAt, nowMs),
      stale: ageMs > staleMs,
      staleLabel: ageMs > staleMs ? `Waiting ${formatRelativeTime(ap.createdAt, nowMs)}` : null,
      url: `${boardUiBaseUrl}/STA/approvals`,
      updatedAt: ap.createdAt || null,
    });
  }

  for (const agent of agentsRaw) {
    const isBroken = agent?.status === 'paused' || agent?.status === 'error' || Boolean(agent?.lifecycleError);
    if (!isBroken) continue;
    const problem = shortenAgentError(agent);
    const refTime = agent.updatedAt || agent.lastHeartbeatAt;
    const ageMs = refTime ? (nowMs - Date.parse(refTime)) : 0;
    const agName = redactSecret(agent.name || 'Agent');
    const agTitle = redactSecret(agent.title || agent.role || 'worker');
    needsYou.push({
      kind: 'agent_issue',
      kindLabel: agent.status === 'paused' ? 'Agent paused' : 'Agent error',
      rank: 2,
      id: agName || agent.id,
      title: `${agName} · ${agTitle}`,
      reason: problem || 'Needs attention on Paperclip.',
      assigneeName: agName,
      ageLabel: formatRelativeTime(refTime, nowMs),
      stale: ageMs > staleMs,
      staleLabel: ageMs > staleMs ? `Since ${formatRelativeTime(refTime, nowMs)}` : null,
      url: `${boardUiBaseUrl}/STA/agents`,
      updatedAt: refTime || null,
    });
  }

  for (const issue of issuesRaw) {
    if (!issue) continue;
    const effStatus = effectiveIssueStatus(issue);
    if (effStatus === 'done' || effStatus === 'cancelled') continue;

    const parsedComments = parsedCommentsByIssueId.get(issue.id) || [];
    const refIso = issue.lastActivityAt || issue.updatedAt || issue.createdAt;
    const refMs = Date.parse(refIso || 0);
    const ageMs = Number.isFinite(refMs) ? Math.max(0, nowMs - refMs) : 0;
    const isStale = ageMs > staleMs;
    const assigneeName = issue.assigneeAgentId ? (agentNamesById.get(issue.assigneeAgentId) || 'Agent') : 'Unassigned';

    const ask = extractWarwickAsk(issue, parsedComments);
    const isBlocked = effStatus === 'blocked';
    const isReview = effStatus === 'in_review';
    const isQuietInProgress = effStatus === 'in_progress' && ageMs > quietMs;

    if (isReview || ask || isBlocked || isQuietInProgress) {
      let kind = 'blocked';
      let kindLabel = 'Blocked';
      let rank = 3;
      let reason = '';

      if (isReview) {
        kind = 'question';
        kindLabel = 'Ready to review';
        rank = 1;
        reason = ask || summarizeBlockerReason(issue, parsedComments);
      } else if (ask && !isBlocked) {
        kind = 'question';
        kindLabel = 'Waiting on you';
        rank = 1;
        reason = ask;
      } else if (isBlocked) {
        kind = ask ? 'question' : 'blocked';
        kindLabel = ask ? 'Blocked · needs you' : 'Blocked';
        rank = ask ? 1 : 3;
        reason = ask || summarizeBlockerReason(issue, parsedComments);
      } else if (isQuietInProgress) {
        kind = 'quiet';
        kindLabel = 'Gone quiet';
        rank = 4;
        reason = `In progress with no update for ${formatRelativeTime(refIso, nowMs).replace(' ago', '')}.`;
      }

      needsYou.push({
        kind,
        kindLabel,
        rank,
        id: issue.identifier,
        title: truncateText(issue.title, 160),
        reason,
        assigneeName,
        ageLabel: formatRelativeTime(refIso, nowMs),
        stale: isStale,
        staleLabel: isStale ? `Updated ${formatRelativeTime(refIso, nowMs)} — may be out of date` : null,
        url: issueUrl(issue.identifier),
        updatedAt: refIso || null,
      });
    }
  }

  needsYou.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    return Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0);
  });

  // 2. Build Who's on What (Agents)
  const agents = agentsRaw.map((agent) => {
    const assignedIssues = issuesRaw.filter((x) => x && x.assigneeAgentId === agent.id && x.status !== 'done' && x.status !== 'cancelled');
    const activeJobs = assignedIssues
      .filter((x) => effectiveIssueStatus(x) === 'in_progress')
      .map((x) => {
        const refIso = x.lastActivityAt || x.updatedAt;
        const ageMs = nowMs - Date.parse(refIso || nowMs);
        return {
          identifier: x.identifier,
          title: truncateText(x.title, 160),
          displayStatus: effectiveIssueStatus(x),
          ageLabel: formatRelativeTime(refIso, nowMs),
          quiet: ageMs > quietMs,
          url: issueUrl(x.identifier),
        };
      });

    const otherAssigned = assignedIssues
      .filter((x) => effectiveIssueStatus(x) !== 'in_progress')
      .sort((a, b) => statusOrder(effectiveIssueStatus(a)) - statusOrder(effectiveIssueStatus(b)))
      .map((x) => ({
        identifier: x.identifier,
        title: truncateText(x.title, 160),
        status: effectiveIssueStatus(x),
        ageLabel: formatRelativeTime(x.updatedAt, nowMs),
        url: issueUrl(x.identifier),
      }));

    const hbMs = agent.lastHeartbeatAt ? Date.parse(agent.lastHeartbeatAt) : 0;
    const actMs = latestActivityAtByAgentId.get(agent.id) || 0;
    const comMs = latestCommentAtByAgentId.get(agent.id) || 0;
    const bestMs = Math.max(Number.isFinite(hbMs) ? hbMs : 0, actMs, comMs);
    const lastActiveAt = bestMs > 0 ? new Date(bestMs).toISOString() : null;

    let statusLabel = 'Idle';
    let tone = 'idle';
    if (agent.status === 'paused') {
      statusLabel = 'Paused';
      tone = 'warn';
    } else if (agent.status === 'error' || agent.lifecycleError) {
      statusLabel = 'Error';
      tone = 'bad';
    } else if (agent.status === 'running' || activeJobs.length > 0) {
      statusLabel = 'Working';
      tone = 'good';
    }

    return {
      id: agent.id,
      name: redactSecret(agent.name || 'Agent'),
      role: redactSecret(agent.role || ''),
      title: redactSecret(agent.title || agent.role || 'Agent'),
      status: agent.status || 'unknown',
      statusLabel,
      tone,
      problem: shortenAgentError(agent),
      activeJobs,
      otherAssigned,
      lastActiveAt,
      lastActiveLabel: lastActiveAt ? formatRelativeTime(lastActiveAt, nowMs) : 'Never active',
      lastActiveExact: lastActiveAt ? formatShortDate(lastActiveAt) : null,
      url: `${boardUiBaseUrl}/STA/agents`,
    };
  });

  const agentSortRank = (a) => {
    if (a.tone === 'good') return 0;
    if (a.tone === 'bad' || a.tone === 'warn') return 1;
    return 2;
  };
  agents.sort((a, b) => {
    const dr = agentSortRank(a) - agentSortRank(b);
    if (dr !== 0) return dr;
    return Date.parse(b.lastActiveAt || 0) - Date.parse(a.lastActiveAt || 0);
  });

  // 3. Build Recently Finished
  const recentlyFinished = issuesRaw
    .filter((x) => x && x.status === 'done')
    .sort((a, b) => Date.parse(b.completedAt || b.updatedAt || 0) - Date.parse(a.completedAt || a.updatedAt || 0))
    .map((x) => {
      const rawComments = commentsByIssueId[x.id] || [];
      const commentInfo = summarizeCommentForDone(rawComments, agentNamesById, nowMs, {
        failed: failedCommentSet.has(x.id),
        omitted: omittedCommentSet.has(x.id),
      });
      const finishedAt = x.completedAt || x.updatedAt;
      return {
        identifier: x.identifier,
        title: truncateText(x.title, 160),
        finishedAt,
        finishedLabel: formatRelativeTime(finishedAt, nowMs),
        finishedExact: formatShortDate(finishedAt),
        assigneeName: x.assigneeAgentId ? (agentNamesById.get(x.assigneeAgentId) || 'Agent') : 'Unassigned',
        lastComment: commentInfo.text,
        lastCommentAuthor: commentInfo.author,
        lastCommentAge: commentInfo.ageLabel,
        lastCommentNote: commentInfo.note,
        commentsUnavailable: commentInfo.unavailable,
        url: issueUrl(x.identifier),
      };
    });

  // 4. Open Queue
  const openQueue = issuesRaw
    .filter((x) => x && x.status !== 'done' && x.status !== 'cancelled')
    .sort((a, b) => {
      const ds = statusOrder(effectiveIssueStatus(a)) - statusOrder(effectiveIssueStatus(b));
      if (ds !== 0) return ds;
      const dp = priorityOrder(a.priority) - priorityOrder(b.priority);
      if (dp !== 0) return dp;
      return (b.issueNumber || 0) - (a.issueNumber || 0);
    })
    .map((x) => {
      const eff = effectiveIssueStatus(x);
      const refIso = x.lastActivityAt || x.updatedAt;
      const ageMs = nowMs - Date.parse(refIso || nowMs);
      return {
        identifier: x.identifier,
        title: truncateText(x.title, 160),
        status: eff,
        rawStatus: x.status || eff,
        displayStatus: x.displayStatus || eff,
        priority: x.priority || 'medium',
        assigneeName: x.assigneeAgentId ? (agentNamesById.get(x.assigneeAgentId) || 'Agent') : 'Unassigned',
        ageLabel: formatRelativeTime(refIso, nowMs),
        stale: ageMs > staleMs,
        url: issueUrl(x.identifier),
      };
    });

  const needsComplete = availability.issues && availability.agents && availability.approvals && !commentsPartial;
  const counts = availability.issues
    ? {
        needsYou: needsYou.length,
        needsComplete,
        activeNow: issuesRaw.filter((x) => effectiveIssueStatus(x) === 'in_progress').length,
        blocked: issuesRaw.filter((x) => effectiveIssueStatus(x) === 'blocked').length,
        pausedAgents: availability.agents ? agents.filter((a) => a.tone === 'warn' || a.tone === 'bad').length : null,
        openTotal: openQueue.length,
        doneTotal: recentlyFinished.length,
        totalIssues: issuesRaw.length,
      }
    : {
        needsYou: null,
        needsComplete: false,
        activeNow: null,
        blocked: null,
        pausedAgents: availability.agents ? agents.filter((a) => a.tone === 'warn' || a.tone === 'bad').length : null,
        openTotal: null,
        doneTotal: null,
        totalIssues: null,
      };

  return {
    ok: true,
    status: snapshot?.degraded ? 'degraded' : 'live',
    warnings: Array.isArray(snapshot?.warnings) ? snapshot.warnings.map((w) => redactSecret(w)) : [],
    availability: {
      agents: availability.agents,
      issues: availability.issues,
      approvals: availability.approvals,
      activity: availability.activity,
      commentsPartial,
      needsComplete,
    },
    fetchedAt: snapshot?.fetchedAt || new Date(nowMs).toISOString(),
    company: 'STA',
    agentSelf: redactSecret(snapshot?.me?.name || 'Gravity'),
    boardUiBaseUrl,
    counts,
    needsYou,
    agents,
    recentlyFinished,
    openQueue,
  };
}
