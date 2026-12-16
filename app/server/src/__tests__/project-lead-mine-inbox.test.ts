import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authUsers, companies, companyMemberships, createDb, issues, projects, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "@paperclipai/db";
import { issueService } from "../services/issues.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

// GH-32: Paperclip 2026.1214 builds the Mine inbox from its own query
// (touchedCandidates: "participation"). GH-14's rule has to hold there too: a
// finished task in a project a person leads is in that person's inbox.
describe("project lead in the Mine inbox query", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("project-lead-mine-inbox-");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });

  it.each([undefined, "updated", "created", "id"] as const)("matches the plain list when sorted by %s", async (sortField) => {
    const companyId = randomUUID(), lead = `lead-${companyId}`, other = `other-${companyId}`, led = randomUUID(), unled = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Lead inbox", issuePrefix: `L${companyId.slice(0, 6)}` });
    for (const id of [lead, other]) {
      await db.insert(authUsers).values({ id, name: id, email: `${id}@example.test`, createdAt: new Date(), updatedAt: new Date() });
      await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: id, membershipRole: "operator", status: "active" });
    }
    await db.insert(projects).values([{ id: led, companyId, name: "Led", leadUserId: lead }, { id: unled, companyId, name: "Unled" }]);
    const task = async (projectId: string, status: string) => (await db.insert(issues).values({ companyId, projectId, title: status,
      status, priority: "medium", completedAt: status === "done" ? new Date() : null }).returning())[0]!.id;
    const done = await task(led, "done");
    await task(led, "in_progress");
    await task(led, "cancelled");
    await task(unled, "done");

    const inbox = async (userId: string) => (await issueService(db).list(companyId, {
      touchedByUserId: userId, touchedCandidates: "participation", inboxArchivedByUserId: userId, sortField, limit: 50,
    })).map((issue) => issue.id);
    expect(await inbox(lead)).toEqual([done]);
    expect((await issueService(db).list(companyId, { touchedByUserId: lead })).map((issue) => issue.id)).toEqual([done]);
    expect(await inbox(other)).toEqual([]);

    await db.update(projects).set({ leadUserId: null }).where(eq(projects.id, led));
    expect(await inbox(lead)).toEqual([]);
  });
});
