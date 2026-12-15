// GH-14: a responsibility can link to a goal (responsibility_links.goal_id), the same way as a project, task, routine
// or skill: exactly one target per link, the goal must be in the same company, links are idempotent and removable.
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  companies,
  companyMemberships,
  createDb,
  goals,
  instanceSettings,
  projects,
  responsibilities,
  responsibilityAreas,
  responsibilityLinks,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { responsibilityRoutes } from "../routes/responsibilities.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

type Db = ReturnType<typeof createDb>;
const OWNER = "board-user";
const METRIC = { standard: "Every goal has a next step", metricName: "Goals reviewed", metricTarget: 4 };

function createApp(db: Db) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = { type: "board", userId: OWNER, source: "local_implicit", isInstanceAdmin: true };
    next();
  });
  app.use("/api", responsibilityRoutes(db, { heartbeat: { wakeup: async () => ({ queued: true }) } }));
  app.use(errorHandler);
  return app;
}

describeEmbeddedPostgres("responsibility goal links (GH-14)", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-responsibility-goal-links-");
    db = createDb(tempDb.connectionString, { maxConnections: 6 });
  }, 120_000);

  afterEach(async () => {
    await db.delete(responsibilityLinks);
    await db.delete(responsibilities);
    await db.delete(responsibilityAreas);
    await db.delete(activityLog);
    await db.delete(projects);
    await db.update(goals).set({ parentId: null });
    await db.delete(goals);
    await db.delete(companyMemberships);
    await db.delete(instanceSettings);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  async function seedCompany() {
    const company = await db.insert(companies)
      .values({ name: "Goals Co", issuePrefix: `G${randomUUID().replace(/[^A-Z0-9]/gi, "").slice(0, 6).toUpperCase()}` })
      .returning().then((rows) => rows[0]!);
    await db.insert(companyMemberships).values({ companyId: company.id, principalType: "user", principalId: OWNER, status: "active", membershipRole: "owner" });
    return company;
  }

  async function seedGoal(companyId: string, title: string) {
    return db.insert(goals).values({ companyId, title, level: "team", status: "active" }).returning().then((rows) => rows[0]!);
  }

  it("links a goal, reloads it through lookup, stays idempotent, and unlinks it", async () => {
    await instanceSettingsService(db).updateExperimental({ enableResponsibilities: true });
    const company = await seedCompany();
    const goal = await seedGoal(company.id, "Grow revenue");
    const app = createApp(db);
    const created = await request(app).post(`/api/companies/${company.id}/responsibilities`).send({ title: "Revenue", ...METRIC });
    expect(created.status).toBe(201);
    const responsibilityId = created.body.id as string;

    const linked = await request(app).post(`/api/responsibilities/${responsibilityId}/links`).send({ goalId: goal.id });
    expect(linked.status).toBe(201);
    expect(linked.body.link).toMatchObject({ goalId: goal.id, projectId: null, issueId: null, routineId: null, skillId: null });

    const again = await request(app).post(`/api/responsibilities/${responsibilityId}/links`).send({ goalId: goal.id });
    expect(again.status).toBe(200);
    expect(again.body.link.id).toBe(linked.body.link.id);

    const lookup = await request(app).get(`/api/companies/${company.id}/responsibility-links/lookup?goalId=${goal.id}`);
    expect(lookup.status).toBe(200);
    expect(lookup.body.responsibilities.map((r: { id: string }) => r.id)).toEqual([responsibilityId]);

    const audit = await db.select({ action: activityLog.action, details: activityLog.details }).from(activityLog);
    expect(audit.some((row) => row.action === "responsibility.linked" && (row.details as { targetType?: string }).targetType === "goal")).toBe(true);

    const removed = await request(app).delete(`/api/responsibilities/${responsibilityId}/links/${linked.body.link.id}`);
    expect(removed.status).toBeLessThan(300);
    const after = await request(app).get(`/api/companies/${company.id}/responsibility-links/lookup?goalId=${goal.id}`);
    expect(after.body.responsibilities).toEqual([]);
  }, 60_000);

  it("refuses a goal from another company, a missing goal, and two targets at once", async () => {
    await instanceSettingsService(db).updateExperimental({ enableResponsibilities: true });
    const company = await seedCompany();
    const other = await seedCompany();
    const otherGoal = await seedGoal(other.id, "Not ours");
    const ownGoal = await seedGoal(company.id, "Ours");
    const app = createApp(db);
    const created = await request(app).post(`/api/companies/${company.id}/responsibilities`).send({ title: "Ops", ...METRIC });
    const id = created.body.id as string;

    expect((await request(app).post(`/api/responsibilities/${id}/links`).send({ goalId: otherGoal.id })).status).toBe(404);
    expect((await request(app).post(`/api/responsibilities/${id}/links`).send({ goalId: randomUUID() })).status).toBe(404);
    const both = await request(app).post(`/api/responsibilities/${id}/links`).send({ goalId: ownGoal.id, projectId: randomUUID() });
    expect(both.status).toBe(400);
    expect(await db.select().from(responsibilityLinks)).toEqual([]);
  }, 60_000);

  it("keeps exactly one target per link in the database (the widened check constraint)", async () => {
    const company = await seedCompany();
    const goal = await seedGoal(company.id, "Checked");
    const project = await db.insert(projects).values({ companyId: company.id, name: "P" }).returning().then((rows) => rows[0]!);
    const responsibility = await db.insert(responsibilities).values({
      companyId: company.id, ownerUserId: OWNER, title: "Direct", ...METRIC,
    }).returning().then((rows) => rows[0]!);
    const refused = await db.insert(responsibilityLinks).values({
      companyId: company.id, responsibilityId: responsibility.id, goalId: goal.id, projectId: project.id,
    }).then(() => null, (error: { cause?: { constraint_name?: string; constraint?: string; message?: string } }) => error);
    expect(refused).not.toBeNull();
    const cause = refused!.cause ?? {};
    expect(cause.constraint_name ?? cause.constraint ?? cause.message).toMatch(/responsibility_links_single_target_check/);
    await expect(db.insert(responsibilityLinks).values({
      companyId: company.id, responsibilityId: responsibility.id, goalId: goal.id,
    })).resolves.toBeDefined();
  }, 60_000);
});
