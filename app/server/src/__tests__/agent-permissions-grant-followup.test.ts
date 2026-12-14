import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  companyMemberships,
  createDb,
  principalPermissionGrants,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
} from "@paperclipai/db";
import { LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import { authorizationService } from "../services/authorization.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

// STA-85 follow-ups to the users:manage_permissions grant on PATCH /agents/:id/permissions.
describe("users:manage_permissions follow-ups", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("agent-permissions-grant-followup-");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  async function company() {
    const id = randomUUID();
    await db.insert(companies).values({ id, name: "Follow-ups", issuePrefix: `F${id.slice(0, 6)}` });
    return id;
  }

  async function agent(
    companyId: string,
    input: { role?: string; status?: string; permissions?: Record<string, unknown>; lifecycleHolds?: string[]; membership?: string | null } = {},
  ) {
    const id = randomUUID();
    await db.insert(agents).values({
      id,
      companyId,
      name: `Agent ${id}`,
      adapterType: "process",
      role: input.role ?? "engineer",
      status: input.status ?? "idle",
      permissions: input.permissions ?? {},
      ...(input.lifecycleHolds ? { lifecycleHolds: input.lifecycleHolds } : {}),
    });
    if (input.membership !== null) {
      await db.insert(companyMemberships).values({
        companyId, principalType: "agent", principalId: id, membershipRole: "member", status: input.membership ?? "active",
      });
    }
    return id;
  }

  const grant = (companyId: string, agentId: string) =>
    db.insert(principalPermissionGrants).values({
      companyId, principalType: "agent", principalId: agentId, permissionKey: "users:manage_permissions",
    });

  const decide = (companyId: string, agentId: string) =>
    authorizationService(db).decide({
      actor: { type: "agent", agentId, companyId, source: "agent_jwt" },
      action: "users:manage_permissions",
      resource: { type: "company", companyId },
    });

  describe("low-trust deny list", () => {
    it("denies users:manage_permissions to a low-trust agent even with an explicit grant", async () => {
      const companyId = await company();
      const lowTrust = await agent(companyId, {
        permissions: {
          trustPreset: LOW_TRUST_REVIEW_PRESET,
          authorizationPolicy: {
            trustBoundary: { mode: LOW_TRUST_REVIEW_PRESET, projectIds: [randomUUID()] },
          },
        },
      });
      await grant(companyId, lowTrust);
      expect(await decide(companyId, lowTrust)).toMatchObject({
        allowed: false,
        reason: "deny_low_trust_boundary",
      });
    });

    it("still allows the same explicit grant for a normal agent", async () => {
      const companyId = await company();
      const normal = await agent(companyId);
      await grant(companyId, normal);
      expect(await decide(companyId, normal)).toMatchObject({ allowed: true, reason: "allow_explicit_grant" });
    });
  });

  describe("0517 legacy CEO users:manage_permissions backfill", () => {
    const migrationUrl = new URL(
      "../../../packages/db/src/migrations/0517_legacy_ceo_manage_permissions_grant.sql",
      import.meta.url,
    );

    it("is idempotent and targets only eligible CEO agents", async () => {
      const companyId = await company();
      const eligible = await agent(companyId, { role: "ceo" });
      const skipped = [
        await agent(companyId, { role: "engineer" }),
        await agent(companyId, { role: "ceo", status: "pending_approval" }),
        await agent(companyId, { role: "ceo", status: "terminated" }),
        await agent(companyId, { role: "ceo", lifecycleHolds: ["setup"] }),
        await agent(companyId, { role: "ceo", membership: "suspended" }),
        await agent(companyId, { role: "ceo", membership: null }),
      ];

      const migration = await readFile(migrationUrl, "utf8");
      expect(migration).toContain("ON CONFLICT (company_id, principal_type, principal_id, permission_key) DO NOTHING");
      expect(migration).toContain("'users:manage_permissions'");
      await db.execute(sql.raw(migration));
      await db.execute(sql.raw(migration));

      const rows = await db.select().from(principalPermissionGrants).where(and(
        eq(principalPermissionGrants.companyId, companyId),
        eq(principalPermissionGrants.principalType, "agent"),
      ));
      expect(rows).toEqual([
        expect.objectContaining({ principalId: eligible, permissionKey: "users:manage_permissions", scope: null }),
      ]);
      expect(rows.map((row) => row.principalId)).not.toEqual(expect.arrayContaining(skipped));
      expect(await decide(companyId, eligible)).toMatchObject({ allowed: true, reason: "allow_explicit_grant" });
    });

    it("leaves an existing grant row untouched", async () => {
      const companyId = await company();
      const ceo = await agent(companyId, { role: "ceo" });
      await db.insert(principalPermissionGrants).values({
        companyId, principalType: "agent", principalId: ceo, permissionKey: "users:manage_permissions",
        scope: { keep: true },
      });
      await db.execute(sql.raw(await readFile(migrationUrl, "utf8")));
      const rows = await db.select().from(principalPermissionGrants).where(and(
        eq(principalPermissionGrants.companyId, companyId),
        eq(principalPermissionGrants.principalId, ceo),
      ));
      expect(rows).toEqual([expect.objectContaining({ scope: { keep: true } })]);
    });
  });
});
