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
import { LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { accessService } from "../services/access.js";
import { companyPortabilityService } from "../services/company-portability.js";
import { resolveUpdatedAgentGrants } from "../lib/portability-agent-grants.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describe("resolveUpdatedAgentGrants", () => {
  it("revokes agents:create and tasks:assign when explicitly false and ignores stale permissionGrants", () => {
    expect(resolveUpdatedAgentGrants({
      role: "engineer",
      permissions: { canCreateAgents: false, canAssignTasks: false },
      permissionGrants: [
        { permissionKey: "agents:create", scope: null },
        { permissionKey: "agents:read", scope: null },
      ],
    })).toEqual([
      { permissionKey: "agents:read", enabled: true, scope: null },
      { permissionKey: "agents:create", enabled: false, scope: null },
      { permissionKey: "tasks:assign", enabled: false, scope: null },
    ]);
  });

  it("leaves omitted grants untouched even when unrelated permissions or grants are present", () => {
    expect(resolveUpdatedAgentGrants({
      role: "ceo",
      permissions: { canCreateSkills: false },
      permissionGrants: [],
    })).toEqual([]);
    expect(resolveUpdatedAgentGrants({
      role: "engineer",
      permissions: { canCreateSkills: true },
      permissionGrants: [{ permissionKey: "agents:suggest-changes", scope: null }],
    })).toEqual([
      { permissionKey: "agents:suggest-changes", enabled: true, scope: null },
    ]);
  });

  it("treats legacy true flags as strict no-ops and applies only explicit permissionGrants", () => {
    expect(resolveUpdatedAgentGrants({
      role: "engineer",
      permissions: { canCreateAgents: true, canAssignTasks: true },
      permissionGrants: [],
    })).toEqual([]);
    expect(resolveUpdatedAgentGrants({
      role: "engineer",
      permissions: { canCreateAgents: true, canAssignTasks: true },
      permissionGrants: [],
      lowTrust: true,
    })).toEqual([]);
    expect(resolveUpdatedAgentGrants({
      role: "engineer",
      permissions: { canCreateAgents: true, canAssignTasks: true },
      permissionGrants: [{ permissionKey: "agents:create", scope: { subtreeRootAgentId: "agent-1" } }],
    })).toEqual([
      { permissionKey: "agents:create", enabled: true, scope: { subtreeRootAgentId: "agent-1" } },
    ]);
  });

  it("blocks hiring grant restoration on low-trust agents and CEO hiring denials", () => {
    expect(resolveUpdatedAgentGrants({
      role: "engineer",
      permissions: { canCreateAgents: true },
      permissionGrants: [{ permissionKey: "agents:create", scope: null }],
      lowTrust: true,
    })).toEqual([]);
    expect(resolveUpdatedAgentGrants({
      role: "engineer",
      permissions: {},
      permissionGrants: [{ permissionKey: "agents:create", scope: null }],
      lowTrust: true,
    })).toEqual([]);
    expect(resolveUpdatedAgentGrants({
      role: "ceo",
      permissions: { canCreateAgents: true },
      permissionGrants: [{ permissionKey: "agents:create", scope: null }],
      ceoHiringDenied: true,
    })).toEqual([
      { permissionKey: "agents:create", enabled: false, scope: null },
    ]);
  });
});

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
      "name: Grant Revocation Co",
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

describeEmbeddedPostgres("company portability import grant revocation (PostgreSQL)", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db!: ReturnType<typeof createDb>;
  let storageHome = "";

  beforeAll(async () => {
    storageHome = await mkdtemp(join(tmpdir(), "portability-grant-revocation-"));
    vi.stubEnv("PAPERCLIP_HOME", storageHome);
    database = await startEmbeddedPostgresTestDatabase("portability-grant-revocation-");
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

  it("revokes agents:create and tasks:assign on UPDATE import when explicit false is stated while leaving unmentioned grants intact", async () => {
    const { companyId, userId, agentId } = await seedAgentWithGrants({
      name: "Builder",
      role: "engineer",
      grants: [
        { permissionKey: "agents:create" },
        { permissionKey: "tasks:assign" },
        { permissionKey: "company:manage_settings" },
      ],
    });
    const access = accessService(db);
    const agentActor = { type: "agent" as const, source: "agent_key" as const, companyId, agentId };

    expect((await access.decide({ actor: agentActor, action: "agents:create", resource: { type: "company", companyId } })).allowed).toBe(true);

    await companyPortabilityService(db).importBundle({
      source: {
        type: "inline",
        files: buildSingleAgentBundle({
          slug: "builder",
          name: "Builder",
          role: "engineer",
          permissionsYaml: ["canCreateAgents: false", "canAssignTasks: false"],
        }),
      },
      include: { company: false, agents: true, projects: false, issues: false },
      target: { mode: "existing_company", companyId },
      agents: "all",
      collisionStrategy: "replace",
    }, userId);

    expect(await listAgentGrantKeys(companyId, agentId)).toEqual(["company:manage_settings"]);
    expect((await access.decide({ actor: agentActor, action: "agents:create", resource: { type: "company", companyId } })).allowed).toBe(false);

    const audit = await db.select().from(activityLog).where(and(
      eq(activityLog.companyId, companyId),
      eq(activityLog.entityId, agentId),
      eq(activityLog.action, "agent.permission_grant_updated"),
    ));
    expect(audit).toHaveLength(2);
    expect(audit.map((row) => row.details)).toEqual(expect.arrayContaining([
      { permissionKey: "agents:create", enabled: false, source: "company_import" },
      { permissionKey: "tasks:assign", enabled: false, source: "company_import" },
    ]));
    expect(audit.every((row) => row.actorId === userId)).toBe(true);
  });

  it("leaves existing grants untouched on UPDATE import when the package omits them", async () => {
    const { companyId, userId, agentId } = await seedAgentWithGrants({
      name: "LegacyChief",
      role: "ceo",
      grants: [
        { permissionKey: "agents:create" },
        { permissionKey: "tasks:assign" },
        { permissionKey: "company:manage_settings" },
      ],
    });
    const access = accessService(db);
    const agentActor = { type: "agent" as const, source: "agent_key" as const, companyId, agentId };

    await companyPortabilityService(db).importBundle({
      source: {
        type: "inline",
        files: buildSingleAgentBundle({
          slug: "legacychief",
          name: "LegacyChief",
          role: "ceo",
          permissionsYaml: ["canCreateSkills: true"],
        }),
      },
      include: { company: false, agents: true, projects: false, issues: false },
      target: { mode: "existing_company", companyId },
      agents: "all",
      collisionStrategy: "replace",
    }, userId);

    expect(await listAgentGrantKeys(companyId, agentId)).toEqual(["agents:create", "company:manage_settings", "tasks:assign"]);
    expect((await access.decide({ actor: agentActor, action: "agents:create", resource: { type: "company", companyId } })).allowed).toBe(true);
  });

  it("leaves scoped grants untouched and creates no new grants when legacy true flags are set on UPDATE import", async () => {
    const scopedId = randomUUID();
    const scoped = await seedAgentWithGrants({
      name: "ScopedMgr",
      role: "manager",
      grants: [
        { permissionKey: "agents:create", scope: { subtreeRootAgentId: scopedId } },
        { permissionKey: "tasks:assign", scope: { subtreeRootAgentId: scopedId } },
      ],
    });
    await companyPortabilityService(db).importBundle({
      source: {
        type: "inline",
        files: buildSingleAgentBundle({
          slug: "scopedmgr",
          name: "ScopedMgr",
          role: "manager",
          permissionsYaml: ["canCreateAgents: true", "canAssignTasks: true"],
        }),
      },
      include: { company: false, agents: true, projects: false, issues: false },
      target: { mode: "existing_company", companyId: scoped.companyId },
      agents: "all",
      collisionStrategy: "replace",
    }, scoped.userId);

    expect(await listAgentGrants(scoped.companyId, scoped.agentId)).toEqual([
      { permissionKey: "agents:create", scope: { subtreeRootAgentId: scopedId } },
      { permissionKey: "tasks:assign", scope: { subtreeRootAgentId: scopedId } },
    ]);

    const ungranted = await seedAgentWithGrants({
      name: "Ungranted",
      role: "engineer",
      grants: [{ permissionKey: "agents:read" }],
    });
    const access = accessService(db);
    const agentActor = {
      type: "agent" as const,
      source: "agent_key" as const,
      companyId: ungranted.companyId,
      agentId: ungranted.agentId,
    };

    await companyPortabilityService(db).importBundle({
      source: {
        type: "inline",
        files: buildSingleAgentBundle({
          slug: "ungranted",
          name: "Ungranted",
          role: "engineer",
          permissionsYaml: ["canCreateAgents: true", "canAssignTasks: true"],
        }),
      },
      include: { company: false, agents: true, projects: false, issues: false },
      target: { mode: "existing_company", companyId: ungranted.companyId },
      agents: "all",
      collisionStrategy: "replace",
    }, ungranted.userId);

    expect(await listAgentGrantKeys(ungranted.companyId, ungranted.agentId)).toEqual(["agents:read"]);
    expect((await access.decide({ actor: agentActor, action: "agents:create", resource: { type: "company", companyId: ungranted.companyId } })).allowed).toBe(false);
    expect(await db.select().from(activityLog).where(and(
      eq(activityLog.companyId, ungranted.companyId),
      eq(activityLog.entityId, ungranted.agentId),
      eq(activityLog.action, "agent.permission_grant_updated"),
    ))).toEqual([]);
  });

  it("does not grant tasks:assign or agents:create to a low-trust agent when legacy true flags are set on UPDATE import", async () => {
    const { companyId, userId, agentId } = await seedAgentWithGrants({
      name: "LowTrust",
      role: "engineer",
      permissions: { trustPreset: LOW_TRUST_REVIEW_PRESET, canCreateAgents: false, canCreateSkills: true },
      grants: [{ permissionKey: "agents:read" }],
    });

    await companyPortabilityService(db).importBundle({
      source: {
        type: "inline",
        files: buildSingleAgentBundle({
          slug: "lowtrust",
          name: "LowTrust",
          role: "engineer",
          permissionsYaml: [`trustPreset: ${LOW_TRUST_REVIEW_PRESET}`, "canCreateAgents: true", "canAssignTasks: true"],
        }),
      },
      include: { company: false, agents: true, projects: false, issues: false },
      target: { mode: "existing_company", companyId },
      agents: "all",
      collisionStrategy: "replace",
    }, userId);

    expect(await listAgentGrantKeys(companyId, agentId)).toEqual(["agents:read"]);
  });

  it("grants and audits explicit permissionGrants entries on UPDATE import", async () => {
    const { companyId, userId, agentId } = await seedAgentWithGrants({
      name: "ExplicitGranted",
      role: "engineer",
      grants: [{ permissionKey: "agents:read" }],
    });
    const access = accessService(db);
    const agentActor = { type: "agent" as const, source: "agent_key" as const, companyId, agentId };

    await companyPortabilityService(db).importBundle({
      source: {
        type: "inline",
        files: buildSingleAgentBundle({
          slug: "explicitgranted",
          name: "ExplicitGranted",
          role: "engineer",
          permissionGrantsYaml: [
            "- permissionKey: agents:create",
            "- permissionKey: tasks:assign",
            "  scope:",
            `    subtreeRootAgentId: ${agentId}`,
          ],
        }),
      },
      include: { company: false, agents: true, projects: false, issues: false },
      target: { mode: "existing_company", companyId },
      agents: "all",
      collisionStrategy: "replace",
    }, userId);

    expect(await listAgentGrants(companyId, agentId)).toEqual([
      { permissionKey: "agents:create", scope: null },
      { permissionKey: "agents:read", scope: null },
      { permissionKey: "tasks:assign", scope: { subtreeRootAgentId: agentId } },
    ]);
    expect((await access.decide({ actor: agentActor, action: "agents:create", resource: { type: "company", companyId } })).allowed).toBe(true);

    const audit = await db.select().from(activityLog).where(and(
      eq(activityLog.companyId, companyId),
      eq(activityLog.entityId, agentId),
      eq(activityLog.action, "agent.permission_grant_updated"),
    ));
    expect(audit.map((row) => row.details)).toEqual(expect.arrayContaining([
      { permissionKey: "agents:create", enabled: true, source: "company_import" },
      { permissionKey: "tasks:assign", enabled: true, source: "company_import", scope: { subtreeRootAgentId: agentId } },
    ]));
  });

  it("preserves CREATE import behavior without letting legacy canCreateAgents: true bypass explicit grants", async () => {
    const { companyId, userId } = await seedAgentWithGrants({
      name: "Existing",
      role: "engineer",
      grants: [],
    });

    const result = await companyPortabilityService(db).importBundle({
      source: {
        type: "inline",
        files: buildSingleAgentBundle({
          slug: "fresh",
          name: "Fresh",
          role: "engineer",
          permissionsYaml: ["canCreateAgents: true"],
        }),
      },
      include: { company: false, agents: true, projects: false, issues: false },
      target: { mode: "existing_company", companyId },
      agents: "all",
      collisionStrategy: "rename",
    }, userId);

    const createdId = result.agents.find((entry) => entry.slug === "fresh")?.id;
    expect(createdId).toBeTruthy();
    const grants = await listAgentGrantKeys(companyId, createdId!);
    expect(grants).toContain("tasks:assign");
    expect(grants).not.toContain("agents:create");
  });
});
