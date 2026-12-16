// Staple (GH-9): a server restart or an interrupted start-up has its own Paperclip limit, so resuming after one
// does not spend an event wake's one automatic follow-up. An ordinary failure still does.
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { isAutomaticFollowUp } from "../automatic-follow-up.js";
import { SERVER_RESTART_RETRY_MAX_ATTEMPTS } from "../services/execution-recovery-attempt.js";
import { heartbeatService } from "../services/heartbeat.js";

// Paperclip gives every plain retry this wake reason, whatever the specific retry reason is.
const GENERIC = "transient_failure_retry";

describe("which retries spend the one follow-up", () => {
  it.each(["server_restart", "interrupted_preparation", "storage_unavailable_wait", "runtime_update_wait"])(
    "does not count %s, even under the generic retry wake", retryReason => {
      expect(isAutomaticFollowUp({ wakeReason: GENERIC, retryReason })).toBe(false);
    },
  );

  it.each(["transient_failure", "max_turns_continuation", "workspace_busy", "unknown_reason", undefined])(
    "still counts %s under the generic retry wake", retryReason => {
      expect(isAutomaticFollowUp({ wakeReason: GENERIC, retryReason })).toBe(true);
    },
  );

  it("still counts a specific follow-up wake, whatever its retry reason", () => {
    expect(isAutomaticFollowUp({ wakeReason: "missing_issue_comment", retryReason: "server_restart" })).toBe(true);
  });
});

const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("follow-ups after a server restart", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const now = new Date("2026-04-20T12:00:00.000Z");
  const interrupted = { status: "interrupted", errorCode: "server_shutdown_interrupted", finishedAt: now,
    resultJson: { conversationContinuation: "continue_conversation_v1" } };
  const failed = { status: "failed", errorCode: "adapter_failed", finishedAt: now,
    resultJson: { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } } };

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("heartbeat-restart-follow-up-");
    db = createDb(temporary.connectionString);
  }, 60_000);
  afterAll(async () => { await temporary?.cleanup(); });

  async function seed() {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
    const prefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Restart", issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "responsible-user" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", status: "active",
      adapterType: "claude_local", adapterConfig: {}, permissions: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "assignment",
      triggerDetail: "system", contextSnapshot: { issueId, wakeReason: "issue_assigned" }, createdAt: now, updatedAt: now,
      ...interrupted });
    await db.insert(issues).values({ id: issueId, companyId, title: "Survive restarts", status: "in_progress",
      priority: "medium", responsibleUserId: "responsible-user", assigneeAgentId: agentId, executionRunId: runId,
      executionAgentNameKey: "worker", executionLockedAt: now, issueNumber: 1, identifier: `${prefix}-1` });
    await db.update(heartbeatRuns).set({ issueId }).where(eq(heartbeatRuns.id, runId));
    return { companyId, runId };
  }

  /** Ends a run the given way, then asks a freshly started server for its automatic successor. */
  async function retryAfter(runId: string, ending: typeof interrupted | typeof failed) {
    await db.update(heartbeatRuns).set(ending).where(eq(heartbeatRuns.id, runId));
    return heartbeatService(db).scheduleBoundedRetry(runId, { now, random: () => 0 });
  }
  async function successorAfter(runId: string, ending: typeof interrupted | typeof failed, expected: Record<string, unknown>) {
    const result = await retryAfter(runId, ending);
    expect(result).toMatchObject({ outcome: "scheduled", run: expected });
    if (result.outcome !== "scheduled") throw new Error("Expected a successor");
    return result.run.id;
  }
  const runsOf = (companyId: string) => db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId));

  it("resumes the agent again after a second restart", async () => {
    const f = await seed();
    const first = await successorAfter(f.runId, interrupted, { scheduledRetryReason: "server_restart", scheduledRetryAttempt: 1 });
    await successorAfter(first, interrupted, { scheduledRetryReason: "server_restart", scheduledRetryAttempt: 2 });
    expect(await runsOf(f.companyId)).toHaveLength(3);
  });

  it("gives an ordinary failure after a restart one follow-up, not two", async () => {
    const f = await seed();
    const resumed = await successorAfter(f.runId, interrupted, { scheduledRetryReason: "server_restart" });
    const followUp = await successorAfter(resumed, failed, { scheduledRetryReason: "transient_failure" });
    expect(await retryAfter(followUp, failed)).toMatchObject({ outcome: "not_scheduled", reason: "automatic_follow_up_limit" });
    expect(await runsOf(f.companyId)).toHaveLength(3);
  });

  it("stops a restart loop at Paperclip's own limit", async () => {
    const f = await seed();
    expect(SERVER_RESTART_RETRY_MAX_ATTEMPTS).toBe(6);
    let runId: string = f.runId;
    for (let attempt = 1; attempt <= SERVER_RESTART_RETRY_MAX_ATTEMPTS; attempt += 1) {
      runId = await successorAfter(runId, interrupted, { scheduledRetryReason: "server_restart", scheduledRetryAttempt: attempt });
    }
    expect(await retryAfter(runId, interrupted)).toMatchObject({ outcome: "retry_exhausted", maxAttempts: SERVER_RESTART_RETRY_MAX_ATTEMPTS });
    expect(await runsOf(f.companyId)).toHaveLength(SERVER_RESTART_RETRY_MAX_ATTEMPTS + 1);
  });
});
