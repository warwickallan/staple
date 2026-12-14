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
  | { type: "board"; userId?: string; source?: string; isInstanceAdmin?: boolean; companyIds?: string[] }
  | { type: "agent"; agentId?: string; companyId: string; source?: string };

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

const { mockLogActivity, createFakeRouter, repoHolder } = vi.hoisted(() => {
  const mockLogActivity = vi.fn().mockResolvedValue(undefined);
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

  return { mockLogActivity, createFakeRouter, repoHolder };
});

vi.mock("express", () => ({ Router: createFakeRouter }));
vi.mock("drizzle-orm", () => ({
  and: vi.fn(),
  asc: vi.fn(),
  eq: vi.fn(),
  inArray: vi.fn(),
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
  orgTeams: {},
  projects: {},
}));
vi.mock("@paperclipai/shared", () => ({
  addOrgTeamMemberSchema: {},
  addOrgTeamObjectiveSchema: {},
  createOrgTeamSchema: {},
  linkOrgTeamProjectSchema: {},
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

function boardActor(companyIds: string[] = [COMPANY_A]): FakeActor {
  return { type: "board", userId: "warwick", source: "session", companyIds };
}

function agentActor(agentId: string, companyId = COMPANY_A): FakeActor {
  return { type: "agent", agentId, companyId, source: "agent_key" };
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

function buildRouter(): FakeRouter {
  repoHolder.current = createMemoryOrgTeamRepository({
    agents: [
      { companyId: COMPANY_A, id: LEAD_A },
      { companyId: COMPANY_A, id: LEAD_B },
      { companyId: COMPANY_A, id: SPECIALIST },
      { companyId: COMPANY_A, id: OUTSIDER },
      { companyId: COMPANY_B, id: OTHER_AGENT },
    ],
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
});
