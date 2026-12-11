import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBoardView, sanitizeUiBase, parseComment, formatRelativeTime } from '../lib/board-view.mjs';

const NOW = '2026-12-11T03:00:00.000Z';

test('sanitizeUiBase rejects non-http protocols', () => {
  assert.equal(sanitizeUiBase('javascript:alert(1)'), 'http://127.0.0.1:3100');
  assert.equal(sanitizeUiBase('https://warwick-engine.tailbc1fe3.ts.net:3100/'), 'https://warwick-engine.tailbc1fe3.ts.net:3100');
});

test('parseComment distinguishes receptionist status log from real message', () => {
  const names = new Map([['a1', 'Marley']]);
  const log = parseComment({
    id: 'c1',
    createdAt: '2026-12-10T01:00:00Z',
    authorType: 'user',
    body: '**[via receptionist · Gravity] update:** status -> done',
  }, names);
  assert.equal(log.isStatusLog, true);
  assert.equal(log.author, 'Gravity (via receptionist)');
  assert.equal(log.body, 'status -> done');

  const msg = parseComment({
    id: 'c2',
    createdAt: '2026-12-10T01:00:00Z',
    authorAgentId: 'a1',
    body: 'All tests passed.',
  }, names);
  assert.equal(msg.isStatusLog, false);
  assert.equal(msg.author, 'Marley');
  assert.equal(msg.body, 'All tests passed.');
});

test('buildBoardView populates needsYou, agents, recentlyFinished, effective blocked status, and stale flags', () => {
  const snapshot = {
    fetchedAt: NOW,
    degraded: false,
    warnings: [],
    me: { id: 'g1', name: 'Gravity' },
    agents: [
      { id: 'm1', name: 'Marley', role: 'ceo', title: 'CEO', status: 'idle', lastHeartbeatAt: '2026-12-11T02:55:00Z' },
      { id: 'r1', name: 'Rook', role: 'engineer', title: 'Engineer', status: 'running', lastHeartbeatAt: '2026-12-11T02:59:00Z' },
      { id: 'c1', name: 'Codex', role: 'engineer', title: 'Worker', status: 'paused', lifecycleError: 'Execution configuration check failed.', lastHeartbeatAt: null, updatedAt: '2026-12-11T01:00:00Z' },
      { id: 'i_idle', name: 'IdleOne', role: 'engineer', title: 'Worker', status: 'idle', lastHeartbeatAt: '2026-12-11T02:50:00Z' },
    ],
    approvals: [
      { id: 'ap1', status: 'pending', title: 'Deploy to Tailscale', summary: 'Approve port 3210 on tailnet', requestedByAgentId: 'm1', createdAt: '2026-12-11T02:30:00Z' },
    ],
    activity: [
      { agentId: 'r1', createdAt: '2026-12-11T02:59:30Z' },
    ],
    issues: [
      {
        id: 'i1',
        identifier: 'STA-1',
        title: 'Hello Gravity',
        status: 'done',
        displayStatus: 'done',
        priority: 'medium',
        assigneeAgentId: 'm1',
        completedAt: '2026-12-10T01:00:00Z',
        updatedAt: '2026-12-10T01:00:05Z',
      },
      {
        id: 'i2',
        identifier: 'STA-2',
        title: 'Carbon answers in Buzz',
        status: 'blocked',
        displayStatus: 'blocked',
        priority: 'high',
        assigneeAgentId: 'm1',
        description: 'Waiting for Warwick to turn on Carbon Buzz Bridge.',
        updatedAt: '2026-12-10T03:00:00Z',
      },
      {
        id: 'i3',
        identifier: 'STA-13',
        title: 'Board bridge fix',
        status: 'in_progress',
        displayStatus: 'blocked',
        priority: 'medium',
        assigneeAgentId: 'i_idle',
        activeRecoveryAction: { kind: 'deliberate_wait_without_target' },
        lastActivityAt: '2026-12-11T02:10:00Z',
        updatedAt: '2026-12-11T02:10:00Z',
      },
      {
        id: 'i4',
        identifier: 'STA-14',
        title: 'STAPLE screen',
        status: 'in_progress',
        displayStatus: 'in_progress',
        priority: 'high',
        assigneeAgentId: 'r1',
        lastActivityAt: '2026-12-11T02:00:00Z',
        updatedAt: '2026-12-11T02:00:00Z',
      },
      {
        id: 'i5',
        identifier: 'STA-5',
        title: 'Warwick alerts',
        status: 'todo',
        displayStatus: 'todo',
        priority: 'medium',
        assigneeAgentId: null,
        description: 'Warwick: confirm chat id for Staple.',
        updatedAt: '2026-12-10T03:00:00Z',
      },
    ],
    commentsByIssueId: {
      i1: [
        { id: 'cm1', createdAt: '2026-12-10T01:00:05Z', authorType: 'user', body: '**[via receptionist · Gravity] update:** status -> done' },
        { id: 'cm2', createdAt: '2026-12-10T01:00:00Z', authorType: 'user', body: '**[via receptionist · Gravity]**\n\nGravity connected: I can read STA-1.' },
      ],
      i3: [
        { id: 'cm3', createdAt: '2026-12-11T02:06:00Z', authorType: 'user', body: 'Paperclip exhausted the bounded original-owner disposition repair without a durable source-state change.' },
      ],
    },
  };

  const view = buildBoardView(snapshot, { now: NOW, boardUiBaseUrl: 'http://127.0.0.1:3100' });

  assert.equal(view.status, 'live');
  assert.equal(view.counts.needsYou, 6);
  assert.equal(view.counts.activeNow, 1); // i3 has displayStatus=blocked so only i4 is active

  const idsInNeeds = view.needsYou.map((x) => x.id);
  assert.ok(idsInNeeds.includes('ap1'));
  assert.ok(idsInNeeds.includes('STA-5'));
  assert.ok(idsInNeeds.includes('Codex'));
  assert.ok(idsInNeeds.includes('STA-2'));
  assert.ok(idsInNeeds.includes('STA-13'));
  assert.ok(idsInNeeds.includes('STA-14'));

  const sta2 = view.needsYou.find((x) => x.id === 'STA-2');
  assert.equal(sta2.stale, true);
  assert.match(sta2.staleLabel, /24h ago/);

  const sta13 = view.needsYou.find((x) => x.id === 'STA-13');
  assert.match(sta13.reason, /auto-ran this card twice/i);
  const sta13Queue = view.openQueue.find((x) => x.identifier === 'STA-13');
  assert.equal(sta13Queue.status, 'blocked');
  assert.equal(sta13Queue.rawStatus, 'in_progress');

  const idleOne = view.agents.find((a) => a.name === 'IdleOne');
  assert.equal(idleOne.statusLabel, 'Idle');
  assert.equal(idleOne.activeJobs.length, 0);
  assert.equal(idleOne.otherAssigned[0].identifier, 'STA-13');
  assert.equal(idleOne.otherAssigned[0].status, 'blocked');

  const codex = view.agents.find((a) => a.name === 'Codex');
  assert.equal(codex.statusLabel, 'Paused');
  assert.equal(codex.lastActiveLabel, 'Never active');
  assert.match(codex.problem, /setup check failed/i);

  const rook = view.agents.find((a) => a.name === 'Rook');
  assert.equal(rook.statusLabel, 'Working');
  assert.equal(rook.activeJobs.length, 1);

  assert.equal(view.recentlyFinished.length, 1);
  assert.equal(view.recentlyFinished[0].identifier, 'STA-1');
  assert.equal(view.recentlyFinished[0].lastComment, 'Gravity connected: I can read STA-1.');
  assert.match(view.recentlyFinished[0].lastCommentNote, /status -> done/);
});

test('formatRelativeTime handles boundaries cleanly', () => {
  const base = Date.parse(NOW);
  assert.equal(formatRelativeTime(null, base), 'never');
  assert.equal(formatRelativeTime('2026-12-11T02:59:30.000Z', base), 'just now');
  assert.equal(formatRelativeTime('2026-12-11T02:45:00.000Z', base), '15m ago');
  assert.equal(formatRelativeTime('2026-12-10T23:00:00.000Z', base), '4h ago');
  assert.equal(formatRelativeTime('2026-12-09T03:00:00.000Z', base), '2d ago');
});

test('buildBoardView detects comment waiting-on-Warwick and clears resolved asks after board reply', () => {
  const view = buildBoardView({
    fetchedAt: NOW,
    degraded: false,
    warnings: [],
    me: { id: 'g1', name: 'Gravity' },
    agents: [{ id: 'm1', name: 'Marley', role: 'ceo', title: 'CEO', status: 'idle', lastHeartbeatAt: NOW }],
    approvals: [],
    activity: [],
    issues: [
      {
        id: 'q1',
        identifier: 'STA-20',
        title: 'Pending design approval',
        status: 'todo',
        displayStatus: 'todo',
        updatedAt: '2026-12-11T02:50:00Z',
      },
      {
        id: 'q2',
        identifier: 'STA-21',
        title: 'Answered ask',
        status: 'todo',
        displayStatus: 'todo',
        updatedAt: '2026-12-11T02:55:00Z',
      },
    ],
    commentsByIssueId: {
      q1: [
        { id: 'c1', createdAt: '2026-12-11T02:50:00Z', authorAgentId: 'm1', body: 'Waiting for Warwick to approve the design.' },
      ],
      q2: [
        { id: 'c2', createdAt: '2026-12-11T02:40:00Z', authorAgentId: 'm1', body: 'Warwick: should we use port 3210?' },
        { id: 'c3', createdAt: '2026-12-11T02:55:00Z', authorType: 'user', body: 'Approved, go ahead with 3210.' },
      ],
    },
  }, { now: NOW });

  assert.deepEqual(view.needsYou.map((x) => x.id), ['STA-20']);
  assert.match(view.needsYou[0].reason, /Waiting for Warwick to approve the design/);
});

test('buildBoardView redacts bearer tokens and key paths from agent error fields and comments', () => {
  const view = buildBoardView({
    fetchedAt: NOW,
    degraded: false,
    warnings: [],
    me: { id: 'g1', name: 'Gravity' },
    agents: [
      {
        id: 'bad1',
        name: 'Broken',
        role: 'engineer',
        title: 'Worker',
        status: 'error',
        errorReason: 'Failed with Bearer abc+def/ghi== and pcp_secret_abc+123/45= at C:/Paperclip/Agents/Test/private-key.json and C:\\Paperclip\\Agents\\Gravity-STA\\claim-response.json',
        updatedAt: NOW,
      },
    ],
    approvals: [],
    activity: [],
    issues: [],
    commentsByIssueId: {},
  }, { now: NOW });

  const dump = JSON.stringify(view);
  assert.equal(dump.includes('pcp_secret_abc'), false);
  assert.equal(dump.includes('abc+def/ghi=='), false);
  assert.equal(dump.includes('private-key.json'), false);
  assert.equal(dump.includes('claim-response.json'), false);
  assert.match(view.agents[0].problem, /Bearer \[REDACTED\]/);
  assert.match(view.agents[0].problem, /\[REDACTED_KEY_PATH\]/);
});

test('buildBoardView marks unavailable issues and failed comments honestly instead of faking zero/empty', () => {
  const view = buildBoardView({
    fetchedAt: NOW,
    degraded: true,
    warnings: ['Could not load comments for 1 card.'],
    availability: {
      agents: true,
      issues: true,
      approvals: true,
      activity: true,
      failedCommentIssueIds: ['d1'],
    },
    me: { id: 'g1', name: 'Gravity' },
    agents: [],
    approvals: [],
    activity: [],
    issues: [
      {
        id: 'd1',
        identifier: 'STA-99',
        title: 'Done with broken comment fetch',
        status: 'done',
        displayStatus: 'done',
        completedAt: NOW,
        updatedAt: NOW,
      },
    ],
    commentsByIssueId: { d1: [] },
  }, { now: NOW });

  assert.equal(view.recentlyFinished[0].lastComment, 'Comments could not be loaded.');
  assert.equal(view.recentlyFinished[0].commentsUnavailable, true);

  const noIssuesView = buildBoardView({
    fetchedAt: NOW,
    degraded: true,
    warnings: ['Could not load cards.'],
    availability: { agents: true, issues: false, approvals: true, activity: true, failedCommentIssueIds: [] },
    me: { id: 'g1', name: 'Gravity' },
    agents: [],
    approvals: [],
    activity: [],
    issues: [],
    commentsByIssueId: {},
  }, { now: NOW });

  assert.equal(noIssuesView.counts.needsYou, null);
  assert.equal(noIssuesView.counts.needsComplete, false);
  assert.equal(noIssuesView.counts.openTotal, null);
  assert.equal(noIssuesView.counts.doneTotal, null);

  const noApprovalsView = buildBoardView({
    fetchedAt: NOW,
    degraded: true,
    warnings: ['Could not load approvals.'],
    availability: { agents: true, issues: true, approvals: false, activity: true, failedCommentIssueIds: [] },
    me: { id: 'g1', name: 'Gravity' },
    agents: [],
    approvals: [],
    activity: [],
    issues: [],
    commentsByIssueId: {},
  }, { now: NOW });
  assert.equal(noApprovalsView.availability.needsComplete, false);
  assert.equal(noApprovalsView.counts.needsComplete, false);
});

test('buildBoardView ignores Limits boilerplate in comments too', () => {
  const view = buildBoardView({
    fetchedAt: NOW,
    degraded: false,
    warnings: [],
    me: { id: 'g1', name: 'Gravity' },
    agents: [{ id: 'm1', name: 'Marley', role: 'ceo', title: 'CEO', status: 'idle', lastHeartbeatAt: NOW }],
    approvals: [],
    activity: [],
    issues: [
      {
        id: 'x1',
        identifier: 'STA-14',
        title: 'Screen',
        status: 'todo',
        displayStatus: 'todo',
        description: 'Normal spec.',
        updatedAt: '2026-12-11T02:58:00Z',
      },
    ],
    commentsByIssueId: {
      x1: [
        { id: 'c1', createdAt: NOW, authorAgentId: 'm1', body: 'Progress looks good.\n**Limits:** Waiting for Warwick to approve phone access.' },
      ],
    },
  }, { now: NOW });

  assert.equal(view.needsYou.length, 0);
});

test('buildBoardView ignores Limits boilerplate mentioning Warwick', () => {
  const view = buildBoardView({
    fetchedAt: NOW,
    degraded: false,
    warnings: [],
    me: { id: 'g1', name: 'Gravity' },
    agents: [],
    approvals: [],
    activity: [],
    issues: [
      {
        id: 'x1',
        identifier: 'STA-14',
        title: 'Screen',
        status: 'todo',
        displayStatus: 'todo',
        description: '1. **Needs you:** questions waiting on Warwick, blocked cards.\n**Limits:** opening it to the phone needs Warwick\'s yes and Mack.',
        updatedAt: '2026-12-11T02:58:00Z',
      },
    ],
    commentsByIssueId: {},
  }, { now: NOW });

  assert.equal(view.needsYou.length, 0);
});
