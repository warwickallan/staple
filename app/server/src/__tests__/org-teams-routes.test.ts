import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { HttpError } from "../errors.js";
import type { OrgTeamRepository } from "../services/org-teams.js";

type RouteHandler = (req: FakeReq, res: FakeRes, next: (err?: unknown) => void) => unknown;

type RegisteredRoute = {
  method: string;
  pattern: string;
  handlers: RouteHandler[];
};

type FakeActor =
  | { type: "none" }
  | { type: "board"; userId?: string; source?: string; isInstanceAdmin?: boolean; companyIds?: string[]; authorizingUserId?: string }
  | {
      type: "agent";
      agentId?: string;
      companyId: string;
      source?: string;
      onBehalfOfUserId?: string;
      onBehalfOfMemberships?: Array<{ companyId: string; membershipRole?: string | null; status?: string }>;
      authorizingUserId?: string;
      runDirected?: boolean;
      companyScopeDenied?: boolean;
    };

type FakeReq = {
  method: string;
  originalUrl: string;
  params: Record<string, string>;
  body: Record<string, unknown>;
  actor: FakeActor;
};

type FakeRes = {
  statusCode: number;
  body: unknown;
  status(code: number): FakeRes;
  json(payload: unknown): FakeRes;
};

type FakeRouter = {
  routes: RegisteredRoute[];
  get(pattern: string, ...handlers: RouteHandler[]): FakeRouter;
  post(pattern: string, ...handlers: RouteHandler[]): FakeRouter;
  patch(pattern: string, ...handlers: RouteHandler[]): FakeRouter;
  delete(pattern: string, ...handlers: RouteHandler[]): FakeRouter;
};

const {
  mockLogActivity,
  mockExperimental,
  lowTrustAgentIds,
  createFakeRouter,
  repoHolder,
} = vi.hoisted(() => {
  const mockLogActivity = vi.fn().mockResolvedValue(undefined);
  const mockExperimental = { enableResponsibilities: true };
  const lowTrustAgentIds = new Set<string>();
  const repoHolder: { current: OrgTeamRepository | null } = { current: null };

  function createFakeRouter(): FakeRouter {
    const routes: RegisteredRoute[] = [];
    const register = (method: string) => (pattern: string, ...handlers: RouteHandler[]) => {
      routes.push({ method, pattern, handlers });
      return router;
    };
    const router: FakeRouter = {
      routes,
      get: register("GET"),
      post: register("POST"),
      patch: register("PATCH"),
      delete: register("DELETE"),
    };
    return router;
  }

  return { mockLogActivity, mockExperimental, lowTrustAgentIds, createFakeRouter, repoHolder };
});

vi.mock("express", () => ({ Router: createFakeRouter }));
vi.mock("drizzle-orm", () => ({
  and: vi.fn(),
  asc: vi.fn(),
  eq: vi.fn(),
  inArray: vi.fn(),
  isNotNull: vi.fn(),
  notInArray: vi.fn(),
}));
vi.mock("@paperclipai/db", () => ({
  agents: {},
  channels: {},
  goals: {},
  issues: {},
  orgTeamMembers: {},
  orgTeamObjectives: {},
  orgTeamProjects: {},
  orgTeamResponsibilities: {},
  orgTeams: {},
  projects: {},
  responsibilities: {},
  responsibilityLinks: {},
}));
vi.mock("@paperclipai/shared", () => ({
  LOW_TRUST_REVIEW_PRESET: "low_trust_review",
  isUuidLike: (value: string | null | undefined) =>
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.trim()),
  addOrgTeamMemberSchema: {},
  addOrgTeamObjectiveSchema: {},
  createOrgTeamSchema: {},
  linkOrgTeamProjectSchema: {},
  linkOrgTeamResponsibilitySchema: {},
  setOrgTeamChannelSchema: {},
}));
vi.mock("../middleware/validate.js", () => ({
  validate: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../middleware/logger.js", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}));
vi.mock("../services/authorization.js", () => ({
  responsibleUserAuthzShadowMode: () => false,
  authorizationDeniedDetails: (decision: { code?: string; reason?: string }) => ({
    ...(decision.code ? { code: decision.code } : {}),
    reason: decision.reason ?? "deny_low_trust_boundary",
  }),
  // No extra filter in this mocked-router suite; org-teams-acceptance.test.ts proves the real read condition on Postgres.
  issueReadSqlCondition: async () => undefined,
}));
vi.mock("../services/instance-settings.js", () => ({
  instanceSettingsService: () => ({
    getExperimental: async () => ({ ...mockExperimental }),
  }),
}));
vi.mock("../services/access.js", () => ({
  accessService: () => ({
    decide: async (input: { actor: FakeActor; action: string }) => {
      if (input.actor.type === "agent") {
        const denied = input.actor.companyScopeDenied || (input.actor.agentId ? lowTrustAgentIds.has(input.actor.agentId) : false);
        if (denied) {
          return {
            allowed: false,
            action: input.action,
            reason: "deny_low_trust_boundary",
            explanation: "low_trust_review agents cannot use company-wide APIs.",
          };
        }
      }
      return {
        allowed: true,
        action: input.action,
        reason: "allow_company_agent",
        explanation: "Allowed",
      };
    },
  }),
}));
vi.mock("../routes/agent-person-authz.js", () => ({
  AGENT_PERSON_RULE: "An agent acts for a person only in that person's own chat or task, or when their message woke the run",
  agentPersonInCompany: async (_db: unknown, req: FakeReq, companyId: string) => {
    if (req.actor.type !== "agent" || !req.actor.runDirected || !req.actor.onBehalfOfUserId || req.actor.companyId !== companyId) {
      return null;
    }
    const membership = req.actor.onBehalfOfMemberships?.find(
      (item) => item.companyId === companyId && item.status === "active",
    );
    if (!membership) return null;
    return { userId: req.actor.onBehalfOfUserId, role: membership.membershipRole ?? null };
  },
  agentActsForResponsibilityOwner: async (_db: unknown, req: FakeReq, companyId: string, ownerUserId: string) => {
    if (req.actor.type !== "agent" || !req.actor.runDirected || !req.actor.onBehalfOfUserId || req.actor.companyId !== companyId) {
      return null;
    }
    const membership = req.actor.onBehalfOfMemberships?.find(
      (item) => item.companyId === companyId && item.status === "active",
    );
    if (!membership) return null;
    if (req.actor.onBehalfOfUserId !== ownerUserId) return null;
    if (req.actor.authorizingUserId && req.actor.authorizingUserId !== ownerUserId) return null;
    return ownerUserId;
  },
}));
vi.mock("../services/responsibility-privacy.js", () => ({
  dashboardConversationReadable: () => true,
}));
vi.mock("../services/settings-visibility.js", () => ({
  getHiddenSettings: () => new Set<string>(),
}));
vi.mock("../services/activity-log.js", () => ({
  logActivity: mockLogActivity,
}));
vi.mock("../services/org-teams.js", async () => {
  const actual = await vi.importActual<typeof import("../services/org-teams.js")>("../services/org-teams.js");
  return {
    ...actual,
    orgTeamDbRepository: () => {
      if (!repoHolder.current) throw new Error("Test repository not initialized");
      return repoHolder.current;
    },
  };
});

import { orgTeamRoutes } from "../routes/org-teams.js";
import { createMemoryOrgTeamRepository } from "../services/org-teams.js";

const COMPANY_A = "11111111-1111-4111-8111-111111111111";
const COMPANY_B = "22222222-2222-4222-8222-222222222222";
const LEAD_A = "aaaa1111-1111-4111-8111-111111111111";
const LEAD_B = "bbbb2222-2222-4222-8222-222222222222";
const SPECIALIST = "cccc3333-3333-4333-8333-333333333333";
const GUIDE = "ffff6666-6666-4666-8666-666666666666";
const LOW_TRUST_MEMBER = "77777777-7777-4777-8777-777777777777";
const OUTSIDER = "dddd4444-4444-4444-8444-444444444444";
const OTHER_AGENT = "eeee5555-5555-4555-8555-555555555555";
const GOAL_A = "10000000-0000-4000-8000-000000000001";
const GOAL_B = "10000000-0000-4000-8000-000000000002";
const GOAL_OTHER = "10000000-0000-4000-8000-000000000099";
const PROJECT_A = "20000000-0000-4000-8000-000000000001";
const PROJECT_B = "20000000-0000-4000-8000-000000000002";
const PROJECT_OTHER = "20000000-0000-4000-8000-000000000099";
const CHANNEL_A = "30000000-0000-4000-8000-000000000001";
const CHANNEL_OTHER = "30000000-0000-4000-8000-000000000099";
const RESP_A = "40000000-0000-4000-8000-000000000001";
const RESP_B = "40000000-0000-4000-8000-000000000002";
const RESP_OTHER = "40000000-0000-4000-8000-000000000099";
const ROUTINE_A_1 = "50000000-0000-4000-8000-000000000001";
const ROUTINE_A_2 = "50000000-0000-4000-8000-000000000002";
const ROUTINE_B_1 = "50000000-0000-4000-8000-000000000003";

function boardActor(companyIds: string[] = [COMPANY_A], userId = "warwick"): FakeActor {
  return { type: "board", userId, source: "session", companyIds };
}

function agentActor(
  agentId: string,
  companyId = COMPANY_A,
  extras: { onBehalfOfUserId?: string; authorizingUserId?: string; runDirected?: boolean; companyScopeDenied?: boolean } = {},
): FakeActor {
  return { type: "agent", agentId, companyId, source: "agent_key", ...extras };
}

function actingAgentActor(agentId: string, ownerUserId: string, companyId = COMPANY_A): FakeActor {
  return {
    type: "agent",
    agentId,
    companyId,
    source: "agent_jwt",
    onBehalfOfUserId: ownerUserId,
    onBehalfOfMemberships: [{ companyId, membershipRole: "owner", status: "active" }],
    runDirected: true,
  };
}

function matchPattern(pattern: string, path: string): Record<string, string> | null {
  const patternParts = pattern.split("/").filter(Boolean);
  const pathParts = path.split("/").filter(Boolean);
  if (patternParts.length !== pathParts.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < patternParts.length; i += 1) {
    const expected = patternParts[i]!;
    const actual = pathParts[i]!;
    if (expected.startsWith(":")) {
      params[expected.slice(1)] = actual;
    } else if (expected !== actual) {
      return null;
    }
  }
  return params;
}

async function dispatch(
  router: FakeRouter,
  method: string,
  path: string,
  options: { actor: FakeActor; body?: Record<string, unknown> },
): Promise<{ status: number; body: unknown }> {
  const upper = method.toUpperCase();
  for (const route of router.routes) {
    if (route.method !== upper) continue;
    const params = matchPattern(route.pattern, path);
    if (!params) continue;

    const req: FakeReq = {
      method: upper,
      originalUrl: `/api${path}`,
      params,
      body: options.body ?? {},
      actor: options.actor,
    };
    const res: FakeRes = {
      statusCode: 200,
      body: undefined,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(payload: unknown) {
        this.body = payload;
        return this;
      },
    };

    try {
      for (const handler of route.handlers) {
        let nextCalled = false;
        let nextErr: unknown;
        await handler(req, res, (err?: unknown) => {
          nextCalled = true;
          nextErr = err;
        });
        if (nextErr) throw nextErr;
        if (!nextCalled) break;
      }
      return { status: res.statusCode, body: res.body };
    } catch (err) {
      if (err instanceof HttpError) {
        return { status: err.status, body: { error: err.message, details: err.details } };
      }
      throw err;
    }
  }
  throw new Error(`No matching route for ${upper} ${path}`);
}

function buildRouter(seedOverrides?: {
  responsibilities?: {
    id: string;
    companyId: string;
    ownerUserId?: string;
    title: string;
    status: string;
    metricKind?: string | null;
    metricName?: string | null;
    metricUnit?: string | null;
    metricDirection?: string | null;
    metricTarget?: number | null;
    metricLow?: number | null;
    metricHigh?: number | null;
    metricCurrent?: number | null;
    healthOverride?: string | null;
  }[];
}): FakeRouter {
  const agentsSeed = [
    { companyId: COMPANY_A, id: LEAD_A },
    { companyId: COMPANY_A, id: LEAD_B },
    { companyId: COMPANY_A, id: SPECIALIST },
    { companyId: COMPANY_A, id: GUIDE },
    { companyId: COMPANY_A, id: LOW_TRUST_MEMBER, permissions: { trustPreset: "low_trust_review" } },
    { companyId: COMPANY_A, id: OUTSIDER },
    { companyId: COMPANY_B, id: OTHER_AGENT },
  ];
  lowTrustAgentIds.clear();
  lowTrustAgentIds.add(LOW_TRUST_MEMBER);

  repoHolder.current = createMemoryOrgTeamRepository({
    agents: agentsSeed,
    goals: [
      { companyId: COMPANY_A, id: GOAL_A },
      { companyId: COMPANY_A, id: GOAL_B },
      { companyId: COMPANY_B, id: GOAL_OTHER },
    ],
    projects: [
      { companyId: COMPANY_A, id: PROJECT_A },
      { companyId: COMPANY_A, id: PROJECT_B },
      { companyId: COMPANY_B, id: PROJECT_OTHER },
    ],
    channels: [
      { companyId: COMPANY_A, id: CHANNEL_A },
      { companyId: COMPANY_B, id: CHANNEL_OTHER },
    ],
    responsibilities: seedOverrides?.responsibilities ?? [
      {
        id: RESP_A,
        companyId: COMPANY_A,
        ownerUserId: "warwick",
        title: "Platform uptime",
        status: "active",
        metricKind: "percentage",
        metricName: "API uptime",
        metricUnit: "%",
        metricDirection: "at_least",
        metricTarget: 99,
        metricCurrent: 99.5,
      },
      {
        id: RESP_B,
        companyId: COMPANY_A,
        ownerUserId: "alex",
        title: "Release cadence",
        status: "active",
        metricKind: "volume",
        metricName: "Shipped releases",
        metricUnit: "releases",
        metricDirection: "at_least",
        metricTarget: 4,
        metricCurrent: 3,
      },
      {
        id: RESP_OTHER,
        companyId: COMPANY_B,
        ownerUserId: "other-owner",
        title: "Other company responsibility",
        status: "active",
      },
    ],
    responsibilityLinks: [
      { companyId: COMPANY_A, responsibilityId: RESP_A, routineId: ROUTINE_A_1 },
      { companyId: COMPANY_A, responsibilityId: RESP_A, routineId: ROUTINE_A_2 },
      { companyId: COMPANY_A, responsibilityId: RESP_A, projectId: PROJECT_A },
      { companyId: COMPANY_A, responsibilityId: RESP_B, routineId: ROUTINE_B_1 },
    ],
    issues: [
      {
        id: "issue-a",
        companyId: COMPANY_A,
        projectId: PROJECT_A,
        assigneeAgentId: SPECIALIST,
        title: "Platform review",
        status: "todo",
        createdAt: "2026-12-13T09:00:00.000Z",
      },
      {
        id: "issue-a-done",
        companyId: COMPANY_A,
        projectId: PROJECT_A,
        assigneeAgentId: LEAD_A,
        title: "Finished",
        status: "done",
        createdAt: "2026-12-13T08:00:00.000Z",
      },
      {
        id: "issue-b",
        companyId: COMPANY_A,
        projectId: PROJECT_B,
        assigneeAgentId: SPECIALIST,
        title: "Product copy",
        status: "in_progress",
        createdAt: "2026-12-13T10:00:00.000Z",
      },
    ],
  });

  return orgTeamRoutes({} as Db) as unknown as FakeRouter;
}

describe("org-teams routes", () => {
  beforeEach(() => {
    mockLogActivity.mockClear();
    mockExperimental.enableResponsibilities = true;
  });

  it("enforces board-only team creation, shared specialist across two teams, and scoped listing/workload", async () => {
    const router = buildRouter();

    const deniedAgentCreate = await dispatch(router, "POST", `/companies/${COMPANY_A}/org-teams`, {
      actor: agentActor(LEAD_A),
      body: { name: "Shadow", leadAgentId: LEAD_A },
    });
    expect(deniedAgentCreate.status).toBe(403);

    const createPlatform = await dispatch(router, "POST", `/companies/${COMPANY_A}/org-teams`, {
      actor: boardActor(),
      body: { name: "Platform", leadAgentId: LEAD_A },
    });
    expect(createPlatform.status).toBe(201);
    const platform = createPlatform.body as { id: string; channelId: string | null };
    expect(platform.channelId).toBeNull();

    const createProduct = await dispatch(router, "POST", `/companies/${COMPANY_A}/org-teams`, {
      actor: boardActor(),
      body: { name: "Product", leadAgentId: LEAD_B },
    });
    expect(createProduct.status).toBe(201);
    const product = createProduct.body as { id: string };

    expect((await dispatch(router, "PATCH", `/org-teams/${platform.id}`, {
      actor: agentActor(LEAD_A),
      body: { channelId: CHANNEL_A },
    })).status).toBe(200);

    expect((await dispatch(router, "POST", `/org-teams/${platform.id}/objectives`, {
      actor: agentActor(LEAD_A),
      body: { goalId: GOAL_A },
    })).status).toBe(201);
    expect((await dispatch(router, "POST", `/org-teams/${product.id}/objectives`, {
      actor: boardActor(),
      body: { goalId: GOAL_B },
    })).status).toBe(201);

    expect((await dispatch(router, "POST", `/org-teams/${platform.id}/projects`, {
      actor: agentActor(LEAD_A),
      body: { projectId: PROJECT_A },
    })).status).toBe(201);
    expect((await dispatch(router, "POST", `/org-teams/${product.id}/projects`, {
      actor: agentActor(LEAD_B),
      body: { projectId: PROJECT_B },
    })).status).toBe(201);

    expect((await dispatch(router, "POST", `/org-teams/${platform.id}/members`, {
      actor: agentActor(LEAD_A),
      body: { agentId: SPECIALIST },
    })).status).toBe(201);
    expect((await dispatch(router, "POST", `/org-teams/${product.id}/members`, {
      actor: agentActor(LEAD_B),
      body: { agentId: SPECIALIST },
    })).status).toBe(201);

    const boardList = await dispatch(router, "GET", `/companies/${COMPANY_A}/org-teams`, {
      actor: boardActor(),
    });
    expect(boardList.status).toBe(200);
    expect((boardList.body as { id: string }[]).map((t) => t.id)).toEqual([platform.id, product.id]);

    const specialistList = await dispatch(router, "GET", `/companies/${COMPANY_A}/org-teams`, {
      actor: agentActor(SPECIALIST),
    });
    expect(specialistList.status).toBe(200);
    expect((specialistList.body as { id: string }[]).map((t) => t.id)).toEqual([platform.id, product.id]);

    const outsiderList = await dispatch(router, "GET", `/companies/${COMPANY_A}/org-teams`, {
      actor: agentActor(OUTSIDER),
    });
    expect(outsiderList.status).toBe(200);
    expect(outsiderList.body).toEqual([]);

    const platformWork = await dispatch(router, "GET", `/org-teams/${platform.id}/workload`, {
      actor: agentActor(SPECIALIST),
    });
    expect(platformWork.status).toBe(200);
    expect(platformWork.body).toMatchObject({
      id: platform.id,
      channelId: CHANNEL_A,
      memberAgentIds: [LEAD_A, SPECIALIST].sort(),
      objectives: [{ goalId: GOAL_A }],
      items: [{ id: "issue-a" }],
    });

    const productWork = await dispatch(router, "GET", `/org-teams/${product.id}/workload`, {
      actor: agentActor(SPECIALIST),
    });
    expect(productWork.status).toBe(200);
    expect(productWork.body).toMatchObject({
      id: product.id,
      channelId: null,
      memberAgentIds: [LEAD_B, SPECIALIST].sort(),
      objectives: [{ goalId: GOAL_B }],
      items: [{ id: "issue-b" }],
    });

    expect(mockLogActivity).toHaveBeenCalled();
  });

  it("enforces lead vs member vs outsider permissions and company scope (403/404/409/422)", async () => {
    const router = buildRouter();

    const created = await dispatch(router, "POST", `/companies/${COMPANY_A}/org-teams`, {
      actor: boardActor(),
      body: { name: "Platform", leadAgentId: LEAD_A },
    });
    const teamId = (created.body as { id: string }).id;

    await dispatch(router, "POST", `/org-teams/${teamId}/members`, {
      actor: agentActor(LEAD_A),
      body: { agentId: SPECIALIST },
    });

    // Non-member cannot read workload; member cannot mutate team
    expect((await dispatch(router, "GET", `/org-teams/${teamId}/workload`, {
      actor: agentActor(OUTSIDER),
    })).status).toBe(403);
    expect((await dispatch(router, "POST", `/org-teams/${teamId}/members`, {
      actor: agentActor(SPECIALIST),
      body: { agentId: OUTSIDER },
    })).status).toBe(403);
    expect((await dispatch(router, "PATCH", `/org-teams/${teamId}`, {
      actor: agentActor(SPECIALIST),
      body: { channelId: CHANNEL_A },
    })).status).toBe(403);

    // Cross-company callers get 403 on company route and 404 (no existence oracle) on team routes
    expect((await dispatch(router, "GET", `/companies/${COMPANY_A}/org-teams`, {
      actor: agentActor(OTHER_AGENT, COMPANY_B),
    })).status).toBe(403);
    expect((await dispatch(router, "GET", `/org-teams/${teamId}/workload`, {
      actor: agentActor(OTHER_AGENT, COMPANY_B),
    })).status).toBe(404);
    expect((await dispatch(router, "GET", `/org-teams/${teamId}/workload`, {
      actor: boardActor([COMPANY_B]),
    })).status).toBe(404);
    expect((await dispatch(router, "GET", "/org-teams/00000000-0000-4000-8000-000000000000/workload", {
      actor: boardActor(),
    })).status).toBe(404);

    // 409 conflicts: duplicate member, removing lead
    expect((await dispatch(router, "POST", `/org-teams/${teamId}/members`, {
      actor: agentActor(LEAD_A),
      body: { agentId: SPECIALIST },
    })).status).toBe(409);
    expect((await dispatch(router, "DELETE", `/org-teams/${teamId}/members/${LEAD_A}`, {
      actor: agentActor(LEAD_A),
    })).status).toBe(409);

    // 404 removing non-member; 200 removing member
    expect((await dispatch(router, "DELETE", `/org-teams/${teamId}/members/${OUTSIDER}`, {
      actor: agentActor(LEAD_A),
    })).status).toBe(404);
    expect((await dispatch(router, "DELETE", `/org-teams/${teamId}/members/${SPECIALIST}`, {
      actor: agentActor(LEAD_A),
    })).status).toBe(200);

    // 422 cross-company references
    expect((await dispatch(router, "POST", `/org-teams/${teamId}/members`, {
      actor: boardActor(),
      body: { agentId: OTHER_AGENT },
    })).status).toBe(422);
    expect((await dispatch(router, "POST", `/org-teams/${teamId}/objectives`, {
      actor: boardActor(),
      body: { goalId: GOAL_OTHER },
    })).status).toBe(422);
    expect((await dispatch(router, "POST", `/org-teams/${teamId}/projects`, {
      actor: boardActor(),
      body: { projectId: PROJECT_OTHER },
    })).status).toBe(422);
    expect((await dispatch(router, "PATCH", `/org-teams/${teamId}`, {
      actor: boardActor(),
      body: { channelId: CHANNEL_OTHER },
    })).status).toBe(422);
  });

  async function setupTeamsForResponsibilities(seededResponsibilities?: {
    id: string;
    companyId: string;
    ownerUserId?: string;
    title: string;
    status: string;
    metricKind?: string | null;
    metricName?: string | null;
    metricUnit?: string | null;
    metricDirection?: string | null;
    metricTarget?: number | null;
    metricLow?: number | null;
    metricHigh?: number | null;
    metricCurrent?: number | null;
    healthOverride?: string | null;
  }[]) {
    const router = buildRouter(seededResponsibilities ? { responsibilities: seededResponsibilities } : undefined);
    const platform = (await dispatch(router, "POST", `/companies/${COMPANY_A}/org-teams`, {
      actor: boardActor(),
      body: { name: "Platform", leadAgentId: LEAD_A },
    })).body as { id: string };
    const product = (await dispatch(router, "POST", `/companies/${COMPANY_A}/org-teams`, {
      actor: boardActor(),
      body: { name: "Product", leadAgentId: LEAD_B },
    })).body as { id: string };

    await dispatch(router, "POST", `/org-teams/${platform.id}/projects`, {
      actor: agentActor(LEAD_A),
      body: { projectId: PROJECT_A },
    });
    await dispatch(router, "POST", `/org-teams/${platform.id}/members`, {
      actor: agentActor(LEAD_A),
      body: { agentId: SPECIALIST },
    });
    await dispatch(router, "POST", `/org-teams/${product.id}/members`, {
      actor: agentActor(LEAD_B),
      body: { agentId: SPECIALIST },
    });
    mockLogActivity.mockClear();
    return { router, platform, product };
  }

  it("links responsibilities with owner consent, reads team workload summary, and logs activity", async () => {
    const seededResponsibilities = [
      {
        id: RESP_A,
        companyId: COMPANY_A,
        ownerUserId: "warwick",
        title: "Platform uptime",
        status: "active",
        metricKind: "percentage",
        metricName: "API uptime",
        metricUnit: "%",
        metricDirection: "at_least",
        metricTarget: 99,
        metricCurrent: 99.5,
      },
      {
        id: RESP_B,
        companyId: COMPANY_A,
        ownerUserId: "alex",
        title: "Release cadence",
        status: "active",
        metricKind: "volume",
        metricName: "Shipped releases",
        metricUnit: "releases",
        metricDirection: "at_least",
        metricTarget: 4,
        metricCurrent: 3,
      },
      {
        id: RESP_OTHER,
        companyId: COMPANY_B,
        ownerUserId: "other-owner",
        title: "Other company responsibility",
        status: "active",
      },
    ];
    const { router, platform, product } = await setupTeamsForResponsibilities(seededResponsibilities);

    // Owner board user and directed agent acting for owner can link (201); cross-company -> 422; duplicate -> 409
    const linkA = await dispatch(router, "POST", `/org-teams/${platform.id}/responsibilities`, {
      actor: boardActor([COMPANY_A], "warwick"),
      body: { responsibilityId: RESP_A },
    });
    expect(linkA.status).toBe(201);
    expect(linkA.body).toEqual({ teamId: platform.id, responsibilityId: RESP_A });

    const linkB = await dispatch(router, "POST", `/org-teams/${product.id}/responsibilities`, {
      actor: actingAgentActor(GUIDE, "alex"),
      body: { responsibilityId: RESP_B },
    });
    expect(linkB.status).toBe(201);
    expect(linkB.body).toEqual({ teamId: product.id, responsibilityId: RESP_B });

    expect((await dispatch(router, "POST", `/org-teams/${platform.id}/responsibilities`, {
      actor: boardActor([COMPANY_A], "warwick"),
      body: { responsibilityId: RESP_OTHER },
    })).status).toBe(422);

    expect((await dispatch(router, "POST", `/org-teams/${platform.id}/responsibilities`, {
      actor: actingAgentActor(LEAD_A, "warwick"),
      body: { responsibilityId: RESP_A },
    })).status).toBe(409);

    // Shared specialist reads both teams' responsibilities with metric/health summary + linkedRoutineCount
    const platformWork = await dispatch(router, "GET", `/org-teams/${platform.id}/workload`, {
      actor: agentActor(SPECIALIST),
    });
    expect(platformWork.status).toBe(200);
    expect(platformWork.body).toMatchObject({
      id: platform.id,
      responsibilities: [
        {
          id: RESP_A,
          title: "Platform uptime",
          status: "active",
          health: "on_track",
          metricKind: "percentage",
          metricTarget: 99,
          metricCurrent: 99.5,
          linkedRoutineCount: 2,
        },
      ],
    });

    const productWork = await dispatch(router, "GET", `/org-teams/${product.id}/workload`, {
      actor: agentActor(SPECIALIST),
    });
    expect(productWork.status).toBe(200);
    expect(productWork.body).toMatchObject({
      id: product.id,
      responsibilities: [
        {
          id: RESP_B,
          title: "Release cadence",
          status: "active",
          health: "at_risk",
          metricKind: "volume",
          metricTarget: 4,
          metricCurrent: 3,
          linkedRoutineCount: 1,
        },
      ],
    });

    // Existing responsibility ownerUserId untouched
    expect(seededResponsibilities[0]?.ownerUserId).toBe("warwick");
    expect(seededResponsibilities[1]?.ownerUserId).toBe("alex");

    // Unlink and verify activity logs contain only responsibilityId
    const unlinkA = await dispatch(router, "DELETE", `/org-teams/${platform.id}/responsibilities/${RESP_A}`, {
      actor: agentActor(LEAD_A),
    });
    expect(unlinkA.status).toBe(200);

    const loggedActions = mockLogActivity.mock.calls.map((call) => (call[1] as { action: string; entityId: string; details: unknown }));
    expect(loggedActions).toEqual([
      expect.objectContaining({ action: "org_team.responsibility_linked", entityId: platform.id, details: { responsibilityId: RESP_A } }),
      expect.objectContaining({ action: "org_team.responsibility_linked", entityId: product.id, details: { responsibilityId: RESP_B } }),
      expect.objectContaining({ action: "org_team.responsibility_unlinked", entityId: platform.id, details: { responsibilityId: RESP_A } }),
    ]);
  });

  it("denies a non-owner board user attempting to link someone else's responsibility (403)", async () => {
    const { router, platform } = await setupTeamsForResponsibilities();

    const warwickLinksAlex = await dispatch(router, "POST", `/org-teams/${platform.id}/responsibilities`, {
      actor: boardActor([COMPANY_A], "warwick"),
      body: { responsibilityId: RESP_B },
    });
    expect(warwickLinksAlex.status).toBe(403);

    const alexLinksWarwick = await dispatch(router, "POST", `/org-teams/${platform.id}/responsibilities`, {
      actor: boardActor([COMPANY_A], "alex"),
      body: { responsibilityId: RESP_A },
    });
    expect(alexLinksWarwick.status).toBe(403);

    const work = await dispatch(router, "GET", `/org-teams/${platform.id}/workload`, {
      actor: agentActor(SPECIALIST),
    });
    expect((work.body as { responsibilities: unknown[] }).responsibilities).toEqual([]);
  });

  it("denies a lead agent not acting for the owner and enforces team/company authz boundaries", async () => {
    const { router, platform, product } = await setupTeamsForResponsibilities();

    // Lead agent not acting for any user -> 403 (both on existing and missing/foreign IDs)
    expect((await dispatch(router, "POST", `/org-teams/${platform.id}/responsibilities`, {
      actor: agentActor(LEAD_A),
      body: { responsibilityId: RESP_A },
    })).status).toBe(403);
    expect((await dispatch(router, "POST", `/org-teams/${platform.id}/responsibilities`, {
      actor: agentActor(LEAD_A),
      body: { responsibilityId: RESP_OTHER },
    })).status).toBe(403);

    // Lead agent acting for the wrong person (alex) -> 403 linking warwick's RESP_A
    const wrongOwnerRes = await dispatch(router, "POST", `/org-teams/${platform.id}/responsibilities`, {
      actor: actingAgentActor(LEAD_A, "alex"),
      body: { responsibilityId: RESP_A },
    });
    expect(wrongOwnerRes.status).toBe(403);
    expect(wrongOwnerRes.body).toMatchObject({ error: "Only the person who owns this responsibility can link it to a team" });

    // Member, outsider, and another team's lead (not acting for owner) get 403 on mutations and non-member reads
    expect((await dispatch(router, "POST", `/org-teams/${platform.id}/responsibilities`, {
      actor: agentActor(SPECIALIST),
      body: { responsibilityId: RESP_B },
    })).status).toBe(403);
    expect((await dispatch(router, "DELETE", `/org-teams/${platform.id}/responsibilities/${RESP_A}`, {
      actor: agentActor(SPECIALIST),
    })).status).toBe(403);
    expect((await dispatch(router, "GET", `/org-teams/${product.id}/workload`, {
      actor: agentActor(LEAD_A),
    })).status).toBe(403);
    expect((await dispatch(router, "DELETE", `/org-teams/${product.id}/responsibilities/${RESP_B}`, {
      actor: agentActor(LEAD_A),
    })).status).toBe(403);
    expect((await dispatch(router, "GET", `/org-teams/${platform.id}/workload`, {
      actor: agentActor(OUTSIDER),
    })).status).toBe(403);
    expect((await dispatch(router, "POST", `/org-teams/${platform.id}/responsibilities`, {
      actor: agentActor(OUTSIDER),
      body: { responsibilityId: RESP_B },
    })).status).toBe(403);

    // Cross-company caller still gets anti-oracle 404 on responsibility link routes
    expect((await dispatch(router, "POST", `/org-teams/${platform.id}/responsibilities`, {
      actor: agentActor(OTHER_AGENT, COMPANY_B),
      body: { responsibilityId: RESP_OTHER },
    })).status).toBe(404);
    expect((await dispatch(router, "DELETE", `/org-teams/${platform.id}/responsibilities/${RESP_A}`, {
      actor: agentActor(OTHER_AGENT, COMPANY_B),
    })).status).toBe(404);
  });

  it("allows owner, team lead, or board to unlink and validates DELETE responsibilityId UUID", async () => {
    const { router, platform, product } = await setupTeamsForResponsibilities();

    await dispatch(router, "POST", `/org-teams/${platform.id}/responsibilities`, {
      actor: boardActor([COMPANY_A], "warwick"),
      body: { responsibilityId: RESP_A },
    });
    await dispatch(router, "POST", `/org-teams/${product.id}/responsibilities`, {
      actor: boardActor([COMPANY_A], "alex"),
      body: { responsibilityId: RESP_B },
    });

    // Malformed responsibilityId on DELETE -> 400
    expect((await dispatch(router, "DELETE", `/org-teams/${platform.id}/responsibilities/not-a-uuid`, {
      actor: boardActor([COMPANY_A], "warwick"),
    })).status).toBe(400);

    // Non-lead agent acting for owner can unlink own responsibility, not someone else's
    const wrongUnlinkRes = await dispatch(router, "DELETE", `/org-teams/${platform.id}/responsibilities/${RESP_B}`, {
      actor: actingAgentActor(GUIDE, "warwick"),
    });
    expect(wrongUnlinkRes.status).toBe(403);
    expect(wrongUnlinkRes.body).toMatchObject({
      error: "Only the responsibility owner, team lead, or board can unlink a responsibility from a team",
    });
    const ownerAgentUnlink = await dispatch(router, "DELETE", `/org-teams/${platform.id}/responsibilities/${RESP_A}`, {
      actor: actingAgentActor(GUIDE, "warwick"),
    });
    expect(ownerAgentUnlink.status).toBe(200);
    expect(ownerAgentUnlink.body).toEqual({ teamId: platform.id, responsibilityId: RESP_A });

    // Missing link -> 404
    expect((await dispatch(router, "DELETE", `/org-teams/${platform.id}/responsibilities/${RESP_A}`, {
      actor: agentActor(LEAD_A),
    })).status).toBe(404);

    // Team lead (not acting for owner) can unlink; board (not owner) can also unlink
    await dispatch(router, "POST", `/org-teams/${platform.id}/responsibilities`, {
      actor: boardActor([COMPANY_A], "warwick"),
      body: { responsibilityId: RESP_A },
    });
    expect((await dispatch(router, "DELETE", `/org-teams/${platform.id}/responsibilities/${RESP_A}`, {
      actor: agentActor(LEAD_A),
    })).status).toBe(200);
    expect((await dispatch(router, "DELETE", `/org-teams/${product.id}/responsibilities/${RESP_B}`, {
      actor: boardActor([COMPANY_A], "warwick"),
    })).status).toBe(200);
  });

  it("hides linked responsibilities from low-trust team members and denies them responsibility link mutations", async () => {
    const { router, platform } = await setupTeamsForResponsibilities();

    await dispatch(router, "POST", `/org-teams/${platform.id}/members`, {
      actor: agentActor(LEAD_A),
      body: { agentId: LOW_TRUST_MEMBER },
    });
    await dispatch(router, "POST", `/org-teams/${platform.id}/responsibilities`, {
      actor: boardActor([COMPANY_A], "warwick"),
      body: { responsibilityId: RESP_A },
    });

    // Standard member sees the linked responsibility
    const specialistWork = await dispatch(router, "GET", `/org-teams/${platform.id}/workload`, {
      actor: agentActor(SPECIALIST),
    });
    expect(specialistWork.status).toBe(200);
    expect((specialistWork.body as { responsibilities: unknown[] }).responsibilities).toHaveLength(1);

    // Low-trust member sees the team, but no task items (issue:read denied, PR 171) and no linked responsibilities
    const lowTrustWork = await dispatch(router, "GET", `/org-teams/${platform.id}/workload`, {
      actor: agentActor(LOW_TRUST_MEMBER),
    });
    expect(lowTrustWork.status).toBe(200);
    expect(lowTrustWork.body).toMatchObject({
      id: platform.id,
      items: [],
      responsibilities: [],
    });

    // Standard agent on a low-trust run / scoped key (company_scope:read denied) also sees none
    const scopedDeniedWork = await dispatch(router, "GET", `/org-teams/${platform.id}/workload`, {
      actor: agentActor(SPECIALIST, COMPANY_A, { companyScopeDenied: true }),
    });
    expect(scopedDeniedWork.status).toBe(200);
    expect((scopedDeniedWork.body as { responsibilities: unknown[] }).responsibilities).toEqual([]);

    // Low-trust agent cannot link or unlink even when acting for owner or team lead
    const lowTrustLinkRes = await dispatch(router, "POST", `/org-teams/${platform.id}/responsibilities`, {
      actor: actingAgentActor(LOW_TRUST_MEMBER, "warwick"),
      body: { responsibilityId: RESP_A },
    });
    expect(lowTrustLinkRes.status).toBe(403);
    expect(lowTrustLinkRes.body).toMatchObject({ details: { reason: "deny_low_trust_boundary" } });

    const lowTrustUnlinkRes = await dispatch(router, "DELETE", `/org-teams/${platform.id}/responsibilities/${RESP_A}`, {
      actor: agentActor(LEAD_A, COMPANY_A, { companyScopeDenied: true }),
    });
    expect(lowTrustUnlinkRes.status).toBe(403);
    expect(lowTrustUnlinkRes.body).toMatchObject({ details: { reason: "deny_low_trust_boundary" } });
  });

  it("disables team responsibility link/unlink routes and hides workload responsibilities when enableResponsibilities is off", async () => {
    const { router, platform } = await setupTeamsForResponsibilities();

    await dispatch(router, "POST", `/org-teams/${platform.id}/responsibilities`, {
      actor: boardActor([COMPANY_A], "warwick"),
      body: { responsibilityId: RESP_A },
    });

    mockExperimental.enableResponsibilities = false;

    const postRes = await dispatch(router, "POST", `/org-teams/${platform.id}/responsibilities`, {
      actor: boardActor([COMPANY_A], "warwick"),
      body: { responsibilityId: RESP_A },
    });
    expect(postRes.status).toBe(404);
    expect(postRes.body).toMatchObject({
      error: "Responsibilities are not enabled",
      details: { code: "responsibilities_disabled" },
    });

    const delRes = await dispatch(router, "DELETE", `/org-teams/${platform.id}/responsibilities/${RESP_A}`, {
      actor: boardActor([COMPANY_A], "warwick"),
    });
    expect(delRes.status).toBe(404);
    expect(delRes.body).toMatchObject({
      error: "Responsibilities are not enabled",
      details: { code: "responsibilities_disabled" },
    });

    // Workload still succeeds for board and team members, with responsibilities hidden
    const boardWork = await dispatch(router, "GET", `/org-teams/${platform.id}/workload`, {
      actor: boardActor([COMPANY_A], "warwick"),
    });
    expect(boardWork.status).toBe(200);
    expect((boardWork.body as { responsibilities: unknown[]; items: unknown[] }).responsibilities).toEqual([]);
    expect((boardWork.body as { items: unknown[] }).items).toHaveLength(1);

    const memberWork = await dispatch(router, "GET", `/org-teams/${platform.id}/workload`, {
      actor: agentActor(SPECIALIST),
    });
    expect(memberWork.status).toBe(200);
    expect((memberWork.body as { responsibilities: unknown[] }).responsibilities).toEqual([]);
  });
});
