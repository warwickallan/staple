import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import request from "supertest";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  computeNostrEventId,
  getPublicKeyHex,
  signBip340,
  type BuzzCommentLike,
  type BuzzReadOptions,
  type BuzzRelaySocket,
  type BuzzThreadsReadResult,
  type RawNostrEvent,
} from "../services/buzz-thread.js";

vi.mock("../services/activity-log.js", () => ({
  logActivity: vi.fn(async () => undefined),
  publishActivity: vi.fn(),
}));

vi.mock("../services/fast-responses.js", () => ({
  enqueueFastResponse: vi.fn(async () => undefined),
}));

vi.mock("../services/execution-blocker.js", () => ({
  getExecutionBlocker: vi.fn(async () => null),
}));

vi.mock("../realtime/runner-prp-ws.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../realtime/runner-prp-ws.js")>(),
  queueLiveRunnerPrpCommand: vi.fn(),
}));

vi.mock("../services/native-runtime/native-question-bridge.js", () => ({
  deliverNativeQuestionResponse: vi.fn(async () => "not_native"),
  nativeQuestionRunToCancel: vi.fn(async () => null),
  validateNativeQuestionResponseInput: vi.fn(),
}));

vi.mock("../services/runner-goals.js", () => ({
  runnerGoalService: () => ({
    projection: vi.fn(async () => null),
    act: vi.fn(),
  }),
  RunnerGoalActionError: class RunnerGoalActionError extends Error {},
  RunnerGoalConflictError: class RunnerGoalConflictError extends Error {},
}));

const mockIssueService = vi.hoisted(() => ({
  getById: vi.fn(),
  getByIdentifier: vi.fn(),
  listComments: vi.fn(),
  update: vi.fn(),
  addComment: vi.fn(),
  create: vi.fn(),
}));

const mockAccessDecide = vi.hoisted(() => vi.fn());

const createServicesMock = vi.hoisted(() => () => ({
  companyService: () => ({ getById: vi.fn(async () => ({ id: "company-1" })) }),
  accessService: () => ({
    canUser: vi.fn(async () => true),
    decide: mockAccessDecide,
    hasPermission: vi.fn(async () => true),
  }),
  agentService: () => ({
    getById: vi.fn(async () => null),
    resolveByReference: vi.fn(async (_c: string, raw: string) => ({ ambiguous: false, agent: { id: raw } })),
  }),
  companySkillService: () => ({ completeTestRunForIssue: vi.fn(async () => null) }),
  documentAnnotationService: () => ({ remapOpenThreadsForDocument: async () => [] }),
  documentService: () => ({}),
  executionWorkspaceService: () => ({}),
  feedbackService: () => ({
    listIssueVotesForUser: vi.fn(async () => []),
    saveIssueVote: vi.fn(async () => ({ vote: null, consentEnabledNow: false, sharingEnabled: false })),
  }),
  goalService: () => ({}),
  heartbeatService: () => ({
    wakeup: vi.fn(async () => undefined),
    getRun: vi.fn(async () => null),
  }),
  instanceSettingsService: () => ({
    get: vi.fn(async () => ({
      id: "instance-settings-1",
      general: { censorUsernameInLogs: false, feedbackDataSharingPreference: "prompt" },
    })),
    listCompanyIds: vi.fn(async () => ["company-1"]),
  }),
  issueApprovalService: () => ({}),
  issueReferenceService: () => ({
    deleteDocumentSource: async () => undefined,
    diffIssueReferenceSummary: () => ({ addedReferencedIssues: [], removedReferencedIssues: [], currentReferencedIssues: [] }),
    emptySummary: () => ({ outbound: [], inbound: [] }),
    listIssueReferenceSummary: async () => ({ outbound: [], inbound: [] }),
    syncComment: async () => undefined,
    syncDocument: async () => undefined,
    syncIssue: async () => undefined,
  }),
  issueRecoveryActionService: () => ({
    getActiveForIssue: vi.fn(async () => null),
    listActiveForIssues: vi.fn(async () => new Map()),
  }),
  issueTreeControlService: () => ({ getActivePauseHoldGate: vi.fn(async () => null) }),
  issueService: () => mockIssueService,
  issueThreadInteractionService: () => ({
    expirePendingInteractionsForTerminalIssue: vi.fn(async () => []),
    expireRequestConfirmationsSupersededByComment: vi.fn(async () => []),
    expireStaleRequestConfirmationsForIssueDocument: vi.fn(async () => []),
  }),
  logActivity: vi.fn(async () => undefined),
  projectService: () => ({}),
  questionResponseDeliveryService: () => ({ deliver: vi.fn(async () => undefined) }),
  routineService: () => ({ syncRunStatusForIssue: vi.fn(async () => undefined) }),
  workProductService: () => ({}),
}));

vi.mock("../services/index.js", createServicesMock);

const ISSUE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CHANNEL_ID = "11111111-2222-3333-4444-555555555555";
const DISALLOWED_CHANNEL_ID = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff";
const ROOT_ID = "a".repeat(64);
const DISALLOWED_ROOT_ID = "d".repeat(64);
const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32_GENERATORS = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function polymod(values: number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i += 1) {
      if ((top >> i) & 1) chk ^= BECH32_GENERATORS[i]!;
    }
  }
  return chk;
}

function encodeBech32(hrp: string, dataBytes: Uint8Array): string {
  const words: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const byte of dataBytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      words.push((acc >> bits) & 31);
    }
  }
  if (bits > 0) words.push((acc << (5 - bits)) & 31);
  const hrpExpanded: number[] = [];
  for (let i = 0; i < hrp.length; i += 1) hrpExpanded.push(hrp.charCodeAt(i) >> 5);
  hrpExpanded.push(0);
  for (let i = 0; i < hrp.length; i += 1) hrpExpanded.push(hrp.charCodeAt(i) & 31);
  const chk = polymod([...hrpExpanded, ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = Array.from({ length: 6 }, (_, i) => (chk >> (5 * (5 - i))) & 31);
  return `${hrp}1${[...words, ...checksum].map((v) => BECH32_CHARSET[v]!).join("")}`;
}

const TEST_SK_BYTES = Uint8Array.from(Buffer.from("11".repeat(32), "hex"));
const TEST_NSEC = encodeBech32("nsec", TEST_SK_BYTES);
const AUTHOR_SK_BYTES = Uint8Array.from(Buffer.from("22".repeat(32), "hex"));
const tempDirs: string[] = [];

function createTempIdentityFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "staple-buzz-routes-test-"));
  tempDirs.push(dir);
  const filePath = join(dir, "identity.txt");
  writeFileSync(filePath, `nsec: ${TEST_NSEC}\n`, "utf8");
  return filePath;
}

class MockBuzzSocket extends EventEmitter implements BuzzRelaySocket {
  readyState = 0;
  closed = false;

  constructor(private readonly handler: (frame: unknown[], socket: MockBuzzSocket) => void) {
    super();
    queueMicrotask(() => {
      if (this.closed) return;
      this.readyState = 1;
      this.emit("open");
    });
  }

  send(raw: string): void {
    const parsed = JSON.parse(raw) as unknown[];
    this.handler(parsed, this);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  terminate(): void {
    this.close();
  }
}

function makeSignedEvent(input: {
  kind: number;
  created_at: number;
  tags: string[][];
  content: string;
}): RawNostrEvent & { sig: string } {
  const base = {
    pubkey: getPublicKeyHex(AUTHOR_SK_BYTES),
    created_at: input.created_at,
    kind: input.kind,
    tags: input.tags,
    content: input.content,
  };
  const id = computeNostrEventId(base);
  const { sigHex } = signBip340(Buffer.from(id, "hex"), AUTHOR_SK_BYTES);
  return { ...base, id, sig: sigHex };
}

function makeIssue(overrides: Record<string, unknown> = {}) {
  return {
    id: ISSUE_ID,
    companyId: "company-1",
    identifier: "STA-101",
    title: "Buzz linked task",
    status: "in_progress",
    priority: "medium",
    projectId: null,
    goalId: null,
    parentId: null,
    assigneeAgentId: null,
    assigneeUserId: "board-user-1",
    createdByUserId: "board-user-1",
    hiddenAt: null,
    ...overrides,
  };
}

type ReadBuzzThreadsFn = (
  comments: readonly BuzzCommentLike[],
  options?: BuzzReadOptions,
) => Promise<BuzzThreadsReadResult>;

async function createApp(
  actor: Record<string, unknown>,
  readBuzzThreads?: ReadBuzzThreadsFn,
  buzzReadOptions?: BuzzReadOptions,
) {
  const [{ errorHandler }, { issueRoutes }] = await Promise.all([
    vi.importActual<typeof import("../middleware/index.js")>("../middleware/index.js"),
    vi.importActual<typeof import("../routes/issues.js")>("../routes/issues.js"),
  ]);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = actor;
    next();
  });
  const dbStub = {
    select: () => ({ from: () => ({ where: async () => [] }) }),
    transaction: async (cb: (tx: unknown) => Promise<unknown>) => cb({}),
  };
  app.use("/api", issueRoutes(dbStub as any, {} as any, { readBuzzThreads, buzzReadOptions }));
  app.use(errorHandler);
  return { app, readBuzzThreads };
}

describe("GET /api/issues/:id/buzz-thread", () => {
  beforeAll(async () => {
    vi.resetModules();
    vi.doUnmock("../routes/issues.js");
    vi.doUnmock("../routes/authz.js");
    vi.doUnmock("../middleware/index.js");
    vi.doMock("../services/index.js", createServicesMock);
  });

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  beforeEach(() => {
    vi.resetAllMocks();
    mockAccessDecide.mockResolvedValue({
      allowed: true,
      action: "issue:read",
      reason: "allow_explicit_grant",
      explanation: "Allowed.",
    });
    mockIssueService.getById.mockResolvedValue(makeIssue());
    mockIssueService.getByIdentifier.mockResolvedValue(null);
    mockIssueService.listComments.mockResolvedValue([]);
  });

  it("rejects unauthenticated callers with 401 before touching comments or Buzz", async () => {
    const readBuzzThreads = vi.fn<ReadBuzzThreadsFn>();
    const { app } = await createApp({ type: "none" }, readBuzzThreads);
    const res = await request(app).get(`/api/issues/${ISSUE_ID}/buzz-thread`);
    expect(res.status).toBe(401);
    expect(mockIssueService.listComments).not.toHaveBeenCalled();
    expect(readBuzzThreads).not.toHaveBeenCalled();
  });

  it("returns 404 for missing or cross-company issues without existence leak", async () => {
    mockIssueService.getById.mockResolvedValue(makeIssue({ companyId: "company-other" }));
    const readBuzzThreads = vi.fn<ReadBuzzThreadsFn>();
    const { app } = await createApp(
      { type: "board", userId: "u1", source: "session", companyIds: ["company-1"] },
      readBuzzThreads,
    );
    const res = await request(app).get(`/api/issues/${ISSUE_ID}/buzz-thread`);
    expect(res.status).toBe(404);
    expect(readBuzzThreads).not.toHaveBeenCalled();
  });

  it("returns 403 for scoped board API keys lacking unrestricted company scope", async () => {
    const readBuzzThreads = vi.fn<ReadBuzzThreadsFn>();
    const { app } = await createApp(
      {
        type: "board",
        userId: "u1",
        source: "board_key",
        keyCompanyId: "company-1",
        keyScopes: { actions: ["issues:read"] },
        companyIds: ["company-1"],
      },
      readBuzzThreads,
    );
    const res = await request(app).get(`/api/issues/${ISSUE_ID}/buzz-thread`);
    expect(res.status).toBe(403);
    expect(readBuzzThreads).not.toHaveBeenCalled();
  });

  it("returns 404 when private issue ACL denies issue:read", async () => {
    mockAccessDecide.mockResolvedValue({
      allowed: false,
      action: "issue:read",
      reason: "deny_issue_private",
      explanation: "Private issue.",
    });
    const readBuzzThreads = vi.fn<ReadBuzzThreadsFn>();
    const { app } = await createApp(
      { type: "board", userId: "u2", source: "session", companyIds: ["company-1"] },
      readBuzzThreads,
    );
    const res = await request(app).get(`/api/issues/${ISSUE_ID}/buzz-thread`);
    expect(res.status).toBe(404);
    expect(readBuzzThreads).not.toHaveBeenCalled();
  });

  it("returns live read-only Buzz thread with private no-store cache headers and zero DB writes", async () => {
    const uri = `buzz://message?channel=${CHANNEL_ID}&id=${ROOT_ID}&thread=${ROOT_ID}`;
    mockIssueService.getByIdentifier.mockResolvedValue(makeIssue());
    mockIssueService.listComments.mockResolvedValue([
      { id: "comment-1", body: `Discuss in ${uri}` },
    ]);
    const livePayload: BuzzThreadsReadResult = {
      configured: true,
      status: "ok",
      readOnly: true,
      links: [{ link: uri, channel: CHANNEL_ID, threadRoot: ROOT_ID, linkedMessageId: ROOT_ID }],
      threads: [{
        link: uri,
        channel: CHANNEL_ID,
        threadRoot: ROOT_ID,
        linkedMessageId: ROOT_ID,
        status: "ok",
        messages: [{
          id: ROOT_ID,
          pubkey: "1".repeat(64),
          shortPubkey: "11111111",
          authorName: "Carbon",
          isRoot: true,
          replyToId: null,
          createdAt: "2026-12-13T20:00:00.000Z",
          createdAtUnix: 1797192000,
          text: "Live message",
        }],
      }],
      message: null,
      fetchedAt: "2026-12-13T20:05:00.000Z",
    };
    const readBuzzThreads = vi.fn<ReadBuzzThreadsFn>(async () => livePayload);
    const { app } = await createApp(
      { type: "board", userId: "board-user-1", source: "local_implicit", companyIds: ["company-1"] },
      readBuzzThreads,
    );

    const res = await request(app).get("/api/issues/STA-101/buzz-thread");
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("private, no-store");
    expect(res.headers.etag).toBeUndefined();
    expect(res.body).toEqual({ issueId: ISSUE_ID, ...livePayload });
    expect(mockIssueService.listComments).toHaveBeenCalledWith(ISSUE_ID, {
      companyId: "company-1",
      order: "asc",
    });
    expect(readBuzzThreads).toHaveBeenCalledTimes(1);
    expect(mockIssueService.update).not.toHaveBeenCalled();
    expect(mockIssueService.addComment).not.toHaveBeenCalled();
    expect(mockIssueService.create).not.toHaveBeenCalled();
  });

  it("fails closed as unconfigured without dialing when STAPLE_BUZZ_CHANNELS is unset or empty", async () => {
    const identityFile = createTempIdentityFile();
    const uri = `buzz://message?channel=${CHANNEL_ID}&id=${ROOT_ID}&thread=${ROOT_ID}`;
    mockIssueService.listComments.mockResolvedValue([{ id: "comment-1", body: `See ${uri}` }]);

    for (const channelsEnv of [{}, { STAPLE_BUZZ_CHANNELS: "" }]) {
      let dialed = false;
      const { app } = await createApp(
        { type: "board", userId: "board-user-1", source: "local_implicit", companyIds: ["company-1"] },
        undefined,
        {
          env: {
            STAPLE_BUZZ_RELAY: "wss://relay.example.test",
            STAPLE_BUZZ_IDENTITY_FILE: identityFile,
            ...channelsEnv,
          },
          createWebSocket: () => {
            dialed = true;
            throw new Error("should not dial when STAPLE_BUZZ_CHANNELS is unset");
          },
        },
      );

      const res = await request(app).get(`/api/issues/${ISSUE_ID}/buzz-thread`);
      expect(res.status).toBe(200);
      expect(res.headers["cache-control"]).toBe("private, no-store");
      expect(dialed).toBe(false);
      expect(res.body).toMatchObject({
        issueId: ISSUE_ID,
        configured: false,
        status: "unconfigured",
        readOnly: true,
        threads: [],
      });
      expect(res.body.message).toContain("STAPLE_BUZZ_CHANNELS");
    }
  });

  it("fails closed with 'channel not allowed' and zero channel info leaked when linked channel is not in STAPLE_BUZZ_CHANNELS", async () => {
    const identityFile = createTempIdentityFile();
    const disallowedUri = `buzz://message?channel=${DISALLOWED_CHANNEL_ID}&id=${DISALLOWED_ROOT_ID}&thread=${DISALLOWED_ROOT_ID}`;
    mockIssueService.listComments.mockResolvedValue([{ id: "comment-1", body: `Private ${disallowedUri}` }]);
    let dialed = false;
    const { app } = await createApp(
      { type: "board", userId: "board-user-1", source: "local_implicit", companyIds: ["company-1"] },
      undefined,
      {
        env: {
          STAPLE_BUZZ_RELAY: "wss://relay.example.test",
          STAPLE_BUZZ_IDENTITY_FILE: identityFile,
          STAPLE_BUZZ_CHANNELS: CHANNEL_ID,
        },
        createWebSocket: () => {
          dialed = true;
          throw new Error("should not dial for disallowed channel");
        },
      },
    );

    const res = await request(app).get(`/api/issues/${ISSUE_ID}/buzz-thread`);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("private, no-store");
    expect(dialed).toBe(false);
    expect(res.body).toMatchObject({
      issueId: ISSUE_ID,
      configured: true,
      status: "error",
      readOnly: true,
      links: [],
      threads: [],
    });
    expect(String(res.body.message).toLowerCase()).toContain("channel not allowed");
    expect(JSON.stringify(res.body)).not.toContain(DISALLOWED_CHANNEL_ID);
    expect(JSON.stringify(res.body)).not.toContain(DISALLOWED_ROOT_ID);
  });

  it("proceeds normally when linked channel is in STAPLE_BUZZ_CHANNELS and returns verified signed messages", async () => {
    const identityFile = createTempIdentityFile();
    const rootEvent = makeSignedEvent({
      kind: 9,
      created_at: 1_700_000_000,
      tags: [["h", CHANNEL_ID]],
      content: "Verified route message",
    });
    const uri = `buzz://message?channel=${CHANNEL_ID}&id=${rootEvent.id}&thread=${rootEvent.id}`;
    mockIssueService.listComments.mockResolvedValue([{ id: "comment-1", body: `Discuss in ${uri}` }]);
    const { app } = await createApp(
      { type: "board", userId: "board-user-1", source: "local_implicit", companyIds: ["company-1"] },
      undefined,
      {
        env: {
          STAPLE_BUZZ_RELAY: "wss://relay.example.test",
          STAPLE_BUZZ_IDENTITY_FILE: identityFile,
          STAPLE_BUZZ_CHANNELS: CHANNEL_ID,
        },
        authGraceMs: 10,
        createWebSocket: () =>
          new MockBuzzSocket((frame, sock) => {
            if (frame[0] === "REQ") {
              const subId = frame[1] as string;
              const filter = frame[2] as Record<string, unknown>;
              if (Array.isArray(filter.kinds) && filter.kinds.includes(9)) {
                sock.emit("message", JSON.stringify(["EVENT", subId, rootEvent]));
              }
              sock.emit("message", JSON.stringify(["EOSE", subId]));
            }
          }),
      },
    );

    const res = await request(app).get(`/api/issues/${ISSUE_ID}/buzz-thread`);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("private, no-store");
    expect(res.body).toMatchObject({
      issueId: ISSUE_ID,
      configured: true,
      status: "ok",
      readOnly: true,
    });
    expect(res.body.threads).toHaveLength(1);
    expect(res.body.threads[0].messages).toHaveLength(1);
    expect(res.body.threads[0].messages[0].text).toBe("Verified route message");
  });
});
