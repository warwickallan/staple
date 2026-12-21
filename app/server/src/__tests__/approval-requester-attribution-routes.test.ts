import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { hoistModuleGraph } from "./helpers/hoist-module-graph.js";

const CALLER_AGENT_ID = "00000000-0000-0000-0000-000000000001";
const OTHER_AGENT_ID = "00000000-0000-0000-0000-000000000002";
const ISSUE_ID = "00000000-0000-0000-0000-000000000010";

const storedApprovals = vi.hoisted(() => new Map<string, Record<string, any>>());

const mockApprovalService = vi.hoisted(() => ({
  list: vi.fn(),
  getById: vi.fn(),
  create: vi.fn(),
  approve: vi.fn(),
  reject: vi.fn(),
  requestRevision: vi.fn(),
  resubmit: vi.fn(),
  listComments: vi.fn(),
  addComment: vi.fn(),
}));

const mockHeartbeatService = vi.hoisted(() => ({
  wakeup: vi.fn(),
}));

const mockIssueApprovalService = vi.hoisted(() => ({
  listIssuesForApproval: vi.fn(),
  linkManyForApproval: vi.fn(),
}));

const mockSecretService = vi.hoisted(() => ({
  normalizeHireApprovalPayloadForPersistence: vi.fn(),
}));

const mockLogActivity = vi.hoisted(() => vi.fn());
const mockAccessService = vi.hoisted(() => ({
  decide: vi.fn(),
}));

function registerModuleMocks() {
  vi.doMock("../services/authorization.js", async (importActual) => ({
    ...await importActual<typeof import("../services/authorization.js")>(),
    canActorReadApproval: async () => true,
  }));
  vi.doMock("../services/attention-receipts.js", async (importActual) => ({
    ...await importActual<typeof import("../services/attention-receipts.js")>(),
    attentionHandledFor: async () => null,
  }));
  vi.doMock("../services/issues.js", () => ({
    issueService: () => ({
      listReviewAttention: async () => new Map(),
    }),
  }));
  vi.doMock("../services/index.js", () => ({
    accessService: () => mockAccessService,
    approvalService: () => mockApprovalService,
    heartbeatService: () => mockHeartbeatService,
    issueApprovalService: () => mockIssueApprovalService,
    logActivity: mockLogActivity,
    secretService: () => mockSecretService,
  }));
}

const routeModules = hoistModuleGraph(registerModuleMocks, async () => {
  const { errorHandler } = await import("../middleware/index.js");
  const { approvalRoutes } = await import("../routes/approvals.js");
  return { errorHandler, approvalRoutes };
});

function createRouteDb(agentId = CALLER_AGENT_ID, runId = "run-1") {
  const runRows = [{
    id: runId,
    companyId: "company-1",
    agentId,
    contextSnapshot: {},
  }];
  return {
    select: vi.fn((selection: Record<string, unknown> = {}) => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          then: async (resolve: (rows: unknown[]) => unknown) => resolve(
            Object.keys(selection).includes("contextSnapshot") ? runRows : [],
          ),
        })),
      })),
    })),
  } as any;
}

function createAgentApp(agentId = CALLER_AGENT_ID) {
  const { errorHandler, approvalRoutes } = routeModules.value;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = {
      type: "agent",
      agentId,
      companyId: "company-1",
      runId: "run-1",
      source: "agent_key",
      isInstanceAdmin: false,
    };
    next();
  });
  app.use("/api", approvalRoutes(createRouteDb(agentId)));
  app.use(errorHandler);
  return app;
}

function createBoardApp(userId = "board-user-1") {
  const { errorHandler, approvalRoutes } = routeModules.value;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = {
      type: "board",
      userId,
      companyIds: ["company-1"],
      source: "session",
      isInstanceAdmin: false,
    };
    next();
  });
  app.use("/api", approvalRoutes(createRouteDb()));
  app.use(errorHandler);
  return app;
}

describe("GH-324 approval sender attribution", () => {
  let seq = 0;

  beforeEach(() => {
    vi.clearAllMocks();
    storedApprovals.clear();
    seq = 0;

    mockAccessService.decide.mockResolvedValue({
      allowed: true,
      action: "company_scope:read",
      reason: "allow_test",
      explanation: "Allowed by test mock.",
    });
    mockHeartbeatService.wakeup.mockResolvedValue({ id: "wake-1" });
    mockIssueApprovalService.listIssuesForApproval.mockResolvedValue([{ id: ISSUE_ID }]);
    mockIssueApprovalService.linkManyForApproval.mockResolvedValue(undefined);
    mockSecretService.normalizeHireApprovalPayloadForPersistence.mockImplementation(
      async (_companyId: string, payload: Record<string, unknown>) => payload,
    );
    mockLogActivity.mockResolvedValue(undefined);

    mockApprovalService.create.mockImplementation(
      async (companyId: string, data: Record<string, unknown>) => {
        const id = `approval-${++seq}`;
        const row = {
          id,
          companyId,
          createdAt: new Date("2026-12-21T00:00:00.000Z"),
          ...data,
        };
        storedApprovals.set(id, row);
        return row;
      },
    );
    mockApprovalService.getById.mockImplementation(
      async (id: string) => storedApprovals.get(id) ?? null,
    );
    mockApprovalService.approve.mockImplementation(
      async (id: string, decidedByUserId: string, decisionNote?: string | null) => {
        const existing = storedApprovals.get(id);
        if (!existing) throw new Error(`Approval ${id} not found`);
        const updated = {
          ...existing,
          status: "approved",
          decidedByUserId,
          decisionNote: decisionNote ?? null,
          decidedAt: new Date("2026-12-21T00:01:00.000Z"),
        };
        storedApprovals.set(id, updated);
        return { approval: updated, applied: true };
      },
    );
  });

  it("records an agent-created approval under the calling agent even when requestedByAgentId names another agent, and wakes the calling agent on approve", async () => {
    const createRes = await request(createAgentApp(CALLER_AGENT_ID))
      .post("/api/companies/company-1/approvals")
      .send({
        type: "request_board_approval",
        requestedByAgentId: OTHER_AGENT_ID,
        issueIds: [ISSUE_ID],
        payload: { title: "Approve release" },
      });

    expect(createRes.status, JSON.stringify(createRes.body)).toBe(201);
    expect(mockApprovalService.create).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        requestedByAgentId: CALLER_AGENT_ID,
        requestedByUserId: null,
      }),
    );
    expect(createRes.body).toMatchObject({
      companyId: "company-1",
      type: "request_board_approval",
      requestedByAgentId: CALLER_AGENT_ID,
      requestedByUserId: null,
      status: "pending",
    });

    const approveRes = await request(createBoardApp("warwick"))
      .post(`/api/approvals/${createRes.body.id}/approve`)
      .send({ decisionNote: "yes" });

    expect(approveRes.status, JSON.stringify(approveRes.body)).toBe(200);
    expect(mockHeartbeatService.wakeup).toHaveBeenCalledTimes(1);
    expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      CALLER_AGENT_ID,
      expect.objectContaining({
        reason: "approval_approved",
      }),
    );
  });

  it("records an agent-created approval under the calling agent when requestedByAgentId is null or omitted", async () => {
    const agentApp = createAgentApp(CALLER_AGENT_ID);

    const nullRes = await request(agentApp)
      .post("/api/companies/company-1/approvals")
      .send({
        type: "request_board_approval",
        requestedByAgentId: null,
        payload: { title: "Null sender field" },
      });

    expect(nullRes.status, JSON.stringify(nullRes.body)).toBe(201);
    expect(nullRes.body.requestedByAgentId).toBe(CALLER_AGENT_ID);
    expect(nullRes.body.requestedByUserId).toBeNull();

    const omittedRes = await request(agentApp)
      .post("/api/companies/company-1/approvals")
      .send({
        type: "request_board_approval",
        payload: { title: "Omitted sender field" },
      });

    expect(omittedRes.status, JSON.stringify(omittedRes.body)).toBe(201);
    expect(omittedRes.body.requestedByAgentId).toBe(CALLER_AGENT_ID);
    expect(omittedRes.body.requestedByUserId).toBeNull();
  });

  it("lets a board user raise an approval on an agent's behalf, or with no agent when omitted", async () => {
    const boardApp = createBoardApp("board-user-1");

    const onBehalfRes = await request(boardApp)
      .post("/api/companies/company-1/approvals")
      .send({
        type: "request_board_approval",
        requestedByAgentId: OTHER_AGENT_ID,
        issueIds: [ISSUE_ID],
        payload: { title: "Raised by board on agent behalf" },
      });

    expect(onBehalfRes.status, JSON.stringify(onBehalfRes.body)).toBe(201);
    expect(mockApprovalService.create).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        requestedByAgentId: OTHER_AGENT_ID,
        requestedByUserId: "board-user-1",
      }),
    );
    expect(onBehalfRes.body).toMatchObject({
      requestedByAgentId: OTHER_AGENT_ID,
      requestedByUserId: "board-user-1",
    });

    const approveRes = await request(boardApp)
      .post(`/api/approvals/${onBehalfRes.body.id}/approve`)
      .send({});
    expect(approveRes.status, JSON.stringify(approveRes.body)).toBe(200);
    expect(mockHeartbeatService.wakeup).toHaveBeenCalledWith(
      OTHER_AGENT_ID,
      expect.objectContaining({
        reason: "approval_approved",
      }),
    );

    const directBoardRes = await request(boardApp)
      .post("/api/companies/company-1/approvals")
      .send({
        type: "request_board_approval",
        payload: { title: "Raised directly by board" },
      });

    expect(directBoardRes.status, JSON.stringify(directBoardRes.body)).toBe(201);
    expect(directBoardRes.body).toMatchObject({
      requestedByAgentId: null,
      requestedByUserId: "board-user-1",
    });
  });
});
