import { describe, expect, it } from "vitest";
import { evaluateAssignedWork, type AssignedWorkFacts } from "./assigned-work-invariant.js";
import { classifyIssueGraphLiveness } from "./issue-graph-liveness.js";
import { decideRunLivenessContinuation } from "./run-liveness-continuations.js";
import { decideSuccessfulRunHandoff } from "./successful-run-handoff.js";

// GH-199 point 5: a builder that has opened a PR ends its run by moving its
// own card to `backlog`. The card is not done (the GitHub card sync finishes
// it when the issue closes), and none of Paperclip's restart or stall paths
// pick it up. `in_review` is the contrast: with an agent assignee and no
// reviewer, interaction, approval or monitor it is reported as a stalled
// review, and the run-end review-path recovery wakes the agent again.

const now = new Date("2026-12-16T12:00:00.000Z");
const run = { id: "run-1", companyId: "company-1", agentId: "builder-1", status: "succeeded", contextSnapshot: { issueId: "card-1" } } as any;
const agent = { id: "builder-1", companyId: "company-1", name: "Builder", role: "engineer", status: "idle" } as any;
const card = (status: string) => ({
  id: "card-1", companyId: "company-1", identifier: "STA-1", title: "GH-199: card closes on merge",
  description: "https://github.com/warwickallan/staple/issues/199\n", status, assigneeAgentId: "builder-1",
  assigneeUserId: null, executionState: null, originKind: "manual", projectId: null,
}) as any;

function handoff(status: string) {
  return decideSuccessfulRunHandoff({
    run, issue: card(status), agent, livenessState: "advanced", detectedProgressSummary: "Opened a PR",
    finalReport: "Opened PR #200.", nextAction: null, taskKey: "card-1", hasActiveExecutionPath: false,
    hasQueuedWake: false, hasPendingInteractionOrApproval: false, hasPersistedMonitor: false,
    hasExplicitBlockerPath: false, hasOpenRecoveryIssue: false, hasPauseHold: false,
    hasActiveRoutineContinuation: false, budgetBlocked: false, idempotentWakeExists: false,
  });
}

function assignedWork(status: string): AssignedWorkFacts {
  return {
    issue: { status, assigneeAgentId: "builder-1", assigneeUserId: null, hidden: false, blockedTransitionAt: null,
      updatedAt: new Date(now.getTime() - 60 * 60_000), createdAt: new Date(now.getTime() - 2 * 60 * 60_000),
      unblockOwner: null, monitorNextCheckAt: null, isConversation: false, awaitingFirstMessage: false },
    activeRuns: [],
    latestRun: { id: "run-1", status: "succeeded", errorCode: null, finishedAt: new Date(now.getTime() - 60 * 60_000),
      settlingUntil: null, operatorStopped: false },
    pendingWakes: 0, nativeRecoveryPending: false, pendingHandoff: false, sessionGoal: null, interruption: null,
    pendingInteractions: 0, pendingApprovals: 0, openBlockers: 0, openChildren: 0, reviewPending: false,
    activeRecoveryAction: null, agent: { status: "idle", invokable: true }, companyPaused: false, pauseHold: false,
    budgetStop: false, blockedBy: null,
  };
}

describe("a builder parks its card after opening a PR (GH-199)", () => {
  it("ends the run in backlog without a restart or a stall report", () => {
    expect(handoff("backlog")).toEqual({ kind: "skip", reason: "issue status backlog is a valid disposition" });
    expect(decideRunLivenessContinuation({
      run, issue: card("backlog"), agent, livenessState: "plan_only", livenessReason: null, nextAction: null,
      budgetBlocked: false, idempotentWakeExists: false,
    })).toEqual({ kind: "skip", reason: "issue status backlog is not continuable" });
    expect(evaluateAssignedWork(assignedWork("backlog"), now)).toEqual({ kind: "not_applicable" });
    expect(classifyIssueGraphLiveness({ issues: [card("backlog")], relations: [], agents: [agent], now })).toEqual([]);
  });

  it("would restart or flag the same card left in progress or sent to review with no reviewer", () => {
    expect(handoff("in_progress").kind).toBe("enqueue");
    expect(evaluateAssignedWork(assignedWork("in_progress"), now)).toMatchObject({ kind: "violation", reason: "no_pending_path" });
    expect(classifyIssueGraphLiveness({ issues: [card("in_review")], relations: [], agents: [agent], now }))
      .toEqual([expect.objectContaining({ state: "in_review_without_action_path" })]);
  });
});
