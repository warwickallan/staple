import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentApiKeys,
  agents,
  authUsers,
  boardApiKeys,
  channels,
  companies,
  companyMemberships,
  createDb,
  goals,
  issues,
  orgTeamResponsibilities,
  projects,
  responsibilities,
} from "@paperclipai/db";
import { createApp } from "../app.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { ensureHumanRoleDefaultGrants } from "../services/principal-access-compatibility.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { createStorageService } from "../storage/service.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

// GH-15 outcome acceptance, on the REAL app: createApp with real board and agent API keys, real auth middleware,
// real request validation, the real org-teams routes and the real Postgres repository (orgTeamDbRepository).
// The earlier #15 suites (org-teams-routes, org-team-responsibility-link-owner) use a fake router, mocked
// drizzle/db and the in-memory repository, so none of this was proven end to end before.
//
// #15 acceptance: "Two teams share a specialist; each has lead, objectives and workload view; channel association
// optional; team scope and permissions tested." Plus Marley's 14 Dec consent decision: a link is the owner's consent,
// and a link whose responsibility changed owner stops sharing until the new owner re-links.

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping GH-15 acceptance suite: ${support.reason}`);

const hash = (token: string) => createHash("sha256").update(token).digest("hex");

describePostgres("GH-15 outcome acceptance: real teams with a shared specialist, scoped on the real app", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let server: Server | null = null;
  let app: Awaited<ReturnType<typeof createApp>> | null = null;
  let api = "";
  let home = "";
  const previous = { home: process.env.PAPERCLIP_HOME, db: process.env.DATABASE_URL, privacy: process.env.PAPERCLIP_ISSUE_PRIVACY_MODE };

  const companyId = randomUUID();
  const otherCompanyId = randomUUID();
  const ownerUser = `owner-${randomUUID()}`;       // company owner, owns the responsibility
  const operatorUser = `operator-${randomUUID()}`; // a second board member; later becomes the responsibility's owner
  const id = {
    leadA: randomUUID(), leadB: randomUUID(), specialist: randomUUID(), memberA: randomUUID(),
    outsider: randomUUID(), lowTrust: randomUUID(), foreignAgent: randomUUID(),
    goalA: randomUUID(), goalB: randomUUID(), foreignGoal: randomUUID(),
    projectA: randomUUID(), projectB: randomUUID(),
    channel: randomUUID(), foreignChannel: randomUUID(),
    responsibility: randomUUID(),
    openA: randomUUID(), doneA: randomUUID(), privateA: randomUUID(), openB: randomUUID(),
  };
  const key: Record<string, string> = {};
  let teamA = "";
  let teamB = "";

  async function call(who: string, method: string, path: string, body?: unknown) {
    const res = await fetch(`${api}${path}`, {
      method,
      headers: { Authorization: `Bearer ${key[who]}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = text; }
    return { status: res.status, body: json };
  }
  const workload = (who: string, team: string) => call(who, "GET", `/org-teams/${team}/workload`);
  const setResponsibilities = (on: boolean) => instanceSettingsService(db).updateExperimental({ enableResponsibilities: on });

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "gh15-acceptance-"));
    process.env.PAPERCLIP_HOME = home;
    delete process.env.DATABASE_URL;
    delete process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;   // the default, which is "enforce"
    database = await startEmbeddedPostgresTestDatabase("gh15-acceptance-");
    db = createDb(database.connectionString);

    await db.insert(companies).values([
      { id: companyId, name: "GH15 Co", issuePrefix: "GHF" },
      { id: otherCompanyId, name: "Other Co", issuePrefix: "OTH" },
    ]);
    const now = new Date();
    await db.insert(authUsers).values([ownerUser, operatorUser].map((u) => ({ id: u, name: u, email: `${u}@example.test`, createdAt: now, updatedAt: now })));
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: ownerUser, status: "active", membershipRole: "owner" },
      { companyId, principalType: "user", principalId: operatorUser, status: "active", membershipRole: "operator" },
    ]);
    await ensureHumanRoleDefaultGrants(db, { companyId, principalId: ownerUser, membershipRole: "owner", grantedByUserId: null });
    await ensureHumanRoleDefaultGrants(db, { companyId, principalId: operatorUser, membershipRole: "operator", grantedByUserId: null });

    const agentRow = (agentId: string, name: string, company = companyId, permissions: Record<string, unknown> = {}) => ({
      id: agentId, companyId: company, name, role: "engineer", adapterType: "process", status: "idle" as const, permissions,
    });
    await db.insert(agents).values([
      agentRow(id.leadA, "Lead A"), agentRow(id.leadB, "Lead B"), agentRow(id.specialist, "Shared Specialist"),
      agentRow(id.memberA, "Member A"), agentRow(id.outsider, "Outsider"),
      agentRow(id.lowTrust, "Low Trust", companyId, { trustPreset: "low_trust_review" }),
      agentRow(id.foreignAgent, "Foreign", otherCompanyId),
    ]);
    // Every agent key acts for the operator (not the owner of the private task below), as a normal member's agent would.
    for (const [name, agentId, company] of [
      ["leadA", id.leadA, companyId], ["leadB", id.leadB, companyId], ["specialist", id.specialist, companyId],
      ["memberA", id.memberA, companyId], ["outsider", id.outsider, companyId], ["lowTrust", id.lowTrust, companyId],
      ["foreign", id.foreignAgent, otherCompanyId],
    ] as const) {
      key[name] = `pcp_${name}_${randomUUID()}`;
      await db.insert(agentApiKeys).values({ companyId: company, agentId, name: `${name}-key`, keyHash: hash(key[name]!), responsibleUserId: operatorUser });
    }
    for (const [name, userId] of [["owner", ownerUser], ["operator", operatorUser]] as const) {
      key[name] = `pcp_board_${name}_${randomUUID()}`;
      await db.insert(boardApiKeys).values({ userId, name: `${name}-board`, keyHash: hash(key[name]!) });
    }

    await db.insert(goals).values([
      { id: id.goalA, companyId, title: "Ship the release" },
      { id: id.goalB, companyId, title: "Halve support backlog" },
      { id: id.foreignGoal, companyId: otherCompanyId, title: "Not ours" },
    ]);
    await db.insert(projects).values([
      { id: id.projectA, companyId, name: "Platform", visibility: "open" },
      { id: id.projectB, companyId, name: "Support", visibility: "open" },
    ]);
    await db.insert(channels).values([
      { id: id.channel, companyId, path: "team-a" },
      { id: id.foreignChannel, companyId: otherCompanyId, path: "elsewhere" },
    ] as never);
    const issueRow = (issueId: string, project: string, n: number, over: Record<string, unknown> = {}) => ({
      id: issueId, companyId, projectId: project, identifier: `GHF-${n}`, issueNumber: n, title: `Task ${n}`,
      status: "todo", priority: "medium", responsibleUserId: ownerUser, ...over,
    });
    await db.insert(issues).values([
      issueRow(id.openA, id.projectA, 1, { title: "Open platform task", assigneeAgentId: id.specialist }),
      issueRow(id.doneA, id.projectA, 2, { title: "Finished platform task", status: "done" }),
      // A PRIVATE agent-created task on Team A's project: only its responsible user (the owner) may read it (#13, PR 150).
      issueRow(id.privateA, id.projectA, 3, {
        title: "Private agent task", scope: "agent", createdByAgentId: id.leadA, visibility: "private", privacyRootIssueId: id.privateA,
      }),
      issueRow(id.openB, id.projectB, 4, { title: "Open support task" }),
    ] as never);
    await db.insert(responsibilities).values({
      id: id.responsibility, companyId, ownerUserId: ownerUser, title: "Platform uptime", status: "active",
      metricKind: "percentage", metricName: "uptime", metricUnit: "%", metricDirection: "at_least", metricTarget: 99.9, metricCurrent: 99.95,
    } as never);
    await setResponsibilities(true);

    app = await createApp(db, {
      uiMode: "none", serverPort: 0, bindHost: "127.0.0.1", allowedHostnames: ["127.0.0.1"],
      deploymentMode: "authenticated", deploymentExposure: "private", authReady: true, companyDeletionEnabled: false,
      managedPluginAutoInstall: [], storageService: createStorageService(createLocalDiskStorageProvider(home)),
      decisionServiceOptions: { wakeOriginAgent: async () => null },
    } as never);
    await app.locals.bundledPluginsStartup;
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>((res) => server!.once("listening", res));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no address");
    api = `http://127.0.0.1:${addr.port}/api`;
  }, 180_000);

  afterAll(async () => {
    await app?.locals.paperclipShutdown?.().catch(() => {});
    if (server) await new Promise<void>((res) => server!.close(() => res()));
    await db?.$client.end({ timeout: 5 }).catch(() => {});
    await database?.cleanup().catch(() => {});
    if (home) await rm(home, { recursive: true, force: true }).catch(() => {});
    for (const [name, value] of [["PAPERCLIP_HOME", previous.home], ["DATABASE_URL", previous.db], ["PAPERCLIP_ISSUE_PRIVACY_MODE", previous.privacy]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }, 60_000);

  it("1. the board creates two teams, each with its own lead; a channel is optional; requests are validated", async () => {
    const a = await call("owner", "POST", `/companies/${companyId}/org-teams`, { name: "Platform", leadAgentId: id.leadA, channelId: id.channel });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    const b = await call("owner", "POST", `/companies/${companyId}/org-teams`, { name: "Support", leadAgentId: id.leadB });
    expect(b.status, JSON.stringify(b.body)).toBe(201);
    teamA = a.body.id;
    teamB = b.body.id;
    expect(a.body).toMatchObject({ leadAgentId: id.leadA, channelId: id.channel });
    expect(b.body).toMatchObject({ leadAgentId: id.leadB, channelId: null });

    expect((await call("leadA", "POST", `/companies/${companyId}/org-teams`, { name: "Rogue", leadAgentId: id.leadA })).status).toBe(403);
    expect((await call("owner", "POST", `/companies/${companyId}/org-teams`, { name: "Bad", leadAgentId: "not-a-uuid" })).status).toBe(400);
    expect((await call("owner", "POST", `/companies/${companyId}/org-teams`, { name: "Bad", leadAgentId: id.foreignAgent })).status).toBe(422);
    expect((await call("owner", "POST", `/companies/${companyId}/org-teams`, { name: "Bad", leadAgentId: id.leadA, channelId: id.foreignChannel })).status).toBe(422);
    expect((await call("foreign", "POST", `/companies/${companyId}/org-teams`, { name: "X", leadAgentId: id.foreignAgent })).status).toBe(403);
  });

  it("2. two teams share a specialist; only each team's lead (or the board) manages its members", async () => {
    expect((await call("leadA", "POST", `/org-teams/${teamA}/members`, { agentId: id.specialist })).status).toBe(201);
    expect((await call("leadA", "POST", `/org-teams/${teamA}/members`, { agentId: id.memberA })).status).toBe(201);
    expect((await call("leadA", "POST", `/org-teams/${teamA}/members`, { agentId: id.lowTrust })).status).toBe(201);
    const shared = await call("leadB", "POST", `/org-teams/${teamB}/members`, { agentId: id.specialist });
    expect(shared.status).toBe(201);
    expect(shared.body.memberAgentIds).toEqual([id.leadB, id.specialist].sort());

    expect((await call("leadA", "POST", `/org-teams/${teamB}/members`, { agentId: id.memberA })).status).toBe(403);   // another team's lead
    expect((await call("specialist", "POST", `/org-teams/${teamA}/members`, { agentId: id.outsider })).status).toBe(403);  // member, not lead
    expect((await call("leadA", "POST", `/org-teams/${teamA}/members`, { agentId: id.specialist })).status).toBe(409);
    expect((await call("leadA", "POST", `/org-teams/${teamA}/members`, { agentId: id.foreignAgent })).status).toBe(422);
    expect((await call("leadA", "DELETE", `/org-teams/${teamA}/members/${id.leadA}`)).status).toBe(409);  // the lead stays

    // Each agent lists only its own teams; the board lists all; the shared specialist lists both.
    const ids = (r: { body: Array<{ id: string }> }) => r.body.map((t) => t.id).sort();
    expect(ids(await call("specialist", "GET", `/companies/${companyId}/org-teams`))).toEqual([teamA, teamB].sort());
    expect(ids(await call("leadA", "GET", `/companies/${companyId}/org-teams`))).toEqual([teamA]);
    expect(ids(await call("outsider", "GET", `/companies/${companyId}/org-teams`))).toEqual([]);
    expect(ids(await call("owner", "GET", `/companies/${companyId}/org-teams`))).toEqual([teamA, teamB].sort());
  });

  it("3. each team has its own objectives and projects, set by its lead", async () => {
    expect((await call("leadA", "POST", `/org-teams/${teamA}/objectives`, { goalId: id.goalA })).status).toBe(201);
    expect((await call("leadB", "POST", `/org-teams/${teamB}/objectives`, { goalId: id.goalB })).status).toBe(201);
    expect((await call("leadA", "POST", `/org-teams/${teamA}/projects`, { projectId: id.projectA })).status).toBe(201);
    expect((await call("leadB", "POST", `/org-teams/${teamB}/projects`, { projectId: id.projectB })).status).toBe(201);

    expect((await call("specialist", "POST", `/org-teams/${teamA}/objectives`, { goalId: id.goalB })).status).toBe(403);
    expect((await call("leadA", "POST", `/org-teams/${teamA}/objectives`, { goalId: id.foreignGoal })).status).toBe(422);
    expect((await call("leadA", "POST", `/org-teams/${teamA}/objectives`, { goalId: id.goalA })).status).toBe(409);
    expect((await call("leadA", "POST", `/org-teams/${teamA}/objectives`, { goalId: "nope" })).status).toBe(400);
  });

  it("4. the shared specialist sees both teams' workload (lead, objectives, open work); outsiders and other companies don't", async () => {
    const a = await workload("specialist", teamA);
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(a.body).toMatchObject({ id: teamA, leadAgentId: id.leadA, channelId: id.channel, objectives: [{ goalId: id.goalA }], projectIds: [id.projectA] });
    expect(a.body.memberAgentIds).toEqual([id.leadA, id.specialist, id.memberA, id.lowTrust].sort());
    expect(a.body.items.map((i: { id: string }) => i.id)).toContain(id.openA);
    expect(a.body.items.map((i: { id: string }) => i.id)).not.toContain(id.doneA);   // closed work is not workload

    const b = await workload("specialist", teamB);
    expect(b.status).toBe(200);
    expect(b.body).toMatchObject({ id: teamB, leadAgentId: id.leadB, channelId: null, objectives: [{ goalId: id.goalB }] });
    expect(b.body.items.map((i: { id: string }) => i.id)).toEqual([id.openB]);

    expect((await workload("memberA", teamB)).status).toBe(403);   // a member of A only
    expect((await workload("leadA", teamB)).status).toBe(403);     // another team's lead
    expect((await workload("outsider", teamA)).status).toBe(403);
    expect((await workload("foreign", teamA)).status).toBe(404);   // another company can't even see the team exists
    expect((await workload("owner", teamB)).status).toBe(200);     // the board sees every team
  });

  it("5. the channel is optional: the lead can set or clear it; members and other companies' channels cannot", async () => {
    const cleared = await call("leadA", "PATCH", `/org-teams/${teamA}`, { channelId: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.channelId).toBeNull();
    expect((await workload("specialist", teamA)).body.channelId).toBeNull();
    expect((await call("leadA", "PATCH", `/org-teams/${teamA}`, { channelId: id.channel })).status).toBe(200);
    expect((await call("specialist", "PATCH", `/org-teams/${teamA}`, { channelId: null })).status).toBe(403);
    expect((await call("leadA", "PATCH", `/org-teams/${teamA}`, { channelId: id.foreignChannel })).status).toBe(422);
  });

  it("6. responsibilities: only the owner consents to share; members see the summary; low-trust agents and the flag-off case don't", async () => {
    expect((await call("operator", "POST", `/org-teams/${teamA}/responsibilities`, { responsibilityId: id.responsibility })).status).toBe(403);  // not the owner
    expect((await call("leadA", "POST", `/org-teams/${teamA}/responsibilities`, { responsibilityId: id.responsibility })).status).toBe(403);   // not acting for the owner
    const linked = await call("owner", "POST", `/org-teams/${teamA}/responsibilities`, { responsibilityId: id.responsibility });
    expect(linked.status, JSON.stringify(linked.body)).toBe(201);
    expect((await call("owner", "POST", `/org-teams/${teamA}/responsibilities`, { responsibilityId: id.responsibility })).status).toBe(409);
    const [row] = await db.select().from(orgTeamResponsibilities).where(eq(orgTeamResponsibilities.teamId, teamA));
    expect(row?.linkedByUserId).toBe(ownerUser);   // the consenting owner is stored on the link row

    const seen = await workload("specialist", teamA);
    expect(seen.body.responsibilities).toEqual([expect.objectContaining({ id: id.responsibility, title: "Platform uptime", status: "active", health: "on_track" })]);
    expect((await workload("operator", teamA)).body.responsibilities).toHaveLength(1);   // board users are admins
    expect((await workload("specialist", teamB)).body.responsibilities).toEqual([]);    // linked to A only
    expect((await workload("lowTrust", teamA)).body.responsibilities).toEqual([]);

    await setResponsibilities(false);
    try {
      expect((await workload("specialist", teamA)).body.responsibilities).toEqual([]);
      expect((await call("owner", "DELETE", `/org-teams/${teamA}/responsibilities/${id.responsibility}`)).status).not.toBe(200);
    } finally { await setResponsibilities(true); }
  });

  it("7. consent follows the owner: after the owner changes, the link stops sharing until the new owner re-links", async () => {
    await db.update(responsibilities).set({ ownerUserId: operatorUser }).where(eq(responsibilities.id, id.responsibility));
    expect((await workload("specialist", teamA)).body.responsibilities).toEqual([]);
    expect((await workload("owner", teamA)).body.responsibilities).toEqual([]);   // hidden from the board too
    // The old owner can no longer re-share it; the new owner can.
    expect((await call("owner", "POST", `/org-teams/${teamA}/responsibilities`, { responsibilityId: id.responsibility })).status).toBe(403);
    expect((await call("operator", "POST", `/org-teams/${teamA}/responsibilities`, { responsibilityId: id.responsibility })).status).toBe(201);
    const [row] = await db.select().from(orgTeamResponsibilities)
      .where(and(eq(orgTeamResponsibilities.teamId, teamA), eq(orgTeamResponsibilities.responsibilityId, id.responsibility)));
    expect(row?.linkedByUserId).toBe(operatorUser);
    expect((await workload("specialist", teamA)).body.responsibilities).toHaveLength(1);
    // The lead (or board) can still remove a link.
    expect((await call("leadA", "DELETE", `/org-teams/${teamA}/responsibilities/${id.responsibility}`)).status).toBe(200);
    expect((await workload("specialist", teamA)).body.responsibilities).toEqual([]);
  });

  it("8. team scope never widens task privacy: a private task on a team project stays private in the workload", async () => {
    const titles = async (who: string) => ((await workload(who, teamA)).body.items as Array<{ id: string }>).map((i) => i.id);
    expect(await titles("owner")).toContain(id.privateA);          // its responsible user may read it
    expect(await titles("operator")).not.toContain(id.privateA);   // another board member may not
    expect(await titles("specialist")).not.toContain(id.privateA); // nor a team member's agent acting for that member
    expect(await titles("specialist")).toContain(id.openA);        // ordinary work is still there
  });
});
