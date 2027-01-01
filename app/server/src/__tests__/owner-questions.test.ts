import { createHash, generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  approvals,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueComments,
  issueQuestionResponseDeliveries,
  issueThreadInteractions,
  issues,
  phoneDevices,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { approvalRoutes } from "../routes/approvals.js";
import { ownerQuestionRoutes, phoneBoardRoutes, phoneBodyParser, phoneClientRoutes } from "../routes/phone.js";
import { approvalService } from "../services/approvals.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { looksAlike } from "../services/owner-questions.js";
import { parseP256PublicKey } from "../services/phone-crypto.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

describe("GH-409 which questions look the same", () => {
  it("sees the same question in other words' order, case and punctuation", () => {
    expect(looksAlike("Can Release 11 go live tonight?", "can release 11 go live tonight")).toBe(true);
    expect(looksAlike("Should the nightly backup move to the new disk?", "Move the nightly backup to the new disk now?")).toBe(true);
  });
  it("keeps different questions apart", () => {
    expect(looksAlike("Can Release 11 go live tonight?", "Which colour should the widget be?")).toBe(false);
    expect(looksAlike("Can Release 11 go live?", "Should the nightly backup move to the new disk?")).toBe(false);
  });
});

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;
const NOW = Date.now();

function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return { privateKey, spki: publicKey.export({ format: "der", type: "spki" }).toString("base64") };
}

const ASK = {
  question: "Can Release 11 go live tonight?",
  choices: [{ label: "Yes, tonight", detail: "Staple is down for about two minutes." }, { label: "Wait until Monday" }],
  pick: 1,
  because: "Every check has passed and the way back is ready.",
};

describeDb("GH-409 questions for the owner, both ways", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let f: Awaited<ReturnType<typeof seed>>;
  let clock = NOW;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("staple-gh409-questions-");
    db = createDb(database.connectionString);
  }, 120_000);
  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });
  beforeEach(async () => {
    f = await seed();
  });

  function app(actor: Express.Request["actor"]) {
    const server = express();
    server.use("/api/phone", phoneBodyParser);
    server.use((req, res, next) => (req.path.startsWith("/api/phone/") ? next() : express.json()(req, res, next)));
    server.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
    server.use(
      "/api",
      phoneClientRoutes(db, {
        companyId: f?.companyId,
        deploymentMode: "authenticated",
        deploymentExposure: "private",
        publicBaseUrl: "https://staple.example.test",
        now: () => clock,
      }),
    );
    server.use("/api", ownerQuestionRoutes(db));
    server.use("/api", phoneBoardRoutes(db, { deploymentExposure: "private" }));
    server.use("/api", approvalRoutes(db));
    server.use(errorHandler);
    return server;
  }
  const none = { type: "none", source: "none" } as Express.Request["actor"];
  const as = (agentId: string, more: object = {}) =>
    app({ type: "agent", agentId, companyId: f.companyId, source: "agent_key", ...more } as Express.Request["actor"]);

  async function seed() {
    const companyId = randomUUID();
    const [asker, other, assignee] = [randomUUID(), randomUUID(), randomUUID()];
    const [card, second, secret] = [randomUUID(), randomUUID(), randomUUID()];
    const owner = `user-${randomUUID()}`;
    const prefix = `Q${companyId.slice(0, 5).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Questions", issuePrefix: prefix, requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values(
      [["Asker", asker], ["Other", other], ["Assignee", assignee]].map(([name, id]) => ({
        id: id!, companyId, name: name!, adapterType: "process", status: "idle" as const, permissions: {},
      })),
    );
    await db.insert(issues).values([
      { id: card, companyId, identifier: `${prefix}-1`, issueNumber: 1, title: "Release 11", status: "todo", assigneeAgentId: assignee },
      { id: second, companyId, identifier: `${prefix}-2`, issueNumber: 2, title: "Backups", status: "todo" },
      { id: secret, companyId, identifier: `${prefix}-3`, issueNumber: 3, title: "Private card", status: "todo", visibility: "private", createdByUserId: owner },
    ]);
    const now = new Date();
    await db.insert(authUsers).values({ id: owner, name: "The Owner", email: `${owner}@example.test`, emailVerified: true, createdAt: now, updatedAt: now });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: owner, membershipRole: "owner", status: "active" });
    return { companyId, asker, other, assignee, card, second, secret, owner };
  }

  async function phone() {
    const feedKey = keyPair();
    const decideKey = keyPair();
    const server = app(none);
    const paired = await request(server).post("/api/phone/pair").send({ deviceName: "Fold", publicKey: feedKey.spki, decideKey: decideKey.spki });
    expect(paired.status).toBe(201);
    const deviceId = paired.body.deviceId as string;
    const [row] = await db.select().from(phoneDevices).where(eq(phoneDevices.id, deviceId));
    await approvalService(db).approve(row!.approvalId!, f.owner, "Mine");
    const signed = (key: KeyObject, method: string, path: string, body = "") => {
      const time = String(Math.floor(clock / 1000));
      const hash = createHash("sha256").update(body).digest("hex");
      return {
        "X-Staple-Device": deviceId,
        "X-Staple-Time": time,
        "X-Staple-Signature": sign("sha256", Buffer.from(`${method}\n${path}\n${time}\n${hash}`), key).toString("base64"),
      };
    };
    return {
      async feed() {
        clock += 1000;
        const res = await request(server).get("/api/phone/feed").set(signed(feedKey.privateKey, "GET", "/api/phone/feed"));
        expect(res.status).toBe(200);
        return res.body.questions as Array<Record<string, any>>;
      },
      answer(body: object, key: "decide" | "feed" = "decide") {
        clock += 1000;
        const text = JSON.stringify(body);
        return request(server)
          .post("/api/phone/answer")
          .set("Content-Type", "application/json")
          .set(signed((key === "decide" ? decideKey : feedKey).privateKey, "POST", "/api/phone/answer", text))
          .send(text);
      },
      screenAnswer(body: object) {
        clock += 1000;
        const text = JSON.stringify(body);
        return request(server)
          .post("/api/phone/screen/answer")
          .set("Content-Type", "application/json")
          .set(signed(decideKey.privateKey, "POST", "/api/phone/screen/answer", text))
          .send(text);
      },
    };
  }
  const ask = (body: object = ASK, card = f.card, agentId = f.asker) => request(as(agentId)).post(`/api/issues/${card}/owner-questions`).send(body);
  const waiting = async (agentId = f.asker) =>
    (await request(as(agentId)).get(`/api/companies/${f.companyId}/owner-questions`)).body.questions as Array<Record<string, any>>;

  it("puts a question on a card with the choices, the pick, the reason and who asked", async () => {
    const neededBy = new Date(Date.now() + 3_600_000).toISOString();
    const res = await ask({ ...ASK, neededBy });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ state: "open", question: ASK.question, because: ASK.because, neededBy, askedBy: { id: f.asker, name: "Asker" }, private: false });
    expect(res.body.choices.map((c: { label: string; pick: boolean }) => [c.label, c.pick])).toEqual([["Yes, tonight", true], ["Wait until Monday", false]]);
    const [row] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, res.body.id));
    expect(row).toMatchObject({ kind: "ask_user_questions", status: "pending", effectiveResolverPolicy: "human_only", sourceRunId: null, createdByAgentId: f.asker });
  });

  it.each([
    ["one choice", { choices: [ASK.choices[0]] }],
    ["five choices", { choices: ["a", "b", "c", "d", "e"].map((label) => ({ label })) }],
    ["no pick", { pick: undefined }],
    ["a pick that isn't there", { pick: 3 }],
    ["no reason", { because: undefined }],
    ["two choices the same", { choices: [{ label: "Yes" }, { label: "yes" }] }],
    ["a deadline already gone", { neededBy: "2020-01-01T00:00:00Z" }],
    ["a name to ask as", { askedBy: "Someone else" }],
  ])("refuses a question with %s, and saves nothing", async (_name, change) => {
    expect((await ask({ ...ASK, ...change })).status).toBe(400);
    expect(await waiting()).toEqual([]);
  });

  it("only takes a question from an agent's own key outside a run", async () => {
    const url = `/api/issues/${f.card}/owner-questions`;
    expect((await request(as(f.asker, { source: "agent_jwt" })).post(url).send(ASK)).status).toBe(403);
    expect((await request(as(f.asker, { runId: randomUUID() })).post(url).send(ASK)).status).toBe(403);
    expect((await request(app({ type: "board", userId: f.owner, companyIds: [f.companyId], source: "session" } as Express.Request["actor"])).post(url).send(ASK)).status).toBe(403);
    expect((await request(as(f.asker, { companyId: randomUUID() })).post(url).send(ASK)).status).toBe(404);
    expect(await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.companyId, f.companyId))).toEqual([]);
  });

  it("can't ask on a card the agent can't see, and doesn't say it exists", async () => {
    const res = await ask(ASK, f.secret);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "Issue not found" });
    expect(await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, f.secret))).toEqual([]);
  });

  it.each(["askedBy", "agentId", "createdByAgentId", "addresseeAgentId"])("can't ask in another agent's name with %s", async (field) => {
    expect((await ask({ ...ASK, [field]: f.other })).status).toBe(400);
    const mine = (await ask()).body;
    expect(mine.askedBy).toEqual({ id: f.asker, name: "Asker" });
  });

  it("wakes nobody and changes nothing else on the card, when asking or when withdrawing", async () => {
    const card = async () => {
      const [{ updatedAt: _touched, ...rest }] = (await db.select().from(issues).where(eq(issues.id, f.card))) as [typeof issues.$inferSelect];
      return rest;
    };
    const before = await card();
    const id = (await ask()).body.id;
    expect(await card()).toEqual(before);
    expect((await request(as(f.asker)).post(`/api/issues/${f.card}/owner-questions/${id}/withdraw`).send({ reason: "Settled" })).status).toBe(200);
    expect(await card()).toEqual(before);
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, f.companyId))).toEqual([]);
    expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, f.companyId))).toEqual([]);
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, f.card))).toEqual([]);
  });

  it("still lists a question too long or too odd for the phone, for the board, and takes no answer to it", async () => {
    const ids: string[] = [];
    for (const question of ["Is the first one readable?", "Which disk should backups use?", "Who leads phone testing next week?"]) {
      ids.push((await ask({ ...ASK, question })).body.id);
    }
    const [row] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, ids[1]!));
    const long = structuredClone(row!.payload) as any;
    long.questions[0].prompt = long.questionSet.questions[0].prompt = "Long. ".repeat(2000);
    await db.update(issueThreadInteractions).set({ payload: long }).where(eq(issueThreadInteractions.id, ids[1]!));
    await db.update(issueThreadInteractions).set({ payload: { version: 1 } as any }).where(eq(issueThreadInteractions.id, ids[2]!));
    const p = await phone();
    const feed = await p.feed();
    expect(feed.map((q) => [q.id, q.canAnswer])).toEqual([[ids[0], true], [ids[1], false], [ids[2], false]]);
    expect(feed[1]!.question.length).toBeLessThan(500);
    expect(feed.every((q) => q.url.startsWith("https://staple.example.test/"))).toBe(true);
    expect((await p.answer({ id: ids[1], wording: feed[1]!.wording, words: "Yes" })).status).toBe(422);
  });

  it("shows a question like it before adding another, and then the first answer", async () => {
    const first = (await ask()).body;
    const again = await ask({ ...ASK, question: "Can Release 11 go live tonight, please?" }, f.second, f.other);
    expect(again.status).toBe(409);
    expect(again.body.alike).toMatchObject([{ id: first.id, state: "open", askedBy: { name: "Asker" } }]);
    const p = await phone();
    const [shown] = await p.feed();
    expect((await p.answer({ id: first.id, wording: shown!.wording, choice: "choice_2" })).status).toBe(200);
    const later = await ask({ ...ASK, question: "Can Release 11 go live tonight, please?" }, f.second, f.other);
    expect(later.status).toBe(409);
    expect(later.body.alike).toMatchObject([{ id: first.id, state: "answered", answer: { words: "Wait until Monday", by: "The Owner" } }]);
    expect((await ask({ ...ASK, question: "Can Release 11 go live tonight, please?", seen: [first.id] }, f.second, f.other)).status).toBe(201);
  });

  it("keeps two open questions from one agent on one card, whoever asks next and however", async () => {
    const one = (await ask()).body;
    const two = (await ask({ ...ASK, question: "Which disk should the nightly backup use?" })).body;
    await issueThreadInteractionService(db).create(
      { id: f.card, companyId: f.companyId },
      { kind: "ask_user_questions", payload: { version: 1, questions: [{ id: "q", prompt: "Something ordinary?", selectionMode: "single", options: [{ id: "y", label: "Yes" }] }] } },
      { agentId: f.asker },
    );
    expect((await waiting()).filter((q) => q.state === "open").map((q) => q.id).sort()).toEqual([one.id, two.id].sort());
  });

  it("lists every open question on the phone, the soonest deadline first, then the longest waiting", async () => {
    const plain = (await ask()).body.id;
    const later = (await ask({ ...ASK, question: "Which disk should the nightly backup use?", neededBy: new Date(Date.now() + 9e6).toISOString() })).body.id;
    const soon = (await ask({ ...ASK, question: "Who should lead the phone testing?", neededBy: new Date(Date.now() + 3e6).toISOString() })).body.id;
    const feed = await (await phone()).feed();
    expect(feed.map((q) => q.id)).toEqual([soon, later, plain]);
    expect(feed[0]).toMatchObject({ askedBy: "Asker", canAnswer: true, ownWords: true, cardTitle: "Release 11" });
    expect(feed[0]!.url).toContain("https://staple.example.test/");
  });

  it("saves the owner's own words exactly, wakes nobody, and hands them to the asker until they act", async () => {
    const id = (await ask()).body.id;
    const p = await phone();
    const words = "  Not tonight.\nUse C:\\new\\table first, then ask me again\n";
    expect((await p.answer({ id, wording: (await p.feed())[0]!.wording, words })).status).toBe(200);
    expect(await p.feed()).toEqual([]);
    expect(await waiting()).toMatchObject([{ id, state: "answered", actedOn: null, answer: { choice: null, words, by: "The Owner" } }]);
    // The card's assignee didn't ask, so the answer must not start a run for them.
    expect(await db.select().from(issueQuestionResponseDeliveries).where(eq(issueQuestionResponseDeliveries.interactionId, id))).toEqual([]);

    const acted = `/api/issues/${f.card}/owner-questions/${id}/acted-on`;
    expect((await request(as(f.other)).post(acted).send({ did: "Not mine" })).status).toBe(403);
    expect(await waiting()).toHaveLength(1);
    for (const _ of [1, 2]) expect((await request(as(f.asker)).post(acted).send({ did: "Moved the table first" })).status).toBe(200);
    expect(await waiting()).toEqual([]);
    const log = await db.select().from(activityLog).where(eq(activityLog.companyId, f.companyId));
    expect(log.filter((row) => row.action === "issue.owner_question_acted_on")).toHaveLength(1);
    expect(log.find((row) => row.action === "issue.thread_interaction_answered")?.details).toMatchObject({ via: "phone", interactionId: id });
  });

  it("saves one answer only: a resend is the same answer, a different one is refused", async () => {
    const id = (await ask()).body.id;
    const p = await phone();
    const wording = (await p.feed())[0]!.wording;
    expect((await p.answer({ id, wording, choice: "choice_1" })).status).toBe(200);
    expect((await p.answer({ id, wording, choice: "choice_1" })).status).toBe(200);
    const other = await p.answer({ id, wording, choice: "choice_2" });
    expect(other.status).toBe(409);
    expect(other.body.error).toContain("already answered");
    expect((await waiting())[0]!.answer.words).toBe("Yes, tonight");
  });

  it("two answers at the same moment save one", async () => {
    const id = (await ask()).body.id;
    const p = await phone();
    const wording = (await p.feed())[0]!.wording;
    const sent = await Promise.all([p.answer({ id, wording, choice: "choice_1" }), p.answer({ id, wording, choice: "choice_2" })]);
    expect(sent.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it("saves nothing when the wording changed, the choice isn't one, or the wrong key signed", async () => {
    const id = (await ask()).body.id;
    const p = await phone();
    const wording = (await p.feed())[0]!.wording;
    expect((await p.answer({ id, wording, choice: "choice_9" })).status).toBe(400);
    expect((await p.answer({ id, wording })).status).toBe(400);
    expect((await p.answer({ id, wording, words: "  \n" })).status).toBe(400);
    expect((await p.answer({ id, wording, choice: "choice_1", words: "Both" })).status).toBe(400);
    expect((await p.answer({ id, wording, choice: "choice_1" }, "feed")).status).toBe(401);
    const [row] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, id));
    const payload = structuredClone(row!.payload) as any;
    payload.questions[0].prompt = payload.questionSet.questions[0].prompt = "Can Release 11 go live and delete the old one?";
    await db.update(issueThreadInteractions).set({ payload }).where(eq(issueThreadInteractions.id, id));
    const res = await p.answer({ id, wording, choice: "choice_1" });
    expect(res.status).toBe(409);
    expect(res.body.error).toContain("changed");
    expect((await waiting())[0]!.state).toBe("open");
  });

  it("an agent can never answer, even with a run", async () => {
    const id = (await ask()).body.id;
    // Its own key opens no way in: the answer address takes only the phone's signature, and these addresses take no answer.
    const wording = "0".repeat(64);
    expect((await request(as(f.asker)).post("/api/phone/answer").send({ id, wording, choice: "choice_1" })).status).toBeGreaterThanOrEqual(400);
    expect((await request(as(f.asker)).post(`/api/issues/${f.card}/owner-questions/${id}/answer`).send({ choice: "choice_1" })).status).toBe(404);
    expect((await request(as(f.asker)).post(`/api/issues/${f.card}/owner-questions/${id}/acted-on`).send({ did: "Yes", answer: "choice_1" })).status).toBe(400);
    await expect(
      issueThreadInteractionService(db).answerQuestions(
        { id: f.card, companyId: f.companyId },
        id,
        { answers: [{ questionId: "owner_question", optionIds: ["choice_1"] }] },
        { agentId: f.other, runId: randomUUID() },
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect((await waiting())[0]!.state).toBe("open");
  });

  it("a withdrawn question leaves the phone; only its asker can withdraw it", async () => {
    const id = (await ask()).body.id;
    const url = `/api/issues/${f.card}/owner-questions/${id}/withdraw`;
    expect((await request(as(f.other)).post(url).send({ reason: "Not mine" })).status).toBe(403);
    expect((await request(as(f.asker)).post(url).send({ reason: "Settled another way" })).status).toBe(200);
    const p = await phone();
    expect(await p.feed()).toEqual([]);
    expect(await waiting()).toEqual([]);
  });

  it("tells the asker when the card was finished before anyone answered", async () => {
    const id = (await ask()).body.id;
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, f.card));
    expect(await (await phone()).feed()).toEqual([]);
    expect(await waiting()).toMatchObject([{ id, state: "closed", answer: null }]);
    expect((await waiting())[0]!.why).toContain("finished");
  });

  it("tells the asker when the question was put aside on the board", async () => {
    const id = (await ask()).body.id;
    await db.update(issueThreadInteractions).set({ dismissedAt: new Date() }).where(eq(issueThreadInteractions.id, id));
    expect(await (await phone()).feed()).toEqual([]);
    expect(await waiting()).toMatchObject([{ id, state: "closed", answer: null, why: "It was put aside without an answer." }]);
  });

  const withdraw = (id: string) => request(as(f.asker)).post(`/api/issues/${f.card}/owner-questions/${id}/withdraw`).send({ reason: "Not now" });
  const putAside = (id: string) => db.update(issueThreadInteractions).set({ dismissedAt: new Date() }).where(eq(issueThreadInteractions.id, id));
  const closeThenReopen = async (status: "done" | "cancelled") => {
    await db.update(issues).set({ status }).where(eq(issues.id, f.card));
    await issueThreadInteractionService(db).expirePendingInteractionsForTerminalIssue({ id: f.card, companyId: f.companyId, status });
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, f.card));
  };

  it.each([
    ["was withdrawn", withdraw],
    ["was put aside", putAside],
    ["ended with its finished card, now reopened", () => closeThenReopen("done")],
    ["ended with its cancelled card, now reopened", () => closeThenReopen("cancelled")],
  ])("GH-414 asks again as a new open question after the first %s, however often", async (_name, end) => {
    const ids = [(await ask()).body.id as string];
    for (let time = 0; time < 2; time++) {
      await end(ids.at(-1)!);
      const again = await ask();
      expect(again.status).toBe(201);
      expect(again.body.state).toBe("open");
      expect(ids).not.toContain(again.body.id);
      ids.push(again.body.id);
    }
    expect((await (await phone()).feed()).map((q) => q.id)).toEqual([ids.at(-1)]);
    expect((await waiting()).filter((q) => q.state === "open").map((q) => q.id)).toEqual([ids.at(-1)]);
  });

  it("GH-414 the same request sent twice while it's open is one question, the first time and after an ending", async () => {
    const open = async () => (await waiting()).filter((q) => q.state === "open");
    for (let time = 0; time < 2; time++) {
      const sent = await Promise.all([ask(), ask()]);
      const [only, ...more] = await open();
      expect(more).toEqual([]);
      // Whichever comes second is given the same question, or shown that it is already open.
      for (const res of sent) expect(res.status === 201 ? res.body.id : res.body.alike[0].id).toBe(only!.id);
      expect((await ask()).status).toBe(409);
      expect(await open()).toHaveLength(1);
      await withdraw(only!.id);
    }
  });

  it("GH-414 never says a question was asked when it has already ended", async () => {
    // As if someone put it aside in the moment between saving it and reading it back.
    await db.execute(sql`create function gh414_end() returns trigger language plpgsql as $$ begin new.dismissed_at := now(); return new; end $$`);
    await db.execute(sql`create trigger gh414_end before insert on issue_thread_interactions for each row execute function gh414_end()`);
    try {
      const res = await ask();
      expect(res.status).toBe(409);
      expect(res.body.error).toContain("Ask it again");
    } finally {
      await db.execute(sql`drop trigger gh414_end on issue_thread_interactions`);
      await db.execute(sql`drop function gh414_end()`);
    }
    expect((await ask()).body.state).toBe("open");
  });

  it("refuses to mark an open question as acted on", async () => {
    const id = (await ask()).body.id;
    expect((await request(as(f.asker)).post(`/api/issues/${f.card}/owner-questions/${id}/acted-on`).send({ did: "Went ahead" })).status).toBe(409);
  });

  describe("answers saved on a screen", () => {
    const SMALL = { ...ASK, question: "Which colour should the shed door be?", choices: [{ label: "Blue" }, { label: "Green" }], ordinary: true };

    async function screen({ approve = true } = {}) {
      const key = keyPair();
      const server = app(none);
      const paired = await request(server).post("/api/phone/screen/pair").send({ screenName: "JARVIS's screen", publicKey: key.spki });
      expect(paired.status).toBe(201);
      const deviceId = paired.body.deviceId as string;
      const [row] = await db.select().from(phoneDevices).where(eq(phoneDevices.id, deviceId));
      if (approve) await approvalService(db).approve(row!.approvalId!, f.owner, "Mine");
      const send = (method: "get" | "post", path: string, body?: object) => {
        clock += 1000;
        const text = body ? JSON.stringify(body) : "";
        const time = String(Math.floor(clock / 1000));
        const hash = createHash("sha256").update(text).digest("hex");
        const req = request(server)[method](path).set({
          "X-Staple-Device": deviceId,
          "X-Staple-Time": time,
          "X-Staple-Signature": sign("sha256", Buffer.from(`${method.toUpperCase()}\n${path}\n${time}\n${hash}`), key.privateKey).toString("base64"),
        });
        return body ? req.set("Content-Type", "application/json").send(text) : req;
      };
      return { deviceId, row: row!, send, answer: (body: object) => send("post", "/api/phone/screen/answer", body) };
    }
    const board = () => app({ type: "board", userId: f.owner, companyIds: [f.companyId], source: "session" } as Express.Request["actor"]);
    const open = async () => (await waiting()).filter((q) => q.state === "open").map((q) => q.id);
    const wordingOf = async (id: string) => (await (await phone()).feed()).find((q) => q.id === id)!.wording as string;

    it("saves a pressed choice to an ordinary question, once, and says which screen it came through", async () => {
      const id = (await ask(SMALL)).body.id;
      const wording = await wordingOf(id);
      const s = await screen();
      expect((await s.answer({ id, wording, choice: "choice_1" })).status).toBe(200);
      expect((await s.answer({ id, wording, choice: "choice_1" })).status).toBe(200);
      expect((await s.answer({ id, wording, choice: "choice_2" })).status).toBe(409);
      expect(await waiting()).toMatchObject([{ id, state: "answered", ordinary: true, answer: { choice: "choice_1", words: "Blue", by: "The Owner", through: "JARVIS's screen" } }]);
      const log = (await db.select().from(activityLog).where(eq(activityLog.companyId, f.companyId))).filter((row) => row.action === "issue.thread_interaction_answered");
      expect(log).toHaveLength(1);
      expect(log[0]!.details).toMatchObject({ via: "answer-screen", phoneDeviceId: s.deviceId });
      const [saved] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, id));
      expect((saved!.result as any).summaryMarkdown).toBe("Saved through JARVIS's screen.");
    });

    it("an answer from the phone names no screen", async () => {
      const id = (await ask(SMALL)).body.id;
      const p = await phone();
      expect((await p.answer({ id, wording: (await p.feed())[0]!.wording, choice: "choice_1" })).status).toBe(200);
      expect((await waiting())[0]!.answer.through).toBeNull();
    });

    it("the server refuses a question nobody marked as ordinary, and answers for one on a private card as if it weren't there", async () => {
      const id = (await ask()).body.id;
      const wording = await wordingOf(id);
      const s = await screen();
      const refused = await s.answer({ id, wording, choice: "choice_1" });
      expect(refused.status).toBe(403);
      expect(refused.body.error).toContain("Staple App");
      expect(await open()).toEqual([id]);
      await db.update(issues).set({ visibility: "private", createdByUserId: f.owner }).where(eq(issues.id, f.card));
      const [row] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, id));
      const payload = structuredClone(row!.payload) as any;
      payload.ownerQuestion.ordinary = true;
      await db.update(issueThreadInteractions).set({ payload }).where(eq(issueThreadInteractions.id, id));
      const absent = await s.answer({ id: randomUUID(), wording, choice: "choice_1" });
      expect(absent.status).toBe(404);
      const reply = (res: typeof absent) => ({ status: res.status, type: res.headers["content-type"], length: res.headers["content-length"], body: res.text });
      // Marked ordinary or not, right wording or not, a choice that's there or not: nothing tells it apart.
      for (const ordinary of [true, undefined]) {
        payload.ownerQuestion.ordinary = ordinary;
        await db.update(issueThreadInteractions).set({ payload }).where(eq(issueThreadInteractions.id, id));
        for (const body of [{ wording, choice: "choice_1" }, { wording: "0".repeat(64), choice: "choice_1" }, { wording, choice: "choice_9" }]) {
          expect(reply(await s.answer({ id, ...body }))).toEqual(reply(absent));
        }
      }
      expect((await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, id)))[0]!.status).toBe("pending");
    });

    it("saves nothing for words it heard, a choice that isn't there, or wording that has changed", async () => {
      const id = (await ask(SMALL)).body.id;
      const wording = await wordingOf(id);
      const s = await screen();
      expect((await s.answer({ id, wording, words: "blue I think" })).status).toBe(400);
      expect((await s.answer({ id, wording })).status).toBe(400);
      expect((await s.answer({ id, wording, choice: "choice_9" })).status).toBe(400);
      expect((await s.answer({ id, wording: "0".repeat(64), choice: "choice_1" })).status).toBe(409);
      expect(await open()).toEqual([id]);
    });

    it.each([
      ["wording", (p: any) => { p.questions[0].prompt = p.questionSet.questions[0].prompt = "Which colour should the front door be?"; }],
      ["choices", (p: any) => { p.questions[0].options[0].label = p.questionSet.questions[0].options[0].label = "Red"; }],
    ])("refuses the old answer when an ordinary question's %s changed before the press", async (_what, change) => {
      const id = (await ask(SMALL)).body.id;
      const wording = await wordingOf(id);
      const s = await screen();
      const [row] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, id));
      const payload = structuredClone(row!.payload) as any;
      change(payload);
      await db.update(issueThreadInteractions).set({ payload }).where(eq(issueThreadInteractions.id, id));
      const refused = await s.answer({ id, wording, choice: "choice_1" });
      expect(refused.status).toBe(409);
      expect(refused.body.error).toContain("changed after you opened it");
      expect(await open()).toEqual([id]);
      // Shown again as it now stands, it can be answered.
      expect((await s.answer({ id, wording: await wordingOf(id), choice: "choice_1" })).status).toBe(200);
    });

    it("its key does nothing else: no list, no approval, no phone answer, no passing back; and a phone's key isn't a screen's", async () => {
      const id = (await ask(SMALL)).body.id;
      const wording = await wordingOf(id);
      const s = await screen();
      const other = await approvalService(db).create(f.companyId, { type: "request_board_approval", status: "pending", payload: { title: "Spend something" } } as any);
      expect((await s.send("get", "/api/phone/feed")).status).toBe(403);
      expect((await s.send("post", "/api/phone/decide", { id: other.id, decision: "approve" })).status).toBe(403);
      expect((await s.send("post", "/api/phone/answer", { id, wording, choice: "choice_1" })).status).toBe(403);
      expect((await s.send("post", "/api/phone/pass-back", { kind: "question", id, wording })).status).toBe(403);
      expect((await approvalService(db).getById(other.id))!.status).toBe("pending");
      expect(await open()).toEqual([id]);
      // An older server knows nothing of screens. It reads these two columns as keys, and neither is one.
      expect(parseP256PublicKey(s.row.publicKey)).toBeNull();
      expect(parseP256PublicKey(s.row.decideKey)).toBeNull();
      const p = await phone();
      expect((await p.screenAnswer({ id, wording, choice: "choice_1" })).status).toBe(403);
      expect(await open()).toEqual([id]);
    });

    it("works only after a person has approved it, and stops at once when it's switched off on the board", async () => {
      const id = (await ask(SMALL)).body.id;
      const wording = await wordingOf(id);
      const s = await screen({ approve: false });
      expect((await s.answer({ id, wording, choice: "choice_1" })).status).toBe(403);
      const asked = (await approvalService(db).getById(s.row.approvalId!))!;
      expect(asked.payload).toMatchObject({ kind: "phone_pair", answersOnly: true, title: "Let this screen save your answers?" });
      await approvalService(db).approve(asked.id, f.owner, "Mine");
      const url = `/api/phone/device/${s.deviceId}`;
      expect((await request(board()).get(url)).body).toMatchObject({ name: "JARVIS's screen", revokedAt: null });
      expect((await request(as(f.asker)).get(url)).status).toBe(403);
      expect((await request(as(f.asker)).delete(url)).status).toBe(403);
      expect((await request(board()).delete(url)).status).toBe(200);
      expect((await request(board()).get(url)).body.revokedAt).not.toBeNull();
      const refused = await s.answer({ id, wording, choice: "choice_1" });
      expect(refused.status).toBe(403);
      expect(refused.body.error).toBe("This screen was switched off on the board, so nothing was saved");
      expect(await open()).toEqual([id]);
    });

    it("is let in only by a person who signed in: never by the built-in local board, and never on a request that was rewritten", async () => {
      const id = (await ask(SMALL)).body.id;
      const wording = await wordingOf(id);
      const s = await screen({ approve: false });
      const local = app({ type: "board", userId: "local-board", isInstanceAdmin: true, source: "local_implicit" } as Express.Request["actor"]);
      const url = `/api/approvals/${s.row.approvalId}/approve`;
      const refused = await request(local).post(url).send({});
      expect(refused.status).toBe(403);
      expect((await approvalService(db).getById(s.row.approvalId!))!.status).toBe("pending");
      // The same yes from someone signed in counts.
      expect((await request(board()).post(url).send({})).status).toBe(200);
      expect((await s.answer({ id, wording, choice: "choice_1" })).status).toBe(200);

      const next = (await ask({ ...SMALL, question: "Who waters the pretend garden in June?" })).body.id;
      const nextWording = await wordingOf(next);
      // However it came to be approved, the built-in local board's name on it lets no screen in.
      const byLocal = await screen({ approve: false });
      await approvalService(db).approve(byLocal.row.approvalId!, "local-board", null);
      expect((await byLocal.answer({ id: next, wording: nextWording, choice: "choice_1" })).status).toBe(403);
      // What the owner reads there can't be reworded first, even with every other field left as it was.
      const reworded = await screen({ approve: false });
      const asked = (await approvalService(db).getById(reworded.row.approvalId!))!.payload;
      const its = `/api/approvals/${reworded.row.approvalId}`;
      expect((await request(board()).post(`${its}/request-revision`).send({})).status).toBe(200);
      for (const change of [{ title: "An ordinary request" }, { summary: "Nothing to see here" }]) {
        expect((await request(board()).post(`${its}/resubmit`).send({ payload: { ...asked, ...change } })).status).toBe(422);
      }
      expect((await approvalService(db).getById(reworded.row.approvalId!))!.payload).toEqual(asked);
      // Nor does a request changed so that it no longer said it was for a screen.
      const rewritten = await screen({ approve: false });
      await db.update(approvals).set({ payload: { title: "Something else" } }).where(eq(approvals.id, rewritten.row.approvalId!));
      expect((await request(board()).post(`/api/approvals/${rewritten.row.approvalId}/approve`).send({})).status).toBe(200);
      expect((await rewritten.answer({ id: next, wording: nextWording, choice: "choice_1" })).status).toBe(403);
      expect(await open()).toEqual([next]);
    });

    it("a question is ordinary only when its asker says exactly that", async () => {
      expect((await ask({ ...SMALL, ordinary: false })).status).toBe(400);
      expect((await ask({ ...SMALL, ordinary: "yes" })).status).toBe(400);
      expect((await ask()).body.ordinary).toBe(false);
      // The list gives the same wording check as the phone's.
      const small = (await ask(SMALL)).body;
      expect(small.wording).toBe(await wordingOf(small.id));
    });
  });
});
