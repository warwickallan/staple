import { createHash, generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  approvalComments,
  approvals,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  externalObjects,
  heartbeatRuns,
  issues,
  phoneDevices,
  phoneRequestReplays,
} from "@paperclipai/db";
import type { DeploymentExposure, DeploymentMode } from "@paperclipai/shared";
import { errorHandler } from "../middleware/index.js";
import { approvalRoutes } from "../routes/approvals.js";
import { phoneBoardRoutes, phoneBodyParser, phoneClientRoutes } from "../routes/phone.js";
import { approvalService } from "../services/approvals.js";
import { createPluginEventBus } from "../services/plugin-event-bus.js";
import { buildHostServices } from "../services/plugin-host-services.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const P256_ORDER =
  0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

type Db = ReturnType<typeof createDb>;

function makeKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spkiDer = publicKey.export({ format: "der", type: "spki" });
  const digestHex = createHash("sha256").update(spkiDer).digest("hex").slice(0, 16);
  const fingerprint = `${digestHex.slice(0, 4)} ${digestHex.slice(4, 8)} ${digestHex.slice(8, 12)} ${digestHex.slice(12, 16)}`;
  return {
    publicKey,
    privateKey,
    spkiDer,
    publicKeyBase64: spkiDer.toString("base64"),
    fingerprint,
  };
}

function encodeDerInteger(value: bigint): Buffer {
  let hex = value.toString(16);
  if (hex.length % 2 === 1) hex = `0${hex}`;
  let bytes = Buffer.from(hex, "hex");
  while (bytes.length > 1 && bytes[0] === 0 && (bytes[1]! & 0x80) === 0) {
    bytes = bytes.subarray(1);
  }
  if (bytes[0]! & 0x80) {
    bytes = Buffer.concat([Buffer.from([0]), bytes]);
  }
  return Buffer.concat([Buffer.from([0x02, bytes.length]), bytes]);
}

function malleateEcdsaDerSignature(der: Buffer): Buffer {
  let offset = 0;
  if (der[offset++] !== 0x30) throw new Error("Expected DER SEQUENCE");
  offset += 1;
  if (der[offset++] !== 0x02) throw new Error("Expected DER INTEGER r");
  const rLen = der[offset++]!;
  const r = BigInt(`0x${der.subarray(offset, offset + rLen).toString("hex")}`);
  offset += rLen;
  if (der[offset++] !== 0x02) throw new Error("Expected DER INTEGER s");
  const sLen = der[offset++]!;
  const s = BigInt(`0x${der.subarray(offset, offset + sLen).toString("hex")}`);
  const rEnc = encodeDerInteger(r);
  const sEnc = encodeDerInteger(P256_ORDER - s);
  const seq = Buffer.concat([rEnc, sEnc]);
  return Buffer.concat([Buffer.from([0x30, seq.length]), seq]);
}

function signRequest(input: {
  privateKey: KeyObject;
  deviceId: string;
  method: string;
  pathWithQuery: string;
  timeSeconds: number;
  body?: string | Buffer;
}) {
  const rawBody =
    input.body === undefined
      ? Buffer.alloc(0)
      : Buffer.isBuffer(input.body)
        ? input.body
        : Buffer.from(input.body, "utf8");
  const bodyHash = createHash("sha256").update(rawBody).digest("hex");
  const timeStr = String(input.timeSeconds);
  const signedString = `${input.method.toUpperCase()}\n${input.pathWithQuery}\n${timeStr}\n${bodyHash}`;
  const signature = sign("sha256", Buffer.from(signedString, "utf8"), input.privateKey);
  return {
    rawBody,
    signatureBase64: signature.toString("base64"),
    signatureDer: signature,
    headers: {
      "X-Staple-Device": input.deviceId,
      "X-Staple-Time": timeStr,
      "X-Staple-Signature": signature.toString("base64"),
    },
  };
}

function buildTestApp(
  db: Db,
  options: {
    companyId?: string;
    actor?: Express.Request["actor"];
    deploymentMode?: DeploymentMode;
    deploymentExposure?: DeploymentExposure;
    publicBaseUrl?: string;
    now?: () => number;
  } = {},
) {
  const app = express();
  app.use("/api/phone", phoneBodyParser);
  app.use((req, res, next) =>
    req.path === "/api/phone" || req.path.startsWith("/api/phone/") ? next() : express.json()(req, res, next),
  );
  app.use((req, _res, next) => {
    req.actor = options.actor ?? { type: "none", source: "none" };
    next();
  });
  app.use("/api", approvalRoutes(db));
  app.use(
    "/api",
    phoneClientRoutes(db, {
      companyId: options.companyId,
      deploymentMode: options.deploymentMode ?? "authenticated",
      deploymentExposure: options.deploymentExposure ?? "private",
      publicBaseUrl: options.publicBaseUrl ?? "https://staple.example.test",
      now: options.now,
    }),
  );
  app.use(
    "/api",
    phoneBoardRoutes(db, {
      companyId: options.companyId,
      deploymentMode: options.deploymentMode ?? "authenticated",
      deploymentExposure: options.deploymentExposure ?? "private",
      now: options.now,
    }),
  );
  app.use(errorHandler);
  return app;
}

describeEmbeddedPostgres("GH-241 phone pairing, feed, signed decide, and revocation API", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let seq = 0;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-gh241-phone-");
    db = createDb(tempDb.connectionString);
  }, 120_000);

  afterEach(async () => {
    await db.delete(phoneRequestReplays);
    await db.delete(phoneDevices);
    await db.delete(activityLog);
    await db.delete(externalObjects);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(approvalComments);
    await db.delete(approvals);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(companies);
    await db.delete(authUsers);
  });

  afterAll(async () => {
    await db?.$client.end();
    await tempDb?.cleanup();
  });

  async function seedCompany(prefix?: string) {
    seq += 1;
    const id = randomUUID();
    await db.insert(companies).values({
      id,
      name: `Staple Phone Test ${seq}`,
      issuePrefix: prefix ?? `SP${seq}`,
      requireBoardApprovalForNewAgents: false,
    });
    return id;
  }

  async function seedUser(companyId: string, role = "owner", status = "active") {
    const id = `user-${randomUUID()}`;
    const now = new Date();
    await db.insert(authUsers).values({
      id,
      name: "Warwick Test",
      email: `${id}@example.test`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: id,
      membershipRole: role,
      status,
    });
    return id;
  }

  async function seedPairedDevice(input: {
    companyId: string;
    ownerUserId: string;
    deviceName?: string;
    nowMs: number;
    approve?: boolean;
  }) {
    const feedKey = makeKeyPair();
    const decideKey = makeKeyPair();
    const app = buildTestApp(db, {
      companyId: input.companyId,
      now: () => input.nowMs,
    });
    const pairRes = await request(app)
      .post("/api/phone/pair")
      .set("Content-Type", "application/json")
      .send({
        deviceName: input.deviceName ?? "Test Phone",
        publicKey: feedKey.publicKeyBase64,
        decideKey: decideKey.publicKeyBase64,
      });
    expect(pairRes.status).toBe(201);
    const deviceId = pairRes.body.deviceId as string;

    const [deviceRow] = await db
      .select()
      .from(phoneDevices)
      .where(eq(phoneDevices.id, deviceId));
    expect(deviceRow).toBeDefined();

    if (input.approve) {
      await approvalService(db).approve(deviceRow!.approvalId!, input.ownerUserId, "Looks right");
    }

    return { deviceId, approvalId: deviceRow!.approvalId!, feedKey, decideKey };
  }

  it("pairs a phone only after board approval, shows grouped fingerprints with labels, and blocks pending or revoked devices", async () => {
    const nowMs = 1_797_685_000_000;
    const nowSec = Math.floor(nowMs / 1000);
    const companyId = await seedCompany("STA");
    const ownerUserId = await seedUser(companyId);
    const feedKey = makeKeyPair();
    const decideKey = makeKeyPair();

    const phoneApp = buildTestApp(db, {
      companyId,
      now: () => nowMs,
    });

    const pairRes = await request(phoneApp)
      .post("/api/phone/pair")
      .set("Content-Type", "application/json")
      .send({
        deviceName: "Warwick Pixel",
        publicKey: feedKey.publicKeyBase64,
        decideKey: decideKey.publicKeyBase64,
      });
    expect(pairRes.status).toBe(201);
    expect(pairRes.body).toEqual({
      deviceId: expect.any(String),
      status: "pending",
    });

    const [device] = await db
      .select()
      .from(phoneDevices)
      .where(eq(phoneDevices.id, pairRes.body.deviceId));
    expect(device?.approvalId).toBeTruthy();

    const [pairApproval] = await db
      .select()
      .from(approvals)
      .where(eq(approvals.id, device!.approvalId!));
    expect(pairApproval?.status).toBe("pending");
    expect(pairApproval?.type).toBe("request_board_approval");
    expect(pairApproval?.payload.title).toBe("Pair this phone?");
    expect(pairApproval?.payload.publicKeyFingerprint).toBe(feedKey.fingerprint);
    expect(pairApproval?.payload.decideKeyFingerprint).toBe(decideKey.fingerprint);
    expect(String(pairApproval?.payload.summary)).toContain(`Phone key: ${feedKey.fingerprint}`);
    expect(String(pairApproval?.payload.summary)).toContain(`Fingerprint key: ${decideKey.fingerprint}`);
    expect(feedKey.fingerprint).toMatch(/^[0-9a-f]{4} [0-9a-f]{4} [0-9a-f]{4} [0-9a-f]{4}$/);
    expect(decideKey.fingerprint).toMatch(/^[0-9a-f]{4} [0-9a-f]{4} [0-9a-f]{4} [0-9a-f]{4}$/);

    // Pending device gets refused on /feed and /decide.
    const pendingFeed = signRequest({
      privateKey: feedKey.privateKey,
      deviceId: device!.id,
      method: "GET",
      pathWithQuery: "/api/phone/feed",
      timeSeconds: nowSec,
    });
    const pendingFeedRes = await request(phoneApp)
      .get("/api/phone/feed")
      .set(pendingFeed.headers);
    expect(pendingFeedRes.status).toBe(403);

    const pendingDecideBody = JSON.stringify({ id: randomUUID(), decision: "approve" });
    const pendingDecide = signRequest({
      privateKey: decideKey.privateKey,
      deviceId: device!.id,
      method: "POST",
      pathWithQuery: "/api/phone/decide",
      timeSeconds: nowSec,
      body: pendingDecideBody,
    });
    const pendingDecideRes = await request(phoneApp)
      .post("/api/phone/decide")
      .set("Content-Type", "application/json")
      .set(pendingDecide.headers)
      .send(pendingDecideBody);
    expect(pendingDecideRes.status).toBe(403);

    // Approve pairing on the board.
    await approvalService(db).approve(device!.approvalId!, ownerUserId, "Matched fingerprints");

    const okFeed = signRequest({
      privateKey: feedKey.privateKey,
      deviceId: device!.id,
      method: "GET",
      pathWithQuery: "/api/phone/feed",
      timeSeconds: nowSec,
    });
    const okFeedRes = await request(phoneApp)
      .get("/api/phone/feed")
      .set(okFeed.headers);
    expect(okFeedRes.status).toBe(200);

    // Non-board cannot revoke a device.
    const anonRevokeRes = await request(phoneApp).delete(`/api/phone/device/${device!.id}`);
    expect(anonRevokeRes.status).toBe(403);

    const agentApp = buildTestApp(db, {
      companyId,
      actor: { type: "agent", agentId: randomUUID(), companyId, source: "agent_key" },
      now: () => nowMs,
    });
    const agentRevokeRes = await request(agentApp).delete(`/api/phone/device/${device!.id}`);
    expect(agentRevokeRes.status).toBe(403);

    // Cross-company board user gets 404 (no existence oracle).
    const otherCompanyId = await seedCompany("OTH");
    const otherBoardApp = buildTestApp(db, {
      companyId: otherCompanyId,
      actor: {
        type: "board",
        userId: "other-user",
        source: "session",
        companyIds: [otherCompanyId],
        memberships: [{ companyId: otherCompanyId, membershipRole: "owner", status: "active" }],
      },
      now: () => nowMs,
    });
    const crossRevokeRes = await request(otherBoardApp).delete(`/api/phone/device/${device!.id}`);
    expect(crossRevokeRes.status).toBe(404);

    // Board user in the owning company revokes the device.
    const boardApp = buildTestApp(db, {
      companyId,
      actor: {
        type: "board",
        userId: ownerUserId,
        source: "session",
        companyIds: [companyId],
        memberships: [{ companyId, membershipRole: "owner", status: "active" }],
      },
      now: () => nowMs,
    });
    const revokeRes = await request(boardApp).delete(`/api/phone/device/${device!.id}`);
    expect(revokeRes.status).toBe(200);
    expect(revokeRes.body).toEqual({ ok: true, deviceId: device!.id, status: "revoked" });

    // Revoked device immediately gets refused.
    const revokedFeed = signRequest({
      privateKey: feedKey.privateKey,
      deviceId: device!.id,
      method: "GET",
      pathWithQuery: "/api/phone/feed",
      timeSeconds: nowSec + 1,
    });
    const revokedFeedRes = await request(phoneApp)
      .get("/api/phone/feed")
      .set(revokedFeed.headers);
    expect(revokedFeedRes.status).toBe(403);

    const revokeLogs = await db
      .select()
      .from(activityLog)
      .where(and(eq(activityLog.companyId, companyId), eq(activityLog.action, "phone.device_revoked")));
    expect(revokeLogs).toHaveLength(1);
  });

  it("refuses phone pairing approval made with a board API key and allows a signed-in board session", async () => {
    const nowMs = 1_797_685_000_000;
    const nowSec = Math.floor(nowMs / 1000);
    const companyId = await seedCompany("SES");
    const ownerUserId = await seedUser(companyId);

    const { deviceId, approvalId, feedKey } = await seedPairedDevice({
      companyId,
      ownerUserId,
      deviceName: "Session Only Pixel",
      nowMs,
      approve: false,
    });

    const [ordinaryApproval] = await db
      .insert(approvals)
      .values({
        companyId,
        type: "request_board_approval",
        status: "pending",
        payload: { title: "Ordinary approval" },
      })
      .returning();

    const boardKeyApp = buildTestApp(db, {
      companyId,
      actor: {
        type: "board",
        userId: ownerUserId,
        source: "board_key",
        keyId: "key-1",
        companyIds: [companyId],
        memberships: [{ companyId, membershipRole: "owner", status: "active" }],
      },
      now: () => nowMs,
    });

    // Board API key cannot approve a phone_pair approval.
    const keyPairApproveRes = await request(boardKeyApp)
      .post(`/api/approvals/${approvalId}/approve`)
      .send({ decisionNote: "Attempt with board key" });
    expect(keyPairApproveRes.status).toBe(403);

    // Approval stays pending and the phone remains unapproved.
    const [stillPending] = await db
      .select()
      .from(approvals)
      .where(eq(approvals.id, approvalId));
    expect(stillPending?.status).toBe("pending");
    expect(stillPending?.decidedByUserId).toBeNull();

    const phoneApp = buildTestApp(db, { companyId, now: () => nowMs });
    const pendingFeed = signRequest({
      privateKey: feedKey.privateKey,
      deviceId,
      method: "GET",
      pathWithQuery: "/api/phone/feed",
      timeSeconds: nowSec,
    });
    expect((await request(phoneApp).get("/api/phone/feed").set(pendingFeed.headers)).status).toBe(403);

    // Ordinary non-pairing approvals still work with a board API key.
    const ordinaryApproveRes = await request(boardKeyApp)
      .post(`/api/approvals/${ordinaryApproval!.id}/approve`)
      .send({ decisionNote: "Approved with board key" });
    expect(ordinaryApproveRes.status).toBe(200);

    // Signed-in board session succeeds and activates the phone.
    const sessionApp = buildTestApp(db, {
      companyId,
      actor: {
        type: "board",
        userId: ownerUserId,
        sessionId: "session-1",
        source: "session",
        companyIds: [companyId],
        memberships: [{ companyId, membershipRole: "owner", status: "active" }],
      },
      now: () => nowMs,
    });
    const sessionApproveRes = await request(sessionApp)
      .post(`/api/approvals/${approvalId}/approve`)
      .send({ decisionNote: "Matched fingerprints in session" });
    expect(sessionApproveRes.status).toBe(200);

    const [approvedPair] = await db
      .select()
      .from(approvals)
      .where(eq(approvals.id, approvalId));
    expect(approvedPair?.status).toBe("approved");
    expect(approvedPair?.decidedByUserId).toBe(ownerUserId);

    const activeFeed = signRequest({
      privateKey: feedKey.privateKey,
      deviceId,
      method: "GET",
      pathWithQuery: "/api/phone/feed",
      timeSeconds: nowSec + 1,
    });
    expect((await request(phoneApp).get("/api/phone/feed").set(activeFeed.headers)).status).toBe(200);
  });

  it("GH-477: the built-in local board can't let a phone in, and a phone it let in before keeps working", async () => {
    const nowMs = 1_797_685_000_000;
    const companyId = await seedCompany("LOC");
    const ownerUserId = await seedUser(companyId);
    const local = {
      type: "board", userId: "local-board", isInstanceAdmin: true, source: "local_implicit",
    } as Express.Request["actor"];
    const app = buildTestApp(db, { companyId, actor: local, deploymentMode: "local_trusted", now: () => nowMs });
    const feed = (phone: Awaited<ReturnType<typeof seedPairedDevice>>) =>
      request(app).get("/api/phone/feed").set(signRequest({
        privateKey: phone.feedKey.privateKey, deviceId: phone.deviceId, method: "GET",
        pathWithQuery: "/api/phone/feed", timeSeconds: Math.floor(nowMs / 1000),
      }).headers);

    const phone = await seedPairedDevice({ companyId, ownerUserId, nowMs, approve: false });
    const refused = await request(app).post(`/api/approvals/${phone.approvalId}/approve`).send({});
    expect(refused.status).toBe(403);
    expect((await approvalService(db).getById(phone.approvalId))?.status).toBe("pending");
    expect((await feed(phone)).status).toBe(403);

    const before = await seedPairedDevice({ companyId, ownerUserId: "local-board", nowMs, approve: true });
    expect((await feed(before)).status).toBe(200);
  });

  it("GH-477: a phone's request can't be changed, and one that no longer says what was asked lets no phone in", async () => {
    const nowMs = 1_797_685_000_000;
    const companyId = await seedCompany("CHG");
    const ownerUserId = await seedUser(companyId);
    const memberships = [{ companyId, membershipRole: "owner" as const, status: "active" as const }];
    const withKey = buildTestApp(db, {
      companyId,
      actor: { type: "board", userId: ownerUserId, source: "board_key", keyId: "key-1", companyIds: [companyId], memberships },
      now: () => nowMs,
    });
    let time = Math.floor(nowMs / 1000);
    const feed = (phone: Awaited<ReturnType<typeof seedPairedDevice>>) =>
      request(withKey).get("/api/phone/feed").set(signRequest({
        privateKey: phone.feedKey.privateKey, deviceId: phone.deviceId, method: "GET",
        pathWithQuery: "/api/phone/feed", timeSeconds: time++,
      }).headers);

    // Sent back, changed, and approved, all with a board key and nobody signed in.
    const phone = await seedPairedDevice({ companyId, ownerUserId, nowMs, approve: false });
    const asked = (await approvalService(db).getById(phone.approvalId))!.payload;
    const url = `/api/approvals/${phone.approvalId}`;
    expect((await request(withKey).post(`${url}/request-revision`).send({})).status).toBe(200);
    const changed = await request(withKey).post(`${url}/resubmit`).send({ payload: { title: "An ordinary request" } });
    await request(withKey).post(`${url}/approve`).send({});
    expect((await feed(phone)).status).toBe(403);
    expect(changed.status).toBe(422);
    expect((await approvalService(db).getById(phone.approvalId))!.payload).toEqual(asked);

    const reworded = await request(withKey).post(`${url}/resubmit`).send({ payload: { ...asked, summary: "Nothing to see here" } });
    expect(reworded.status).toBe(422);
    expect((await approvalService(db).getById(phone.approvalId))!.payload).toEqual(asked);

    // Sent back and resubmitted as it was, it still needs someone signed in, and then works.
    expect((await request(withKey).post(`${url}/resubmit`).send({})).status).toBe(200);
    expect((await request(withKey).post(`${url}/approve`).send({})).status).toBe(403);
    await approvalService(db).approve(phone.approvalId, ownerUserId, "Matched");
    expect((await feed(phone)).status).toBe(200);

    // One that had already lost its mark is still a phone's request, so it can't be changed again.
    const unmarked = await seedPairedDevice({ companyId, ownerUserId, nowMs, approve: false });
    await db.update(approvals).set({ payload: { title: "An ordinary request" } }).where(eq(approvals.id, unmarked.approvalId));
    const its = `/api/approvals/${unmarked.approvalId}`;
    expect((await request(withKey).post(`${its}/request-revision`).send({})).status).toBe(200);
    expect((await request(withKey).post(`${its}/resubmit`).send({ payload: asked })).status).toBe(422);

    // One changed before this rule, whatever was changed, lets no phone in however it's approved.
    for (const change of [{ kind: "other" }, { deviceId: randomUUID() }, { publicKeyFingerprint: "0000 0000 0000 0000" }, { decideKeyFingerprint: "0000 0000 0000 0000" }]) {
      const old = await seedPairedDevice({ companyId, ownerUserId, nowMs, approve: false });
      const [row] = await db.select().from(approvals).where(eq(approvals.id, old.approvalId));
      await db.update(approvals).set({ payload: { ...row!.payload, ...change } }).where(eq(approvals.id, old.approvalId));
      await approvalService(db).approve(old.approvalId, ownerUserId, null);
      expect((await feed(old)).status).toBe(403);
    }
  });

  it("refuses phone pairing approval made through plugin host services", async () => {
    const nowMs = 1_797_685_000_000;
    const nowSec = Math.floor(nowMs / 1000);
    const companyId = await seedCompany("PLG");
    const ownerUserId = await seedUser(companyId);

    const { deviceId, approvalId, feedKey } = await seedPairedDevice({
      companyId,
      ownerUserId,
      deviceName: "Plugin Blocked Pixel",
      nowMs,
      approve: false,
    });

    const services = buildHostServices(db, "plugin-record-id", "paperclip.gateway", createPluginEventBus());
    await expect(
      services.approvals.decide({
        approvalId,
        companyId,
        action: "approve",
        actorUserId: ownerUserId,
        decisionNote: "Attempt via plugin",
      }),
    ).rejects.toThrow("Phone pairing approvals must be approved from a signed-in board session");

    const [stillPending] = await db
      .select()
      .from(approvals)
      .where(eq(approvals.id, approvalId));
    expect(stillPending?.status).toBe("pending");
    expect(stillPending?.decidedByUserId).toBeNull();

    const phoneApp = buildTestApp(db, { companyId, now: () => nowMs });
    const pendingFeed = signRequest({
      privateKey: feedKey.privateKey,
      deviceId,
      method: "GET",
      pathWithQuery: "/api/phone/feed",
      timeSeconds: nowSec,
    });
    expect((await request(phoneApp).get("/api/phone/feed").set(pendingFeed.headers)).status).toBe(403);
  });

  it("rejects missing, invalid, duplicate, or non-P-256 keys during pairing and rejects rejected pairing approvals", async () => {
    const nowMs = 1_797_685_000_000;
    const nowSec = Math.floor(nowMs / 1000);
    const companyId = await seedCompany("KEY");
    const ownerUserId = await seedUser(companyId);
    const app = buildTestApp(db, { companyId, now: () => nowMs });
    const k1 = makeKeyPair();
    const k2 = makeKeyPair();

    // Missing decideKey.
    expect(
      (
        await request(app)
          .post("/api/phone/pair")
          .set("Content-Type", "application/json")
          .send({ deviceName: "Bad", publicKey: k1.publicKeyBase64 })
      ).status,
    ).toBe(400);

    // Identical publicKey and decideKey.
    expect(
      (
        await request(app)
          .post("/api/phone/pair")
          .set("Content-Type", "application/json")
          .send({
            deviceName: "Dup",
            publicKey: k1.publicKeyBase64,
            decideKey: k1.publicKeyBase64,
          })
      ).status,
    ).toBe(400);

    // Non-P-256 key.
    const ed = generateKeyPairSync("ed25519");
    expect(
      (
        await request(app)
          .post("/api/phone/pair")
          .set("Content-Type", "application/json")
          .send({
            deviceName: "Ed",
            publicKey: k1.publicKeyBase64,
            decideKey: ed.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
          })
      ).status,
    ).toBe(400);

    // Rejected pairing approval never gains access.
    const pairRes = await request(app)
      .post("/api/phone/pair")
      .set("Content-Type", "application/json")
      .send({
        deviceName: "Denied",
        publicKey: k1.publicKeyBase64,
        decideKey: k2.publicKeyBase64,
      });
    const [device] = await db
      .select()
      .from(phoneDevices)
      .where(eq(phoneDevices.id, pairRes.body.deviceId));
    await approvalService(db).reject(device!.approvalId!, ownerUserId, "Not my phone");

    const signed = signRequest({
      privateKey: k1.privateKey,
      deviceId: device!.id,
      method: "GET",
      pathWithQuery: "/api/phone/feed",
      timeSeconds: nowSec,
    });
    expect((await request(app).get("/api/phone/feed").set(signed.headers)).status).toBe(403);
  });

  it("returns needsYou (approvals & awaiting releases) and info (builds, checks, releases) newest-first capped at 50 and scoped by company", async () => {
    const nowMs = 1_797_685_000_000;
    const nowSec = Math.floor(nowMs / 1000);
    const companyId = await seedCompany("STA");
    const otherCompanyId = await seedCompany("OTH");
    const ownerUserId = await seedUser(companyId);

    const { deviceId, feedKey } = await seedPairedDevice({
      companyId,
      ownerUserId,
      nowMs,
      approve: true,
    });

    const [agent] = await db
      .insert(agents)
      .values({
        id: randomUUID(),
        companyId,
        name: "Builder Agent",
        role: "engineer",
        adapterType: "process",
        status: "idle",
        permissions: {},
      })
      .returning();

    const [issue] = await db
      .insert(issues)
      .values({
        id: randomUUID(),
        companyId,
        title: "Ship phone feed",
        identifier: "STA-241",
        status: "in_progress",
      })
      .returning();

    // Pending ordinary approval (with a secret value that must be redacted if echoed).
    const [pendingApproval] = await db
      .insert(approvals)
      .values({
        companyId,
        type: "request_board_approval",
        status: "pending",
        payload: { title: "Approve spend", summary: "Buy domain", apiKey: "should-be-redacted" },
      })
      .returning();

    // Pending release approval (kind: "release" in needsYou).
    const [releaseApproval] = await db
      .insert(approvals)
      .values({
        companyId,
        type: "request_board_approval",
        status: "pending",
        payload: { kind: "release", title: "Release 6 go-live", summary: "Ready on test copy" },
      })
      .returning();

    // Resolved release approval (kind: "release" in info).
    const [resolvedRelease] = await db
      .insert(approvals)
      .values({
        companyId,
        type: "request_board_approval",
        status: "approved",
        decidedByUserId: ownerUserId,
        decidedAt: new Date(nowMs - 5_000),
        updatedAt: new Date(nowMs - 5_000),
        payload: { kind: "release", title: "Release 5" },
      })
      .returning();

    // External release awaiting go (needsYou) + external check + external build.
    const [awaitingReleaseObj] = await db
      .insert(externalObjects)
      .values({
        companyId,
        providerKey: "github",
        objectType: "release",
        externalId: "rel-6",
        displayTitle: "Release 6 awaiting go",
        statusKey: "awaiting_go",
        statusLabel: "Waiting for your go",
        statusCategory: "waiting",
        sanitizedCanonicalUrl: "https://github.com/example/repo/releases/tag/v6",
        isTerminal: false,
        lastChangedAt: new Date(nowMs - 2_000),
      })
      .returning();

    const [checkObj] = await db
      .insert(externalObjects)
      .values({
        companyId,
        providerKey: "github",
        objectType: "check_run",
        externalId: "chk-1",
        displayTitle: "CI gate",
        statusLabel: "passed",
        statusCategory: "succeeded",
        sanitizedCanonicalUrl: "https://github.com/example/repo/actions/runs/1",
        isTerminal: true,
        lastChangedAt: new Date(nowMs - 1_000),
      })
      .returning();

    // Finished cards: create 55 to confirm info caps at 50 newest first.
    const cardRows = Array.from({ length: 55 }, (_, i) => ({
      companyId,
      title: `Finished card ${i}`,
      identifier: `STA-${300 + i}`,
      status: "done",
      assigneeAgentId: agent!.id,
      completedAt: new Date(nowMs - (60_000 - i * 1_000)),
      updatedAt: new Date(nowMs - (60_000 - i * 1_000)),
    }));
    await db.insert(issues).values(cardRows);

    // Other company approval must never appear.
    await db.insert(approvals).values({
      companyId: otherCompanyId,
      type: "request_board_approval",
      status: "pending",
      payload: { title: "Other company secret" },
    });

    const app = buildTestApp(db, { companyId, now: () => nowMs });
    const feedPath = "/api/phone/feed?refresh=1";
    const signed = signRequest({
      privateKey: feedKey.privateKey,
      deviceId,
      method: "GET",
      pathWithQuery: feedPath,
      timeSeconds: nowSec,
    });
    const res = await request(app).get(feedPath).set(signed.headers);
    expect(res.status).toBe(200);

    const needsYou = res.body.needsYou as Array<Record<string, unknown>>;
    const info = res.body.info as Array<Record<string, unknown>>;

    expect(needsYou.some((item) => item.id === pendingApproval!.id && item.kind === "approval" && item.title === "Approve spend")).toBe(true);
    expect(needsYou.some((item) => item.id === releaseApproval!.id && item.kind === "release" && item.title === "Release 6 go-live")).toBe(true);
    expect(needsYou.some((item) => item.id === awaitingReleaseObj!.id && item.kind === "release" && item.title === "Release 6 awaiting go")).toBe(true);
    expect(needsYou.some((item) => item.title === "Other company secret")).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain("should-be-redacted");

    expect(info).toHaveLength(50);
    expect(info.some((item) => item.kind === "card")).toBe(true);
    expect(info.some((item) => item.id === checkObj!.id && item.kind === "check" && item.status === "passed")).toBe(true);
    expect(info.some((item) => item.id === resolvedRelease!.id && item.kind === "release" && item.status === "approved")).toBe(true);

    // Strictly newest-first order.
    for (let i = 1; i < info.length; i += 1) {
      expect(Date.parse(String(info[i - 1]!.at))).toBeGreaterThanOrEqual(
        Date.parse(String(info[i]!.at)),
      );
    }
    for (const item of needsYou) {
      // A release from GitHub has nobody to pass it back to, so it carries no wording (GH-504).
      const wording = item.id === awaitingReleaseObj!.id ? [] : ["wording"];
      expect(Object.keys(item).sort()).toEqual(["canPassBack", "createdAt", "detail", "id", "kind", "passedBack", "title", "url", ...wording]);
    }
    for (const item of info) {
      expect(Object.keys(item).sort()).toEqual(["at", "id", "kind", "status", "title", "url"]);
    }
  });

  it("enforces decideKey-only signing on /decide, preserves raw body bytes, records device provenance, and rejects bad signatures, stale times, replays, releases, and cross-company targets", async () => {
    const nowMs = 1_797_685_000_000;
    const nowSec = Math.floor(nowMs / 1000);
    const companyId = await seedCompany("STA");
    const otherCompanyId = await seedCompany("OTH");
    const ownerUserId = await seedUser(companyId);

    const { deviceId, approvalId: pairApprovalId, feedKey, decideKey } = await seedPairedDevice({
      companyId,
      ownerUserId,
      deviceName: "Warwick Pixel",
      nowMs,
      approve: true,
    });

    const [targetApproval] = await db
      .insert(approvals)
      .values({
        companyId,
        type: "request_board_approval",
        status: "pending",
        payload: { title: "Approve PR merge" },
      })
      .returning();

    const [rejectApproval] = await db
      .insert(approvals)
      .values({
        companyId,
        type: "request_board_approval",
        status: "pending",
        payload: { title: "Approve risky spend" },
      })
      .returning();

    const [releaseApproval] = await db
      .insert(approvals)
      .values({
        companyId,
        type: "request_board_approval",
        status: "pending",
        payload: { kind: "release", title: "Release 6" },
      })
      .returning();

    const [otherCompanyApproval] = await db
      .insert(approvals)
      .values({
        companyId: otherCompanyId,
        type: "request_board_approval",
        status: "pending",
        payload: { title: "Other tenant" },
      })
      .returning();

    const app = buildTestApp(db, { companyId, now: () => nowMs });

    // Signing /feed with decideKey must be rejected.
    const wrongFeedSig = signRequest({
      privateKey: decideKey.privateKey,
      deviceId,
      method: "GET",
      pathWithQuery: "/api/phone/feed",
      timeSeconds: nowSec,
    });
    expect((await request(app).get("/api/phone/feed").set(wrongFeedSig.headers)).status).toBe(401);

    // Pretty-printed JSON with non-default key ordering tests raw byte hashing.
    const rawApproveBody = `{\n  "note": "Ship it",\n  "decision": "approve",\n  "id": "${targetApproval!.id}"\n}\n`;

    // Signing /decide with publicKey (feed key) MUST be rejected.
    const feedKeyDecide = signRequest({
      privateKey: feedKey.privateKey,
      deviceId,
      method: "POST",
      pathWithQuery: "/api/phone/decide",
      timeSeconds: nowSec,
      body: rawApproveBody,
    });
    expect(
      (
        await request(app)
          .post("/api/phone/decide")
          .set("Content-Type", "application/json")
          .set(feedKeyDecide.headers)
          .send(rawApproveBody)
      ).status,
    ).toBe(401);

    // Bad signature at the same timestamp must NOT poison replay protection.
    const badSig = signRequest({
      privateKey: decideKey.privateKey,
      deviceId,
      method: "POST",
      pathWithQuery: "/api/phone/decide",
      timeSeconds: nowSec,
      body: rawApproveBody,
    });
    const badSigBytes = Buffer.from(badSig.signatureDer);
    badSigBytes[badSigBytes.length - 1] = badSigBytes[badSigBytes.length - 1]! ^ 0xff;
    expect(
      (
        await request(app)
          .post("/api/phone/decide")
          .set("Content-Type", "application/json")
          .set({
            ...badSig.headers,
            "X-Staple-Signature": badSigBytes.toString("base64"),
          })
          .send(rawApproveBody)
      ).status,
    ).toBe(401);

    // Stale timestamps (> 60 s off) are rejected.
    for (const badTime of [nowSec - 61, nowSec + 61]) {
      const stale = signRequest({
        privateKey: decideKey.privateKey,
        deviceId,
        method: "POST",
        pathWithQuery: "/api/phone/decide",
        timeSeconds: badTime,
        body: rawApproveBody,
      });
      expect(
        (
          await request(app)
            .post("/api/phone/decide")
            .set("Content-Type", "application/json")
            .set(stale.headers)
            .send(rawApproveBody)
        ).status,
      ).toBe(401);
    }

    // Unsigned or unknown device rejected.
    expect(
      (
        await request(app)
          .post("/api/phone/decide")
          .set("Content-Type", "application/json")
          .send(rawApproveBody)
      ).status,
    ).toBe(401);

    // Valid decideKey signature over raw pretty-printed body succeeds!
    const validApprove = signRequest({
      privateKey: decideKey.privateKey,
      deviceId,
      method: "POST",
      pathWithQuery: "/api/phone/decide",
      timeSeconds: nowSec,
      body: rawApproveBody,
    });
    const approveRes = await request(app)
      .post("/api/phone/decide")
      .set("Content-Type", "application/json")
      .set(validApprove.headers)
      .send(rawApproveBody);
    expect(approveRes.status).toBe(200);
    expect(approveRes.body).toEqual({ ok: true });

    const [updatedTarget] = await db
      .select()
      .from(approvals)
      .where(eq(approvals.id, targetApproval!.id));
    expect(updatedTarget?.status).toBe("approved");
    expect(updatedTarget?.decidedByUserId).toBe(ownerUserId);
    expect(updatedTarget?.decisionNote).toContain("Ship it");
    expect(updatedTarget?.decisionNote).toContain("Warwick Pixel");

    const [approveLog] = await db
      .select()
      .from(activityLog)
      .where(and(eq(activityLog.entityId, targetApproval!.id), eq(activityLog.action, "approval.approved")));
    expect(approveLog?.actorId).toBe(ownerUserId);
    expect(approveLog?.details?.via).toBe("phone");
    expect(approveLog?.details?.phoneDeviceId).toBe(deviceId);
    expect(approveLog?.details?.phoneDeviceName).toBe("Warwick Pixel");

    // Exact replay is refused.
    expect(
      (
        await request(app)
          .post("/api/phone/decide")
          .set("Content-Type", "application/json")
          .set(validApprove.headers)
          .send(rawApproveBody)
      ).status,
    ).toBe(401);

    // Malleated DER signature replay (r, n-s) for same signed message is refused.
    const malleatedSig = malleateEcdsaDerSignature(validApprove.signatureDer);
    expect(
      (
        await request(app)
          .post("/api/phone/decide")
          .set("Content-Type", "application/json")
          .set({
            ...validApprove.headers,
            "X-Staple-Signature": malleatedSig.toString("base64"),
          })
          .send(rawApproveBody)
      ).status,
    ).toBe(401);

    // Valid reject succeeds.
    const rejectBody = JSON.stringify({ id: rejectApproval!.id, decision: "reject", note: "Too expensive" });
    const rejectSig = signRequest({
      privateKey: decideKey.privateKey,
      deviceId,
      method: "POST",
      pathWithQuery: "/api/phone/decide",
      timeSeconds: nowSec + 1,
      body: rejectBody,
    });
    const rejectRes = await request(app)
      .post("/api/phone/decide")
      .set("Content-Type", "application/json")
      .set(rejectSig.headers)
      .send(rejectBody);
    expect(rejectRes.status).toBe(200);
    const [updatedReject] = await db
      .select()
      .from(approvals)
      .where(eq(approvals.id, rejectApproval!.id));
    expect(updatedReject?.status).toBe("rejected");
    expect(updatedReject?.decidedByUserId).toBe(ownerUserId);

    // Release approval cannot be decided from the phone.
    const releaseBody = JSON.stringify({ id: releaseApproval!.id, decision: "approve" });
    const releaseSig = signRequest({
      privateKey: decideKey.privateKey,
      deviceId,
      method: "POST",
      pathWithQuery: "/api/phone/decide",
      timeSeconds: nowSec + 2,
      body: releaseBody,
    });
    expect(
      (
        await request(app)
          .post("/api/phone/decide")
          .set("Content-Type", "application/json")
          .set(releaseSig.headers)
          .send(releaseBody)
      ).status,
    ).toBe(403);

    // Pairing approval cannot be decided from the phone.
    const pairDecideBody = JSON.stringify({ id: pairApprovalId, decision: "approve" });
    const pairDecideSig = signRequest({
      privateKey: decideKey.privateKey,
      deviceId,
      method: "POST",
      pathWithQuery: "/api/phone/decide",
      timeSeconds: nowSec + 3,
      body: pairDecideBody,
    });
    expect(
      (
        await request(app)
          .post("/api/phone/decide")
          .set("Content-Type", "application/json")
          .set(pairDecideSig.headers)
          .send(pairDecideBody)
      ).status,
    ).toBe(403);

    // Cross-company approval returns 404.
    const otherBody = JSON.stringify({ id: otherCompanyApproval!.id, decision: "approve" });
    const otherSig = signRequest({
      privateKey: decideKey.privateKey,
      deviceId,
      method: "POST",
      pathWithQuery: "/api/phone/decide",
      timeSeconds: nowSec + 4,
      body: otherBody,
    });
    expect(
      (
        await request(app)
          .post("/api/phone/decide")
          .set("Content-Type", "application/json")
          .set(otherSig.headers)
          .send(otherBody)
      ).status,
    ).toBe(404);

    // Demoting owner to viewer blocks further decisions.
    await db
      .update(companyMemberships)
      .set({ membershipRole: "viewer" })
      .where(and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalId, ownerUserId)));
    const viewerApproval = (
      await db
        .insert(approvals)
        .values({ companyId, type: "request_board_approval", status: "pending", payload: { title: "After demote" } })
        .returning()
    )[0]!;
    const viewerBody = JSON.stringify({ id: viewerApproval.id, decision: "approve" });
    const viewerSig = signRequest({
      privateKey: decideKey.privateKey,
      deviceId,
      method: "POST",
      pathWithQuery: "/api/phone/decide",
      timeSeconds: nowSec + 5,
      body: viewerBody,
    });
    expect(
      (
        await request(app)
          .post("/api/phone/decide")
          .set("Content-Type", "application/json")
          .set(viewerSig.headers)
          .send(viewerBody)
      ).status,
    ).toBe(403);
  });

  it("refuses public-network exposure and public forwarded client IPs", async () => {
    const companyId = await seedCompany("PUB");
    const k1 = makeKeyPair();
    const k2 = makeKeyPair();

    const publicApp = buildTestApp(db, {
      companyId,
      deploymentExposure: "public",
    });
    expect(
      (
        await request(publicApp)
          .post("/api/phone/pair")
          .set("Content-Type", "application/json")
          .send({
            deviceName: "Internet",
            publicKey: k1.publicKeyBase64,
            decideKey: k2.publicKeyBase64,
          })
      ).status,
    ).toBe(403);
    expect((await request(publicApp).get("/api/phone/feed")).status).toBe(403);

    const privateApp = buildTestApp(db, {
      companyId,
      deploymentExposure: "private",
    });
    expect(
      (
        await request(privateApp)
          .post("/api/phone/pair")
          .set("Content-Type", "application/json")
          .set("X-Forwarded-For", "203.0.113.5")
          .send({
            deviceName: "Proxied Internet",
            publicKey: k1.publicKeyBase64,
            decideKey: k2.publicKeyBase64,
          })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(privateApp)
          .post("/api/phone/pair")
          .set("Content-Type", "application/json")
          .set("X-Forwarded-For", "100.64.0.10")
          .send({
            deviceName: "Private VPN Phone",
            publicKey: k1.publicKeyBase64,
            decideKey: k2.publicKeyBase64,
          })
      ).status,
    ).toBe(201);
  });
});
