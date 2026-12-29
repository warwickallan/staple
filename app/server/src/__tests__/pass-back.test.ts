import { createHash, generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  approvalComments,
  approvals,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  issueApprovals,
  issueComments,
  issueThreadInteractions,
  issues,
  phoneDevices,
} from "@paperclipai/db";

const wakeup = vi.hoisted(() => vi.fn());
// Who is woken is what matters here, so no agent is really started.
vi.mock("../services/heartbeat.js", async (importActual) => ({
  ...await importActual<typeof import("../services/heartbeat.js")>(),
  heartbeatService: () => new Proxy({}, { get: (_target, name) => (name === "wakeup" ? wakeup : async () => null) }),
}));

import { PASSED_BACK_NO_REASON, sameApprovalWords } from "../lib/approval-words.js";
import { errorHandler } from "../middleware/index.js";
import { approvalRoutes } from "../routes/approvals.js";
import { issueRoutes } from "../routes/issues.js";
import { ownerQuestionRoutes, phoneBodyParser, phoneClientRoutes } from "../routes/phone.js";
import { approvalService } from "../services/approvals.js";
import { attentionService } from "../services/attention.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { issueService } from "../services/issues.js";
import { sidebarBadgeService } from "../services/sidebar-badges.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

describe("GH-504 which approvals read the same", () => {
  it("ignores case, spacing, punctuation and anything the person doesn't see, and nothing else", () => {
    const was = { title: "Switch it on?", summary: "Tonight, for two minutes." };
    expect(sameApprovalWords("request_board_approval", was, { title: "switch it ON", summary: "Tonight  for two minutes", note: "new" })).toBe(true);
    expect(sameApprovalWords("request_board_approval", was, { ...was, summary: "Tomorrow, for two minutes." })).toBe(false);
    expect(sameApprovalWords("hire_agent", { name: "A", role: "x" }, { role: "x", name: "A", passedBack: { at: "t" } })).toBe(true);
    expect(sameApprovalWords("hire_agent", { name: "A", role: "x" }, { name: "A", role: "y" })).toBe(false);
  });
});

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;
type Actor = Express.Request["actor"];

function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return { privateKey, spki: publicKey.export({ format: "der", type: "spki" }).toString("base64") };
}

const ASK = {
  question: "Can Release 11 go live tonight?",
  choices: [{ label: "Yes, tonight" }, { label: "Wait until Monday" }],
  pick: 1,
  because: "Every check has passed.",
};
const NEW_WORDS = { ...ASK, question: "Can Release 11 go live tonight, with the app down for two minutes?" };
const APPROVAL = { title: "Switch the nightly copy on?", summary: "It runs at two in the morning and takes a minute." };
const WHY = "wtf you talking about lol\nsay it in  plain English";

describeDb("GH-504 the owner passes a question back to the agent who asked", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let f: Awaited<ReturnType<typeof seed>>;
  let clock = Date.now();

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("staple-gh504-pass-back-");
    db = createDb(database.connectionString);
  }, 120_000);
  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });
  beforeEach(async () => {
    wakeup.mockReset();
    wakeup.mockResolvedValue(null);
    f = await seed();
  });

  async function seed() {
    const companyId = randomUUID();
    const [asker, other, assignee] = [randomUUID(), randomUUID(), randomUUID()];
    const [card, secret] = [randomUUID(), randomUUID()];
    const owner = `user-${randomUUID()}`;
    const prefix = `P${companyId.slice(0, 5).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Pass back", issuePrefix: prefix, requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values(
      [["Asker", asker], ["Other", other], ["Assignee", assignee]].map(([name, id]) => ({
        id: id!, companyId, name: name!, adapterType: "process", status: "idle" as const, permissions: {},
      })),
    );
    const now = new Date();
    await db.insert(authUsers).values({ id: owner, name: "The Owner", email: `${owner}@example.test`, emailVerified: true, createdAt: now, updatedAt: now });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: owner, membershipRole: "owner", status: "active" });
    await db.insert(issues).values([
      { id: card, companyId, identifier: `${prefix}-1`, issueNumber: 1, title: "Release 11", status: "todo", assigneeAgentId: assignee },
      { id: secret, companyId, identifier: `${prefix}-2`, issueNumber: 2, title: "Private card", status: "todo", visibility: "private", createdByUserId: owner },
    ]);
    return { companyId, asker, other, assignee, card, secret, owner };
  }

  function app(actor: Actor) {
    const server = express();
    server.use("/api/phone", phoneBodyParser);
    server.use((req, res, next) => (req.path.startsWith("/api/phone/") ? next() : express.json()(req, res, next)));
    server.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
    server.use("/api", phoneClientRoutes(db, {
      companyId: f.companyId,
      deploymentMode: "authenticated",
      deploymentExposure: "private",
      publicBaseUrl: "https://staple.example.test",
      now: () => clock,
    }));
    server.use("/api", ownerQuestionRoutes(db));
    server.use("/api", approvalRoutes(db));
    server.use("/api", issueRoutes(db, {} as never));
    server.use(errorHandler);
    return server;
  }
  const agent = (agentId: string) => app({ type: "agent", agentId, companyId: f.companyId, source: "agent_key" } as Actor);
  const board = () => app({
    type: "board", userId: f.owner, source: "session", companyIds: [f.companyId],
    memberships: [{ companyId: f.companyId, membershipRole: "owner", status: "active" }],
  } as Actor);

  async function phone() {
    const feedKey = keyPair();
    const decideKey = keyPair();
    const server = app({ type: "none", source: "none" } as Actor);
    const paired = await request(server).post("/api/phone/pair").send({ deviceName: "Fold", publicKey: feedKey.spki, decideKey: decideKey.spki });
    expect(paired.status).toBe(201);
    const deviceId = paired.body.deviceId as string;
    const [row] = await db.select().from(phoneDevices).where(eq(phoneDevices.id, deviceId));
    await approvalService(db).approve(row!.approvalId!, f.owner, "Mine");
    const signed = (key: KeyObject, method: string, path: string, body = "") => {
      clock += 1000;
      const time = String(Math.floor(clock / 1000));
      const hash = createHash("sha256").update(body).digest("hex");
      return {
        "X-Staple-Device": deviceId,
        "X-Staple-Time": time,
        "X-Staple-Signature": sign("sha256", Buffer.from(`${method}\n${path}\n${time}\n${hash}`), key).toString("base64"),
      };
    };
    const post = (path: string, body: object, key: "decide" | "feed" = "decide") => {
      const text = JSON.stringify(body);
      return request(server).post(path).set("Content-Type", "application/json")
        .set(signed((key === "decide" ? decideKey : feedKey).privateKey, "POST", path, text)).send(text);
    };
    return {
      async feed() {
        const res = await request(server).get("/api/phone/feed").set(signed(feedKey.privateKey, "GET", "/api/phone/feed"));
        expect(res.status).toBe(200);
        return res.body as { needsYou: Array<Record<string, any>>; questions: Array<Record<string, any>> };
      },
      passBack: (body: object, key?: "decide" | "feed") => post("/api/phone/pass-back", body, key),
      decide: (body: object) => post("/api/phone/decide", body),
      answer: (body: object) => post("/api/phone/answer", body),
    };
  }

  const ask = (body: object = ASK) => request(agent(f.asker)).post(`/api/issues/${f.card}/owner-questions`).send(body);
  const questionUrl = (id: string) => `/api/issues/${f.card}/owner-questions/${id}`;
  const waiting = async () => (await request(agent(f.asker)).get(`/api/companies/${f.companyId}/owner-questions`)).body.questions as Array<Record<string, any>>;
  async function askApproval(card: string | null = f.card, payload: object = APPROVAL) {
    const row = await approvalService(db).create(f.companyId, {
      type: "request_board_approval", requestedByAgentId: f.asker, status: "pending", payload: payload as Record<string, unknown>,
    });
    if (card) await db.insert(issueApprovals).values({ companyId: f.companyId, issueId: card, approvalId: row!.id });
    return row!.id;
  }
  const approval = async (id: string) => (await db.select().from(approvals).where(eq(approvals.id, id)))[0]!;
  const notes = async (issueId: string) => (await db.select().from(issueComments).where(eq(issueComments.issueId, issueId))).map((row) => row.body);
  const logged = async (action: string) => db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId), eq(activityLog.action, action)));
  const badge = async (dismissals = new Map<string, number>()) => (await sidebarBadgeService(db).get(f.companyId, { dismissals })).approvals;

  it("from the phone: an approval leaves the list and the count, is neither a yes nor a no, and the asker hears every word", async () => {
    const id = await askApproval();
    const p = await phone();
    const [shown] = (await p.feed()).needsYou;
    expect(shown).toMatchObject({ id, canPassBack: true, passedBack: null });
    expect(await badge()).toBe(1);

    expect((await p.passBack({ kind: "approval", id, wording: shown!.wording, reason: WHY })).body).toEqual({ ok: true });

    expect((await p.feed()).needsYou).toEqual([]);
    expect(await badge()).toBe(0);
    expect(await approval(id)).toMatchObject({ status: "revision_requested", decidedByUserId: f.owner, decisionNote: WHY });
    const [note, ...more] = await notes(f.card);
    expect(more).toEqual([]);
    for (const line of [APPROVAL.title, APPROVAL.summary, ...WHY.split("\n"), "isn't a yes or a no"]) expect(note).toContain(line);
    expect(wakeup).toHaveBeenCalledWith(f.asker, expect.objectContaining({ reason: "approval_revision_requested", payload: expect.objectContaining({ approvalId: id, reason: WHY }) }));
    expect((await logged("approval.revision_requested"))[0]).toMatchObject({ actorId: f.owner, details: { via: "phone", reason: WHY, requestedByAgentId: f.asker } });
    expect((await logged("approval.approved")).filter((row) => row.entityId === id)).toEqual([]);
  });

  it("from the phone: a question with choices leaves the list with an empty box, is never an answer, and says no reason was given", async () => {
    const id = (await ask()).body.id;
    const p = await phone();
    const [shown] = (await p.feed()).questions;
    expect(shown).toMatchObject({ id, canPassBack: true, passedBack: null });
    expect((await p.passBack({ kind: "question", id, wording: shown!.wording })).status).toBe(200);

    expect((await p.feed()).questions).toEqual([]);
    expect(await waiting()).toMatchObject([{ id, state: "closed", passedBack: true, answer: null, why: PASSED_BACK_NO_REASON, actedOn: null }]);
    const [row] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, id));
    expect(row).toMatchObject({ status: "cancelled", resolvedByUserId: f.owner, result: { outcome: "withdrawn", passedBack: true, answers: [] } });
    expect((await notes(f.card))[0]).toContain(PASSED_BACK_NO_REASON);
    expect(wakeup.mock.calls.map(([agentId, options]) => [agentId, options.reason])).toEqual([[f.asker, "question_passed_back"]]);
    expect(await logged("issue.thread_interaction_answered")).toEqual([]);
    // A yes sent after it saves nothing.
    expect((await p.answer({ id, wording: shown!.wording, choice: "choice_1" })).status).toBe(409);
  });

  it("passing one back leaves everything else on the card waiting, on the phone and the board alike, until the person types there", async () => {
    const OTHER = { ...ASK, question: "Which colour should the new button be?", choices: [{ label: "Blue" }, { label: "Green" }] };
    const first = (await ask()).body.id;
    const second = (await ask(OTHER)).body.id;
    const approvalId = await askApproval();
    const interactions = issueThreadInteractionService(db);
    const confirmation = await interactions.create({ id: f.card, companyId: f.companyId }, {
      kind: "request_confirmation", continuationPolicy: "wake_assignee",
      payload: { version: 1, prompt: "Is the plan right?", supersedeOnUserComment: true },
    }, { agentId: f.asker });
    const p = await phone();
    const onPhone = async () => (await p.feed()).questions.map((q) => q.id).sort();
    const onBoard = async (kind = "ask_user_questions") => {
      const { items } = await attentionService(db).list(f.companyId, { userId: f.owner });
      const ids = new Set(items.filter((item) => item.sourceKind === "issue_thread_interaction").map((item) => item.subject.id));
      const rows = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.issueId, f.card));
      return rows.filter((row) => row.kind === kind && ids.has(row.id)).map((row) => row.id).sort();
    };
    expect(await onPhone()).toEqual([first, second].sort());
    expect(await onBoard()).toEqual([first, second].sort());

    expect((await request(board()).post(`/api/issues/${f.card}/interactions/${first}/withdraw`).send({ passedBack: true, reason: WHY })).status).toBe(200);
    expect(await onPhone()).toEqual([second]);
    expect(await onBoard()).toEqual([second]);
    expect((await request(board()).post(`/api/approvals/${approvalId}/request-revision`).send({})).status).toBe(200);
    expect(await notes(f.card)).toHaveLength(2);
    expect(await onPhone()).toEqual([second]);
    expect(await onBoard()).toEqual([second]);
    expect(await interactions.expireRequestConfirmationsSupersededByHistoricalComments({ id: f.card, companyId: f.companyId })).toEqual([]);
    expect(await onBoard("request_confirmation")).toEqual([confirmation.id]);

    // What the person types themselves still works as it always has.
    await issueService(db).addComment(f.card, "Leave all this, I've changed my mind.", { userId: f.owner });
    expect(await onBoard()).toEqual([]);
    expect(await onBoard("request_confirmation")).toEqual([]);
  });

  it("from the board: both kinds go back the same way, with or without a reason", async () => {
    const id = await askApproval();
    expect((await request(board()).post(`/api/approvals/${id}/request-revision`).send({})).status).toBe(200);
    expect((await notes(f.card))[0]).toContain(PASSED_BACK_NO_REASON);
    const question = (await ask()).body.id;
    const res = await request(board()).post(`/api/issues/${f.card}/interactions/${question}/withdraw`).send({ passedBack: true, reason: WHY });
    expect(res.status).toBe(200);
    expect(await waiting()).toMatchObject([{ id: question, passedBack: true, why: WHY }]);
    expect(wakeup.mock.calls.map(([agentId, options]) => [agentId, options.reason])).toEqual([[f.asker, "approval_revision_requested"], [f.asker, "question_passed_back"]]);
  });

  it("the words are on the card, and it is recorded, even when the agent can't be woken", async () => {
    wakeup.mockRejectedValue(new Error("paused"));
    const id = await askApproval();
    const question = (await ask()).body.id;
    const p = await phone();
    const feed = await p.feed();
    expect((await p.passBack({ kind: "approval", id, wording: feed.needsYou[0]!.wording, reason: WHY })).status).toBe(200);
    expect((await p.passBack({ kind: "question", id: question, wording: feed.questions[0]!.wording, reason: WHY })).status).toBe(200);
    expect(await notes(f.card)).toHaveLength(2);
    expect(await logged("approval.requester_wakeup_failed")).toHaveLength(1);
    expect(await logged("issue.question_asker_wakeup_failed")).toHaveLength(1);
  });

  it("an approval with no card keeps the words on itself, and a private card's words never reach an open one", async () => {
    const alone = await askApproval(null);
    await request(board()).post(`/api/approvals/${alone}/request-revision`).send({ decisionNote: WHY });
    expect((await db.select().from(approvalComments).where(eq(approvalComments.approvalId, alone)))[0]!.body).toContain(APPROVAL.title);
    const both = await askApproval(f.secret, { ...APPROVAL, title: "About the private one?" });
    await db.insert(issueApprovals).values({ companyId: f.companyId, issueId: f.card, approvalId: both });
    await request(board()).post(`/api/approvals/${both}/request-revision`).send({ decisionNote: WHY });
    expect(await notes(f.secret)).toHaveLength(1);
    expect(await notes(f.card)).toEqual([]);
  });

  it("the phone sending it twice saves it once; a changed, answered or closed question saves nothing", async () => {
    const id = await askApproval();
    const question = (await ask()).body.id;
    const p = await phone();
    const feed = await p.feed();
    const one = { kind: "approval", id, wording: feed.needsYou[0]!.wording, reason: WHY };
    const two = { kind: "question", id: question, wording: feed.questions[0]!.wording, reason: WHY };
    for (const body of [one, two]) {
      expect((await p.passBack(body, "feed")).status).toBe(401);
      expect((await p.passBack({ ...body, wording: "0".repeat(64) })).status).toBe(409);
      expect((await p.passBack({ ...body, wording: undefined })).status).toBe(400);
      expect((await p.passBack(body)).status).toBe(200);
      expect((await p.passBack(body)).status).toBe(200);
      expect((await p.passBack({ ...body, reason: "Another reason" })).status).toBe(409);
    }
    expect(await notes(f.card)).toHaveLength(2);
    const answered = await askApproval(null, { ...APPROVAL, title: "Something else?" });
    const wording = (await p.feed()).needsYou[0]!.wording;
    expect((await p.decide({ id: answered, decision: "approve" })).status).toBe(200);
    expect((await p.passBack({ kind: "approval", id: answered, wording })).status).toBe(409);
    expect((await approval(answered)).status).toBe("approved");
  });

  it("an older app can still decide, and a newer one can't say yes to words that have changed", async () => {
    const id = await askApproval();
    const p = await phone();
    const { wording } = (await p.feed()).needsYou[0]!;
    await db.update(approvals).set({ payload: { ...APPROVAL, summary: "It also deletes the old one." } }).where(eq(approvals.id, id));
    expect((await p.decide({ id, decision: "approve", wording })).status).toBe(409);
    expect((await approval(id)).status).toBe("pending");
    expect((await p.decide({ id, decision: "approve" })).status).toBe(200);
  });

  it("an approval is asked again in new words only, comes back as one item showing it was passed back, and counts again even if it had been dismissed", async () => {
    const id = await askApproval();
    const dismissed = new Map([[`approval:${id}`, Date.now()]]);
    expect(await badge(dismissed)).toBe(0);
    await request(board()).post(`/api/approvals/${id}/request-revision`).send({ decisionNote: WHY });
    expect(await badge(dismissed)).toBe(0);

    const again = (payload?: object, agentId = f.asker) => request(agent(agentId)).post(`/api/approvals/${id}/resubmit`).send(payload ? { payload } : {});
    expect((await again()).status).toBe(409);
    expect((await again({ ...APPROVAL, title: "SWITCH the nightly copy on" })).status).toBe(409);
    expect((await again({ ...APPROVAL, passedBack: { at: "x", reason: "made up" } })).status).toBe(409);
    await expect(askApproval()).rejects.toMatchObject({ status: 409 });
    expect((await again({ ...APPROVAL, title: "Another agent's words" }, f.other)).status).toBe(403);
    expect(await badge()).toBe(0);

    const better = { ...APPROVAL, title: "Copy the files every night at two?" };
    expect((await again({ ...better, passedBack: { at: "x", reason: "made up" } })).status).toBe(200);
    const { needsYou } = await (await phone()).feed();
    expect(needsYou).toMatchObject([{ id, title: better.title, passedBack: { reason: WHY } }]);
    expect(await badge()).toBe(1);
    expect(await badge(dismissed)).toBe(1);
  });

  it("a question is asked again in new words only, once, and shows it was passed back", async () => {
    const id = (await ask()).body.id;
    await request(board()).post(`/api/issues/${f.card}/interactions/${id}/withdraw`).send({ passedBack: true, reason: WHY });
    expect((await ask({ ...ASK, question: "can release 11 go live TONIGHT" })).status).toBe(409);
    expect((await ask({ ...NEW_WORDS, again: randomUUID() })).status).toBe(400);
    const next = await ask(NEW_WORDS);
    expect(next.status).toBe(201);
    const { questions } = await (await phone()).feed();
    expect(questions).toMatchObject([{ id: next.body.id, passedBack: { reason: WHY } }]);
    expect((await ask({ ...ASK, question: "Which night suits you for Release 11?", again: id })).status).toBe(409);
    // The first is dealt with, so the asker isn't told about it any more.
    expect((await waiting()).map((q) => q.id)).toEqual([next.body.id]);
  });

  it("the asker can withdraw what was passed back, or its own unanswered one, with a reason; nobody else can", async () => {
    const id = await askApproval();
    const cancel = (who: string, body: object, approvalId = id) => request(agent(who)).post(`/api/approvals/${approvalId}/cancel`).send(body);
    expect((await cancel(f.other, { reason: "Not mine" })).status).toBe(403);
    expect((await cancel(f.asker, {})).status).toBe(400);
    expect((await approval(id)).status).toBe("pending");
    expect((await cancel(f.asker, { reason: "Settled" })).status).toBe(200);
    expect(await approval(id)).toMatchObject({ status: "cancelled", decidedByUserId: null });
    expect((await logged("approval.cancelled"))[0]).toMatchObject({ actorType: "agent", actorId: f.asker });
    expect(wakeup).not.toHaveBeenCalled();

    const back = await askApproval();
    await request(board()).post(`/api/approvals/${back}/request-revision`).send({});
    expect((await cancel(f.asker, { reason: "No longer needed" }, back)).status).toBe(200);
    expect((await approval(back)).status).toBe("cancelled");

    const question = (await ask()).body.id;
    await request(board()).post(`/api/issues/${f.card}/interactions/${question}/withdraw`).send({ passedBack: true });
    expect((await request(agent(f.other)).post(`${questionUrl(question)}/withdraw`).send({ reason: "Not mine" })).status).toBe(403);
    expect((await request(agent(f.asker)).post(`${questionUrl(question)}/withdraw`).send({ reason: "No longer needed" })).status).toBe(200);
    expect(await waiting()).toEqual([]);
    expect((await logged("issue.owner_question_acted_on"))[0]!.details).toMatchObject({ did: "Withdrawn: No longer needed" });
  });

  it("only a person passes a question back, and a phone asking to be let in can't be passed back from a phone", async () => {
    const id = (await ask()).body.id;
    expect((await request(agent(f.asker)).post(`/api/issues/${f.card}/interactions/${id}/withdraw`).send({ passedBack: true })).status).toBe(403);
    expect((await waiting())[0]!.state).toBe("open");
    const pair = await askApproval(null, { title: "Let this phone in?", kind: "phone_pair", deviceName: "Another" });
    const p = await phone();
    const shown = (await p.feed()).needsYou.find((item) => item.id === pair)!;
    expect(shown.canPassBack).toBe(false);
    expect((await p.passBack({ kind: "approval", id: pair, wording: shown.wording })).status).toBe(403);
    expect((await approval(pair)).status).toBe("pending");
  });
});
