import { createHash, generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import type { Server } from "node:http";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentApiKeys,
  agents,
  approvals,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  issueApprovals,
  issueComments,
  issues,
  phoneDevices,
} from "@paperclipai/db";
import type { DeploymentMode } from "@paperclipai/shared";

const wakeup = vi.hoisted(() => vi.fn());
vi.mock("../services/heartbeat.js", async (importActual) => ({
  ...(await importActual<typeof import("../services/heartbeat.js")>()),
  heartbeatService: () =>
    new Proxy({}, { get: (_target, name) => (name === "wakeup" ? wakeup : async () => null) }),
}));

import {
  ASK_A_PERSON_ANSWER_FORBIDDEN,
  ASK_A_PERSON_CANNOT_CHANGE,
  isAskAPersonApproval,
  isSignedInBoardPerson,
} from "../lib/approval-words.js";
import { actorMiddleware } from "../middleware/auth.js";
import { boardMutationGuard } from "../middleware/board-mutation-guard.js";
import { errorHandler } from "../middleware/index.js";
import { approvalRoutes } from "../routes/approvals.js";
import { attentionRoutes } from "../routes/attention.js";
import { ownerQuestionRoutes, phoneBodyParser, phoneClientRoutes } from "../routes/phone.js";
import { approvalService } from "../services/approvals.js";
import { boardAuthService, createAgentApiToken, hashBearerToken } from "../services/board-auth.js";
import { createPluginEventBus } from "../services/plugin-event-bus.js";
import { buildHostServices } from "../services/plugin-host-services.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

type AskAPersonModule = {
  askAPerson: (
    raw: Record<string, unknown>,
    deps: {
      board: ReturnType<AskAPersonModule["client"]>;
      now?: () => number;
      sleep?: (ms: number) => Promise<void>;
      stopped?: () => boolean;
    },
  ) => Promise<{ answer: string; request_id: string; approval_id?: string; reason?: string }>;
  client: (opts: { base: string; token: string; fetchImpl?: typeof fetch }) => {
    me: () => Promise<unknown>;
    card: (id: string) => Promise<unknown>;
    ask: (company: string, body: unknown) => Promise<unknown>;
    waiting: (company: string) => Promise<unknown>;
    approval: (id: string) => Promise<unknown>;
    withdraw: (id: string, reason: string) => Promise<unknown>;
    say: (card: string, body: string) => Promise<unknown>;
  };
  judge: (now: unknown, asked: unknown) => { answer: string; reason?: string } | null;
  questionFor: (
    q: { command: string; description: string; requestId: string; agent: string; card: string; limit: number },
    until: number,
  ) => { kind: string; title: string; summary: string; requestId: string };
  readRequest: (raw: unknown) => {
    command: string;
    description: string;
    requestId: string;
    agent: string;
    card: string;
    limit: number;
  };
};

const askScriptHref = new URL("../../../../scripts/ask-a-person.mjs", import.meta.url).href;
const askScript = (await import(/* @vite-ignore */ askScriptHref)) as AskAPersonModule;

describe("GH-623 ask-a-person predicate and signed-in person check", () => {
  it("recognizes only ask-a-person.mjs questions and leaves every other approval untouched", () => {
    const payload = askScript.questionFor(
      askScript.readRequest({
        command: "systemctl restart staple",
        description: "restarts the live service",
        request_id: "req-623-unit",
        agent: "Beast LLM",
        card: "STA-490",
        limit_seconds: 3600,
      }),
      Date.parse("2027-01-01T18:00:00Z"),
    );

    expect(payload.kind).toBe("ask_a_person");
    expect(isAskAPersonApproval({ type: "request_board_approval", payload })).toBe(true);
    const { kind: _omittedKind, ...unmarkedLegacyPayload } = payload;
    expect(isAskAPersonApproval({ type: "request_board_approval", payload: unmarkedLegacyPayload })).toBe(true);
    expect(
      isAskAPersonApproval({
        type: "request_board_approval",
        payload: { ...payload, passedBack: { at: "2027-01-01T16:00:00Z", reason: "Which host?" } },
      }),
    ).toBe(true);

    // Other approval types and kinds never match.
    expect(isAskAPersonApproval({ type: "hire_agent", payload })).toBe(false);
    expect(isAskAPersonApproval({ type: "approve_ceo_strategy", payload })).toBe(false);
    expect(isAskAPersonApproval({ type: "budget_override_required", payload })).toBe(false);
    expect(
      isAskAPersonApproval({
        type: "request_board_approval",
        payload: { ...payload, kind: "phone_pair" },
      }),
    ).toBe(false);
    expect(
      isAskAPersonApproval({
        type: "request_board_approval",
        payload: { ...payload, kind: "release" },
      }),
    ).toBe(false);
    expect(
      isAskAPersonApproval({
        type: "request_board_approval",
        payload: { title: "Approve Q1 hosting spend", summary: "Monthly cloud invoice" },
      }),
    ).toBe(false);
    expect(
      isAskAPersonApproval({
        type: "request_board_approval",
        payload: {
          title: "Approve high-risk tool action: deploy",
          summary: "Requires formal approval.",
          source: "tool_gateway",
        },
      }),
    ).toBe(false);
  });

  it("accepts only real browser or cloud-tenant user sessions without API keys", () => {
    expect(isSignedInBoardPerson({ type: "board", source: "session", userId: "user-1" })).toBe(true);
    expect(isSignedInBoardPerson({ type: "board", source: "cloud_tenant", userId: "user-1" })).toBe(true);

    expect(isSignedInBoardPerson({ type: "board", source: "board_key", keyId: "k1", userId: "user-1" })).toBe(false);
    expect(isSignedInBoardPerson({ type: "board", source: "session", keyId: "k1", userId: "user-1" })).toBe(false);
    expect(isSignedInBoardPerson({ type: "board", source: "local_implicit", userId: "local-board" })).toBe(false);
    expect(isSignedInBoardPerson({ type: "board", source: "session", userId: "local-board" })).toBe(false);
    expect(isSignedInBoardPerson({ type: "board", source: "session", userId: "board" })).toBe(false);
    expect(isSignedInBoardPerson({ type: "board", source: "session", userId: "  " })).toBe(false);
    expect(isSignedInBoardPerson({ type: "board", source: "mcp_oauth", userId: "user-1" })).toBe(false);
    expect(isSignedInBoardPerson({ type: "agent", source: "agent_key", userId: "user-1" })).toBe(false);
    expect(isSignedInBoardPerson({ type: "none", source: "none" })).toBe(false);
    expect(isSignedInBoardPerson(null)).toBe(false);
  });
});

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;
type Actor = Express.Request["actor"];

function makePhoneKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    privateKey,
    spki: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
}

async function listenLoopback(app: ReturnType<typeof express>): Promise<{ server: Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1");
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Expected numeric loopback address from server.address()")));
        return;
      }
      resolve({ server, port: address.port });
    };
    server.once("error", onError);
    server.once("listening", onListening);
  });
}

describeDb("GH-623 only a signed-in person can answer a question put to a person", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let clock = 1_798_800_000_000;
  let f: Awaited<ReturnType<typeof seed>>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("staple-gh623-person-only-");
    db = createDb(database.connectionString);
  }, 120_000);

  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  beforeEach(async () => {
    wakeup.mockReset();
    wakeup.mockResolvedValue(null);
    clock += 100_000;
    f = await seed();
  });

  async function seed() {
    const companyId = randomUUID();
    const prefix = `A${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`;
    const ownerId = `user-${randomUUID()}`;
    const viewerId = `viewer-${randomUUID()}`;
    const seatAgentId = randomUUID();
    const otherAgentId = randomUUID();
    const cardId = randomUUID();
    const cardIdentifier = `${prefix}-1`;
    const now = new Date(clock);

    await db.insert(companies).values({
      id: companyId,
      name: "Person Only Co",
      issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(authUsers).values([
      {
        id: ownerId,
        name: "Warwick",
        email: `${ownerId}@example.test`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: viewerId,
        name: "Read Only",
        email: `${viewerId}@example.test`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: ownerId, membershipRole: "owner", status: "active" },
      { companyId, principalType: "user", principalId: viewerId, membershipRole: "viewer", status: "active" },
    ]);
    await db.insert(agents).values([
      { id: seatAgentId, companyId, name: "Ask Seat", adapterType: "process", status: "idle", permissions: {} },
      { id: otherAgentId, companyId, name: "Other Agent", adapterType: "process", status: "idle", permissions: {} },
    ]);
    await db.insert(issues).values({
      id: cardId,
      companyId,
      identifier: cardIdentifier,
      issueNumber: 1,
      title: "Stopped command card",
      status: "in_progress",
      assigneeAgentId: otherAgentId,
    });

    const boardKey = await boardAuthService(db).createNamedBoardApiKey({
      userId: ownerId,
      companyId,
      name: "Owner CLI key",
    });
    const seatToken = createAgentApiToken();
    const otherAgentToken = createAgentApiToken();
    await db.insert(agentApiKeys).values([
      {
        agentId: seatAgentId,
        companyId,
        name: "ask-a-person seat",
        keyHash: hashBearerToken(seatToken),
        responsibleUserId: ownerId,
      },
      {
        agentId: otherAgentId,
        companyId,
        name: "other agent key",
        keyHash: hashBearerToken(otherAgentToken),
        responsibleUserId: ownerId,
      },
    ]);

    return {
      companyId,
      prefix,
      ownerId,
      viewerId,
      seatAgentId,
      otherAgentId,
      cardId,
      cardIdentifier,
      boardKeyToken: boardKey.token,
      seatToken,
      otherAgentToken,
    };
  }

  function buildApp(
    options: {
      deploymentMode?: DeploymentMode;
      sessionCookieUser?: { userId: string; sessionId: string } | null;
      overrideActor?: Actor;
    } = {},
  ) {
    const deploymentMode = options.deploymentMode ?? "authenticated";
    const app = express();
    app.use("/api/phone", phoneBodyParser);
    app.use((req, res, next) =>
      req.path === "/api/phone" || req.path.startsWith("/api/phone/") ? next() : express.json()(req, res, next),
    );
    if (options.overrideActor) {
      app.use((req, _res, next) => {
        req.actor = options.overrideActor!;
        next();
      });
    } else {
      app.use(
        actorMiddleware(db, {
          deploymentMode,
          localAgentProcessBoundary:
            deploymentMode === "local_trusted"
              ? { classify: async () => "operator" as const, grantsImplicitBoard: async () => true }
              : null,
          resolveSession: async (req) => {
            const cookie = req.header("x-test-session-user");
            const active = cookie
              ? { userId: cookie, sessionId: `sess-${cookie}` }
              : (options.sessionCookieUser ?? null);
            if (!active) return null;
            return {
              user: { id: active.userId, name: "Signed-in Person", email: `${active.userId}@example.test` },
              session: { id: active.sessionId, userId: active.userId },
            } as never;
          },
        }),
      );
    }
    // Minimal support endpoints that scripts/ask-a-person.mjs reads and comments on.
    app.get("/api/agents/me", (req, res) => {
      if (req.actor.type !== "agent" || !req.actor.agentId) {
        res.status(401).json({ error: "Agent key required" });
        return;
      }
      res.json({ id: req.actor.agentId, companyId: req.actor.companyId });
    });
    app.get("/api/issues/:id", async (req, res) => {
      const key = String(req.params.id);
      const rows = await db.select().from(issues).where(eq(issues.companyId, f.companyId));
      const found = rows.find((r) => r.id === key || r.identifier === key);
      if (!found) {
        res.status(404).json({ error: "Issue not found" });
        return;
      }
      res.json(found);
    });
    app.post("/api/issues/:id/comments", async (req, res) => {
      const [comment] = await db
        .insert(issueComments)
        .values({
          companyId: f.companyId,
          issueId: String(req.params.id),
          body: String(req.body?.body ?? ""),
          authorAgentId: req.actor.type === "agent" ? (req.actor.agentId ?? null) : null,
          authorUserId: req.actor.type === "board" ? (req.actor.userId ?? null) : null,
        })
        .returning();
      res.status(201).json(comment);
    });

    const api = express.Router();
    api.use(
      phoneClientRoutes(db, {
        companyId: f.companyId,
        deploymentMode,
        deploymentExposure: "private",
        publicBaseUrl: "https://staple.example.test",
        now: () => clock,
      }),
    );
    api.use(boardMutationGuard());
    api.use(approvalRoutes(db));
    api.use(ownerQuestionRoutes(db));
    api.use(attentionRoutes(db));
    app.use("/api", api);
    app.use(errorHandler);
    return app;
  }

  async function createAskAPersonApproval(requestId = `req-${randomUUID().slice(0, 8)}`) {
    const payload = askScript.questionFor(
      askScript.readRequest({
        command: "rm -rf /srv/staging/cache",
        description: "clears staging cache before migration",
        request_id: requestId,
        agent: "Beast Worker",
        card: f.cardIdentifier,
        limit_seconds: 3600,
      }),
      clock + 3_600_000,
    );
    const created = await approvalService(db).create(f.companyId, {
      type: "request_board_approval",
      requestedByAgentId: f.seatAgentId,
      status: "pending",
      payload,
    });
    await db.insert(issueApprovals).values({
      companyId: f.companyId,
      issueId: f.cardId,
      approvalId: created!.id,
      linkedByAgentId: f.seatAgentId,
    });
    return created!;
  }

  async function pairPhoneFor(ownerUserId: string, deploymentMode: DeploymentMode = "authenticated") {
    const feedKey = makePhoneKey();
    const decideKey = makePhoneKey();
    const server = buildApp({ deploymentMode });
    const paired = await request(server)
      .post("/api/phone/pair")
      .send({ deviceName: "Warwick Pixel", publicKey: feedKey.spki, decideKey: decideKey.spki });
    expect(paired.status).toBe(201);
    const deviceId = paired.body.deviceId as string;
    const [device] = await db.select().from(phoneDevices).where(eq(phoneDevices.id, deviceId));
    await approvalService(db).approve(device!.approvalId!, ownerUserId, "Matched fingerprints");

    const signedHeaders = (key: KeyObject, method: string, pathWithQuery: string, rawBody = "") => {
      clock += 1000;
      const time = String(Math.floor(clock / 1000));
      const hash = createHash("sha256").update(rawBody, "utf8").digest("hex");
      const sig = sign("sha256", Buffer.from(`${method}\n${pathWithQuery}\n${time}\n${hash}`, "utf8"), key);
      return {
        "X-Staple-Device": deviceId,
        "X-Staple-Time": time,
        "X-Staple-Signature": sig.toString("base64"),
      };
    };

    const postSigned = (path: string, body: Record<string, unknown>, which: "decide" | "feed" = "decide") => {
      const raw = JSON.stringify(body);
      const key = which === "decide" ? decideKey.privateKey : feedKey.privateKey;
      return request(server)
        .post(path)
        .set("Content-Type", "application/json")
        .set(signedHeaders(key, "POST", path, raw))
        .send(raw);
    };

    return {
      deviceId,
      async feed() {
        const res = await request(server)
          .get("/api/phone/feed")
          .set(signedHeaders(feedKey.privateKey, "GET", "/api/phone/feed"));
        expect(res.status).toBe(200);
        return res.body as {
          needsYou: Array<{ id: string; wording: string; canPassBack: boolean; title: string; detail: string }>;
          questions: Array<{ id: string; wording: string }>;
        };
      },
      decide: (body: Record<string, unknown>, which: "decide" | "feed" = "decide") =>
        postSigned("/api/phone/decide", body, which),
      passBack: (body: Record<string, unknown>, which: "decide" | "feed" = "decide") =>
        postSigned("/api/phone/pass-back", body, which),
      answer: (body: Record<string, unknown>) => postSigned("/api/phone/answer", body, "decide"),
    };
  }

  async function readApproval(id: string) {
    const [row] = await db.select().from(approvals).where(eq(approvals.id, id));
    return row!;
  }

  it("refuses every non-person or unsigned path with a plain reason and leaves the question pending", async () => {
    const asked = await createAskAPersonApproval();
    const app = buildApp({ deploymentMode: "authenticated" });

    // 1. Person's own board API key (CLI / MCP / script key): refused on approve, reject, pass-back, cancel, attention close, resubmit.
    for (const path of [
      `/api/approvals/${asked.id}/approve`,
      `/api/approvals/${asked.id}/reject`,
      `/api/approvals/${asked.id}/request-revision`,
      `/api/approvals/${asked.id}/cancel`,
      `/api/approvals/${asked.id}/resubmit`,
    ]) {
      const res = await request(app)
        .post(path)
        .set("Authorization", `Bearer ${f.boardKeyToken}`)
        .send(path.endsWith("/cancel") ? { reason: "try cancel with board key" } : {});
      expect(res.status, path).toBe(403);
      expect(res.body.error, path).toBe(ASK_A_PERSON_ANSWER_FORBIDDEN);
    }
    const attentionBoardKey = await request(app)
      .post(`/api/companies/${f.companyId}/attention/approval/${asked.id}/close`)
      .set("Authorization", `Bearer ${f.boardKeyToken}`)
      .send({ mode: "withdraw", reason: "board key withdraw" });
    expect(attentionBoardKey.status).toBe(403);
    expect(attentionBoardKey.body.error).toBe(ASK_A_PERSON_ANSWER_FORBIDDEN);

    // 2. Agent API keys (both another agent and the asking seat itself) and agent_jwt cannot answer or resubmit.
    for (const token of [f.otherAgentToken, f.seatToken]) {
      for (const path of [
        `/api/approvals/${asked.id}/approve`,
        `/api/approvals/${asked.id}/reject`,
        `/api/approvals/${asked.id}/request-revision`,
        `/api/approvals/${asked.id}/resubmit`,
      ]) {
        const res = await request(app).post(path).set("Authorization", `Bearer ${token}`).send({});
        expect(res.status, path).toBe(403);
        expect(res.body.error, path).toBe(ASK_A_PERSON_ANSWER_FORBIDDEN);
      }
    }
    const otherAgentCancel = await request(app)
      .post(`/api/approvals/${asked.id}/cancel`)
      .set("Authorization", `Bearer ${f.otherAgentToken}`)
      .send({ reason: "not my question" });
    expect(otherAgentCancel.status).toBe(403);

    const jwtAgentApp = buildApp({
      overrideActor: {
        type: "agent",
        agentId: f.otherAgentId,
        companyId: f.companyId,
        runId: randomUUID(),
        source: "agent_jwt",
      },
    });
    for (const action of ["approve", "reject", "request-revision"]) {
      const res = await request(jwtAgentApp).post(`/api/approvals/${asked.id}/${action}`).send({});
      expect(res.status, action).toBe(403);
      expect(res.body.error, action).toBe(ASK_A_PERSON_ANSWER_FORBIDDEN);
    }

    // 3. Built-in local board (local_trusted / local-board, nobody signed in): refused across every answer/withdraw path.
    const localApp = buildApp({ deploymentMode: "local_trusted" });
    for (const path of [
      `/api/approvals/${asked.id}/approve`,
      `/api/approvals/${asked.id}/reject`,
      `/api/approvals/${asked.id}/request-revision`,
      `/api/approvals/${asked.id}/cancel`,
      `/api/approvals/${asked.id}/resubmit`,
    ]) {
      const res = await request(localApp).post(path).send({});
      expect(res.status, path).toBe(403);
      expect(res.body.error, path).toBe(ASK_A_PERSON_ANSWER_FORBIDDEN);
    }
    const localAttentionClose = await request(localApp)
      .post(`/api/companies/${f.companyId}/attention/approval/${asked.id}/close`)
      .send({ mode: "withdraw", reason: "local-board close" });
    expect(localAttentionClose.status).toBe(403);
    expect(localAttentionClose.body.error).toBe(ASK_A_PERSON_ANSWER_FORBIDDEN);

    // 4. Assistant MCP OAuth board actor (mcp_oauth): refused.
    const mcpApp = buildApp({
      overrideActor: {
        type: "board",
        userId: f.ownerId,
        source: "mcp_oauth",
        companyIds: [f.companyId],
        memberships: [{ companyId: f.companyId, membershipRole: "owner", status: "active" }],
      },
    });
    for (const action of ["approve", "reject", "request-revision", "cancel", "resubmit"]) {
      const res = await request(mcpApp).post(`/api/approvals/${asked.id}/${action}`).send({});
      expect(res.status, action).toBe(403);
      expect(res.body.error, action).toBe(ASK_A_PERSON_ANSWER_FORBIDDEN);
    }

    // 5. Plugin host RPC approvals.decide (both approve and reject): refused.
    const pluginServices = buildHostServices(db, "plugin-id", "paperclip.test-plugin", createPluginEventBus());
    for (const action of ["approve", "reject"] as const) {
      await expect(
        pluginServices.approvals.decide({
          approvalId: asked.id,
          companyId: f.companyId,
          action,
          actorUserId: f.ownerId,
          decisionNote: "plugin relay attempt",
        }),
      ).rejects.toThrow(ASK_A_PERSON_ANSWER_FORBIDDEN);
    }

    // 6. Legacy local-board-paired phone (no signed-in person owns it) and feed-key-signed decide attempts: refused.
    const localPhone = await pairPhoneFor("local-board", "local_trusted");
    const shownOnLocalPhone = (await localPhone.feed()).needsYou.find((n) => n.id === asked.id)!;
    expect(shownOnLocalPhone).toBeTruthy();
    for (const decision of ["approve", "reject"]) {
      const res = await localPhone.decide({ id: asked.id, decision, wording: shownOnLocalPhone.wording });
      expect(res.status, decision).toBe(403);
      expect(res.body.error, decision).toBe(ASK_A_PERSON_ANSWER_FORBIDDEN);
    }
    const localPhonePassBack = await localPhone.passBack({
      kind: "approval",
      id: asked.id,
      wording: shownOnLocalPhone.wording,
      reason: "from local-board phone",
    });
    expect(localPhonePassBack.status).toBe(403);
    expect(localPhonePassBack.body.error).toBe(ASK_A_PERSON_ANSWER_FORBIDDEN);

    const realPhone = await pairPhoneFor(f.ownerId);
    const feedKeyAttempt = await realPhone.decide(
      { id: asked.id, decision: "approve", wording: shownOnLocalPhone.wording },
      "feed",
    );
    expect(feedKeyAttempt.status).toBe(401);

    // 7. Unauthenticated request, CSRF cross-origin browser session, and viewer-role signed-in person: refused; nobody gains access.
    const unauthed = await request(app).post(`/api/approvals/${asked.id}/approve`).send({});
    expect(unauthed.status).toBe(403);
    expect(unauthed.body.error).toBeTruthy();

    const csrfBlocked = await request(app)
      .post(`/api/approvals/${asked.id}/approve`)
      .set("x-test-session-user", f.ownerId)
      .set("Origin", "https://evil.example.org")
      .send({});
    expect(csrfBlocked.status).toBe(403);
    expect(csrfBlocked.body.error).toContain("trusted browser origin");

    const viewerRes = await request(app)
      .post(`/api/approvals/${asked.id}/approve`)
      .set("x-test-session-user", f.viewerId)
      .set("Origin", "http://localhost:3100")
      .send({});
    expect(viewerRes.status).toBe(403);
    expect(viewerRes.body.error).toContain("read-only");

    // After every refusal, the question is still pending with no decider recorded.
    expect(await readApproval(asked.id)).toMatchObject({
      status: "pending",
      decidedByUserId: null,
      decidedAt: null,
    });
  });

  it("lets a signed-in person on the web page say yes, no, or pass back, and blocks payload-rewriting resubmits", async () => {
    const app = buildApp({ deploymentMode: "authenticated" });
    const asBrowserPerson = (path: string, body: Record<string, unknown> = {}) =>
      request(app)
        .post(path)
        .set("x-test-session-user", f.ownerId)
        .set("Origin", "http://localhost:3100")
        .send(body);

    // Yes from the web page, verified end-to-end through ask-a-person.mjs askAPerson().
    const { server, port } = await listenLoopback(app);
    try {
      const board = askScript.client({ base: `http://127.0.0.1:${port}`, token: f.seatToken });
      let stepped = false;
      const outcome = await askScript.askAPerson(
        {
          command: "pg_dump staple > /backup/pre.sql",
          description: "backs up database before maintenance",
          request_id: "req-web-yes",
          agent: "Ask Seat",
          card: f.cardIdentifier,
          limit_seconds: 600,
        },
        {
          board,
          now: () => clock,
          sleep: async (ms) => {
            clock += ms;
            if (!stepped) {
              stepped = true;
              const pending = await db
                .select()
                .from(approvals)
                .where(eq(approvals.companyId, f.companyId));
              const target = pending.find((row) => row.payload?.requestId === "req-web-yes")!;
              // Board key refusal first against the live question, then signed-in person approves.
              const keyTry = await request(app)
                .post(`/api/approvals/${target.id}/approve`)
                .set("Authorization", `Bearer ${f.boardKeyToken}`)
                .send({});
              expect(keyTry.status).toBe(403);
              const ok = await asBrowserPerson(`/api/approvals/${target.id}/approve`, { decisionNote: "Go ahead" });
              expect(ok.status).toBe(200);
            }
          },
        },
      );
      expect(outcome).toMatchObject({ answer: "approved", request_id: "req-web-yes" });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // No from the web page.
    const toReject = await createAskAPersonApproval("req-web-no");
    const rejected = await asBrowserPerson(`/api/approvals/${toReject.id}/reject`, {
      decisionNote: "Wrong directory",
    });
    expect(rejected.status).toBe(200);
    expect(askScript.judge(await readApproval(toReject.id), toReject)).toEqual({
      answer: "rejected",
      reason: "Wrong directory",
    });

    // Pass back from the web page: writes note on card, cannot have its payload rewritten, and asking seat can still withdraw it.
    const toPassBack = await createAskAPersonApproval("req-web-passback");
    const passedBack = await asBrowserPerson(`/api/approvals/${toPassBack.id}/request-revision`, {
      decisionNote: "Show the target host first",
    });
    expect(passedBack.status).toBe(200);
    expect(askScript.judge(await readApproval(toPassBack.id), toPassBack)).toEqual({
      answer: "passed_back",
      reason: "Show the target host first",
    });
    const cardNotes = await db.select().from(issueComments).where(eq(issueComments.issueId, f.cardId));
    expect(cardNotes.some((n) => n.body.includes("Show the target host first"))).toBe(true);

    // Even a signed-in person cannot rewrite the payload of a passed-back ask-a-person question to strip its marker.
    const rewriteAttempt = await asBrowserPerson(`/api/approvals/${toPassBack.id}/resubmit`, {
      payload: { title: "Ordinary approval" },
    });
    expect(rewriteAttempt.status).toBe(422);
    expect(rewriteAttempt.body.error).toBe(ASK_A_PERSON_CANNOT_CHANGE);
    expect((await readApproval(toPassBack.id)).payload).toEqual(toPassBack.payload);

    // The asking agent seat can still withdraw its own question on pass-back / timeout.
    const seatWithdraw = await request(app)
      .post(`/api/approvals/${toPassBack.id}/cancel`)
      .set("Authorization", `Bearer ${f.seatToken}`)
      .send({ reason: "It was passed back, so the command does not run." });
    expect(seatWithdraw.status).toBe(200);
    expect((await readApproval(toPassBack.id)).status).toBe("cancelled");
  });

  it("lets the Staple App on a signed-in person's paired phone say yes, no, or pass back", async () => {
    const phone = await pairPhoneFor(f.ownerId);

    // 1. Yes from the phone.
    const forYes = await createAskAPersonApproval("req-phone-yes");
    const shownYes = (await phone.feed()).needsYou.find((n) => n.id === forYes.id)!;
    expect(shownYes).toMatchObject({ id: forYes.id, canPassBack: true });
    const yesRes = await phone.decide({ id: forYes.id, decision: "approve", wording: shownYes.wording });
    expect(yesRes.status).toBe(200);
    expect(askScript.judge(await readApproval(forYes.id), forYes)).toEqual({ answer: "approved" });

    // 2. No from the phone.
    const forNo = await createAskAPersonApproval("req-phone-no");
    const shownNo = (await phone.feed()).needsYou.find((n) => n.id === forNo.id)!;
    const noRes = await phone.decide({
      id: forNo.id,
      decision: "reject",
      note: "Not tonight",
      wording: shownNo.wording,
    });
    expect(noRes.status).toBe(200);
    const judgedNo = askScript.judge(await readApproval(forNo.id), forNo);
    expect(judgedNo?.answer).toBe("rejected");
    expect(judgedNo?.reason).toContain("Not tonight");

    // 3. Pass back from the phone.
    const forPassBack = await createAskAPersonApproval("req-phone-passback");
    const shownBack = (await phone.feed()).needsYou.find((n) => n.id === forPassBack.id)!;
    const backRes = await phone.passBack({
      kind: "approval",
      id: forPassBack.id,
      wording: shownBack.wording,
      reason: "Dry-run first",
    });
    expect(backRes.status).toBe(200);
    expect(askScript.judge(await readApproval(forPassBack.id), forPassBack)).toEqual({
      answer: "passed_back",
      reason: "Dry-run first",
    });
  });

  it("leaves every other kind of question and approval working identically to before", async () => {
    const app = buildApp({ deploymentMode: "authenticated" });
    const localApp = buildApp({ deploymentMode: "local_trusted" });
    const pluginServices = buildHostServices(db, "plugin-id", "paperclip.test-plugin", createPluginEventBus());

    // 1. Ordinary request_board_approval still works with board API key, local-board, plugin host, and legacy local-board phone.
    const ordinary1 = (await approvalService(db).create(f.companyId, {
      type: "request_board_approval",
      requestedByAgentId: f.seatAgentId,
      status: "pending",
      payload: { title: "Approve domain renewal", summary: "Annual renewal for example.test" },
    }))!;
    expect(
      (
        await request(app)
          .post(`/api/approvals/${ordinary1.id}/request-revision`)
          .set("Authorization", `Bearer ${f.boardKeyToken}`)
          .send({ decisionNote: "Add cost" })
      ).status,
    ).toBe(200);
    expect(
      (
        await request(app)
          .post(`/api/approvals/${ordinary1.id}/resubmit`)
          .set("Authorization", `Bearer ${f.seatToken}`)
          .send({ payload: { title: "Approve domain renewal ($12)", summary: "Annual renewal: $12/year" } })
      ).status,
    ).toBe(200);
    expect(
      (
        await request(app)
          .post(`/api/approvals/${ordinary1.id}/approve`)
          .set("Authorization", `Bearer ${f.boardKeyToken}`)
          .send({ decisionNote: "Approved via CLI key" })
      ).status,
    ).toBe(200);

    const ordinary2 = (await approvalService(db).create(f.companyId, {
      type: "request_board_approval",
      status: "pending",
      payload: { title: "Local trusted board check" },
    }))!;
    expect((await request(localApp).post(`/api/approvals/${ordinary2.id}/reject`).send({})).status).toBe(200);

    const ordinary3 = (await approvalService(db).create(f.companyId, {
      type: "request_board_approval",
      status: "pending",
      payload: { title: "Plugin relayed decision" },
    }))!;
    const pluginDecided = await pluginServices.approvals.decide({
      approvalId: ordinary3.id,
      companyId: f.companyId,
      action: "approve",
      actorUserId: f.ownerId,
    });
    expect(pluginDecided.approval.status).toBe("approved");

    const ordinary4 = (await approvalService(db).create(f.companyId, {
      type: "request_board_approval",
      status: "pending",
      payload: { title: "Legacy local-board phone check" },
    }))!;
    const localPhone = await pairPhoneFor("local-board", "local_trusted");
    const shownOrdinary = (await localPhone.feed()).needsYou.find((n) => n.id === ordinary4.id)!;
    expect(
      (await localPhone.decide({ id: ordinary4.id, decision: "approve", wording: shownOrdinary.wording })).status,
    ).toBe(200);

    // 2. Strategy approvals and owner-questions still work as before.
    const strategy = (await approvalService(db).create(f.companyId, {
      type: "approve_ceo_strategy",
      status: "pending",
      payload: { plan: "Focus on reliability" },
    }))!;
    expect(
      (
        await request(app)
          .post(`/api/approvals/${strategy.id}/approve`)
          .set("Authorization", `Bearer ${f.boardKeyToken}`)
          .send({})
      ).status,
    ).toBe(200);

    const askedQuestion = await request(app)
      .post(`/api/issues/${f.cardId}/owner-questions`)
      .set("Authorization", `Bearer ${f.otherAgentToken}`)
      .send({
        question: "Which backup window should we use?",
        choices: [{ label: "02:00 UTC" }, { label: "04:00 UTC" }],
        pick: 1,
        because: "Lowest traffic.",
      });
    expect(askedQuestion.status).toBe(201);
    const phone = await pairPhoneFor(f.ownerId);
    const qOnPhone = (await phone.feed()).questions.find((q) => q.id === askedQuestion.body.id)!;
    expect((await phone.answer({ id: qOnPhone.id, wording: qOnPhone.wording, choice: "choice_1" })).status).toBe(200);
  });
});
