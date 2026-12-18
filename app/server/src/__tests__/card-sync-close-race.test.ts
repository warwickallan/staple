import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issues, issueThreadInteractions } from "@paperclipai/db";
import {
  createErrorResponse,
  createHostClientHandlers,
  createRequest,
  createSuccessResponse,
  isJsonRpcRequest,
  isJsonRpcResponse,
  parseMessage,
  PLUGIN_RPC_ERROR_CODES,
  serializeMessage,
  startWorkerRpcHost,
  type JsonRpcResponse,
} from "@paperclipai/plugin-sdk";
import manifest from "../../../packages/plugins/github-card-sync/src/manifest.js";
import plugin from "../../../packages/plugins/github-card-sync/src/worker.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { buildHostServices } from "../services/plugin-host-services.js";

// GH-206: the card sync's real worker, over the real plugin RPC, against the real host and database.
const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
const repo = "warwickallan/staple";
const eventBus = { forPlugin: () => ({ emit: async () => {}, subscribe: () => {}, clear: () => {} }) } as any;

describeDb("card sync closing a card while something changes", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const stops: Array<() => Promise<void>> = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("card-sync-close-race-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterEach(async () => { for (const stop of stops.splice(0)) await stop(); });
  afterAll(async () => { await tempDb?.cleanup(); });

  async function seed() {
    const companyId = randomUUID(), agentId = randomUUID(), otherAgentId = randomUUID(), cardId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Staple", issuePrefix: `T${companyId.slice(0, 6).toUpperCase()}`, requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values([agentId, otherAgentId].map((id, index) => ({
      id, companyId, name: `Builder ${index}`, role: "engineer", status: "idle", adapterType: "process", adapterConfig: { command: "true" }, runtimeConfig: {}, permissions: {},
    })));
    await db.insert(issues).values({ id: cardId, companyId, title: "Card", description: `https://github.com/${repo}/issues/1\n`, status: "in_progress", assigneeAgentId: agentId });
    const run = (status: string, runAgentId = agentId, createdAt = new Date()) =>
      ({ id: randomUUID(), companyId, agentId: runAgentId, status, invocationSource: "assignment", contextSnapshot: { issueId: cardId }, createdAt });
    const card = async () => (await db.select().from(issues).where(eq(issues.id, cardId)))[0]!;
    return { companyId, agentId, otherAgentId, cardId, run, card };
  }

  /** Starts the worker. `beforeClose` runs once, after the sync's own checks and before the host handles its close. */
  async function startSync(companyId: string, beforeClose: () => Promise<void> = async () => {}, closedIssues = [1]) {
    const services = buildHostServices(db, "plugin-record-id", manifest.id, eventBus);
    const logs: unknown[] = [];
    let hook: (() => Promise<void>) | null = beforeClose;
    const handlers = createHostClientHandlers({
      pluginId: manifest.id,
      capabilities: manifest.capabilities,
      services: {
        ...services,
        http: { fetch: async () => ({ status: 200, statusText: "OK", headers: {}, body: JSON.stringify(closedIssues.map(number => (
          { number, title: "Merged", state: "closed", state_reason: "completed", labels: [{ name: "sync" }] }
        ))) }) },
        issues: { ...services.issues, update: async params => { const run = hook; hook = null; await run?.(); return services.issues.update(params); } },
      },
    });
    const stdin = new PassThrough(), stdout = new PassThrough(), lines = createInterface({ input: stdout });
    const pending = new Map<unknown, (response: JsonRpcResponse) => void>();
    lines.on("line", line => void (async () => {
      const message = parseMessage(line) as any;
      if (isJsonRpcResponse(message)) { pending.get(message.id)?.(message); return; }
      if (!isJsonRpcRequest(message)) { logs.push(message.params); return; }
      try {
        const handler = (handlers as any)[message.method];
        const result = await handler(message.params, { invocationScope: { companyId } });
        stdin.write(serializeMessage(createSuccessResponse(message.id, result ?? null)));
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        stdin.write(serializeMessage(createErrorResponse(message.id, typeof code === "number" ? code : -32603, (error as Error).message)));
      }
    })());
    const worker = startWorkerRpcHost({ plugin, stdin, stdout });
    const call = async (method: string, params: unknown) => {
      const id = randomUUID();
      const response = await new Promise<JsonRpcResponse>(resolve => {
        pending.set(id, resolve);
        stdin.write(serializeMessage(createRequest(method, params, id)));
      });
      if ("error" in response && response.error) throw new Error(response.error.message);
    };
    stops.push(async () => {
      await call("configChanged", { config: {}, companyId });
      worker.stop(); lines.close(); stdin.destroy(); stdout.destroy(); services.dispose();
    });
    await call("initialize", { manifest, config: {}, instanceInfo: { instanceId: "test", hostVersion: "1.0.0" }, apiVersion: 1, databaseNamespace: null });
    await call("configChanged", { config: { repo, label: "sync", company: companyId, interval: 15, dryRun: false }, companyId });
    return {
      logs,
      pass: () => call("runJob", { job: { jobKey: "sync", runId: randomUUID(), trigger: "manual", scheduledAt: new Date().toISOString() } }),
    };
  }

  it.each(["queued", "running", "scheduled_retry"])("leaves the card open when a %s run starts between the check and the close, and finishes it later", async status => {
    const { companyId, agentId, run, card } = await seed();
    const live = run(status);
    const sync = await startSync(companyId, async () => { await db.insert(heartbeatRuns).values(live); });
    await sync.pass();
    expect(await card()).toMatchObject({ status: "in_progress", assigneeAgentId: agentId });
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, live.id));
    await sync.pass();
    expect(await card()).toMatchObject({ status: "done", assigneeAgentId: agentId });
  });

  it("leaves the card open when a person takes it between the check and the close", async () => {
    const { companyId, cardId, card } = await seed();
    const sync = await startSync(companyId, async () => {
      await db.update(issues).set({ assigneeAgentId: null, assigneeUserId: "person-1" }).where(eq(issues.id, cardId));
    });
    await sync.pass();
    await sync.pass();
    expect(await card()).toMatchObject({ status: "in_progress", assigneeUserId: "person-1" });
  });

  it("sees the agent's live run behind more than 100 newer runs on the card", async () => {
    const { companyId, otherAgentId, run, card } = await seed();
    await db.insert(heartbeatRuns).values([
      run("running", undefined, new Date("2026-01-01T00:00:00Z")),
      ...Array.from({ length: 101 }, () => run("queued", otherAgentId)),
    ]);
    const sync = await startSync(companyId);
    await sync.pass();
    expect(await card()).toMatchObject({ status: "in_progress" });
  });

  it("leaves the card and its pending confirmation alone while a reviewer's run holds it", async () => {
    const { companyId, agentId, otherAgentId, cardId, run, card } = await seed();
    const review = run("running", otherAgentId);
    const interactionId = randomUUID();
    await db.insert(heartbeatRuns).values(review);
    await db.update(issues).set({ executionRunId: review.id }).where(eq(issues.id, cardId));
    await db.insert(issueThreadInteractions).values({
      id: interactionId, companyId, issueId: cardId, kind: "request_confirmation", payload: { version: 1, prompt: "Ready?" } as never,
    });
    const confirmation = async () =>
      (await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, interactionId)))[0]!;
    const before = await confirmation();
    const sync = await startSync(companyId);
    await sync.pass();
    expect(await card()).toMatchObject({ status: "in_progress", assigneeAgentId: agentId, executionRunId: review.id });
    expect(await confirmation()).toEqual(before);
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, review.id));
    await sync.pass();
    expect(await card()).toMatchObject({ status: "done" });
    expect((await confirmation()).status).not.toBe("pending");
  });

  it.each(["executionRunId", "checkoutRunId"] as const)("leaves an unassigned card open while a live run holds it through %s", async lock => {
    const { companyId, otherAgentId, cardId, run, card } = await seed();
    const holder = run("running", otherAgentId);
    await db.insert(heartbeatRuns).values(holder);
    await db.update(issues).set({ status: "todo", assigneeAgentId: null, [lock]: holder.id }).where(eq(issues.id, cardId));
    const sync = await startSync(companyId);
    await sync.pass();
    expect(await card()).toMatchObject({ status: "todo", [lock]: holder.id });
  });

  it("leaves the card open while a person holds its claim", async () => {
    const { companyId, cardId, card } = await seed();
    await db.update(issues).set({ claimHolderUserId: "person-1" }).where(eq(issues.id, cardId));
    const sync = await startSync(companyId);
    await sync.pass();
    expect(await card()).toMatchObject({ status: "in_progress", claimHolderUserId: "person-1" });
  });

  it("finishes the other cards in a pass when one is refused", async () => {
    const { companyId, agentId, run, card } = await seed();
    const nextCardId = randomUUID();
    await db.insert(issues).values({ id: nextCardId, companyId, title: "Next", description: `https://github.com/${repo}/issues/2\n`, status: "in_progress", assigneeAgentId: agentId });
    const sync = await startSync(companyId, async () => { await db.insert(heartbeatRuns).values(run("queued")); }, [1, 2]);
    await sync.pass();
    expect(await card()).toMatchObject({ status: "in_progress" });
    expect((await db.select().from(issues).where(eq(issues.id, nextCardId)))[0]).toMatchObject({ status: "done" });
  });

  it("waits for a run that is still being saved, then refuses the close", async () => {
    const { companyId, cardId, run, card } = await seed();
    const services = buildHostServices(db, "plugin-record-id", manifest.id, eventBus);
    stops.push(async () => services.dispose());
    let settled = false;
    let close!: Promise<unknown>;
    await db.transaction(async tx => {
      await tx.insert(heartbeatRuns).values(run("queued"));
      close = services.issues.update({ issueId: cardId, companyId, patch: { status: "done" }, onlyIfIdle: true })
        .then(() => null, (error: unknown) => error).finally(() => { settled = true; });
      await new Promise(resolve => setTimeout(resolve, 500));
      expect(settled).toBe(false);
    });
    expect(await close).toMatchObject({ code: PLUGIN_RPC_ERROR_CODES.ISSUE_NOT_IDLE });
    expect(await card()).toMatchObject({ status: "in_progress" });
  });

  it("changes nothing for a caller that doesn't ask for the check", async () => {
    const { companyId, cardId, run, card } = await seed();
    await db.insert(heartbeatRuns).values(run("queued"));
    const services = buildHostServices(db, "plugin-record-id", manifest.id, eventBus);
    stops.push(async () => services.dispose());
    await services.issues.update({ issueId: cardId, companyId, patch: { status: "done" } });
    expect(await card()).toMatchObject({ status: "done" });
  });
});
