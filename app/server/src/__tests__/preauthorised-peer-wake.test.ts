import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog, agentApiKeys, agents, agentWakeupRequests, authUsers, boardApiKeys, companies,
  companyMemberships, createDb, heartbeatRuns, issues, principalPermissionGrants,
} from "@paperclipai/db";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { createApp } from "../app.js";
import { heartbeatService } from "../services/heartbeat.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { createStorageService } from "../storage/service.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping preauthorised peer wake tests: ${support.reason}`);

const ADAPTER = "preauthorised_wake_fixture";
const HEARTBEAT = {
  enabled: false,
  wakeOnDemand: false,
  wakeOnAssignment: false,
  intervalSec: 0,
  maxConcurrentRuns: 1,
};
const hash = (token: string) => createHash("sha256").update(token).digest("hex");

/**
 * A granted agent may start one run for another seat. The seat's own
 * wake-on-assignment setting stays as it is, and a later automatic wake
 * does not start a second run.
 */
describePostgres("preauthorised wake of another seat", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let home: string;
  let previousHome: string | undefined;
  let previousDatabaseUrl: string | undefined;
  let server: Server | undefined;
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  let baseUrl = "";
  const started: string[] = [];
  const companyId = randomUUID();
  const userId = `wake-user-${randomUUID()}`;
  const callerId = randomUUID();
  const seatA = randomUUID();
  const seatB = randomUUID();
  const issueA = randomUUID();
  const issueB = randomUUID();
  const callerToken = `pcp_agent_${randomUUID()}`;
  const boardToken = `pcp_board_${randomUUID()}`;

  beforeAll(async () => {
    previousHome = process.env.PAPERCLIP_HOME;
    previousDatabaseUrl = process.env.DATABASE_URL;
    home = await mkdtemp(join(tmpdir(), "preauthorised-wake-"));
    process.env.PAPERCLIP_HOME = home;
    delete process.env.DATABASE_URL;
    database = await startEmbeddedPostgresTestDatabase("preauthorised-peer-wake");
    db = createDb(database.connectionString);
    registerServerAdapter({
      type: ADAPTER,
      supportsLocalAgentJwt: false,
      execute: async (input) => {
        started.push(input.runId);
        return { exitCode: 0, signal: null, timedOut: false, resultJson: {} };
      },
      testEnvironment: async () => ({
        adapterType: ADAPTER, status: "pass", checks: [], testedAt: new Date().toISOString(),
      }),
    });
    await db.insert(companies).values({
      id: companyId, name: "Preauthorised wake", issuePrefix: "PAW", defaultResponsibleUserId: userId,
    });
    await db.insert(authUsers).values({
      id: userId, name: "Board", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date(),
    });
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "owner" },
      { companyId, principalType: "agent", principalId: callerId, status: "active", membershipRole: "member" },
      { companyId, principalType: "agent", principalId: seatA, status: "active", membershipRole: "member" },
      { companyId, principalType: "agent", principalId: seatB, status: "active", membershipRole: "member" },
    ]);
    await db.insert(agents).values([
      { id: callerId, companyId, name: "Caller", adapterType: ADAPTER, status: "idle", adapterConfig: {},
        runtimeConfig: { heartbeat: HEARTBEAT } },
      { id: seatA, companyId, name: "Seat A", adapterType: ADAPTER, status: "idle", adapterConfig: {},
        runtimeConfig: { heartbeat: HEARTBEAT } },
      { id: seatB, companyId, name: "Seat B", adapterType: ADAPTER, status: "idle", adapterConfig: {},
        runtimeConfig: { heartbeat: HEARTBEAT } },
    ]);
    await db.insert(issues).values([
      { id: issueA, companyId, title: "Seat A card", status: "in_progress", assigneeAgentId: seatA,
        responsibleUserId: userId, issueNumber: 1 },
      { id: issueB, companyId, title: "Seat B card", status: "in_progress", assigneeAgentId: seatB,
        responsibleUserId: userId, issueNumber: 2 },
    ]);
    await db.insert(agentApiKeys).values({
      companyId, agentId: callerId, name: "Caller", keyHash: hash(callerToken), responsibleUserId: userId,
    });
    await db.insert(boardApiKeys).values({ userId, name: "Board", keyHash: hash(boardToken) });
    await db.insert(principalPermissionGrants).values({
      companyId, principalType: "user", principalId: userId, permissionKey: "users:manage_permissions",
      scope: null, grantedByUserId: userId,
    });

    app = await createApp(db, {
      uiMode: "none", serverPort: 0, bindHost: "127.0.0.1", allowedHostnames: ["127.0.0.1"],
      deploymentMode: "authenticated", deploymentExposure: "private", authReady: true, companyDeletionEnabled: false,
      managedPluginAutoInstall: [], storageService: createStorageService(createLocalDiskStorageProvider(home)),
      decisionServiceOptions: { wakeOriginAgent: async () => null },
    });
    await app.locals.bundledPluginsStartup;
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server!.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No HTTP test address");
    baseUrl = `http://127.0.0.1:${address.port}`;
  }, 180_000);

  afterAll(async () => {
    unregisterServerAdapter(ADAPTER);
    await app?.locals.paperclipShutdown?.();
    if (server) await new Promise<void>((resolve, reject) => server!.close((error) => error ? reject(error) : resolve()));
    await db?.$client.end({ timeout: 5 });
    await database?.cleanup();
    if (home) await rm(home, { recursive: true, force: true });
    if (previousHome === undefined) delete process.env.PAPERCLIP_HOME;
    else process.env.PAPERCLIP_HOME = previousHome;
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
  }, 60_000);

  async function post(path: string, token: string, body: Record<string, unknown>) {
    const response = await fetch(`${baseUrl}/api${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    let parsed: Record<string, unknown> | null = null;
    try { parsed = JSON.parse(text) as Record<string, unknown>; } catch { parsed = null; }
    return { status: response.status, body: parsed, text };
  }

  async function patch(path: string, token: string, body: Record<string, unknown>) {
    const response = await fetch(`${baseUrl}/api${path}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    let parsed: Record<string, unknown> | null = null;
    try { parsed = JSON.parse(text) as Record<string, unknown>; } catch { parsed = null; }
    return { status: response.status, body: parsed, text };
  }

  function wake(agentId: string, issueId: string, extra: Record<string, unknown> = {}) {
    return post(`/agents/${agentId}/wakeup`, callerToken, {
      source: "on_demand",
      triggerDetail: "manual",
      reason: "preauthorised_card",
      payload: { issueId, taskId: issueId, ...extra },
    });
  }

  async function runsFor(agentId: string) {
    return db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
  }

  async function heartbeatOf(agentId: string) {
    const [row] = await db.select({ runtimeConfig: agents.runtimeConfig }).from(agents).where(eq(agents.id, agentId));
    return row?.runtimeConfig;
  }

  async function setAgentGrant(permissionKey: string, scope: Record<string, unknown> | null) {
    await db.delete(principalPermissionGrants).where(and(
      eq(principalPermissionGrants.companyId, companyId),
      eq(principalPermissionGrants.principalType, "agent"),
      eq(principalPermissionGrants.principalId, callerId),
      eq(principalPermissionGrants.permissionKey, permissionKey),
    ));
    await db.insert(principalPermissionGrants).values({
      companyId, principalType: "agent", principalId: callerId, permissionKey, scope, grantedByUserId: userId,
    });
  }

  async function waitForTerminal(agentId: string) {
    const deadline = Date.now() + 20_000;
    let stable = 0;
    let signature = "";
    while (Date.now() < deadline) {
      const rows = await runsFor(agentId);
      const next = rows.map((row) => `${row.id}:${row.status}`).sort().join(",");
      const terminal = rows.length > 0 && rows.every((row) =>
        row.status === "succeeded" || row.status === "failed" || row.status === "cancelled" || row.status === "timed_out");
      if (terminal && next === signature) {
        stable += 1;
        if (stable >= 3) return rows;
      } else {
        stable = 0;
        signature = next;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return runsFor(agentId);
  }

  it("keeps waking another seat forbidden when there is no wake grant", async () => {
    const denied = await wake(seatA, issueA);
    expect(denied.status, denied.text).toBe(403);
    expect(denied.body).toMatchObject({ error: "Agent can only invoke itself" });

    const forged = await wake(seatA, issueA, { preauthorisedPeerWake: true });
    expect(forged.status, forged.text).toBe(403);
    expect(forged.body).toMatchObject({ error: "Agent can only invoke itself" });

    await setAgentGrant("tasks:assign", null);
    const assigned = await wake(seatA, issueA);
    expect(assigned.status, assigned.text).toBe(403);
    expect(assigned.body).toMatchObject({ error: "Agent can only invoke itself" });
    await db.delete(principalPermissionGrants).where(and(
      eq(principalPermissionGrants.principalId, callerId),
      eq(principalPermissionGrants.permissionKey, "tasks:assign"),
    ));

    expect(await runsFor(seatA)).toHaveLength(0);
    expect(await heartbeatOf(seatA)).toEqual({ heartbeat: HEARTBEAT });

    const self = await wake(callerId, issueA);
    expect(self.status, self.text).not.toBe(403);
    expect(await runsFor(callerId)).toHaveLength(0);
  }, 60_000);

  it("starts one attributed run for a named seat and does not run again", async () => {
    await setAgentGrant("agents:wake", { agentIds: [seatA] });
    const granted = await wake(seatA, issueA);
    expect(granted.status, granted.text).toBe(202);
    expect(granted.body).toMatchObject({ id: expect.any(String), agentId: seatA });

    const rows = await waitForTerminal(seatA);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: "succeeded",
      agentId: seatA,
      contextSnapshot: expect.objectContaining({ issueId: issueA, actorId: callerId }),
    });
    expect(started.filter((runId) => runId === rows[0]!.id)).toHaveLength(1);

    const [audit] = await db.select().from(activityLog).where(and(
      eq(activityLog.action, "heartbeat.invoked"),
      eq(activityLog.runId, rows[0]!.id),
    ));
    expect(audit).toMatchObject({
      actorType: "agent",
      actorId: callerId,
      agentId: callerId,
      entityType: "heartbeat_run",
      entityId: rows[0]!.id,
    });
    const [receipt] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.runId, rows[0]!.id));
    expect(receipt).toMatchObject({ requestedByActorType: "agent", requestedByActorId: callerId });
    expect(await heartbeatOf(seatA)).toEqual({ heartbeat: HEARTBEAT });

    const otherSeat = await wake(seatB, issueB);
    expect(otherSeat.status, otherSeat.text).toBe(403);
    expect(otherSeat.body).toMatchObject({ error: "Agent can only invoke itself" });
    expect(await runsFor(seatB)).toHaveLength(0);

    const followUp = await heartbeatService(db).wakeup(seatA, {
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId: issueA },
      requestedByActorType: "system",
      requestedByActorId: "system",
    });
    expect(followUp).toBeNull();
    expect(await runsFor(seatA)).toHaveLength(1);
    expect(await heartbeatOf(seatA)).toEqual({ heartbeat: HEARTBEAT });
  }, 60_000);

  it("lets a company-wide grant from the existing permissions route wake any seat", async () => {
    const saved = await patch(`/agents/${callerId}/permission-grants`, boardToken, {
      permissionKey: "agents:wake",
      enabled: true,
    });
    expect(saved.status, saved.text).toBe(200);
    const [grant] = await db.select().from(principalPermissionGrants).where(and(
      eq(principalPermissionGrants.principalId, callerId),
      eq(principalPermissionGrants.permissionKey, "agents:wake"),
    ));
    expect(grant?.scope ?? null).toBeNull();

    const granted = await wake(seatB, issueB);
    expect(granted.status, granted.text).toBe(202);
    const rows = await waitForTerminal(seatB);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "succeeded", agentId: seatB });
    expect(started.filter((runId) => runId === rows[0]!.id)).toHaveLength(1);
    const [audit] = await db.select().from(activityLog).where(and(
      eq(activityLog.action, "heartbeat.invoked"),
      eq(activityLog.runId, rows[0]!.id),
    ));
    expect(audit).toMatchObject({ actorType: "agent", actorId: callerId, agentId: callerId });
    expect(await heartbeatOf(seatB)).toEqual({ heartbeat: HEARTBEAT });
    expect(await runsFor(seatA)).toHaveLength(1);
  }, 60_000);
});
