import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  authUsers,
  closeFileStorageDb,
  companies,
  companyMemberships,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  principalPermissionGrants,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { companyPortabilityService } from "../services/company-portability.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

function buildSingleAgentBundle(input: {
  slug: string;
  name: string;
  role: string;
  permissionsYaml?: string[];
  permissionGrantsYaml?: string[];
}) {
  const yamlLines = [
    "schema: paperclip/v1",
    "agents:",
    `  ${input.slug}:`,
    `    role: ${input.role}`,
    "    adapter:",
    "      type: process",
    "      config: {}",
  ];
  if (input.permissionsYaml && input.permissionsYaml.length > 0) {
    yamlLines.push("    permissions:", ...input.permissionsYaml.map((line) => `      ${line}`));
  }
  if (input.permissionGrantsYaml && input.permissionGrantsYaml.length > 0) {
    yamlLines.push("    permissionGrants:", ...input.permissionGrantsYaml.map((line) => `      ${line}`));
  }
  yamlLines.push("");

  return {
    "COMPANY.md": [
      "---",
      "name: Grant Audit Co",
      "includes:",
      `  - agents/${input.slug}/AGENTS.md`,
      "---",
      "",
    ].join("\n"),
    [`agents/${input.slug}/AGENTS.md`]: [
      "---",
      `name: ${input.name}`,
      `slug: ${input.slug}`,
      "kind: agent",
      "---",
      "",
      `# ${input.name}`,
      "",
    ].join("\n"),
    ".paperclip.yaml": yamlLines.join("\n"),
  };
}

describeEmbeddedPostgres("company portability import grant audit precision (PostgreSQL)", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db!: ReturnType<typeof createDb>;
  let storageHome = "";

  beforeAll(async () => {
    storageHome = await mkdtemp(join(tmpdir(), "portability-grant-audit-"));
    vi.stubEnv("PAPERCLIP_HOME", storageHome);
    database = await startEmbeddedPostgresTestDatabase("portability-grant-audit-");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    if (db) {
      await closeFileStorageDb(db, 1);
      await db.$client.end();
    }
    await database?.cleanup();
    if (storageHome) await rm(storageHome, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  let companySeq = 0;

  async function seedAgentWithGrants(input: {
    name: string;
    role: string;
    permissions?: Record<string, unknown>;
    grants: Array<{ permissionKey: string; scope?: Record<string, unknown> | null }>;
  }) {
    const companyId = randomUUID();
    const userId = randomUUID();
    const agentId = randomUUID();
    companySeq += 1;
    await db.insert(companies).values({
      id: companyId,
      name: `Co ${companyId.slice(0, 6)}`,
      issuePrefix: `P${companySeq}`,
    });
    await db.insert(authUsers).values({
      id: userId,
      name: "Owner",
      email: `${userId}@example.com`,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: input.name,
      role: input.role,
      adapterType: "process",
      status: "idle",
      permissions: input.permissions ?? {
        canCreateAgents: input.grants.some((grant) => grant.permissionKey === "agents:create"),
        canCreateSkills: true,
      },
    });
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: userId, membershipRole: "owner", status: "active" },
      { companyId, principalType: "agent", principalId: agentId, membershipRole: "member", status: "active" },
    ]);
    if (input.grants.length > 0) {
      await db.insert(principalPermissionGrants).values(
        input.grants.map((grant) => ({
          companyId,
          principalType: "agent" as const,
          principalId: agentId,
          permissionKey: grant.permissionKey,
          scope: grant.scope ?? null,
          grantedByUserId: userId,
        })),
      );
    }
    return { companyId, userId, agentId };
  }

  async function listAgentGrants(companyId: string, agentId: string) {
    const rows = await db
      .select({
        permissionKey: principalPermissionGrants.permissionKey,
        scope: principalPermissionGrants.scope,
      })
      .from(principalPermissionGrants)
      .where(and(
        eq(principalPermissionGrants.companyId, companyId),
        eq(principalPermissionGrants.principalType, "agent"),
        eq(principalPermissionGrants.principalId, agentId),
      ));
    return rows.sort((left, right) => left.permissionKey.localeCompare(right.permissionKey));
  }

  async function listAgentGrantKeys(companyId: string, agentId: string) {
    return (await listAgentGrants(companyId, agentId)).map((row) => row.permissionKey);
  }

  async function importUpdate(companyId: string, userId: string, bundle: ReturnType<typeof buildSingleAgentBundle>) {
    await companyPortabilityService(db).importBundle({
      source: { type: "inline", files: bundle },
      include: { company: false, agents: true, projects: false, issues: false },
      target: { mode: "existing_company", companyId },
      agents: "all",
      collisionStrategy: "replace",
    }, userId);
  }

  async function auditRows(companyId: string, agentId: string) {
    return db.select().from(activityLog).where(and(
      eq(activityLog.companyId, companyId),
      eq(activityLog.entityId, agentId),
      eq(activityLog.action, "agent.permission_grant_updated"),
    ));
  }

  it("logs one audit row total when the same explicit grant is imported twice", async () => {
    const { companyId, userId, agentId } = await seedAgentWithGrants({
      name: "Twice", role: "engineer", grants: [{ permissionKey: "agents:read" }],
    });
    const bundle = () => buildSingleAgentBundle({
      slug: "twice", name: "Twice", role: "engineer",
      permissionGrantsYaml: ["- permissionKey: agents:create"],
    });
    await importUpdate(companyId, userId, bundle());
    expect(await auditRows(companyId, agentId)).toHaveLength(1);
    await importUpdate(companyId, userId, bundle());
    const audit = await auditRows(companyId, agentId);
    expect(audit).toHaveLength(1);
    expect(audit[0]!.details).toEqual({ permissionKey: "agents:create", enabled: true, source: "company_import" });
  });

  it("logs scope_changed with previousScope when an explicit grant's scope differs", async () => {
    const oldRoot = randomUUID();
    const newRoot = randomUUID();
    const { companyId, userId, agentId } = await seedAgentWithGrants({
      name: "Rescoped", role: "engineer",
      grants: [{ permissionKey: "tasks:assign", scope: { subtreeRootAgentId: oldRoot } }],
    });
    await importUpdate(companyId, userId, buildSingleAgentBundle({
      slug: "rescoped", name: "Rescoped", role: "engineer",
      permissionGrantsYaml: [
        "- permissionKey: tasks:assign",
        "  scope:",
        `    subtreeRootAgentId: ${newRoot}`,
      ],
    }));
    const audit = await auditRows(companyId, agentId);
    expect(audit).toHaveLength(1);
    expect(audit[0]!.details).toEqual({
      permissionKey: "tasks:assign",
      enabled: true,
      source: "company_import",
      scope: { subtreeRootAgentId: newRoot },
      changeKind: "scope_changed",
      previousScope: { subtreeRootAgentId: oldRoot },
    });
  });

  it("logs nothing when canCreateAgents: false is imported for an agent without that grant", async () => {
    const { companyId, userId, agentId } = await seedAgentWithGrants({
      name: "NoGrant", role: "engineer", grants: [{ permissionKey: "agents:read" }],
    });
    await importUpdate(companyId, userId, buildSingleAgentBundle({
      slug: "nogrant", name: "NoGrant", role: "engineer",
      permissionsYaml: ["canCreateAgents: false"],
    }));
    expect(await auditRows(companyId, agentId)).toEqual([]);
  });

  it("logs one revoked row when canCreateAgents: false is imported for an agent with that grant", async () => {
    const { companyId, userId, agentId } = await seedAgentWithGrants({
      name: "HasGrant", role: "engineer", grants: [{ permissionKey: "agents:create" }],
    });
    await importUpdate(companyId, userId, buildSingleAgentBundle({
      slug: "hasgrant", name: "HasGrant", role: "engineer",
      permissionsYaml: ["canCreateAgents: false"],
    }));
    const audit = await auditRows(companyId, agentId);
    expect(audit).toHaveLength(1);
    expect(audit[0]!.details).toEqual({ permissionKey: "agents:create", enabled: false, source: "company_import" });
  });

  it("logs one row per inserted grant on CREATE import", async () => {
    const { companyId, userId } = await seedAgentWithGrants({
      name: "Existing", role: "engineer", grants: [],
    });
    const result = await companyPortabilityService(db).importBundle({
      source: {
        type: "inline",
        files: buildSingleAgentBundle({
          slug: "fresh", name: "Fresh", role: "engineer",
          permissionGrantsYaml: [
            "- permissionKey: agents:create",
            "- permissionKey: company:manage_settings",
            "- permissionKey: agents:read",
          ],
        }),
      },
      include: { company: false, agents: true, projects: false, issues: false },
      target: { mode: "existing_company", companyId },
      agents: "all",
      collisionStrategy: "rename",
    }, userId);
    const createdId = result.agents.find((entry) => entry.slug === "fresh")?.id;
    expect(createdId).toBeTruthy();
    const audit = await auditRows(companyId, createdId!);
    expect(audit).toHaveLength(2);
    expect(audit.map((row) => (row.details as { permissionKey: string }).permissionKey).sort())
      .toEqual(["agents:create", "company:manage_settings"]);
  });
});
