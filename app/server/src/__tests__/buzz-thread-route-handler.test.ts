import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  executeIssueBuzzThreadRoute,
  type IssueBuzzThreadRouteResponse,
} from "../routes/buzz-thread-handler.js";
import {
  computeNostrEventId,
  getPublicKeyHex,
  signBip340,
  type BuzzRelaySocket,
  type RawNostrEvent,
} from "../services/buzz-thread.js";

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

function hrpExpand(hrp: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < hrp.length; i += 1) out.push(hrp.charCodeAt(i) >> 5);
  out.push(0);
  for (let i = 0; i < hrp.length; i += 1) out.push(hrp.charCodeAt(i) & 31);
  return out;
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
  const chk = polymod([...hrpExpand(hrp), ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = Array.from({ length: 6 }, (_, i) => (chk >> (5 * (5 - i))) & 31);
  return `${hrp}1${[...words, ...checksum].map((v) => BECH32_CHARSET[v]!).join("")}`;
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

const ISSUE = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", companyId: "company-1" };
const CHANNEL_ALLOWED = "11111111-2222-3333-4444-555555555555";
const CHANNEL_DISALLOWED = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const TEST_SK_BYTES = Uint8Array.from(Buffer.from("11".repeat(32), "hex"));
const TEST_NSEC = encodeBech32("nsec", TEST_SK_BYTES);
const AUTHOR_SK = Uint8Array.from(Buffer.from("22".repeat(32), "hex"));

function makeSignedEvent(input: {
  kind: number;
  created_at: number;
  tags: string[][];
  content: string;
}): RawNostrEvent & { sig: string } {
  const base = {
    pubkey: getPublicKeyHex(AUTHOR_SK),
    created_at: input.created_at,
    kind: input.kind,
    tags: input.tags,
    content: input.content,
  };
  const id = computeNostrEventId(base);
  const { sigHex } = signBip340(Buffer.from(id, "hex"), AUTHOR_SK);
  return { ...base, id, sig: sigHex };
}

const tempDirs: string[] = [];

function createTempIdentityFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "staple-buzz-route-handler-"));
  tempDirs.push(dir);
  const filePath = join(dir, "identity.txt");
  writeFileSync(filePath, `nsec: ${TEST_NSEC}\n`, "utf8");
  return filePath;
}

function makeMockRes() {
  const headers = new Map<string, string>();
  let body: IssueBuzzThreadRouteResponse | null = null;
  return {
    headers,
    getBody: () => body,
    res: {
      setHeader(name: string, value: string) {
        headers.set(name.toLowerCase(), value);
      },
      json(payload: IssueBuzzThreadRouteResponse) {
        body = payload;
      },
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("executeIssueBuzzThreadRoute (channel allowlist and redaction)", () => {
  it("fails closed as unconfigured without dialing when STAPLE_BUZZ_CHANNELS is unset or empty", async () => {
    const identityFile = createTempIdentityFile();
    const rootId = "a".repeat(64);
    const uri = `buzz://message?channel=${CHANNEL_ALLOWED}&id=${rootId}&thread=${rootId}`;

    for (const channelsEnv of [{}, { STAPLE_BUZZ_CHANNELS: "" }, { STAPLE_BUZZ_CHANNELS: "   " }]) {
      let dialed = false;
      const mockRes = makeMockRes();
      await executeIssueBuzzThreadRoute(ISSUE, mockRes.res, {
        listComments: vi.fn(async () => [{ id: "c1", body: `Linked ${uri}` }]),
        redactComments: vi.fn(async (_c, _i, comments) => comments),
        buzzReadOptions: {
          env: {
            STAPLE_BUZZ_RELAY: "wss://relay.example.test",
            STAPLE_BUZZ_IDENTITY_FILE: identityFile,
            ...channelsEnv,
          },
          createWebSocket: () => {
            dialed = true;
            throw new Error("should not dial");
          },
        },
      });

      expect(dialed).toBe(false);
      expect(mockRes.headers.get("cache-control")).toBe("private, no-store");
      expect(mockRes.getBody()).toMatchObject({
        issueId: ISSUE.id,
        configured: false,
        status: "unconfigured",
        readOnly: true,
        threads: [],
      });
      expect(mockRes.getBody()?.message).toContain("STAPLE_BUZZ_CHANNELS");
    }
  });

  it("fails closed with 'channel not allowed' and zero channel info leaked when channel is not in STAPLE_BUZZ_CHANNELS", async () => {
    const identityFile = createTempIdentityFile();
    const disallowedRootId = "d".repeat(64);
    const disallowedUri = `buzz://message?channel=${CHANNEL_DISALLOWED}&id=${disallowedRootId}&thread=${disallowedRootId}`;
    let dialed = false;
    const mockRes = makeMockRes();

    await executeIssueBuzzThreadRoute(ISSUE, mockRes.res, {
      listComments: vi.fn(async () => [{ id: "c1", body: `Secret thread ${disallowedUri}` }]),
      redactComments: vi.fn(async (_c, _i, comments) => comments),
      buzzReadOptions: {
        env: {
          STAPLE_BUZZ_RELAY: "wss://relay.example.test",
          STAPLE_BUZZ_IDENTITY_FILE: identityFile,
          STAPLE_BUZZ_CHANNELS: CHANNEL_ALLOWED,
        },
        createWebSocket: () => {
          dialed = true;
          throw new Error("should not dial for disallowed channel");
        },
      },
    });

    expect(dialed).toBe(false);
    expect(mockRes.headers.get("cache-control")).toBe("private, no-store");
    const body = mockRes.getBody();
    expect(body).toMatchObject({
      issueId: ISSUE.id,
      configured: true,
      status: "error",
      readOnly: true,
      links: [],
      threads: [],
    });
    expect(body?.message?.toLowerCase()).toContain("channel not allowed");
    expect(JSON.stringify(body)).not.toContain(CHANNEL_DISALLOWED);
    expect(JSON.stringify(body)).not.toContain(disallowedRootId);
  });

  it("proceeds normally when linked channel is in STAPLE_BUZZ_CHANNELS and returns verified signed messages", async () => {
    const identityFile = createTempIdentityFile();
    const rootEvent = makeSignedEvent({
      kind: 9,
      created_at: 1_700_000_000,
      tags: [["h", CHANNEL_ALLOWED]],
      content: "Allowed channel message",
    });
    const uri = `buzz://message?channel=${CHANNEL_ALLOWED}&id=${rootEvent.id}&thread=${rootEvent.id}`;
    const mockRes = makeMockRes();

    await executeIssueBuzzThreadRoute(ISSUE, mockRes.res, {
      listComments: vi.fn(async () => [{ id: "c1", body: `Discuss in ${uri}` }]),
      redactComments: vi.fn(async (_c, _i, comments) => comments),
      buzzReadOptions: {
        env: {
          STAPLE_BUZZ_RELAY: "wss://relay.example.test",
          STAPLE_BUZZ_IDENTITY_FILE: identityFile,
          STAPLE_BUZZ_CHANNELS: ` ${CHANNEL_ALLOWED.toUpperCase()} `,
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
    });

    expect(mockRes.headers.get("cache-control")).toBe("private, no-store");
    expect(mockRes.getBody()).toMatchObject({
      issueId: ISSUE.id,
      configured: true,
      status: "ok",
      readOnly: true,
    });
    expect(mockRes.getBody()?.threads).toHaveLength(1);
    expect(mockRes.getBody()?.threads[0]?.messages).toHaveLength(1);
    expect(mockRes.getBody()?.threads[0]?.messages[0]?.text).toBe("Allowed channel message");
  });

  it("never exposes the relay hostname in error responses returned to card readers", async () => {
    const identityFile = createTempIdentityFile();
    const rootId = "a".repeat(64);
    const uri = `buzz://message?channel=${CHANNEL_ALLOWED}&id=${rootId}&thread=${rootId}`;
    const secretRelayHost = "internal-buzz-relay.private.test";
    const mockRes = makeMockRes();

    await executeIssueBuzzThreadRoute(ISSUE, mockRes.res, {
      listComments: vi.fn(async () => [{ id: "c1", body: uri }]),
      redactComments: vi.fn(async (_c, _i, comments) => comments),
      buzzReadOptions: {
        env: {
          STAPLE_BUZZ_RELAY: `wss://${secretRelayHost}:8443`,
          STAPLE_BUZZ_IDENTITY_FILE: identityFile,
          STAPLE_BUZZ_CHANNELS: CHANNEL_ALLOWED,
        },
        authGraceMs: 10,
        createWebSocket: () =>
          new MockBuzzSocket((_frame, sock) => {
            sock.emit("error", new Error(`connect ECONNREFUSED ${secretRelayHost}:8443`));
          }),
      },
    });

    const body = mockRes.getBody();
    expect(body?.status).toBe("error");
    expect(body?.message).toBeTruthy();
    expect(JSON.stringify(body)).not.toContain(secretRelayHost);
  });

  it("writes JSON directly via res.end with private no-store headers and no ETag even when res.json would emit a weak ETag", async () => {
    const jsonSpy = vi.fn();
    const server = createServer((_req, rawRes) => {
      const expressLikeRes = rawRes as ServerResponse & {
        json: (body: IssueBuzzThreadRouteResponse) => ServerResponse;
      };
      // Simulate Express's default weak ETag behavior if res.json() were called,
      // plus an upstream ETag header already attached to the response.
      expressLikeRes.setHeader("ETag", 'W/"upstream-etag"');
      expressLikeRes.json = (body: IssueBuzzThreadRouteResponse) => {
        jsonSpy(body);
        const text = JSON.stringify(body);
        expressLikeRes.setHeader("ETag", `W/"${Buffer.byteLength(text)}-express"`);
        expressLikeRes.setHeader("Content-Type", "application/json; charset=utf-8");
        expressLikeRes.end(text);
        return expressLikeRes;
      };

      void executeIssueBuzzThreadRoute(ISSUE, expressLikeRes, {
        listComments: async () => [],
        redactComments: async (_c, _i, comments) => comments,
        readBuzzThreads: async () => ({
          configured: true,
          status: "ok",
          readOnly: true,
          links: [],
          threads: [],
          message: null,
          fetchedAt: "2026-12-14T03:00:00.000Z",
        }),
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Expected numeric server port");
      }
      const response = await fetch(`http://127.0.0.1:${address.port}/api/issues/${ISSUE.id}/buzz-thread`, {
        headers: { "If-None-Match": "*" },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(response.headers.get("etag")).toBeNull();
      expect(jsonSpy).not.toHaveBeenCalled();
      const parsed = (await response.json()) as IssueBuzzThreadRouteResponse;
      expect(parsed).toEqual({
        issueId: ISSUE.id,
        configured: true,
        status: "ok",
        readOnly: true,
        links: [],
        threads: [],
        message: null,
        fetchedAt: "2026-12-14T03:00:00.000Z",
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
