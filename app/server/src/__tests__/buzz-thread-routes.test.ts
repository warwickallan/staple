import express from "express";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { BuzzThreadsReadResult } from "../services/buzz-thread.js";

vi.mock("../services/activity-log.js", () => ({
  logActivity: vi.fn(async () => undefined),
  publishActivity: vi.fn(),
}));

vi.mock("../services/fast-responses.js", () => ({
  enqueueFastResponse: vi.fn(async () => undefined),
}));

vi.mock("../services/execution-blocker.js", () => ({
  getExecutionBlocker: vi.fn(async () => null),
}));

vi.mock("../realtime/runner-prp-ws.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../realtime/runner-prp-ws.js")>(),
  queueLiveRunnerPrpCommand: vi.fn(),
}));

vi.mock("../services/native-runtime/native-question-bridge.js", () => ({
  deliverNativeQuestionResponse: vi.fn(async () => "not_native"),
  nativeQuestionRunToCancel: vi.fn(async () => null),
  validateNativeQuestionResponseInput: vi.fn(),
}));

vi.mock("../services/runner-goals.js", () => ({
  runnerGoalService: () => ({
    projection: vi.fn(async () => null),
    act: vi.fn(),
  }),
  RunnerGoalActionError: class RunnerGoalActionError extends Error {},
  RunnerGoalConflictError: class RunnerGoalConflictError extends Error {},
}));

const mockIssueService = vi.hoisted(() => ({
  getById: vi.fn(),
  getByIdentifier: vi.fn(),
  listComments: vi.fn(),
  update: vi.fn(),
  addComment: vi.fn(),
  create: vi.fn(),
}));

const mockAccessDecide = vi.hoisted(() => vi.fn());

const createServicesMock = vi.hoisted(() => () => ({
  companyService: () => ({ getById: vi.fn(async () => ({ id: "company-1" })) }),
  accessService: () => ({
    canUser: vi.fn(async () => true),
    decide: mockAccessDecide,
    hasPermission: vi.fn(async () => true),
  }),
  agentService: () => ({
    getById: vi.fn(async () => null),
    resolveByReference: vi.fn(async (_c: string, raw: string) => ({ ambiguous: false, agent: { id: raw } })),
  }),
  companySkillService: () => ({ completeTestRunForIssue: vi.fn(async () => null) }),
  documentAnnotationService: () => ({ remapOpenThreadsForDocument: async () => [] }),
  documentService: () => ({}),
  executionWorkspaceService: () => ({}),
  feedbackService: () => ({
    listIssueVotesForUser: vi.fn(async () => []),
    saveIssueVote: vi.fn(async () => ({ vote: null, consentEnabledNow: false, sharingEnabled: false })),
  }),
  goalService: () => ({}),
  heartbeatService: () => ({
    wakeup: vi.fn(async () => undefined),
    getRun: vi.fn(async () => null),
  }),
  instanceSettingsService: () => ({
    get: vi.fn(async () => ({
      id: "instance-settings-1",
      general: { censorUsernameInLogs: false, feedbackDataSharingPreference: "prompt" },
    })),
    listCompanyIds: vi.fn(async () => ["company-1"]),
  }),
  issueApprovalService: () => ({}),
  issueReferenceService: () => ({
    deleteDocumentSource: async () => undefined,
    diffIssueReferenceSummary: () => ({ addedReferencedIssues: [], removedReferencedIssues: [], currentReferencedIssues: [] }),
    emptySummary: () => ({ outbound: [], inbound: [] }),
    listIssueReferenceSummary: async () => ({ outbound: [], inbound: [] }),
    syncComment: async () => undefined,
    syncDocument: async () => undefined,
    syncIssue: async () => undefined,
  }),
  issueRecoveryActionService: () => ({
    getActiveForIssue: vi.fn(async () => null),
    listActiveForIssues: vi.fn(async () => new Map()),
  }),
  issueTreeControlService: () => ({ getActivePauseHoldGate: vi.fn(async () => null) }),
  issueService: () => mockIssueService,
  issueThreadInteractionService: () => ({
    expirePendingInteractionsForTerminalIssue: vi.fn(async () => []),
    expireRequestConfirmationsSupersededByComment: vi.fn(async () => []),
    expireStaleRequestConfirmationsForIssueDocument: vi.fn(async () => []),
  }),
  logActivity: vi.fn(async () => undefined),
  projectService: () => ({}),
  questionResponseDeliveryService: () => ({ deliver: vi.fn(async () => undefined) }),
  routineService: () => ({ syncRunStatusForIssue: vi.fn(async () => undefined) }),
  workProductService: () => ({}),
}));

vi.mock("../services/index.js", createServicesMock);

const ISSUE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CHANNEL_ID = "11111111-2222-3333-4444-555555555555";
const ROOT_ID = "a".repeat(64);

function makeIssue(overrides: Record<string, unknown> = {}) {
  return {
    id: ISSUE_ID,
    companyId: "company-1",
    identifier: "STA-101",
    title: "Buzz linked task",
    status: "in_progress",
    priority: "medium",
    projectId: null,
    goalId: null,
    parentId: null,
    assigneeAgentId: null,
    assigneeUserId: "board-user-1",
    createdByUserId: "board-user-1",
    hiddenAt: null,
    ...overrides,
  };
}

async function createApp(actor: Record<string, unknown>, readBuzzThreads = vi.fn()) {
  const [{ errorHandler }, { issueRoutes }] = await Promise.all([
    vi.importActual<typeof import("../middleware/index.js")>("../middleware/index.js"),
    vi.importActual<typeof import("../routes/issues.js")>("../routes/issues.js"),
  ]);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  const dbStub = {
    select: () => ({ from: () => ({ where: async () => [] }) }),
    transaction: async (cb: (tx: unknown) => Promise<unknown>) => cb({}),
  };
  app.use("/api", issueRoutes(dbStub as any, {} as any, { readBuzzThreads }));
  app.use(errorHandler);
  return { app, readBuzzThreads };
}

describe("GET /api/issues/:id/buzz-thread", () => {
  beforeAll(async () => {
    vi.resetModules();
    vi.doUnmock("../routes/issues.js");
    vi.doUnmock("../routes/authz.js");
    vi.doUnmock("../middleware/index.js");
    vi.doMock("../services/index.js", createServicesMock);
  });

  beforeEach(() => {
    vi.resetAllMocks();
    mockAccessDecide.mockResolvedValue({
      allowed: true,
      action: "issue:read",
      reason: "allow_explicit_grant",
      explanation: "Allowed.",
    });
    mockIssueService.getById.mockResolvedValue(makeIssue());
    mockIssueService.getByIdentifier.mockResolvedValue(null);
    mockIssueService.listComments.mockResolvedValue([]);
  });

  it("rejects unauthenticated callers with 401 before touching comments or Buzz", async () => {
    const readBuzzThreads = vi.fn();
    const { app } = await createApp({ type: "none" }, readBuzzThreads);
    const res = await request(app).get(`/api/issues/${ISSUE_ID}/buzz-thread`);
    expect(res.status).toBe(401);
    expect(mockIssueService.listComments).not.toHaveBeenCalled();
    expect(readBuzzThreads).not.toHaveBeenCalled();
  });

  it("returns 404 for missing or cross-company issues without existence leak", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ companyId: "company-other" }));
    const readBuzzThreads = vi.fn();
    const { app } = await createApp(
      { type: "board", userId: "u1", source: "session", companyIds: ["company-1"] },
      readBuzzThreads,
    );
    const res = await request(app).get(`/api/issues/${ISSUE_ID}/buzz-thread`);
    expect(res.status).toBe(404);
    expect(readBuzzThreads).not.toHaveBeenCalled();
  });

  it("returns 403 for scoped board API keys lacking unrestricted company scope", async () => {
    const readBuzzThreads = vi.fn();
    const { app } = await createApp(
      {
        type: "board",
        userId: "u1",
        source: "board_key",
        keyCompanyId: "company-1",
        keyScopes: { actions: ["issues:read"] },
        companyIds: ["company-1"],
      },
      readBuzzThreads,
    );
    const res = await request(app).get(`/api/issues/${ISSUE_ID}/buzz-thread`);
    expect(res.status).toBe(403);
    expect(readBuzzThreads).not.toHaveBeenCalled();
  });

  it("returns 404 when private issue ACL denies issue:read", async () => {
    mockAccessDecide.mockResolvedValue({
      allowed: false,
      action: "issue:read",
      reason: "deny_issue_private",
      explanation: "Private issue.",
    });
    const readBuzzThreads = vi.fn();
    const { app } = await createApp(
      { type: "board", userId: "u2", source: "session", companyIds: ["company-1"] },
      readBuzzThreads,
    );
    const res = await request(app).get(`/api/issues/${ISSUE_ID}/buzz-thread`);
    expect(res.status).toBe(404);
    expect(readBuzzThreads).not.toHaveBeenCalled();
  });

  it("returns live read-only Buzz thread with private no-store cache headers and zero DB writes", async () => {
    const uri = `buzz://message?channel=${CHANNEL_ID}&id=${ROOT_ID}&thread=${ROOT_ID}`;
    mockIssueService.getByIdentifier.mockResolvedValue(makeIssue());
    mockIssueService.listComments.mockResolvedValue([
      { id: "comment-1", body: `Discuss in ${uri}` },
    ]);
    const livePayload: BuzzThreadsReadResult = {
      configured: true,
      status: "ok",
      readOnly: true,
      links: [{ link: uri, channel: CHANNEL_ID, threadRoot: ROOT_ID, linkedMessageId: ROOT_ID }],
      threads: [{
        link: uri,
        channel: CHANNEL_ID,
        threadRoot: ROOT_ID,
        linkedMessageId: ROOT_ID,
        status: "ok",
        messages: [{
          id: ROOT_ID,
          pubkey: "1".repeat(64),
          shortPubkey: "11111111",
          authorName: "Carbon",
          isRoot: true,
          replyToId: null,
          createdAt: "2026-12-13T20:00:00.000Z",
          createdAtUnix: 1797192000,
          text: "Live message",
        }],
      }],
      message: null,
      fetchedAt: "2026-12-13T20:05:00.000Z",
    };
    const readBuzzThreads = vi.fn(async () => livePayload);
    const { app } = await createApp(
      { type: "board", userId: "board-user-1", source: "local_implicit", companyIds: ["company-1"] },
      readBuzzThreads,
    );

    const res = await request(app).get("/api/issues/STA-101/buzz-thread");
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("private, no-store");
    expect(res.headers.etag).toBeUndefined();
    expect(res.body).toEqual({ issueId: ISSUE_ID, ...livePayload });
    expect(mockIssueService.listComments).toHaveBeenCalledWith(ISSUE_ID, {
      companyId: "company-1",
      order: "asc",
    });
    expect(readBuzzThreads).toHaveBeenCalledTimes(1);
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
    expect(mockIssueService.create).not.toHaveBeenCalled();
  });
});
