import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentApiKeys,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  issues,
} from "@paperclipai/db";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/index.js";
import { agentRoutes } from "../routes/agents.js";
import { issueRoutes } from "../routes/issues.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { createStorageService } from "../storage/service.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping cross-company key route tests: ${support.reason}`);

const hash = (token: string) => createHash("sha256").update(token).digest("hex");

/**
 * One agent key is bound to its company. The same key is refused on the
 * other company's agent routes and card (issue) routes, and it still opens
 * its own.
 */
describePostgres("cross-company agent key routes", () => {
  const homeCompanyId = randomUUID();
  const otherCompanyId = randomUUID();
  const userId = `cross-company-user-${randomUUID()}`;
  const homeAgentId = randomUUID();
  const otherAgentId = randomUUID();
  const homeIssueId = randomUUID();
  const otherIssueId = randomUUID();
  const token = `pcp_agent_${randomUUID()}`;

  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let home: string;
  let app: express.Express;

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "cross-company-key-"));
    database = await startEmbeddedPostgresTestDatabase("cross-company-key");
    db = createDb(database.connectionString);
    const now = new Date();
    await db.insert(companies).values([
      { id: homeCompanyId, name: "Home company", issuePrefix: "HOM", defaultResponsibleUserId: userId },
      { id: otherCompanyId, name: "Other company", issuePrefix: "OTH", defaultResponsibleUserId: userId },
    ]);
    await db.insert(authUsers).values({
      id: userId, name: "Home board", email: `${userId}@example.test`, createdAt: now, updatedAt: now,
    });
    await db.insert(agents).values([
      {
        id: homeAgentId, companyId: homeCompanyId, name: "Home agent", role: "engineer",
        adapterType: "process", status: "idle", adapterConfig: {}, runtimeConfig: {},
      },
      {
        id: otherAgentId, companyId: otherCompanyId, name: "Other agent", role: "engineer",
        adapterType: "process", status: "idle", adapterConfig: {}, runtimeConfig: {},
        permissions: { canCreateAgents: false, canCreateSkills: true },
      },
    ]);
    await db.insert(companyMemberships).values([
      { companyId: homeCompanyId, principalType: "user", principalId: userId, status: "active", membershipRole: "owner" },
      { companyId: homeCompanyId, principalType: "agent", principalId: homeAgentId, status: "active", membershipRole: "member" },
      { companyId: otherCompanyId, principalType: "agent", principalId: otherAgentId, status: "active", membershipRole: "member" },
    ]);
    await db.insert(issues).values([
      {
        id: homeIssueId, companyId: homeCompanyId, title: "Home card", status: "todo",
        assigneeAgentId: homeAgentId, responsibleUserId: userId, issueNumber: 1,
      },
      {
        id: otherIssueId, companyId: otherCompanyId, title: "Other card", status: "todo",
        assigneeAgentId: otherAgentId, responsibleUserId: userId, issueNumber: 1,
      },
    ]);
    await db.insert(agentApiKeys).values({
      companyId: homeCompanyId, agentId: homeAgentId, name: "Home key", keyHash: hash(token),
      responsibleUserId: userId,
    });

    const storage = createStorageService(createLocalDiskStorageProvider(join(home, "storage")));
    app = express();
    app.use(express.json());
    app.use(actorMiddleware(db, { deploymentMode: "authenticated", resolveSession: async () => null }));
    app.use("/api", agentRoutes(db, { deploymentMode: "authenticated" }));
    app.use("/api", issueRoutes(db, storage));
    app.use(errorHandler);
  }, 120_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await database?.cleanup();
    if (home) await rm(home, { recursive: true, force: true });
  }, 60_000);

  function authed(method: "get" | "post" | "patch", path: string) {
    const call = request(app)[method](path).set("Authorization", `Bearer ${token}`);
    return method === "get" ? call : call.set("Content-Type", "application/json");
  }

  it("refuses a key from one company on another company's agents and cards", async () => {
    const ownAgents = await authed("get", `/api/companies/${homeCompanyId}/agents`);
    expect(ownAgents.status, JSON.stringify(ownAgents.body)).toBe(200);
    expect(ownAgents.body.map((agent: { id: string }) => agent.id)).toEqual([homeAgentId]);

    const ownAgent = await authed("get", `/api/agents/${homeAgentId}`);
    expect(ownAgent.status, JSON.stringify(ownAgent.body)).toBe(200);
    expect(ownAgent.body.id).toBe(homeAgentId);

    const ownCard = await authed("get", `/api/issues/${homeIssueId}?view=core`);
    expect(ownCard.status, JSON.stringify(ownCard.body)).toBe(200);
    expect(ownCard.body.id).toBe(homeIssueId);

    const ownCards = await authed("get", `/api/companies/${homeCompanyId}/issues`);
    expect(ownCards.status, JSON.stringify(ownCards.body)).toBe(200);
    expect(JSON.stringify(ownCards.body)).toContain(homeIssueId);
    expect(JSON.stringify(ownCards.body)).not.toContain(otherIssueId);

    const otherAgents = await authed("get", `/api/companies/${otherCompanyId}/agents`);
    expect(otherAgents.status, JSON.stringify(otherAgents.body)).toBe(403);
    expect(otherAgents.body.error).toBe("Agent key cannot access another company");

    const otherAgent = await authed("get", `/api/agents/${otherAgentId}`);
    expect(otherAgent.status, JSON.stringify(otherAgent.body)).toBe(404);
    expect(otherAgent.body.error).toBe("Agent not found");

    const otherPermissions = await authed("patch", `/api/agents/${otherAgentId}/permissions`)
      .send({ canCreateAgents: true, canAssignTasks: true });
    expect(otherPermissions.status, JSON.stringify(otherPermissions.body)).toBe(404);
    expect(otherPermissions.body.error).toBe("Agent not found");

    const otherCards = await authed("get", `/api/companies/${otherCompanyId}/issues`);
    expect(otherCards.status, JSON.stringify(otherCards.body)).toBe(403);
    expect(otherCards.body.error).toBe("Agent key cannot access another company");

    const otherCard = await authed("get", `/api/issues/${otherIssueId}?view=core`);
    expect(otherCard.status, JSON.stringify(otherCard.body)).toBe(404);
    expect(otherCard.body).toMatchObject({ error: "Issue not found", code: "issue_not_visible" });

    const otherCheckout = await authed("post", `/api/issues/${otherIssueId}/checkout`)
      .send({ agentId: homeAgentId, expectedStatuses: ["todo"] });
    expect(otherCheckout.status, JSON.stringify(otherCheckout.body)).toBe(404);
    expect(otherCheckout.body.error).toBe("Issue not found");

    const [untouchedAgent] = await db.select({ permissions: agents.permissions }).from(agents).where(eq(agents.id, otherAgentId));
    expect(untouchedAgent?.permissions).toEqual({ canCreateAgents: false, canCreateSkills: true });
    const [untouchedCard] = await db.select({ status: issues.status, assigneeAgentId: issues.assigneeAgentId })
      .from(issues).where(eq(issues.id, otherIssueId));
    expect(untouchedCard).toEqual({ status: "todo", assigneeAgentId: otherAgentId });
  }, 60_000);
});
