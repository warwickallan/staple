import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  companies,
  createDb,
  heartbeatRuns,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  CROSS_ISSUE_INFLUENCE_ENFORCE_AT,
  RUNLESS_ISSUE_WRITE_BURST_LIMIT,
  RUNLESS_ISSUE_WRITE_BURST_WINDOW_MS,
  observeCrossIssueInfluence,
} from "../services/cross-issue-influence-limit.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("cross-issue influence limit PostgreSQL serialization", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-cross-issue-cap-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("allows exactly one of concurrent attempts 20 and 21", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const sourceIssueId = randomUUID();
    const targetIssueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `C${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      defaultResponsibleUserId: "board-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Concurrent Coder",
      role: "engineer",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      responsibleUserId: "board-user",
      contextSnapshot: { issueId: sourceIssueId },
    });
    await db.insert(activityLog).values(
      Array.from({ length: 18 }, () => ({
        companyId,
        actorType: "agent" as const,
        actorId: agentId,
        agentId,
        runId,
        action: "issue.cross_issue_influence_observed",
        entityType: "issue",
        entityId: targetIssueId,
      })),
    );

    const input = {
      companyId,
      runId,
      agentId,
      targetIssueId,
      targetIssueIdentifier: "CAP-2",
      kind: "comment" as const,
      now: CROSS_ISSUE_INFLUENCE_ENFORCE_AT,
    };
    // A comment, a PATCH, and an issue-thread interaction resolution race for the
    // last slot of the shared budget: the row lock must let exactly one of 19/20
    // through per attempt and fail the twenty-first closed.
    const decisions = await Promise.all([
      observeCrossIssueInfluence(db, input),
      observeCrossIssueInfluence(db, { ...input, kind: "update" }),
      observeCrossIssueInfluence(db, { ...input, kind: "interaction_resolution" }),
    ]);

    expect(decisions.map((decision) => decision?.allowed).sort()).toEqual([false, true, true]);
    expect(decisions.map((decision) => decision?.count).sort((a, b) => Number(a) - Number(b)))
      .toEqual([19, 20, 21]);

    const recorded = await db
      .select({ action: activityLog.action })
      .from(activityLog)
      .where(and(eq(activityLog.companyId, companyId), eq(activityLog.runId, runId)));
    expect(recorded.filter((row) => row.action === "issue.cross_issue_influence_observed")).toHaveLength(20);
    expect(recorded.filter((row) => row.action === "issue.cross_issue_influence_cap_rejected")).toHaveLength(1);
  });

  it("serializes concurrent runless writes at the 10-minute burst limit, allows 200 writes spread over a day, and isolates per-run counters", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const sourceIssueId = randomUUID();
    const targetIssueId = randomUUID();
    const now = new Date("2026-08-12T12:00:00.000Z");
    const expiredAt = new Date(now.getTime() - RUNLESS_ISSUE_WRITE_BURST_WINDOW_MS - 1_000);

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip Burst",
      issuePrefix: `D${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      defaultResponsibleUserId: "board-user",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Chat Coder",
      role: "engineer",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      responsibleUserId: "board-user",
      contextSnapshot: { issueId: sourceIssueId },
    });
    // 142 earlier writes spread across the same day (>10 minutes ago) do not count
    // against the 10-minute burst window, while 58 recent writes leave slots 59 and 60
    // for concurrent callers (200 total writes in the day all succeed).
    await db.insert(activityLog).values([
      ...Array.from({ length: 142 }, (_, idx) => ({
        companyId,
        actorType: "agent" as const,
        actorId: agentId,
        agentId,
        runId: null,
        action: "issue.cross_issue_influence_observed",
        entityType: "issue",
        entityId: targetIssueId,
        createdAt: new Date(expiredAt.getTime() - idx * 60_000),
      })),
      ...Array.from({ length: RUNLESS_ISSUE_WRITE_BURST_LIMIT - 2 }, () => ({
        companyId,
        actorType: "agent" as const,
        actorId: agentId,
        agentId,
        runId: null,
        action: "issue.cross_issue_influence_observed",
        entityType: "issue",
        entityId: targetIssueId,
        createdAt: new Date(now.getTime() - 60_000),
      })),
    ]);

    const runlessInput = {
      companyId,
      runId: null,
      allowWithoutRun: true,
      agentId,
      targetIssueId,
      targetIssueIdentifier: "CAP-3",
      kind: "comment" as const,
      now,
    };
    const decisions = await Promise.all([
      observeCrossIssueInfluence(db, runlessInput),
      observeCrossIssueInfluence(db, { ...runlessInput, kind: "update" }),
      observeCrossIssueInfluence(db, runlessInput),
    ]);

    expect(decisions.map((decision) => decision?.allowed).sort()).toEqual([false, true, true]);
    expect(decisions.map((decision) => decision?.count).sort((a, b) => Number(a) - Number(b)))
      .toEqual([59, 60, 61]);
    expect(decisions.every((decision) => decision?.scope === "burst")).toBe(true);
    const rejected = decisions.find((decision) => decision?.allowed === false);
    expect(rejected?.retryAfterSeconds).toBe(540);

    // Refused writes do not count toward the burst, so once the oldest in-window
    // writes age past 10 minutes, the next write succeeds on its own.
    const afterWindow = new Date(now.getTime() + RUNLESS_ISSUE_WRITE_BURST_WINDOW_MS - 59_000);
    const cleared = await observeCrossIssueInfluence(db, {
      ...runlessInput,
      now: afterWindow,
    });
    expect(cleared).toMatchObject({ allowed: true, scope: "burst", count: 3, cap: 60 });

    // Exhausting the runless burst counter must not consume the heartbeat run's per-run budget.
    const runScopedDecision = await observeCrossIssueInfluence(db, {
      companyId,
      runId,
      agentId,
      targetIssueId,
      targetIssueIdentifier: "CAP-3",
      kind: "comment",
      now,
    });
    expect(runScopedDecision).toMatchObject({ allowed: true, count: 1, cap: 20 });

    const runlessRows = await db
      .select({ action: activityLog.action })
      .from(activityLog)
      .where(and(
        eq(activityLog.companyId, companyId),
        eq(activityLog.agentId, agentId),
        isNull(activityLog.runId),
      ));
    expect(runlessRows.filter((row) => row.action === "issue.cross_issue_influence_observed")).toHaveLength(201);
    expect(runlessRows.filter((row) => row.action === "issue.cross_issue_influence_cap_rejected")).toHaveLength(1);
  });
});
