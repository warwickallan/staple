import { createHash, randomBytes, randomUUID } from "node:crypto";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL, URL } from "node:url";
import { promisify } from "node:util";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import {
  agentApiKeys,
  agents,
  agentWakeupRequests,
  authUsers,
  boardApiKeys,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueComments,
  issues,
  principalPermissionGrants,
} from "@paperclipai/db";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.js";
import { createApp } from "../app.js";
import {
  computeNostrEventId,
  decodeNsec,
  getPublicKeyHex,
  signBip340,
  verifyNostrEvent,
  type RawNostrEvent,
} from "../services/buzz-thread.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { createStorageService } from "../storage/service.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const WS_WRAPPER_URL = pathToFileURL(
  join(dirname(require.resolve("ws")), "wrapper.mjs"),
).href;
const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const BUZZ_THREAD_LINK_CLI = join(REPO_ROOT, "scripts", "buzz-thread-link.mjs");
const BUZZ_BRIDGE_SCRIPT = join(REPO_ROOT, "carbon-buzz", "bridge.mjs");

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) {
  console.warn(`Skipping GH-17 acceptance suite: ${support.reason}`);
}

const ADAPTER = "gh17_acceptance_adapter";
const HB_OFF = {
  enabled: false,
  wakeOnDemand: false,
  wakeOnAssignment: false,
  intervalSec: 0,
  maxConcurrentRuns: 1,
};
const HB_ON = {
  enabled: false,
  wakeOnDemand: true,
  wakeOnAssignment: true,
  intervalSec: 0,
  maxConcurrentRuns: 1,
};
const hash = (token: string) => createHash("sha256").update(token).digest("hex");

const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32_GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
function bech32Polymod(values: readonly number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i += 1) {
      if ((top >> i) & 1) chk ^= BECH32_GEN[i]!;
    }
  }
  return chk;
}
function bech32HrpExpand(hrp: string): number[] {
  const high: number[] = [];
  const low: number[] = [];
  for (let i = 0; i < hrp.length; i += 1) {
    const c = hrp.charCodeAt(i);
    high.push(c >> 5);
    low.push(c & 31);
  }
  return [...high, 0, ...low];
}
function encodeNsec(skBytes: Uint8Array): string {
  const words: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const b of skBytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      words.push((acc >> bits) & 31);
    }
  }
  if (bits > 0) words.push((acc << (5 - bits)) & 31);
  const exp = [...bech32HrpExpand("nsec"), ...words, 0, 0, 0, 0, 0, 0];
  const mod = bech32Polymod(exp) ^ 1;
  const chk = Array.from({ length: 6 }, (_, i) => (mod >> (5 * (5 - i))) & 31);
  return `nsec1${[...words, ...chk].map((w) => BECH32_CHARSET[w]!).join("")}`;
}

interface TestIdentity {
  skBytes: Uint8Array;
  pkHex: string;
  nsec: string;
}

function makeIdentity(seedHex: string): TestIdentity {
  const skBytes = Buffer.from(seedHex, "hex");
  const pkHex = getPublicKeyHex(skBytes);
  const nsec = encodeNsec(skBytes);
  if (Buffer.compare(Buffer.from(decodeNsec(nsec)), skBytes) !== 0) {
    throw new Error("nsec round-trip failed");
  }
  return { skBytes, pkHex, nsec };
}

function signTestEvent(
  id: TestIdentity,
  input: { kind: number; content: string; tags: string[][]; created_at: number },
): RawNostrEvent & { sig: string } {
  const base = {
    pubkey: id.pkHex,
    created_at: input.created_at,
    kind: input.kind,
    tags: input.tags,
    content: input.content,
  };
  const evId = computeNostrEventId(base);
  const { sigHex } = signBip340(Buffer.from(evId, "hex"), id.skBytes);
  return { ...base, id: evId, sig: sigHex };
}

function matchesFilter(ev: RawNostrEvent, f: Record<string, unknown>): boolean {
  if (Array.isArray(f.ids) && !f.ids.map((x) => String(x).toLowerCase()).includes(ev.id.toLowerCase())) {
    return false;
  }
  if (Array.isArray(f.kinds) && !f.kinds.includes(ev.kind)) return false;
  if (
    Array.isArray(f.authors) &&
    !f.authors.map((x) => String(x).toLowerCase()).includes(ev.pubkey.toLowerCase())
  ) {
    return false;
  }
  if (typeof f.since === "number" && ev.created_at < f.since) return false;
  if (Array.isArray(f["#h"])) {
    const allowed = new Set(f["#h"].map((x) => String(x).toLowerCase()));
    const tag = ev.tags.find((t) => t[0] === "h")?.[1]?.toLowerCase();
    if (!tag || !allowed.has(tag)) return false;
  }
  if (Array.isArray(f["#e"])) {
    const allowed = new Set(f["#e"].map((x) => String(x).toLowerCase()));
    const tags = ev.tags.filter((t) => t[0] === "e").map((t) => t[1]?.toLowerCase());
    if (!tags.some((t) => t && allowed.has(t))) return false;
  }
  if (Array.isArray(f["#d"])) {
    const allowed = new Set(f["#d"].map((x) => String(x).toLowerCase()));
    const tag = ev.tags.find((t) => t[0] === "d")?.[1]?.toLowerCase();
    if (!tag || !allowed.has(tag)) return false;
  }
  return true;
}

const pauseTick = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function waitUntil(fn: () => boolean | Promise<boolean>, timeoutMs = 8000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await pauseTick(30);
  }
  return false;
}

function buildBuzzLibSource(relayUrl: string, wsWrapperUrl: string): string {
  // Pure JS secp256k1 + BIP-340 signer so carbon-buzz/bridge.mjs executes under plain node.
  return `import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { WebSocket } from ${JSON.stringify(wsWrapperUrl)};

const RELAY_URL = ${JSON.stringify(relayUrl)};
const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const GX = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const GY = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;
const mod = (x) => ((x % P) + P) % P;
function modInv(a) {
  let t = 0n, newT = 1n, r = P, newR = mod(a);
  while (newR !== 0n) {
    const q = r / newR;
    [t, newT] = [newT, t - q * newT];
    [r, newR] = [newR, r - q * newR];
  }
  return t < 0n ? t + P : t;
}
function jDbl([x1, y1, z1]) {
  if (z1 === 0n || y1 === 0n) return [0n, 1n, 0n];
  const s = mod(4n * x1 * y1 * y1), m = mod(3n * x1 * x1);
  const x3 = mod(m * m - 2n * s), y3 = mod(m * (s - x3) - 8n * mod(y1 * y1 * y1 * y1));
  return [x3, y3, mod(2n * y1 * z1)];
}
function jAdd([x1, y1, z1], [x2, y2, z2]) {
  if (z1 === 0n) return [x2, y2, z2];
  if (z2 === 0n) return [x1, y1, z1];
  const u1 = mod(x1 * z2 * z2), u2 = mod(x2 * z1 * z1);
  const s1 = mod(y1 * z2 * z2 * z2), s2 = mod(y2 * z1 * z1 * z1);
  if (u1 === u2) return s1 === s2 ? jDbl([x1, y1, z1]) : [0n, 1n, 0n];
  const h = mod(u2 - u1), i = mod(4n * h * h), j = mod(h * i), r = mod(2n * (s2 - s1)), v = mod(u1 * i);
  const x3 = mod(r * r - j - 2n * v), y3 = mod(r * (v - x3) - 2n * s1 * j);
  return [x3, y3, mod(((z1 + z2) * (z1 + z2) - z1 * z1 - z2 * z2) * h)];
}
function mulG(k) {
  let acc = [0n, 1n, 0n], cur = [GX, GY, 1n], n = k;
  while (n > 0n) { if (n & 1n) acc = jAdd(acc, cur); cur = jDbl(cur); n >>= 1n; }
  const zi = modInv(acc[2]), zi2 = mod(zi * zi);
  return [mod(acc[0] * zi2), mod(acc[1] * zi2 * zi)];
}
const b2i = (b) => BigInt('0x' + Buffer.from(b).toString('hex'));
const i2b = (v) => Buffer.from(v.toString(16).padStart(64, '0'), 'hex');
const sha = (...p) => { const h = createHash('sha256'); for (const x of p) h.update(typeof x === 'string' ? Buffer.from(x, 'utf8') : x); return h.digest(); };
const tagHash = (t, ...p) => { const d = sha(t); return sha(d, d, ...p); };

export function loadIdentity(file) {
  const d = JSON.parse(readFileSync(file, 'utf8'));
  return { skBytes: Buffer.from(d.skHex, 'hex'), pubkey: d.pubkey, pub: d.pubkey };
}

function sign(id, ev) {
  const base = { pubkey: id.pubkey, created_at: ev.created_at, kind: ev.kind, tags: ev.tags, content: ev.content };
  const eid = sha(JSON.stringify([0, base.pubkey, base.created_at, base.kind, base.tags, base.content])).toString('hex');
  const sk = b2i(id.skBytes), [px, py] = mulG(sk), d = (py & 1n) === 0n ? sk : N - sk;
  const pxB = i2b(px), dB = i2b(d), auxD = tagHash('BIP0340/aux', randomBytes(32));
  const m = Buffer.alloc(32); for (let i = 0; i < 32; i++) m[i] = dB[i] ^ auxD[i];
  const k0 = b2i(tagHash('BIP0340/nonce', m, pxB, Buffer.from(eid, 'hex'))) % N;
  const [rx, ry] = mulG(k0), k = (ry & 1n) === 0n ? k0 : N - k0, rxB = i2b(rx);
  const e = b2i(tagHash('BIP0340/challenge', rxB, pxB, Buffer.from(eid, 'hex'))) % N;
  const sig = Buffer.concat([rxB, i2b((k + e * d) % N)]).toString('hex');
  return { ...base, id: eid, sig };
}

export async function connect(id, { onEvent } = {}) {
  const ws = new WebSocket(RELAY_URL);
  await new Promise((resolve, reject) => {
    let authed = false;
    const timer = setTimeout(() => reject(new Error('auth timeout')), 5000);
    const onMsg = (buf) => {
      let m; try { m = JSON.parse(String(buf)); } catch { return; }
      if (!Array.isArray(m)) return;
      if (m[0] === 'AUTH' && typeof m[1] === 'string') {
        const authEv = sign(id, { kind: 22242, created_at: Math.floor(Date.now() / 1000), tags: [['relay', RELAY_URL], ['challenge', m[1]]], content: '' });
        ws.send(JSON.stringify(['AUTH', authEv]));
      } else if (m[0] === 'OK' && !authed) {
        authed = true; clearTimeout(timer); resolve();
      } else if (m[0] === 'EVENT' && onEvent) {
        onEvent(m[1], m[2]);
      } else if (m[0] === 'EOSE' && onEvent) {
        onEvent(m[1], null);
      }
    };
    ws.on('message', onMsg);
    ws.once('error', (e) => { clearTimeout(timer); reject(e); });
  });
  return ws;
}

export async function publish(ws, id, ev) {
  const signed = sign(id, ev);
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('publish timeout')), 5000);
    const h = (buf) => {
      let m; try { m = JSON.parse(String(buf)); } catch { return; }
      if (Array.isArray(m) && m[0] === 'OK' && m[1] === signed.id) {
        clearTimeout(timer); ws.off('message', h);
        resolve({ ok: !!m[2], msg: String(m[3] || ''), id: signed.id });
      }
    };
    ws.on('message', h);
    ws.send(JSON.stringify(['EVENT', signed]));
  });
}

export async function query(ws, filter, timeoutMs = 3000) {
  const sub = 'q-' + Math.random().toString(36).slice(2, 10);
  const out = [];
  return await new Promise((resolve) => {
    const timer = setTimeout(() => { ws.off('message', h); resolve(out); }, timeoutMs);
    const h = (buf) => {
      let m; try { m = JSON.parse(String(buf)); } catch { return; }
      if (!Array.isArray(m) || m[1] !== sub) return;
      if (m[0] === 'EVENT') out.push(m[2]);
      else if (m[0] === 'EOSE') { clearTimeout(timer); ws.off('message', h); try { ws.send(JSON.stringify(['CLOSE', sub])); } catch {} resolve(out); }
    };
    ws.on('message', h);
    ws.send(JSON.stringify(['REQ', sub, filter]));
  });
}
`;
}

describePostgres("GH-17 outcome acceptance: Buzz-to-work promotion, live read-only thread, identities, wake suppression", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let rootTmp = "";
  let stapleHome = "";
  let dataDir = "";
  let outboxDir = "";
  let wakesLogPath = "";
  let previousHome: string | undefined;
  let previousDatabaseUrl: string | undefined;
  let previousBuzzRelay: string | undefined;
  let previousBuzzIdentity: string | undefined;
  let previousBuzzChannels: string | undefined;

  let wss: WebSocketServer | null = null;
  let bridgeProc: ChildProcess | null = null;
  let server: Server | null = null;
  let app: Awaited<ReturnType<typeof createApp>> | null = null;
  let baseUrl = "";
  let apiUrl = "";

  const humanId = makeIdentity("11".repeat(32));
  const agentBuzzId = makeIdentity("22".repeat(32));
  const readerId = makeIdentity("33".repeat(32));
  const relayOpId = makeIdentity("44".repeat(32));
  const channelId = randomUUID();
  const blockedChannelId = randomUUID();

  const companyAId = randomUUID();
  const companyBId = randomUUID();
  const boardUserId = `board-${randomUUID()}`;
  const grantedAgentId = randomUUID();
  const wakePeerAgentId = randomUUID();
  const peerIssueId = randomUUID();
  const foreignIssueId = randomUUID();
  const activeRunId = randomUUID();

  const boardToken = `pcp_board_${randomUUID()}`;
  const grantedKey = `pcp_granted_${randomUUID()}`;

  const startedRuns: string[] = [];
  const relayEvents: Array<RawNostrEvent & { sig: string }> = [];
  const seenEventIds = new Set<string>();
  const framesByPubkey = new Map<string, string[]>();
  const relaySubs = new Map<WebSocket, Map<string, Record<string, unknown>[]>>();

  let rootEv: RawNostrEvent & { sig: string };
  let mentionEv: RawNostrEvent & { sig: string };
  let agentReplyEv: (RawNostrEvent & { sig: string }) | undefined;
  let promotedIssueId = "";
  let promotedIdentifier = "";

  function pushToRelay(ev: RawNostrEvent & { sig: string }) {
    seenEventIds.add(ev.id.toLowerCase());
    relayEvents.push(ev);
    for (const [subSock, subs] of relaySubs.entries()) {
      for (const [subId, filters] of subs.entries()) {
        if (filters.some((f) => matchesFilter(ev, f))) {
          try {
            subSock.send(JSON.stringify(["EVENT", subId, ev]));
          } catch {
            // Closed subscriber socket during teardown.
          }
        }
      }
    }
    return ev;
  }

  beforeAll(async () => {
    previousHome = process.env.PAPERCLIP_HOME;
    previousDatabaseUrl = process.env.DATABASE_URL;
    previousBuzzRelay = process.env.STAPLE_BUZZ_RELAY;
    previousBuzzIdentity = process.env.STAPLE_BUZZ_IDENTITY_FILE;
    previousBuzzChannels = process.env.STAPLE_BUZZ_CHANNELS;

    rootTmp = await mkdtemp(join(tmpdir(), "gh17-acceptance-"));
    stapleHome = join(rootTmp, "staple-home");
    const buzzDir = join(rootTmp, "buzz");
    dataDir = join(buzzDir, "data");
    outboxDir = join(buzzDir, "outbox");
    mkdirSync(stapleHome, { recursive: true });
    mkdirSync(buzzDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(outboxDir, { recursive: true });

    const nowSec = Math.floor(Date.now() / 1000);
    for (const ev of [
      signTestEvent(relayOpId, {
        kind: 39000,
        content: "",
        tags: [["d", channelId], ["name", "staple"]],
        created_at: nowSec - 120,
      }),
      signTestEvent(humanId, {
        kind: 0,
        content: JSON.stringify({ display_name: "Marley Human" }),
        tags: [],
        created_at: nowSec - 120,
      }),
      signTestEvent(agentBuzzId, {
        kind: 0,
        content: JSON.stringify({ display_name: "Carbon Buzz Agent" }),
        tags: [],
        created_at: nowSec - 120,
      }),
    ]) {
      relayEvents.push(ev);
      seenEventIds.add(ev.id.toLowerCase());
    }

    wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((res) => wss!.once("listening", res));
    const addr = wss.address();
    if (!addr || typeof addr === "string") throw new Error("No WS relay address");
    const relayUrl = `ws://127.0.0.1:${addr.port}`;

    wss.on("connection", (sock) => {
      const challenge = randomBytes(16).toString("hex");
      let authedPk = "";
      relaySubs.set(sock, new Map());
      sock.send(JSON.stringify(["AUTH", challenge]));

      sock.on("close", () => {
        relaySubs.delete(sock);
      });

      sock.on("message", (buf) => {
        let msg: unknown[];
        try {
          msg = JSON.parse(String(buf));
        } catch {
          return;
        }
        if (!Array.isArray(msg)) return;
        const op = String(msg[0]);
        if (authedPk) {
          const list = framesByPubkey.get(authedPk) ?? [];
          list.push(op);
          framesByPubkey.set(authedPk, list);
        }

        if (op === "AUTH") {
          const rawEv: unknown = msg[1];
          const rawId = typeof (rawEv as { id?: unknown })?.id === "string" ? String((rawEv as { id?: unknown }).id) : "";
          if (!verifyNostrEvent(rawEv) || rawEv.kind !== 22242) {
            sock.send(JSON.stringify(["OK", rawId, false, "invalid auth"]));
            return;
          }
          const chTag = rawEv.tags.find((t) => t[0] === "challenge")?.[1];
          if (chTag !== challenge) {
            sock.send(JSON.stringify(["OK", rawEv.id, false, "bad challenge"]));
            return;
          }
          authedPk = rawEv.pubkey.toLowerCase();
          const list = framesByPubkey.get(authedPk) ?? [];
          list.push("AUTH");
          framesByPubkey.set(authedPk, list);
          sock.send(JSON.stringify(["OK", rawEv.id, true, ""]));
          return;
        }

        if (op === "EVENT") {
          const rawEv: unknown = msg[1];
          if (!rawEv || typeof rawEv !== "object") return;
          const evMeta = rawEv as { id?: unknown; pubkey?: unknown };
          const rawId = typeof evMeta.id === "string" ? evMeta.id : "";
          if (String(evMeta.pubkey ?? "").toLowerCase() === readerId.pkHex.toLowerCase()) {
            sock.send(JSON.stringify(["OK", rawId, false, "restricted: read-only identity"]));
            return;
          }
          if (!verifyNostrEvent(rawEv)) {
            sock.send(JSON.stringify(["OK", rawId, false, "invalid signature"]));
            return;
          }
          const idLow = rawEv.id.toLowerCase();
          if (seenEventIds.has(idLow)) {
            sock.send(JSON.stringify(["OK", rawEv.id, true, "duplicate: already stored"]));
            return;
          }
          seenEventIds.add(idLow);
          relayEvents.push(rawEv);
          sock.send(JSON.stringify(["OK", rawEv.id, true, ""]));
          for (const [subSock, subs] of relaySubs.entries()) {
            for (const [subId, filters] of subs.entries()) {
              if (filters.some((f) => matchesFilter(rawEv, f))) {
                try {
                  subSock.send(JSON.stringify(["EVENT", subId, rawEv]));
                } catch {
                  // Ignore dead socket.
                }
              }
            }
          }
          return;
        }

        if (op === "REQ") {
          const subId = String(msg[1]);
          const filters = msg.slice(2).filter((x): x is Record<string, unknown> => !!x && typeof x === "object");
          relaySubs.get(sock)?.set(subId, filters);
          const matched = new Map<string, RawNostrEvent>();
          for (const f of filters) {
            let hits = relayEvents
              .filter((ev) => matchesFilter(ev, f))
              .sort((a, b) => a.created_at - b.created_at);
            if (typeof f.limit === "number") hits = hits.slice(-f.limit);
            for (const h of hits) matched.set(h.id, h);
          }
          for (const ev of matched.values()) {
            sock.send(JSON.stringify(["EVENT", subId, ev]));
          }
          sock.send(JSON.stringify(["EOSE", subId]));
          return;
        }

        if (op === "CLOSE") {
          relaySubs.get(sock)?.delete(String(msg[1]));
        }
      });
    });

    const readerNsecFile = join(buzzDir, "reader.nsec");
    writeFileSync(readerNsecFile, `nsec: ${readerId.nsec}\n`, "utf8");
    const agentKeyFile = join(buzzDir, "agent.id.json");
    writeFileSync(
      agentKeyFile,
      JSON.stringify({ skHex: Buffer.from(agentBuzzId.skBytes).toString("hex"), pubkey: agentBuzzId.pkHex }),
      "utf8",
    );
    writeFileSync(join(buzzDir, "lib.mjs"), buildBuzzLibSource(relayUrl, WS_WRAPPER_URL), "utf8");

    wakesLogPath = join(buzzDir, "wakes.jsonl");
    const agentRunnerPath = join(buzzDir, "agent-runner.mjs");
    writeFileSync(
      agentRunnerPath,
      `import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
const text = args[args.length - 1] || '';
appendFileSync(${JSON.stringify(wakesLogPath)}, JSON.stringify({ at: Date.now(), text }) + '\\n');
const m = text.match(/\\{"channel":[^\\n]+\\}/);
if (m && text.includes('thoughts on bounded promotion?')) {
  const tpl = JSON.parse(m[0]);
  writeFileSync(join(${JSON.stringify(outboxDir)}, 'reply-' + Date.now() + '.json'), JSON.stringify({
    channel: tpl.channel,
    replyTo: tpl.replyTo,
    token: tpl.token,
    text: 'Agent checked: yes, promote as read-only preview!'
  }));
}
`,
      "utf8",
    );

    const bridgeCfgPath = join(buzzDir, "config.json");
    writeFileSync(
      bridgeCfgPath,
      JSON.stringify({
        buzzDir,
        identity: agentKeyFile,
        dataDir,
        outbox: outboxDir,
        name: "agent",
        agentExe: process.execPath,
        agentArgs: [agentRunnerPath],
        conversationId: "gh17-acceptance-conv",
        names: { [humanId.pkHex]: "Marley Human" },
        maxWakes: 2,
        wakeWindowMs: 60000,
        maxPerDay: 10,
        cooldownMs: 5000,
        tickMs: 50,
        reconnectMs: 100,
        retryMs: 100,
        maxRetryMs: 1000,
      }),
      "utf8",
    );

    bridgeProc = spawn(process.execPath, [BUZZ_BRIDGE_SCRIPT, bridgeCfgPath], {
      cwd: join(REPO_ROOT, "carbon-buzz"),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let bridgeStderr = "";
    bridgeProc.stderr?.on("data", (d) => {
      bridgeStderr += String(d);
    });
    const listening = await waitUntil(() => {
      try {
        return readFileSync(join(dataDir, "log.jsonl"), "utf8").includes('"ev":"listening"');
      } catch {
        return false;
      }
    }, 10000);
    if (!listening) throw new Error(`carbon-buzz bridge failed to listen: ${bridgeStderr}`);

    process.env.PAPERCLIP_HOME = stapleHome;
    delete process.env.DATABASE_URL;
    process.env.STAPLE_BUZZ_RELAY = relayUrl;
    process.env.STAPLE_BUZZ_IDENTITY_FILE = readerNsecFile;
    process.env.STAPLE_BUZZ_CHANNELS = channelId;

    database = await startEmbeddedPostgresTestDatabase("gh17-acceptance-");
    db = createDb(database.connectionString);

    registerServerAdapter({
      type: ADAPTER,
      supportsLocalAgentJwt: false,
      execute: async (input) => {
        startedRuns.push(input.runId);
        return { exitCode: 0, signal: null, timedOut: false, resultJson: {} };
      },
      testEnvironment: async () => ({
        adapterType: ADAPTER,
        status: "pass",
        checks: [],
        testedAt: new Date().toISOString(),
      }),
    });

    await db.insert(companies).values([
      {
        id: companyAId,
        name: "GH17 Acceptance Co",
        issuePrefix: "GH17",
        defaultResponsibleUserId: boardUserId,
      },
      {
        id: companyBId,
        name: "Foreign Co",
        issuePrefix: "OTHR",
        defaultResponsibleUserId: boardUserId,
      },
    ]);
    await db.insert(authUsers).values({
      id: boardUserId,
      name: "Board Human",
      email: `${boardUserId}@example.test`,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(companyMemberships).values([
      { companyId: companyAId, principalType: "user", principalId: boardUserId, status: "active", membershipRole: "owner" },
      { companyId: companyBId, principalType: "user", principalId: boardUserId, status: "active", membershipRole: "owner" },
      { companyId: companyAId, principalType: "agent", principalId: grantedAgentId, status: "active", membershipRole: "member" },
      { companyId: companyAId, principalType: "agent", principalId: wakePeerAgentId, status: "active", membershipRole: "member" },
    ]);
    await db.insert(agents).values([
      {
        id: grantedAgentId,
        companyId: companyAId,
        name: "PromoterAgent",
        adapterType: ADAPTER,
        status: "idle",
        adapterConfig: {},
        runtimeConfig: { heartbeat: HB_OFF },
      },
      {
        id: wakePeerAgentId,
        companyId: companyAId,
        name: "PeerAgent",
        adapterType: ADAPTER,
        status: "idle",
        adapterConfig: {},
        runtimeConfig: { heartbeat: HB_ON },
      },
    ]);
    await db.insert(agentApiKeys).values({
      companyId: companyAId,
      agentId: grantedAgentId,
      name: "promoter-key",
      keyHash: hash(grantedKey),
      responsibleUserId: boardUserId,
    });
    await db.insert(boardApiKeys).values({
      userId: boardUserId,
      name: "board-key",
      keyHash: hash(boardToken),
    });
    await db.insert(principalPermissionGrants).values([
      {
        companyId: companyAId,
        principalType: "user",
        principalId: boardUserId,
        permissionKey: "users:manage_permissions",
        scope: null,
        grantedByUserId: boardUserId,
      },
      {
        companyId: companyAId,
        principalType: "agent",
        principalId: grantedAgentId,
        permissionKey: "tasks:write_without_run",
        scope: null,
        grantedByUserId: boardUserId,
      },
    ]);
    await db.insert(heartbeatRuns).values({
      id: activeRunId,
      companyId: companyAId,
      agentId: grantedAgentId,
      status: "running",
      responsibleUserId: boardUserId,
      contextSnapshot: { issueId: peerIssueId },
    });
    await db.insert(issues).values([
      {
        id: peerIssueId,
        companyId: companyAId,
        title: "Peer task",
        status: "todo",
        assigneeAgentId: wakePeerAgentId,
        responsibleUserId: boardUserId,
        issueNumber: 1,
      },
      {
        id: foreignIssueId,
        companyId: companyBId,
        title: "Foreign task",
        status: "todo",
        responsibleUserId: boardUserId,
        issueNumber: 1,
      },
    ]);

    app = await createApp(db, {
      uiMode: "none",
      serverPort: 0,
      bindHost: "127.0.0.1",
      allowedHostnames: ["127.0.0.1"],
      deploymentMode: "authenticated",
      deploymentExposure: "private",
      authReady: true,
      companyDeletionEnabled: false,
      managedPluginAutoInstall: [],
      storageService: createStorageService(createLocalDiskStorageProvider(stapleHome)),
      decisionServiceOptions: { wakeOriginAgent: async () => null },
    });
    await app.locals.bundledPluginsStartup;
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>((res) => server!.once("listening", res));
    const httpAddr = server.address();
    if (!httpAddr || typeof httpAddr === "string") throw new Error("No HTTP address");
    baseUrl = `http://127.0.0.1:${httpAddr.port}`;
    apiUrl = `${baseUrl}/api`;
  }, 180_000);

  afterAll(async () => {
    if (bridgeProc) {
      try {
        bridgeProc.kill("SIGKILL");
      } catch {
        // Already exited.
      }
    }
    unregisterServerAdapter(ADAPTER);
    await app?.locals.paperclipShutdown?.().catch(() => {});
    if (server) {
      await new Promise<void>((res) => server!.close(() => res()));
    }
    await db?.$client.end({ timeout: 5 }).catch(() => {});
    await database?.cleanup().catch(() => {});
    if (wss) {
      await new Promise<void>((res) => wss!.close(() => res()));
    }
    if (rootTmp) await rm(rootTmp, { recursive: true, force: true }).catch(() => {});

    if (previousHome === undefined) delete process.env.PAPERCLIP_HOME;
    else process.env.PAPERCLIP_HOME = previousHome;
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    if (previousBuzzRelay === undefined) delete process.env.STAPLE_BUZZ_RELAY;
    else process.env.STAPLE_BUZZ_RELAY = previousBuzzRelay;
    if (previousBuzzIdentity === undefined) delete process.env.STAPLE_BUZZ_IDENTITY_FILE;
    else process.env.STAPLE_BUZZ_IDENTITY_FILE = previousBuzzIdentity;
    if (previousBuzzChannels === undefined) delete process.env.STAPLE_BUZZ_CHANNELS;
    else process.env.STAPLE_BUZZ_CHANNELS = previousBuzzChannels;
  }, 60_000);

  it("1. Human and external agent discuss a task in Buzz while passive chat launches zero workers", async () => {
    const t0 = Math.floor(Date.now() / 1000);
    rootEv = pushToRelay(
      signTestEvent(humanId, {
        kind: 9,
        content: "Should we add read-only Buzz thread preview to Staple cards? Passive note.",
        tags: [["h", channelId]],
        created_at: t0,
      }),
    );
    await pauseTick(300);

    const wakesDuringPassive = (() => {
      try {
        return readFileSync(wakesLogPath, "utf8").trim().split("\n").filter(Boolean).length;
      } catch {
        return 0;
      }
    })();
    expect(wakesDuringPassive).toBe(0);
    expect((await db.select().from(issues)).length).toBe(2);
    expect((await db.select().from(agentWakeupRequests)).length).toBe(0);
    expect(startedRuns).toHaveLength(0);

    mentionEv = pushToRelay(
      signTestEvent(humanId, {
        kind: 9,
        content: "@agent thoughts on bounded promotion?",
        tags: [["h", channelId], ["e", rootEv.id, "", "reply"]],
        created_at: t0 + 1,
      }),
    );
    const replied = await waitUntil(() =>
      relayEvents.some(
        (e) =>
          e.pubkey.toLowerCase() === agentBuzzId.pkHex.toLowerCase() &&
          e.kind === 9 &&
          e.content.includes("read-only preview"),
      ),
    );
    expect(replied).toBe(true);
    agentReplyEv = relayEvents.find(
      (e) =>
        e.pubkey.toLowerCase() === agentBuzzId.pkHex.toLowerCase() &&
        e.kind === 9 &&
        e.content.includes("read-only preview"),
    );
    expect(agentReplyEv).toBeDefined();

    const wakesAfterDiscuss = readFileSync(wakesLogPath, "utf8").trim().split("\n").filter(Boolean).length;
    expect(wakesAfterDiscuss).toBe(1);
    expect((await db.select().from(issues)).length).toBe(2);
    expect((await db.select().from(agentWakeupRequests)).length).toBe(0);
    expect(startedRuns).toHaveLength(0);
  });

  it("2. Thread promotes once cleanly (unassigned, runless, dry-run/redaction, duplicate suppression, recovery, parent, link)", async () => {
    const canonicalLink = `buzz://message?channel=${channelId}&id=${rootEv.id}&thread=${rootEv.id}`;

    // Dry-run does 0 writes and redacts API key
    const dryRes = await execFileAsync(
      process.execPath,
      [
        BUZZ_THREAD_LINK_CLI,
        "--create",
        "--link",
        canonicalLink,
        "--title",
        "Preview Buzz threads",
        "--description",
        "Context from Buzz",
        "--company",
        companyAId,
        "--api",
        baseUrl,
      ],
      { env: { ...process.env, PAPERCLIP_API_KEY: grantedKey } },
    );
    expect(dryRes.stdout).toContain("dry run; would create unassigned card");
    expect(dryRes.stdout).not.toContain(grantedKey);
    expect(dryRes.stderr).not.toContain(grantedKey);
    expect((await db.select().from(issues)).length).toBe(2);

    // Granted runless promote ignores ambient PAPERCLIP_RUN_ID and creates 1 unassigned card + 1 canonical comment with 0 wakes
    const promo1 = await execFileAsync(
      process.execPath,
      [
        BUZZ_THREAD_LINK_CLI,
        "--create",
        "--live",
        "--runless",
        "--link",
        canonicalLink,
        "--title",
        "Preview Buzz threads",
        "--description",
        "Context from Buzz",
        "--company",
        companyAId,
        "--api",
        baseUrl,
      ],
      { env: { ...process.env, PAPERCLIP_API_KEY: grantedKey, PAPERCLIP_RUN_ID: "ignored-ambient-run" } },
    );
    expect(promo1.stdout).toContain("created unassigned card and linked thread");

    const companyACards = await db.select().from(issues).where(eq(issues.companyId, companyAId));
    const promoted = companyACards.find((i) => i.title === "Preview Buzz threads");
    expect(promoted).toBeDefined();
    promotedIssueId = promoted!.id;
    promotedIdentifier = promoted!.identifier ?? promotedIssueId;
    expect(promoted!.assigneeAgentId).toBeNull();
    expect(promoted!.createdByAgentId).toBe(grantedAgentId);
    expect(promoted!.createdByUserId).toBeNull();

    const promoComments = await db.select().from(issueComments).where(eq(issueComments.issueId, promotedIssueId));
    expect(promoComments).toHaveLength(1);
    expect(promoComments[0]!.body).toBe(`Buzz thread: ${canonicalLink}`);
    expect(promoComments[0]!.createdByRunId).toBeNull();
    expect((await db.select().from(agentWakeupRequests)).length).toBe(0);

    // Promoted agent-created card is visible in default board listing
    const boardListRes = await fetch(`${apiUrl}/companies/${companyAId}/issues`, {
      headers: { Authorization: `Bearer ${boardToken}` },
    });
    expect(boardListRes.status).toBe(200);
    const boardList = (await boardListRes.json()) as Array<{ id: string }>;
    expect(boardList.some((c) => c.id === promotedIssueId)).toBe(true);

    // Duplicate promote suppression (canonical link, reply link, reordered params, uppercase hex)
    const replyLink = `buzz://message?thread=${rootEv.id.toUpperCase()}&channel=${channelId.toUpperCase()}&id=${agentReplyEv!.id.toUpperCase()}`;
    const dup1 = await execFileAsync(
      process.execPath,
      [
        BUZZ_THREAD_LINK_CLI,
        "--create",
        "--live",
        "--runless",
        "--link",
        canonicalLink,
        "--title",
        "Dup 1",
        "--company",
        companyAId,
        "--api",
        baseUrl,
      ],
      { env: { ...process.env, PAPERCLIP_API_KEY: grantedKey } },
    );
    const dup2 = await execFileAsync(
      process.execPath,
      [
        BUZZ_THREAD_LINK_CLI,
        "--create",
        "--live",
        "--runless",
        "--link",
        replyLink,
        "--title",
        "Dup 2",
        "--company",
        companyAId,
        "--api",
        baseUrl,
      ],
      { env: { ...process.env, PAPERCLIP_API_KEY: grantedKey } },
    );
    expect(dup1.stdout).toContain(`${promotedIdentifier}: already linked to this thread; nothing created`);
    expect(dup2.stdout).toContain(`${promotedIdentifier}: already linked to this thread; nothing created`);
    expect((await db.select().from(issues).where(eq(issues.companyId, companyAId))).length).toBe(2);
    expect((await db.select().from(issueComments).where(eq(issueComments.issueId, promotedIssueId))).length).toBe(1);

    // Truncated (>1200 char) description recovery + &amp; comment dedup + --parent zero-wake child promote + --link idempotence
    const longRoot = "b".repeat(64);
    const longCard = (await (
      await fetch(`${apiUrl}/companies/${companyAId}/issues`, {
        method: "POST",
        headers: { Authorization: `Bearer ${boardToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Long desc card",
          description: `${"x".repeat(1300)}\nBuzz thread: buzz://message?channel=${channelId}&id=${longRoot}&thread=${longRoot}`,
        }),
      })
    ).json()) as { id: string; identifier: string };
    const longRecover = await execFileAsync(
      process.execPath,
      [
        BUZZ_THREAD_LINK_CLI,
        "--create",
        "--live",
        "--runless",
        "--channel",
        channelId,
        "--root",
        longRoot,
        "--title",
        "Should recover long desc",
        "--company",
        companyAId,
        "--api",
        baseUrl,
      ],
      { env: { ...process.env, PAPERCLIP_API_KEY: grantedKey } },
    );
    expect(longRecover.stdout).toContain(`${longCard.identifier}: already promoted; posted missing link comment`);

    const ampRoot = "d".repeat(64);
    const ampCard = (await (
      await fetch(`${apiUrl}/companies/${companyAId}/issues`, {
        method: "POST",
        headers: { Authorization: `Bearer ${boardToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Amp link card" }),
      })
    ).json()) as { id: string; identifier: string };
    await fetch(`${apiUrl}/issues/${ampCard.id}/comments`, {
      method: "POST",
      headers: { Authorization: `Bearer ${boardToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        body: `Buzz thread: buzz://message?channel=${channelId}&amp;id=${ampRoot}&amp;thread=${ampRoot}`,
      }),
    });
    const ampDup = await execFileAsync(
      process.execPath,
      [
        BUZZ_THREAD_LINK_CLI,
        "--create",
        "--live",
        "--runless",
        "--channel",
        channelId,
        "--root",
        ampRoot,
        "--title",
        "Should dedup amp comment",
        "--company",
        companyAId,
        "--api",
        baseUrl,
      ],
      { env: { ...process.env, PAPERCLIP_API_KEY: grantedKey } },
    );
    expect(ampDup.stdout).toContain(`${ampCard.identifier}: already linked to this thread; nothing created`);

    const childRoot = "e".repeat(64);
    const childPromo = await execFileAsync(
      process.execPath,
      [
        BUZZ_THREAD_LINK_CLI,
        "--create",
        "--live",
        "--runless",
        "--parent",
        peerIssueId,
        "--channel",
        channelId,
        "--root",
        childRoot,
        "--title",
        "Child promoted card",
        "--api",
        baseUrl,
      ],
      { env: { ...process.env, PAPERCLIP_API_KEY: grantedKey } },
    );
    expect(childPromo.stdout).toContain("created unassigned card and linked thread");

    const link1 = await execFileAsync(
      process.execPath,
      [BUZZ_THREAD_LINK_CLI, peerIssueId, "--live", "--runless", "--link", canonicalLink, "--api", baseUrl],
      { env: { ...process.env, PAPERCLIP_API_KEY: grantedKey } },
    );
    const link2 = await execFileAsync(
      process.execPath,
      [BUZZ_THREAD_LINK_CLI, peerIssueId, "--live", "--runless", "--link", replyLink, "--api", baseUrl],
      { env: { ...process.env, PAPERCLIP_API_KEY: grantedKey } },
    );
    expect(link1.stdout).toContain("posted");
    expect(link2.stdout).toContain("already has this link; nothing posted");
    expect((await db.select().from(agentWakeupRequests)).length).toBe(0);
    expect(startedRuns).toHaveLength(0);
  });

  it("3 & 4. Thread renders live read-only beside the card with zero DB persistence, and replies preserve own identities", async () => {
    const unauth = await fetch(`${apiUrl}/issues/${promotedIssueId}/buzz-thread`);
    expect(unauth.status).toBe(401);

    const foreign = await fetch(`${apiUrl}/issues/${foreignIssueId}/buzz-thread`, {
      headers: { Authorization: `Bearer ${grantedKey}` },
    });
    expect(foreign.status).toBe(404);

    const liveRes1 = await fetch(`${apiUrl}/issues/${promotedIssueId}/buzz-thread`, {
      headers: { Authorization: `Bearer ${boardToken}` },
    });
    expect(liveRes1.status).toBe(200);
    expect(liveRes1.headers.get("cache-control")).toBe("private, no-store");
    const body1 = (await liveRes1.json()) as {
      configured: boolean;
      status: string;
      readOnly: boolean;
      threads: Array<{
        channel: string;
        threadRoot: string;
        messages: Array<{ id: string; pubkey: string; authorName: string | null; text: string }>;
      }>;
    };
    expect(body1.configured).toBe(true);
    expect(body1.status).toBe("ok");
    expect(body1.readOnly).toBe(true);
    expect(body1.threads).toHaveLength(1);
    expect(body1.threads[0]!.channel).toBe(channelId);
    expect(body1.threads[0]!.threadRoot).toBe(rootEv.id);
    expect(body1.threads[0]!.messages).toHaveLength(3);

    // Live reply posted in Buzz after promotion appears immediately without touching Staple DB
    const followUpEv = pushToRelay(
      signTestEvent(humanId, {
        kind: 9,
        content: "Follow-up from Buzz after promotion!",
        tags: [["h", channelId], ["e", rootEv.id, "", "reply"]],
        created_at: rootEv.created_at + 5,
      }),
    );
    const liveRes2 = await fetch(`${apiUrl}/issues/${promotedIssueId}/buzz-thread`, {
      headers: { Authorization: `Bearer ${grantedKey}` },
    });
    expect(liveRes2.status).toBe(200);
    const body2 = (await liveRes2.json()) as typeof body1;
    const msgs = body2.threads[0]!.messages;
    expect(msgs).toHaveLength(4);
    expect(msgs[3]!.id).toBe(followUpEv.id);
    expect(msgs[0]!.pubkey).toBe(humanId.pkHex);
    expect(msgs[0]!.authorName).toBe("Marley Human");
    const buzzAgentMsg = msgs.find((m) => m.id === agentReplyEv!.id);
    expect(buzzAgentMsg?.pubkey).toBe(agentBuzzId.pkHex);
    expect(buzzAgentMsg?.authorName).toBe("Carbon Buzz Agent");

    // Relay reader identity ONLY sends AUTH / REQ / CLOSE — never EVENT, and Staple DB stores 0 Buzz message text
    const readerFrames = framesByPubkey.get(readerId.pkHex.toLowerCase()) ?? [];
    expect(readerFrames).toContain("AUTH");
    expect(readerFrames).toContain("REQ");
    expect(readerFrames).not.toContain("EVENT");
    const dbComments = await db.select().from(issueComments);
    expect(
      dbComments.some(
        (c) =>
          c.body.includes("Follow-up from Buzz") ||
          c.body.includes("Agent checked:") ||
          c.body.includes("Passive note"),
      ),
    ).toBe(false);

    // Channel outside STAPLE_BUZZ_CHANNELS fails closed without leaking channel
    const blockedCard = (await (
      await fetch(`${apiUrl}/companies/${companyAId}/issues`, {
        method: "POST",
        headers: { Authorization: `Bearer ${boardToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Blocked channel card" }),
      })
    ).json()) as { id: string };
    await fetch(`${apiUrl}/issues/${blockedCard.id}/comments`, {
      method: "POST",
      headers: { Authorization: `Bearer ${boardToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        body: `Buzz thread: buzz://message?channel=${blockedChannelId}&id=${"c".repeat(64)}&thread=${"c".repeat(64)}`,
      }),
    });
    const blockedRes = await fetch(`${apiUrl}/issues/${blockedCard.id}/buzz-thread`, {
      headers: { Authorization: `Bearer ${boardToken}` },
    });
    const blockedBody = (await blockedRes.json()) as { status: string; message: string; threads: unknown[] };
    expect(blockedBody.status).toBe("error");
    expect(blockedBody.message).toBe("Buzz channel not allowed.");
    expect(blockedBody.threads).toEqual([]);

    // On Staple card: human replies under board identity, agent replies under runless agent identity, spoof fails 422
    const humanCommentRes = await fetch(`${apiUrl}/issues/${promotedIssueId}/comments`, {
      method: "POST",
      headers: { Authorization: `Bearer ${boardToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ body: "Human comment under board identity" }),
    });
    expect(humanCommentRes.status).toBe(201);
    const humanComment = (await humanCommentRes.json()) as {
      authorUserId: string | null;
      authorAgentId: string | null;
      createdByRunId: string | null;
    };
    expect(humanComment.authorUserId).toBe(boardUserId);
    expect(humanComment.authorAgentId).toBeNull();

    const agentCommentRes = await fetch(`${apiUrl}/issues/${promotedIssueId}/comments`, {
      method: "POST",
      headers: { Authorization: `Bearer ${grantedKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ body: "Agent runless comment under own identity" }),
    });
    expect(agentCommentRes.status).toBe(201);
    const agentComment = (await agentCommentRes.json()) as typeof humanComment;
    expect(agentComment.authorAgentId).toBe(grantedAgentId);
    expect(agentComment.authorUserId).toBeNull();
    expect(agentComment.createdByRunId).toBeNull();

    const spoofRes = await fetch(`${apiUrl}/issues/${promotedIssueId}/comments`, {
      method: "POST",
      headers: { Authorization: `Bearer ${grantedKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ body: "Spoof", onBehalfOfUserId: boardUserId }),
    });
    expect(spoofRes.status).toBe(422);
  });

  it("5. Duplicate events, token replays, and runaway wakes are suppressed on both Buzz and Staple", async () => {
    // 5a. Replay already-seen @agent event -> suppressed via bridge st.seen
    for (const [subSock, subs] of relaySubs.entries()) {
      for (const [subId] of subs.entries()) {
        try {
          subSock.send(JSON.stringify(["EVENT", subId, mentionEv]));
        } catch {
          // Ignore dead socket.
        }
      }
    }
    await pauseTick(200);
    const wakesAfterDup = readFileSync(wakesLogPath, "utf8").trim().split("\n").filter(Boolean).length;
    expect(wakesAfterDup).toBe(1);

    // 5b. Replay single-use wake token (even with tampered channel/replyTo) -> rejected
    const firstWake = JSON.parse(readFileSync(wakesLogPath, "utf8").trim().split("\n")[0]!) as { text: string };
    const firstTpl = JSON.parse(firstWake.text.match(/\{"channel":[^\n]+\}/)![0]) as { token: string };
    writeFileSync(
      join(outboxDir, "replay-token.json"),
      JSON.stringify({
        channel: blockedChannelId,
        replyTo: "f".repeat(64),
        token: firstTpl.token,
        text: "REPLAY ATTACK",
      }),
    );
    await waitUntil(() => readFileSync(join(dataDir, "log.jsonl"), "utf8").includes("no live wake token"), 3000);
    expect(relayEvents.some((e) => e.content.includes("REPLAY ATTACK"))).toBe(false);

    // 5c. Fill maxWakes=2 cap -> 2nd wake succeeds; later mentions are queued in FIFO order (PR 161, #22), never dropped.
    // The sender gets exactly one "queued, N ahead" notice without @agent, and no further wakes run inside the window.
    type BridgeState = { held?: unknown; queued?: Array<{ id: string; text: string }> };
    const bridgeState = () => JSON.parse(readFileSync(join(dataDir, "state.json"), "utf8")) as BridgeState;
    const queuedNotices = () =>
      relayEvents.filter(
        (e) => e.pubkey.toLowerCase() === agentBuzzId.pkHex.toLowerCase() && e.content.startsWith("queued, "),
      );
    const tBase = rootEv.created_at + 10;
    pushToRelay(
      signTestEvent(humanId, {
        kind: 9,
        content: "@agent cap test 1",
        tags: [["h", channelId], ["e", rootEv.id, "", "reply"]],
        created_at: tBase,
      }),
    );
    const reachedTwo = await waitUntil(
      () => readFileSync(wakesLogPath, "utf8").trim().split("\n").filter(Boolean).length === 2,
      5000,
    );
    expect(reachedTwo).toBe(true);

    pushToRelay(
      signTestEvent(humanId, {
        kind: 9,
        content: "@agent cap test 2 queued first",
        tags: [["h", channelId], ["e", rootEv.id, "", "reply"]],
        created_at: tBase + 1,
      }),
    );
    expect(await waitUntil(() => (bridgeState().queued ?? []).length === 1, 3000)).toBe(true);
    expect(await waitUntil(() => queuedNotices().length === 1, 5000)).toBe(true);
    expect(queuedNotices()[0]!.content).toContain("queued, 0 ahead");

    pushToRelay(
      signTestEvent(humanId, {
        kind: 9,
        content: "@agent cap test 3 queued second",
        tags: [["h", channelId], ["e", rootEv.id, "", "reply"]],
        created_at: tBase + 2,
      }),
    );
    pushToRelay(
      signTestEvent(humanId, {
        kind: 9,
        content: "@agent cap test 4 queued third",
        tags: [["h", channelId], ["e", rootEv.id, "", "reply"]],
        created_at: tBase + 3,
      }),
    );
    expect(await waitUntil(() => (bridgeState().queued ?? []).length === 3, 3000)).toBe(true);
    await pauseTick(250);

    const finalBuzzWakes = readFileSync(wakesLogPath, "utf8").trim().split("\n").filter(Boolean).length;
    const finalState = bridgeState();
    expect(finalBuzzWakes).toBe(2);
    expect(finalState.held).toBeUndefined();
    expect((finalState.queued ?? []).map((q) => q.text)).toEqual([
      "@agent cap test 2 queued first",
      "@agent cap test 3 queued second",
      "@agent cap test 4 queued third",
    ]);
    const notices = queuedNotices();
    expect(notices).toHaveLength(1);
    expect(notices[0]!.content.toLowerCase()).not.toContain("@agent");
    expect(relayEvents.some((e) => e.content.includes("wake cap is reached"))).toBe(false);

    // 5d. Staple runless @mention on wake-enabled peer triggers 0 wakes, rolling 10-minute burst limit (60) returns 429 with Retry-After, run-backed write still wakes peer
    const runlessMentionRes = await fetch(`${apiUrl}/issues/${peerIssueId}/comments`, {
      method: "POST",
      headers: { Authorization: `Bearer ${grantedKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ body: "Runless ping @PeerAgent" }),
    });
    expect(runlessMentionRes.status).toBe(201);
    expect((await db.select().from(agentWakeupRequests)).length).toBe(0);

    let hit429 = false;
    for (let i = 0; i < 65; i += 1) {
      const r = await fetch(`${apiUrl}/issues/${promotedIssueId}/comments`, {
        method: "POST",
        headers: { Authorization: `Bearer ${grantedKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ body: `Burst runless cap probe ${i}` }),
      });
      if (r.status === 429) {
        const body = (await r.json()) as { details?: { code?: string; scope?: string } };
        expect(body.details?.code).toBe("cross_issue_influence_cap_exceeded");
        expect(body.details?.scope).toBe("burst");
        expect(Number(r.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
        hit429 = true;
        break;
      }
      expect(r.status).toBe(201);
    }
    expect(hit429).toBe(true);

    const runBackedRes = await fetch(`${apiUrl}/issues/${peerIssueId}/comments`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${grantedKey}`,
        "Content-Type": "application/json",
        "X-Paperclip-Run-Id": activeRunId,
      },
      body: JSON.stringify({ body: "Run-backed ping @PeerAgent" }),
    });
    expect(runBackedRes.status).toBe(201);
    const wokePeer = await waitUntil(async () => (await db.select().from(agentWakeupRequests)).length >= 1, 3000);
    expect(wokePeer).toBe(true);
  });
});
