import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  approvals,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  externalObjects,
  heartbeatRuns,
  issues,
  phoneDevices,
} from "@paperclipai/db";
import { phoneService } from "../services/phone.js";
import { plainTitle } from "../services/phone-happening.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
const NOW = Date.now();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(NOW - ms);

describeDb("GH-418 what's happening on the phone", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let f: Awaited<ReturnType<typeof seed>>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("staple-gh418-happening-");
    db = createDb(database.connectionString);
  }, 120_000);
  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });
  beforeEach(async () => {
    f = await seed();
  });

  async function seed() {
    const companyId = randomUUID();
    const [builder, checker] = [randomUUID(), randomUUID()];
    const owner = `user-${randomUUID()}`;
    const prefix = `H${companyId.slice(0, 5).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Happening", issuePrefix: prefix, requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values(
      [["Builder", builder], ["Checker", checker]].map(([name, id]) => ({
        id: id!, companyId, name: name!, adapterType: "process", status: "idle" as const, permissions: {},
      })),
    );
    const now = new Date();
    await db.insert(authUsers).values({ id: owner, name: "The Owner", email: `${owner}@example.test`, emailVerified: true, createdAt: now, updatedAt: now });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: owner, membershipRole: "owner", status: "active" });
    const [device] = await db
      .insert(phoneDevices)
      .values({ id: randomUUID(), companyId, deviceName: "Fold", publicKey: "a", publicKeyFingerprint: "a", decideKey: "b", decideKeyFingerprint: "b" })
      .returning();
    return { companyId, builder, checker, owner, prefix, device: device!, cards: 0 };
  }

  type Card = Partial<typeof issues.$inferInsert> & { title: string; status: string };
  async function card(values: Card) {
    f.cards += 1;
    const [row] = await db
      .insert(issues)
      .values({ companyId: f.companyId, identifier: `${f.prefix}-${f.cards}`, issueNumber: f.cards, updatedAt: ago(0), ...values })
      .returning();
    return row!;
  }

  /** The note the board leaves when a person or an agent moves a card. */
  async function moved(id: string, from: string, to: string, when: number, by: { agent?: string; person?: string } = { agent: f.builder }) {
    await db.insert(activityLog).values({
      companyId: f.companyId,
      actorType: by.agent ? "agent" : by.person ? "user" : "system",
      actorId: by.agent ?? by.person ?? "system",
      agentId: by.agent ?? null,
      action: "issue.updated",
      entityType: "issue",
      entityId: id,
      details: { status: to, _previous: { status: from } },
      createdAt: ago(when),
    });
  }

  const run = (issueId: string | null, when: number) =>
    db.insert(heartbeatRuns).values({
      companyId: f.companyId,
      agentId: f.builder,
      scopeKind: issueId ? ("issue" as const) : ("company" as const),
      issueId,
      status: "succeeded",
      finishedAt: ago(when),
    });

  const feed = () =>
    phoneService(db, { companyId: f.companyId, deploymentMode: "authenticated", now: () => NOW }).getFeed(f.device, {
      baseUrl: "https://staple.example.test",
      ownerUserId: f.owner,
    });
  const info = async () => (await feed()).info;

  it("lists cards started, sent for checking, stuck and finished, newest first, with who did it", async () => {
    const started = await card({ title: "Phone list", status: "in_progress" });
    const checking = await card({ title: "Backups", status: "in_review" });
    const stuck = await card({ title: "Port shortage", status: "blocked" });
    const done = await card({ title: "Questions", status: "done" });
    await moved(started.id, "todo", "in_progress", 1 * HOUR);
    await moved(checking.id, "in_progress", "in_review", 2 * HOUR);
    await moved(stuck.id, "in_progress", "blocked", 3 * HOUR, { agent: f.checker });
    await moved(done.id, "in_review", "done", 4 * HOUR, { person: f.owner });

    expect(await info()).toEqual([
      { id: started.id, kind: "card", title: `Builder started ${started.identifier}: Phone list`, status: "started", at: ago(1 * HOUR).toISOString(), url: `https://staple.example.test/${f.prefix}/issues/${started.identifier}` },
      { id: checking.id, kind: "card", title: `Builder sent ${checking.identifier} for checking: Backups`, status: "being checked", at: ago(2 * HOUR).toISOString(), url: `https://staple.example.test/${f.prefix}/issues/${checking.identifier}` },
      { id: stuck.id, kind: "card", title: `Checker marked ${stuck.identifier} as stuck: Port shortage`, status: "blocked", at: ago(3 * HOUR).toISOString(), url: `https://staple.example.test/${f.prefix}/issues/${stuck.identifier}` },
      { id: done.id, kind: "card", title: `The Owner finished ${done.identifier}: Questions`, status: "done", at: ago(4 * HOUR).toISOString(), url: `https://staple.example.test/${f.prefix}/issues/${done.identifier}` },
    ]);
  });

  it("shows a card once, at the moment it reached the state it is in now", async () => {
    const one = await card({ title: "Moved a lot", status: "done", startedAt: ago(30 * HOUR), completedAt: ago(5 * HOUR) });
    await moved(one.id, "todo", "in_progress", 30 * HOUR);
    await moved(one.id, "in_progress", "done", 20 * HOUR);
    await moved(one.id, "done", "in_progress", 10 * HOUR);
    await moved(one.id, "in_progress", "done", 5 * HOUR, { agent: f.checker });
    // Saved again later, still finished: not a move.
    await moved(one.id, "done", "done", 1 * HOUR);
    const list = await info();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ title: `Checker finished ${one.identifier}: Moved a lot`, at: ago(5 * HOUR).toISOString() });
  });

  it("isn't stale on a week like the one in the owner's screenshot", async () => {
    // Three runs of one build yesterday and one from eight days ago were all it showed.
    const build = await card({ title: "Old build", status: "done", completedAt: ago(26 * HOUR) });
    const older = await card({ title: "Older build", status: "done", completedAt: ago(8 * DAY) });
    await moved(build.id, "in_progress", "done", 26 * HOUR);
    await moved(older.id, "in_progress", "done", 8 * DAY);
    for (const when of [26, 27, 28]) await run(build.id, when * HOUR);
    await run(older.id, 8 * DAY);
    await run(null, 2 * HOUR);
    // Since then the work was done in chats, which leave no runs.
    const today = await card({ title: "Done in a chat", status: "done" });
    await moved(today.id, "in_progress", "done", 1 * HOUR);

    expect((await info()).map((item) => item.title)).toEqual([
      `Builder finished ${today.identifier}: Done in a chat`,
      `Builder finished ${build.identifier}: Old build`,
    ]);
  });

  it("names nobody it can't be sure of", async () => {
    const sync = async (values: Card) => {
      const row = await card({ completedAt: ago(HOUR), ...values });
      await db.insert(activityLog).values({
        companyId: f.companyId,
        actorType: "plugin",
        actorId: randomUUID(),
        action: "issue.updated",
        entityType: "issue",
        entityId: row.id,
        details: { patch: { status: "done" }, _previous: { status: "in_progress" } },
        createdAt: ago(HOUR),
      });
      return row;
    };
    const held = await sync({ title: "Closed by the sync", status: "done", assigneeAgentId: f.builder });
    const loose = await sync({ title: "Nobody's", status: "done" });
    expect((await info()).map((item) => item.title).sort()).toEqual(
      [`Builder's card ${held.identifier} is finished: Closed by the sync`, `${loose.identifier} is finished: Nobody's`].sort(),
    );
  });

  it.each([
    ["GH-418: What's happening", "What's happening"],
    ["mabel#123: When a job is missed", "When a job is missed"],
    ["#7: Backups", "Backups"],
    ["GH-9 follow-up: Backups", "Backups"],
    ["Staple App: a phone list", "Staple App: a phone list"],
    ["Release 11: what's in it", "Release 11: what's in it"],
    ["GH-9:", "GH-9:"],
  ])("shows %s as %s", async (title, plain) => {
    expect(plainTitle(title)).toBe(plain);
    const one = await card({ title, status: "done" });
    await moved(one.id, "in_progress", "done", HOUR);
    expect((await info()).map((item) => item.title)).toEqual([`Builder finished ${one.identifier}: ${plain}`]);
  });

  it("reads a finish from the task queue, and a move that left no note", async () => {
    const queued = await card({ title: "From the queue", status: "done" });
    await db.insert(activityLog).values({
      companyId: f.companyId, actorType: "agent", actorId: f.builder, agentId: f.builder, action: "issue.completed",
      entityType: "issue", entityId: queued.id, details: { claimEpoch: 1 }, createdAt: ago(HOUR),
    });
    const quiet = await card({ title: "No note", status: "blocked", blockedTransitionAt: ago(2 * HOUR) });
    expect((await info()).map((item) => [item.title, item.at])).toEqual([
      [`Builder finished ${queued.identifier}: From the queue`, ago(HOUR).toISOString()],
      [`${quiet.identifier} is stuck: No note`, ago(2 * HOUR).toISOString()],
    ]);
  });

  it("lists nothing older than a week, and is empty when nothing moved", async () => {
    // Commented on today, but finished nine days ago.
    const old = await card({ title: "Long finished", status: "done", completedAt: ago(9 * DAY), updatedAt: ago(0) });
    await moved(old.id, "in_progress", "done", 9 * DAY);
    await card({ title: "Not started", status: "todo" });
    await card({ title: "Dropped", status: "cancelled", cancelledAt: ago(HOUR) });
    await db.insert(approvals).values({
      companyId: f.companyId, type: "request_board_approval", status: "approved", payload: { kind: "release", title: "Old release" }, decidedAt: ago(9 * DAY), updatedAt: ago(9 * DAY),
    });
    await db.insert(externalObjects).values({
      companyId: f.companyId, providerKey: "github", objectType: "check_run", externalId: randomUUID(), displayTitle: "Old check", statusLabel: "passed", statusCategory: "succeeded", isTerminal: true, lastChangedAt: ago(9 * DAY),
    });
    expect(await info()).toEqual([]);
  });

  it("keeps private, hidden, chat and other companies' cards off the phone", async () => {
    const chat = { conversationAgentId: f.builder, assigneeAgentId: f.builder, conversationUserId: f.owner, conversationState: "active" as const };
    const hidden: Card[] = [
      { title: "Private", status: "in_progress", visibility: "private" },
      { title: "Private, but the owner's own", status: "in_progress", visibility: "private", createdByUserId: f.owner },
      { title: "Hidden", status: "in_progress", hiddenAt: ago(HOUR) },
      { title: "A chat", status: "in_progress", ...chat },
    ];
    for (const values of hidden) await moved((await card(values)).id, "todo", "in_progress", HOUR);
    const mine = f;
    f = await seed();
    await moved((await card({ title: "Another company", status: "in_progress" })).id, "todo", "in_progress", HOUR);
    f = mine;
    expect((await db.select().from(issues).where(eq(issues.companyId, f.companyId))).length).toBe(4);
    const everything = await feed();
    expect(everything.info).toEqual([]);
    expect(JSON.stringify(everything)).not.toMatch(/Private|Hidden|A chat|Another company/);
  });
});
