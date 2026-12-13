import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { accessRoutes } from "../routes/access.js";

const mockAccessService = vi.hoisted(() => ({
  hasPermission: vi.fn(),
  canUser: vi.fn(),
  isInstanceAdmin: vi.fn(),
  getMembership: vi.fn(),
  ensureMembership: vi.fn(),
  listMembers: vi.fn(),
  setMemberPermissions: vi.fn(),
  promoteInstanceAdmin: vi.fn(),
  demoteInstanceAdmin: vi.fn(),
  listUserCompanyAccess: vi.fn(),
  setUserCompanyAccess: vi.fn(),
  setPrincipalGrants: vi.fn(),
}));

const mockAgentService = vi.hoisted(() => ({
  getById: vi.fn(),
  list: vi.fn(),
}));

const mockRequestHire = vi.hoisted(() => vi.fn());

vi.mock("../services/agent-lifecycle.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../services/agent-lifecycle.js")>(),
  createAgentLifecycle: () => ({ requestHire: mockRequestHire }),
}));

const mockBoardAuthService = vi.hoisted(() => ({
  createCliAuthChallenge: vi.fn(),
  describeCliAuthChallenge: vi.fn(),
  approveCliAuthChallenge: vi.fn(),
  cancelCliAuthChallenge: vi.fn(),
  resolveBoardAccess: vi.fn(),
  assertCurrentBoardKey: vi.fn(),
  revokeBoardApiKey: vi.fn(),
}));

const mockLogActivity = vi.hoisted(() => vi.fn());
const mockStorage = vi.hoisted(() => ({
  headObject: vi.fn(),
}));

vi.mock("../services/index.js", () => ({
  accessService: () => mockAccessService,
  agentService: () => mockAgentService,
  boardAuthService: () => mockBoardAuthService,
  deduplicateAgentName: (name: string) => name,
  logActivity: mockLogActivity,
  notifyHireApproved: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../storage/index.js", () => ({
  getStorageService: () => mockStorage,
}));

function createSelectChain(rows: unknown[]) {
  const query = {
    then(resolve: (value: unknown[]) => unknown) {
      return Promise.resolve(rows).then(resolve);
    },
    leftJoin() {
      return query;
    },
    orderBy() {
      return query;
    },
    where() {
      return query;
    },
  };
  return {
    from() {
      return query;
    },
  };
}

function createDbStub(...selectResponses: unknown[][]) {
  const createdInvite = {
    id: "invite-1",
    companyId: "company-1",
    inviteType: "company_join",
    allowedJoinTypes: "agent",
    defaultsPayload: null,
    expiresAt: new Date("2099-03-07T00:10:00.000Z"),
    invitedByUserId: null,
    tokenHash: "hash",
    revokedAt: null,
    acceptedAt: null,
    createdAt: new Date("2099-03-07T00:00:00.000Z"),
    updatedAt: new Date("2099-03-07T00:00:00.000Z"),
  };
  const returning = vi.fn().mockResolvedValue([createdInvite]);
  const values = vi.fn().mockReturnValue({ returning });
  const insert = vi.fn().mockReturnValue({ values });
  let selectCall = 0;
  const select = vi.fn((selection?: unknown) =>
    createSelectChain(
      selection === undefined
        ? [createdInvite]
        : (selectResponses[selectCall++] ?? []),
    ),
  );
  return {
    insert,
    select,
    __insertValues: values,
  };
}

function createApp(actor: Record<string, unknown>, db: Record<string, unknown>) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  app.use(
    "/api",
    accessRoutes(db as any, {
      deploymentMode: "local_trusted",
      deploymentExposure: "private",
      bindHost: "127.0.0.1",
      allowedHostnames: [],
    }),
  );
  app.use(errorHandler);
  return app;
}

describe("POST /companies/:companyId/openclaw/invite-prompt", () => {
  const companyBranding = {
    name: "Acme AI",
    logoAssetId: "logo-1",
  };
  const logoAsset = {
    companyId: "company-1",
    objectKey: "company-1/assets/companies/logo-1",
    contentType: "image/png",
    byteSize: 3,
    originalFilename: "logo.png",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockAccessService.canUser.mockResolvedValue(false);
    mockAccessService.hasPermission.mockResolvedValue(false);
    mockAgentService.getById.mockReset();
    mockLogActivity.mockResolvedValue(undefined);
    mockStorage.headObject.mockResolvedValue({ exists: true, contentLength: 3, contentType: "image/png" });
  });

  it("requires an explicit invite grant for an agent caller", async () => {
    const db = createDbStub();
    mockAgentService.getById.mockResolvedValue({
      id: "agent-1",
      companyId: "company-1",
      role: "ceo",
    });
    const app = createApp(
      {
        type: "agent",
        agentId: "agent-1",
        companyId: "company-1",
        source: "agent_key",
      },
      db,
    );

    const res = await request(app)
      .post("/api/companies/company-1/openclaw/invite-prompt")
      .send({});

    expect(res.status).toBe(403);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it("rejects CEO agent callers outside the target company scope", async () => {
    const db = createDbStub();
    const app = createApp(
      {
        type: "agent",
        agentId: "agent-1",
        companyId: "company-2",
        source: "agent_key",
      },
      db,
    );

    const res = await request(app)
      .post("/api/companies/company-1/openclaw/invite-prompt")
      .send({});

    expect(res.status).toBe(403);
    expect(res.body.error).toContain("another company");
    expect(mockAgentService.getById).not.toHaveBeenCalled();
    expect((db as any).__insertValues).not.toHaveBeenCalled();
  });

  it.each(["agents:invite", "users:invite"])("allows an explicit %s grant and creates an agent-only invite", async (grant) => {
    const db = createDbStub([companyBranding], [logoAsset]);
    mockAgentService.getById.mockResolvedValue({
      id: "agent-1",
      companyId: "company-1",
      role: "engineer",
    });
    mockAccessService.hasPermission.mockImplementation(
      async (companyId, principalType, principalId, permissionKey) =>
        companyId === "company-1" && principalType === "agent" && principalId === "agent-1" && permissionKey === grant,
    );
    const app = createApp(
      {
        type: "agent",
        agentId: "agent-1",
        companyId: "company-1",
        source: "agent_key",
      },
      db,
    );

    const res = await request(app)
      .post("/api/companies/company-1/openclaw/invite-prompt")
      .send({ agentMessage: "Join and configure OpenClaw gateway." });

    expect([200, 201]).toContain(res.status);
    expect(res.body.companyName).toBe("Acme AI");
    expect(res.body.onboardingTextPath).toContain("/api/invites/");
    expect((db as any).__insertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId: "company-1",
        inviteType: "company_join",
        allowedJoinTypes: "agent",
      }),
    );
  });

  it("includes companyName in invite summary responses", async () => {
    const db = createDbStub([companyBranding], [logoAsset]);
    const app = createApp(
      {
        type: "board",
        userId: "user-1",
        companyIds: ["company-1"],
        source: "session",
        isInstanceAdmin: false,
      },
      db,
    );

    const res = await request(app).get("/api/invites/pcp_invite_test");

    expect(res.status).toBe(200);
    expect(res.body.companyName).toBe("Acme AI");
    expect(res.body).not.toHaveProperty("companyBrandColor");
    expect(res.body.companyLogoUrl).toBe("/api/invites/pcp_invite_test/logo");
    expect(res.body.inviteType).toBe("company_join");
    expect(res.body.allowedJoinTypes).toBe("agent");
  });

  it("allows board callers with invite permission", async () => {
    const db = createDbStub([companyBranding], [logoAsset]);
    mockAccessService.canUser.mockResolvedValue(true);
    const app = createApp(
      {
        type: "board",
        userId: "user-1",
        companyIds: ["company-1"],
        source: "session",
        isInstanceAdmin: false,
      },
      db,
    );

    const res = await request(app)
      .post("/api/companies/company-1/openclaw/invite-prompt")
      .send({});

    expect([200, 201]).toContain(res.status);
    expect(res.body.companyName).toBe("Acme AI");
    expect(res.body.inviteUrl).toContain("/invite/");
    expect(res.body.onboardingTextPath).toContain("/api/invites/");
  }, 15_000);

  it("rejects board callers without invite permission", async () => {
    const db = createDbStub();
    mockAccessService.canUser.mockResolvedValue(false);
    const app = createApp(
      {
        type: "board",
        userId: "user-1",
        companyIds: ["company-1"],
        source: "session",
        isInstanceAdmin: false,
      },
      db,
    );

    const res = await request(app)
      .post("/api/companies/company-1/openclaw/invite-prompt")
      .send({});

    expect(res.status).toBe(403);
    expect(res.body.error).toBe("Permission denied");
  });
});

describe("POST /companies/:companyId/join-requests/:requestId/approve", () => {
  const board = {
    type: "board",
    userId: "user-1",
    companyIds: ["company-1"],
    source: "session",
    isInstanceAdmin: false,
  };
  const joinRequest = {
    id: "join-1",
    companyId: "company-1",
    inviteId: "invite-1",
    requestType: "agent",
    status: "pending_approval",
    agentName: "New Agent",
    adapterType: "process",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockAccessService.canUser.mockImplementation(
      async (_companyId, _userId, permissionKey) => permissionKey === "joins:approve",
    );
    mockAccessService.hasPermission.mockResolvedValue(false);
    mockRequestHire.mockResolvedValue({ id: "new-agent" });
  });

  it.each([
    { label: "with no eligible manager", managerId: null, candidates: [] },
    { label: "with a granted manager", managerId: "manager-1", candidates: [{ id: "manager-1", status: "idle", reportsTo: null }] },
  ])("approves an agent join $label", async ({ candidates, managerId }) => {
    mockAgentService.list.mockResolvedValue(candidates);
    mockAccessService.hasPermission.mockImplementation(
      async (companyId, principalType, principalId, key) =>
        companyId === "company-1" && principalType === "agent" && principalId === managerId && key === "agents:invite",
    );
    const approved = { ...joinRequest, status: "approved", createdAgentId: "new-agent" };
    const db = {
      select: vi.fn()
        .mockReturnValueOnce(createSelectChain([joinRequest]))
        .mockReturnValueOnce(createSelectChain([{ id: "invite-1", defaultsPayload: null }])),
      transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback({
        execute: vi.fn().mockResolvedValue(undefined),
        update: () => ({
          set: () => ({
            where: () => ({ returning: async () => [approved] }),
          }),
        }),
      }),
    };

    const res = await request(createApp(board, db))
      .post("/api/companies/company-1/join-requests/join-1/approve");

    expect(res.status).toBe(200);
    expect(mockRequestHire).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({ reportsTo: managerId }),
    );
    expect(res.body).toMatchObject(approved);
  });
});
