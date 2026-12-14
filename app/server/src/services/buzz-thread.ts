import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import WebSocket from "ws";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EVENT_ID_PATTERN = /^[0-9a-f]{64}$/i;
const BUZZ_LINK_PATTERN = /buzz:\/\/message\?[^\s)<>\]"'`]+/gi;
const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32_GENERATORS = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

const SECP256K1_P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SECP256K1_GX = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const SECP256K1_GY = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;

const DEFAULT_CONNECT_TIMEOUT_MS = 4000;
const DEFAULT_AUTH_GRACE_MS = 1200;
const DEFAULT_QUERY_TIMEOUT_MS = 6000;
const DEFAULT_PROFILE_TIMEOUT_MS = 2500;
const DEFAULT_CHANNEL_QUERY_LIMIT = 200;
const MAX_AUTHOR_NAME_LENGTH = 48;
const MAX_MESSAGE_TEXT_LENGTH = 8000;

export interface BuzzThreadLink {
  link: string;
  channel: string;
  threadRoot: string;
  linkedMessageId: string;
}

export interface BuzzThreadMessage {
  id: string;
  pubkey: string;
  shortPubkey: string;
  authorName: string | null;
  isRoot: boolean;
  replyToId: string | null;
  createdAt: string;
  createdAtUnix: number;
  text: string;
}

export interface BuzzThreadView {
  link: string;
  channel: string;
  threadRoot: string;
  linkedMessageId: string;
  status: "ok" | "empty";
  messages: BuzzThreadMessage[];
}

export type BuzzThreadStatus = "ok" | "no_thread" | "unconfigured" | "error";

export interface BuzzThreadsReadResult {
  configured: boolean;
  status: BuzzThreadStatus;
  readOnly: true;
  links: BuzzThreadLink[];
  threads: BuzzThreadView[];
  message: string | null;
  fetchedAt: string;
}

const ALLOWED_PLAINTEXT_WS_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const EVENT_SIG_PATTERN = /^[0-9a-f]{128}$/i;

export interface BuzzReaderConfig {
  configured: boolean;
  relayUrl: string | null;
  identityFile: string | null;
  allowedChannels: string[];
}

export interface RawNostrEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig?: string;
}

export interface BuzzRelaySocket {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  terminate?(): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface BuzzReadOptions {
  relayUrl?: string | null;
  identityFile?: string | null;
  allowedChannels?: readonly string[] | string | null;
  env?: Record<string, string | undefined>;
  connectTimeoutMs?: number;
  authGraceMs?: number;
  queryTimeoutMs?: number;
  profileTimeoutMs?: number;
  channelQueryLimit?: number;
  createWebSocket?: (url: string) => BuzzRelaySocket;
  now?: () => Date;
}

export interface BuzzCommentLike {
  id?: string;
  body?: string | null;
}

function canonicalThreadLink(channel: string, root: string): string {
  return `buzz://message?channel=${channel.toLowerCase()}&id=${root.toLowerCase()}&thread=${root.toLowerCase()}`;
}

export function parseBuzzLink(rawLink: string): BuzzThreadLink {
  let parsed: URL;
  try {
    parsed = new URL(String(rawLink));
  } catch {
    throw new Error("not a Buzz message link");
  }
  if (parsed.protocol !== "buzz:" || parsed.hostname !== "message") {
    throw new Error("not a buzz://message link");
  }
  const channelRaw = parsed.searchParams.get("channel") ?? "";
  if (!UUID_PATTERN.test(channelRaw)) {
    throw new Error("channel must be a Buzz channel UUID");
  }
  const threadRaw = parsed.searchParams.get("thread");
  const idRaw = parsed.searchParams.get("id");
  const rootRaw = threadRaw || idRaw || "";
  if (!EVENT_ID_PATTERN.test(rootRaw)) {
    throw new Error("thread root must be a 64-character hex event id");
  }
  const channel = channelRaw.toLowerCase();
  const threadRoot = rootRaw.toLowerCase();
  const linkedMessageId = idRaw && EVENT_ID_PATTERN.test(idRaw) ? idRaw.toLowerCase() : threadRoot;
  return {
    link: canonicalThreadLink(channel, threadRoot),
    channel,
    threadRoot,
    linkedMessageId,
  };
}

export function extractBuzzLinksFromText(text: string | null | undefined): BuzzThreadLink[] {
  if (typeof text !== "string" || text.length === 0) return [];
  const out: BuzzThreadLink[] = [];
  for (const match of text.matchAll(BUZZ_LINK_PATTERN)) {
    try {
      out.push(parseBuzzLink(match[0].replace(/&amp;/g, "&")));
    } catch {
      // Ignore malformed buzz:// URLs inside comment prose.
    }
  }
  return out;
}

export function extractBuzzLinksFromComments(
  comments: readonly BuzzCommentLike[],
): BuzzThreadLink[] {
  const byLink = new Map<string, BuzzThreadLink>();
  for (const comment of comments) {
    for (const parsed of extractBuzzLinksFromText(comment?.body)) {
      if (!byLink.has(parsed.link)) {
        byLink.set(parsed.link, parsed);
      }
    }
  }
  return Array.from(byLink.values());
}

export function sanitizeBuzzAuthorName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .replace(/[^\p{L}\p{N} ._'-]/gu, "")
    .trim()
    .slice(0, MAX_AUTHOR_NAME_LENGTH);
  return cleaned.length > 0 ? cleaned : null;
}

export function sanitizeBuzzText(raw: unknown): string {
  const normalized = String(raw ?? "")
    .replace(/\r\n?/g, "\n")
    // Strip ASCII control characters (keeping \n and \t) and Unicode bidi overrides.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g, "");
  if (normalized.length <= MAX_MESSAGE_TEXT_LENGTH) return normalized;
  return `${normalized.slice(0, MAX_MESSAGE_TEXT_LENGTH - 1)}…`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function relayRedactionStrings(relayUrl: string | null | undefined): string[] {
  if (typeof relayUrl !== "string") return [];
  const trimmed = relayUrl.trim();
  if (!trimmed) return [];
  const out = new Set<string>([trimmed]);
  try {
    const parsed = new URL(trimmed);
    if (parsed.origin && parsed.origin !== "null") out.add(parsed.origin);
    if (parsed.host) out.add(parsed.host);
    if (parsed.hostname) out.add(parsed.hostname);
    const unbracketed = parsed.hostname.replace(/^\[|\]$/g, "");
    if (unbracketed) out.add(unbracketed);
  } catch {
    // Not a valid URL; still redact the raw string.
  }
  return Array.from(out).sort((a, b) => b.length - a.length);
}

export function parseAllowedBuzzChannels(
  raw: readonly string[] | string | null | undefined,
): string[] {
  if (raw == null) return [];
  const parts = Array.isArray(raw) ? raw : String(raw).split(",");
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    if (typeof part !== "string") continue;
    const trimmed = part.trim().toLowerCase();
    if (!UUID_PATTERN.test(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function redactBuzzSecrets(
  input: unknown,
  extraSecrets: readonly (string | null | undefined)[] = [],
): string {
  let out = input instanceof Error ? input.message : String(input ?? "");
  out = out.replace(/nsec1[0-9a-z]+/gi, "[redacted-nsec]");
  out = out.replace(/\bwss?:\/\/[^\s"'<>]+/gi, "[redacted-relay]");
  const sortedSecrets = extraSecrets
    .filter((secret): secret is string => typeof secret === "string" && secret.trim().length > 0)
    .sort((a, b) => b.length - a.length);
  for (const secret of sortedSecrets) {
    out = out.replace(new RegExp(escapeRegExp(secret), "gi"), "[redacted]");
  }
  return out;
}

function mod(a: bigint, m = SECP256K1_P): bigint {
  const r = a % m;
  return r >= 0n ? r : r + m;
}

function modPow(base: bigint, exp: bigint, m = SECP256K1_P): bigint {
  let r = 1n;
  let b = mod(base, m);
  let e = exp;
  while (e > 0n) {
    if (e & 1n) r = (r * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return r;
}

function modInv(a: bigint, m = SECP256K1_P): bigint {
  return modPow(a, m - 2n, m);
}

type JacobianPoint = [bigint, bigint, bigint];

function jacobianDouble([x1, y1, z1]: JacobianPoint): JacobianPoint {
  if (z1 === 0n || y1 === 0n) return [0n, 1n, 0n];
  const a = mod(x1 * x1);
  const b = mod(y1 * y1);
  const c = mod(b * b);
  const d = mod(2n * (mod((x1 + b) * (x1 + b)) - a - c));
  const e = mod(3n * a);
  const f = mod(e * e);
  const x3 = mod(f - 2n * d);
  const y3 = mod(e * (d - x3) - 8n * c);
  const z3 = mod(2n * y1 * z1);
  return [x3, y3, z3];
}

function jacobianAdd([x1, y1, z1]: JacobianPoint, [x2, y2, z2]: JacobianPoint): JacobianPoint {
  if (z1 === 0n) return [x2, y2, z2];
  if (z2 === 0n) return [x1, y1, z1];
  const z1z1 = mod(z1 * z1);
  const z2z2 = mod(z2 * z2);
  const u1 = mod(x1 * z2z2);
  const u2 = mod(x2 * z1z1);
  const s1 = mod(y1 * z2 * z2z2);
  const s2 = mod(y2 * z1 * z1z1);
  if (u1 === u2) {
    return s1 === s2 ? jacobianDouble([x1, y1, z1]) : [0n, 1n, 0n];
  }
  const h = mod(u2 - u1);
  const i = mod(4n * h * h);
  const j = mod(h * i);
  const r = mod(2n * (s2 - s1));
  const v = mod(u1 * i);
  const x3 = mod(r * r - j - 2n * v);
  const y3 = mod(r * (v - x3) - 2n * s1 * j);
  const z3 = mod(((z1 + z2) * (z1 + z2) - z1z1 - z2z2) * h);
  return [x3, y3, z3];
}

function pointToAffine([x, y, z]: JacobianPoint): [bigint, bigint] | null {
  if (z === 0n) return null;
  const zInv = modInv(z);
  const zInv2 = mod(zInv * zInv);
  const zInv3 = mod(zInv2 * zInv);
  return [mod(x * zInv2), mod(y * zInv3)];
}

function scalarMulPoint(base: [bigint, bigint], k: bigint): [bigint, bigint] | null {
  let acc: JacobianPoint = [0n, 1n, 0n];
  let cur: JacobianPoint = [base[0], base[1], 1n];
  let n = k;
  while (n > 0n) {
    if (n & 1n) acc = jacobianAdd(acc, cur);
    cur = jacobianDouble(cur);
    n >>= 1n;
  }
  return pointToAffine(acc);
}

function scalarMulG(k: bigint): [bigint, bigint] {
  const affine = scalarMulPoint([SECP256K1_GX, SECP256K1_GY], k);
  if (!affine) throw new Error("point at infinity");
  return affine;
}

function liftX(x: bigint): [bigint, bigint] | null {
  if (x >= SECP256K1_P) return null;
  const c = mod(x * x * x + 7n);
  const y = modPow(c, (SECP256K1_P + 1n) / 4n);
  if (mod(y * y) !== c) return null;
  return [x, (y & 1n) === 0n ? y : SECP256K1_P - y];
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  return BigInt(`0x${Buffer.from(bytes).toString("hex")}`);
}

function bigIntToBytes32(value: bigint): Buffer {
  return Buffer.from(value.toString(16).padStart(64, "0"), "hex");
}

function sha256(...parts: readonly (Uint8Array | string)[]): Buffer {
  const hash = createHash("sha256");
  for (const part of parts) {
    hash.update(typeof part === "string" ? Buffer.from(part, "utf8") : part);
  }
  return hash.digest();
}

function taggedHash(tag: string, ...parts: readonly Uint8Array[]): Buffer {
  const tagDigest = sha256(tag);
  return sha256(tagDigest, tagDigest, ...parts);
}

function bech32Polymod(values: readonly number[]): number {
  let chk = 1;
  for (const value of values) {
    const top = chk >> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ value;
    for (let i = 0; i < 5; i += 1) {
      if ((top >> i) & 1) chk ^= BECH32_GENERATORS[i]!;
    }
  }
  return chk;
}

function bech32HrpExpand(hrp: string): number[] {
  const high: number[] = [];
  const low: number[] = [];
  for (let i = 0; i < hrp.length; i += 1) {
    const code = hrp.charCodeAt(i);
    high.push(code >> 5);
    low.push(code & 31);
  }
  return [...high, 0, ...low];
}

export function decodeNsec(nsec: string): Uint8Array {
  const trimmed = String(nsec ?? "").trim();
  const hasLower = trimmed !== trimmed.toUpperCase();
  const hasUpper = trimmed !== trimmed.toLowerCase();
  if (hasLower && hasUpper) {
    throw new Error("invalid nsec: mixed case");
  }
  const normalized = trimmed.toLowerCase();
  const sep = normalized.lastIndexOf("1");
  if (sep < 1 || sep + 7 > normalized.length) {
    throw new Error("invalid nsec format");
  }
  const hrp = normalized.slice(0, sep);
  if (hrp !== "nsec") {
    throw new Error("invalid nsec prefix");
  }
  const wordsWithChecksum: number[] = [];
  for (let i = sep + 1; i < normalized.length; i += 1) {
    const idx = BECH32_CHARSET.indexOf(normalized[i]!);
    if (idx < 0) throw new Error("invalid nsec characters");
    wordsWithChecksum.push(idx);
  }
  if (bech32Polymod([...bech32HrpExpand(hrp), ...wordsWithChecksum]) !== 1) {
    throw new Error("invalid nsec checksum");
  }
  const words = wordsWithChecksum.slice(0, -6);
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  for (const word of words) {
    acc = (acc << 5) | word;
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
    }
  }
  if (bits >= 5 || ((acc << (8 - bits)) & 0xff) !== 0) {
    throw new Error("invalid nsec padding");
  }
  if (out.length !== 32) {
    throw new Error("invalid nsec key length");
  }
  const bytes = Uint8Array.from(out);
  const scalar = bytesToBigInt(bytes);
  if (scalar <= 0n || scalar >= SECP256K1_N) {
    throw new Error("invalid nsec key scalar");
  }
  return bytes;
}

export function getPublicKeyHex(skBytes: Uint8Array): string {
  if (skBytes.length !== 32) throw new Error("secret key must be 32 bytes");
  const sk = bytesToBigInt(skBytes);
  if (sk <= 0n || sk >= SECP256K1_N) throw new Error("secret key out of range");
  const [px] = scalarMulG(sk);
  return bigIntToBytes32(px).toString("hex");
}

export function signBip340(
  msg: Uint8Array,
  skBytes: Uint8Array,
  auxRand32: Uint8Array = randomBytes(32),
): { pkHex: string; sigHex: string } {
  if (skBytes.length !== 32) throw new Error("BIP-340 secret key must be 32 bytes");
  if (auxRand32.length !== 32) throw new Error("BIP-340 aux randomness must be 32 bytes");
  const sk = bytesToBigInt(skBytes);
  if (sk <= 0n || sk >= SECP256K1_N) throw new Error("secret key out of range");

  const [px, py] = scalarMulG(sk);
  const d = (py & 1n) === 0n ? sk : SECP256K1_N - sk;
  const pxBytes = bigIntToBytes32(px);
  const dBytes = bigIntToBytes32(d);
  const auxDigest = taggedHash("BIP0340/aux", auxRand32);
  const masked = Buffer.alloc(32);
  for (let i = 0; i < 32; i += 1) {
    masked[i] = dBytes[i]! ^ auxDigest[i]!;
  }
  const k0 = bytesToBigInt(taggedHash("BIP0340/nonce", masked, pxBytes, msg)) % SECP256K1_N;
  if (k0 === 0n) throw new Error("BIP-340 nonce is zero");
  const [rx, ry] = scalarMulG(k0);
  const k = (ry & 1n) === 0n ? k0 : SECP256K1_N - k0;
  const rxBytes = bigIntToBytes32(rx);
  const e = bytesToBigInt(taggedHash("BIP0340/challenge", rxBytes, pxBytes, msg)) % SECP256K1_N;
  const s = (k + e * d) % SECP256K1_N;
  return {
    pkHex: pxBytes.toString("hex"),
    sigHex: Buffer.concat([rxBytes, bigIntToBytes32(s)]).toString("hex"),
  };
}

export function verifyBip340(msg: Uint8Array, pkHex: string, sigHex: string): boolean {
  if (!EVENT_ID_PATTERN.test(pkHex) || !/^[0-9a-f]{128}$/i.test(sigHex)) {
    return false;
  }
  const px = BigInt(`0x${pkHex}`);
  const pointP = liftX(px);
  if (!pointP) return false;
  const rx = BigInt(`0x${sigHex.slice(0, 64)}`);
  const s = BigInt(`0x${sigHex.slice(64)}`);
  if (rx >= SECP256K1_P || s >= SECP256K1_N) return false;
  const pxBytes = Buffer.from(pkHex, "hex");
  const rxBytes = Buffer.from(sigHex.slice(0, 64), "hex");
  const e = bytesToBigInt(taggedHash("BIP0340/challenge", rxBytes, pxBytes, msg)) % SECP256K1_N;
  const sG = scalarMulPoint([SECP256K1_GX, SECP256K1_GY], s);
  const eP = scalarMulPoint(pointP, e);
  const sGPoint: JacobianPoint = sG ? [sG[0], sG[1], 1n] : [0n, 1n, 0n];
  const negEP: JacobianPoint = eP ? [eP[0], mod(SECP256K1_P - eP[1]), 1n] : [0n, 1n, 0n];
  const rPoint = pointToAffine(jacobianAdd(sGPoint, negEP));
  if (!rPoint) return false;
  if ((rPoint[1] & 1n) !== 0n) return false;
  return rPoint[0] === rx;
}

export function computeNostrEventId(event: {
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
}): string {
  const serialized = JSON.stringify([
    0,
    event.pubkey,
    event.created_at,
    event.kind,
    event.tags,
    event.content,
  ]);
  return sha256(serialized).toString("hex");
}

export function createNip42AuthEvent(input: {
  skBytes: Uint8Array;
  pkHex?: string;
  relayUrl: string;
  challenge: string;
  createdAt?: number;
}): RawNostrEvent & { sig: string } {
  const pkHex = input.pkHex ?? getPublicKeyHex(input.skBytes);
  const created_at = input.createdAt ?? Math.floor(Date.now() / 1000);
  const base = {
    pubkey: pkHex,
    created_at,
    kind: 22242,
    tags: [
      ["relay", input.relayUrl],
      ["challenge", input.challenge],
    ],
    content: "",
  };
  const id = computeNostrEventId(base);
  const { sigHex } = signBip340(Buffer.from(id, "hex"), input.skBytes);
  return { ...base, id, sig: sigHex };
}

export interface BuzzIdentity {
  skBytes: Uint8Array;
  pkHex: string;
}

export function loadBuzzIdentityFromFile(filePath: string): BuzzIdentity {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (err) {
    throw new Error(`failed to read Buzz identity file: ${redactBuzzSecrets(err, [filePath])}`);
  }
  const labeled = raw.match(/nsec:\s*(nsec1[0-9a-z]+)/i);
  const bare = labeled ? null : raw.match(/\b(nsec1[023456789acdefghjklmnpqrstuvwxyz]{20,})\b/i);
  const nsec = labeled?.[1] ?? bare?.[1] ?? null;
  if (!nsec) {
    throw new Error("no nsec in Buzz identity file");
  }
  try {
    const skBytes = decodeNsec(nsec);
    return { skBytes, pkHex: getPublicKeyHex(skBytes) };
  } catch (err) {
    throw new Error(redactBuzzSecrets(err, [nsec, filePath]));
  }
}

export function resolveBuzzReaderConfig(
  env: Record<string, string | undefined> = process.env,
  overrides?: {
    relayUrl?: string | null;
    identityFile?: string | null;
    allowedChannels?: readonly string[] | string | null;
  },
): BuzzReaderConfig {
  const relayRaw =
    overrides?.relayUrl !== undefined
      ? overrides.relayUrl?.trim() || null
      : env.STAPLE_BUZZ_RELAY?.trim() || env.BUZZ_RELAY?.trim() || null;
  if (relayRaw !== null) {
    let parsedRelay: URL;
    try {
      parsedRelay = new URL(relayRaw);
    } catch {
      throw new Error("Invalid Buzz relay URL");
    }
    if (parsedRelay.protocol !== "ws:" && parsedRelay.protocol !== "wss:") {
      throw new Error("Buzz relay URL must use ws:// or wss://");
    }
    if (
      parsedRelay.protocol === "ws:"
      && !ALLOWED_PLAINTEXT_WS_HOSTS.has(parsedRelay.hostname.toLowerCase())
    ) {
      throw new Error("Buzz relay URL must use wss:// (ws:// is only allowed for localhost)");
    }
  }
  const identityRaw =
    overrides?.identityFile !== undefined
      ? overrides.identityFile?.trim() || null
      : env.STAPLE_BUZZ_IDENTITY_FILE?.trim() || null;
  const allowedChannels = parseAllowedBuzzChannels(
    overrides?.allowedChannels !== undefined
      ? overrides.allowedChannels
      : env.STAPLE_BUZZ_CHANNELS,
  );
  return {
    configured: Boolean(relayRaw && identityRaw && allowedChannels.length > 0),
    relayUrl: relayRaw,
    identityFile: identityRaw,
    allowedChannels,
  };
}

interface ReadOnlyBuzzConnection {
  ws: BuzzRelaySocket;
  query(filter: Record<string, unknown>, timeoutMs?: number): Promise<RawNostrEvent[]>;
  close(): void;
}

const WS_OPEN = 1;

export async function connectReadOnlyBuzz(
  identity: BuzzIdentity,
  options: {
    relayUrl: string;
    connectTimeoutMs?: number;
    authGraceMs?: number;
    createWebSocket?: (url: string) => BuzzRelaySocket;
    secretStrings?: readonly string[];
  },
): Promise<ReadOnlyBuzzConnection> {
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const authGraceMs = options.authGraceMs ?? DEFAULT_AUTH_GRACE_MS;
  const secretStrings = [
    ...(options.secretStrings ?? []),
    ...relayRedactionStrings(options.relayUrl),
  ];
  const wsFactory = options.createWebSocket ?? ((url: string) => new WebSocket(url) as unknown as BuzzRelaySocket);
  const ws = wsFactory(options.relayUrl);

  let latestChallenge: string | null = null;
  let pendingAuthPromise: Promise<void> | null = null;

  const sendAuth = (challenge: string): Promise<void> => {
    const authEvent = createNip42AuthEvent({
      skBytes: identity.skBytes,
      pkHex: identity.pkHex,
      relayUrl: options.relayUrl,
      challenge,
    });
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("Buzz relay auth timed out"));
      }, connectTimeoutMs);
      const onMessage = (raw: unknown) => {
        let msg: unknown;
        try {
          msg = JSON.parse(String(raw));
        } catch {
          return;
        }
        if (!Array.isArray(msg)) return;
        if (msg[0] === "OK" && msg[1] === authEvent.id) {
          cleanup();
          if (msg[2] === true) resolve();
          else reject(new Error(`Buzz relay auth refused: ${redactBuzzSecrets(msg[3] ?? "rejected", secretStrings)}`));
        }
      };
      const onClose = () => {
        cleanup();
        reject(new Error("Buzz relay closed during auth"));
      };
      const onError = (err: unknown) => {
        cleanup();
        reject(new Error(`Buzz relay error: ${redactBuzzSecrets(err, secretStrings)}`));
      };
      const cleanup = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ws.off("message", onMessage);
        ws.off("close", onClose);
        ws.off("error", onError);
      };
      ws.on("message", onMessage);
      ws.on("close", onClose);
      ws.on("error", onError);
      // Read-only client ONLY ever sends AUTH, REQ, and CLOSE — never EVENT.
      ws.send(JSON.stringify(["AUTH", authEvent]));
    });
  };

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let authStarted = false;
    let openTimer: ReturnType<typeof setTimeout> | null = null;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (openTimer) clearTimeout(openTimer);
      if (graceTimer) clearTimeout(graceTimer);
      ws.off("open", onOpen);
      ws.off("message", onInitialMessage);
      ws.off("error", onError);
      ws.off("close", onClose);
    };

    const finishOk = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const finishErr = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err instanceof Error ? err : new Error(redactBuzzSecrets(err, secretStrings)));
    };

    const startGrace = () => {
      if (authStarted || graceTimer) return;
      graceTimer = setTimeout(() => {
        if (!authStarted && ws.readyState === WS_OPEN) {
          finishOk();
        }
      }, authGraceMs);
    };

    const onOpen = () => {
      if (openTimer) {
        clearTimeout(openTimer);
        openTimer = null;
      }
      startGrace();
    };

    const onInitialMessage = (raw: unknown) => {
      let msg: unknown;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (!Array.isArray(msg)) return;
      if (msg[0] === "AUTH" && typeof msg[1] === "string") {
        latestChallenge = msg[1];
        if (!authStarted) {
          authStarted = true;
          if (graceTimer) {
            clearTimeout(graceTimer);
            graceTimer = null;
          }
          pendingAuthPromise = sendAuth(msg[1]);
          pendingAuthPromise.then(finishOk, finishErr);
        }
      }
    };

    const onError = (err: unknown) => {
      finishErr(new Error(`Buzz relay error: ${redactBuzzSecrets(err, secretStrings)}`));
    };

    const onClose = () => {
      finishErr(new Error("Buzz relay closed before auth"));
    };

    openTimer = setTimeout(() => {
      if (ws.readyState === WS_OPEN) {
        startGrace();
      } else {
        finishErr(new Error("Buzz relay connection timed out"));
      }
    }, connectTimeoutMs);

    ws.on("open", onOpen);
    ws.on("message", onInitialMessage);
    ws.on("error", onError);
    ws.on("close", onClose);
    if (ws.readyState === WS_OPEN) {
      onOpen();
    }
  });

  // Keep handling any follow-up AUTH challenges mid-session.
  const onFollowupAuth = (raw: unknown) => {
    let msg: unknown;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (Array.isArray(msg) && msg[0] === "AUTH" && typeof msg[1] === "string" && msg[1] !== latestChallenge) {
      latestChallenge = msg[1];
      pendingAuthPromise = sendAuth(msg[1]).catch(() => undefined);
    }
  };
  ws.on("message", onFollowupAuth);

  const query = async (filter: Record<string, unknown>, timeoutMs = DEFAULT_QUERY_TIMEOUT_MS): Promise<RawNostrEvent[]> => {
    const runSingle = (retriedAfterAuth: boolean): Promise<RawNostrEvent[]> =>
      new Promise((resolve, reject) => {
        const subId = `q${randomBytes(4).toString("hex")}`;
        const events: RawNostrEvent[] = [];
        let settled = false;
        const finish = (sendClose: boolean, err?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          ws.off("message", onMessage);
          ws.off("error", onError);
          ws.off("close", onClose);
          if (sendClose && ws.readyState === WS_OPEN) {
            try {
              ws.send(JSON.stringify(["CLOSE", subId]));
            } catch {
              // Socket already closing.
            }
          }
          if (err) reject(err);
          else resolve(events);
        };
        const onMessage = (raw: unknown) => {
          let msg: unknown;
          try {
            msg = JSON.parse(String(raw));
          } catch {
            return;
          }
          if (!Array.isArray(msg) || msg[1] !== subId) return;
          if (msg[0] === "EVENT" && verifyNostrEvent(msg[2])) {
            events.push(msg[2]);
          } else if (msg[0] === "EOSE") {
            finish(true);
          } else if (msg[0] === "CLOSED") {
            const reason = String(msg[2] ?? "");
            if (!retriedAfterAuth && /auth-required/i.test(reason) && pendingAuthPromise) {
              finish(false);
              void pendingAuthPromise.then(() => runSingle(true)).then(resolve, reject);
              return;
            }
            if (/auth-required|restricted/i.test(reason)) {
              finish(false, new Error(`Buzz relay subscription closed: ${redactBuzzSecrets(reason, secretStrings)}`));
            } else {
              finish(false);
            }
          }
        };
        const onError = (err: unknown) => {
          finish(false, new Error(`Buzz relay query failed: ${redactBuzzSecrets(err, secretStrings)}`));
        };
        const onClose = () => {
          finish(false);
        };
        const timer = setTimeout(() => finish(true), timeoutMs);
        ws.on("message", onMessage);
        ws.on("error", onError);
        ws.on("close", onClose);
        ws.send(JSON.stringify(["REQ", subId, filter]));
      });
    return runSingle(false);
  };

  const close = () => {
    ws.off("message", onFollowupAuth);
    try {
      ws.close();
    } catch {
      try {
        ws.terminate?.();
      } catch {
        // Ignore close cleanup errors.
      }
    }
  };

  return { ws, query, close };
}

function isValidEventShape(ev: unknown): ev is RawNostrEvent {
  if (!ev || typeof ev !== "object" || Array.isArray(ev)) return false;
  const row = ev as Partial<RawNostrEvent>;
  return (
    typeof row.id === "string"
    && EVENT_ID_PATTERN.test(row.id)
    && typeof row.pubkey === "string"
    && EVENT_ID_PATTERN.test(row.pubkey)
    && typeof row.created_at === "number"
    && Number.isFinite(row.created_at)
    && typeof row.kind === "number"
    && Array.isArray(row.tags)
    && row.tags.every((tag) => Array.isArray(tag) && tag.every((item) => typeof item === "string"))
    && typeof row.content === "string"
  );
}

export function verifyNostrEvent(ev: unknown): ev is RawNostrEvent & { sig: string } {
  if (!isValidEventShape(ev)) return false;
  if (typeof ev.sig !== "string" || !EVENT_SIG_PATTERN.test(ev.sig)) return false;
  const expectedId = computeNostrEventId({
    pubkey: ev.pubkey,
    created_at: ev.created_at,
    kind: ev.kind,
    tags: ev.tags,
    content: ev.content,
  });
  if (ev.id.toLowerCase() !== expectedId) return false;
  return verifyBip340(
    Buffer.from(expectedId, "hex"),
    ev.pubkey.toLowerCase(),
    ev.sig.toLowerCase(),
  );
}

function eventChannelTag(ev: RawNostrEvent): string | null {
  for (const tag of ev.tags) {
    if (Array.isArray(tag) && tag[0] === "h" && typeof tag[1] === "string") {
      return tag[1].toLowerCase();
    }
  }
  return null;
}

function replyTagIds(ev: RawNostrEvent): string[] {
  const ids: string[] = [];
  for (const tag of ev.tags) {
    if (!Array.isArray(tag) || tag[0] !== "e" || typeof tag[1] !== "string") continue;
    if (!EVENT_ID_PATTERN.test(tag[1])) continue;
    const marker = typeof tag[3] === "string" ? tag[3].toLowerCase() : "";
    if (marker === "mention") continue;
    ids.push(tag[1].toLowerCase());
  }
  return ids;
}

function primaryReplyTargetId(ev: RawNostrEvent): string | null {
  let root: string | null = null;
  let reply: string | null = null;
  let fallback: string | null = null;
  for (const tag of ev.tags) {
    if (!Array.isArray(tag) || tag[0] !== "e" || typeof tag[1] !== "string") continue;
    if (!EVENT_ID_PATTERN.test(tag[1])) continue;
    const id = tag[1].toLowerCase();
    const marker = typeof tag[3] === "string" ? tag[3].toLowerCase() : "";
    if (marker === "mention") continue;
    if (marker === "reply" && !reply) reply = id;
    else if (marker === "root" && !root) root = id;
    else if (!fallback) fallback = id;
  }
  return reply ?? root ?? fallback;
}

export function filterBuzzThreadEvents(
  events: readonly RawNostrEvent[],
  channel: string,
  threadRoot: string,
): RawNostrEvent[] {
  const normalizedChannel = channel.toLowerCase();
  const normalizedRoot = threadRoot.toLowerCase();

  const deduped = new Map<string, RawNostrEvent>();
  for (const ev of events) {
    if (!verifyNostrEvent(ev) || ev.kind !== 9) continue;
    if (eventChannelTag(ev) !== normalizedChannel) continue;
    const id = ev.id.toLowerCase();
    if (!deduped.has(id)) {
      deduped.set(id, { ...ev, id, pubkey: ev.pubkey.toLowerCase() });
    }
  }

  const orderedCandidates = Array.from(deduped.values()).sort((a, b) =>
    a.created_at - b.created_at || a.id.localeCompare(b.id),
  );

  const memberIds = new Set<string>([normalizedRoot]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const ev of orderedCandidates) {
      if (memberIds.has(ev.id)) continue;
      if (replyTagIds(ev).some((targetId) => memberIds.has(targetId))) {
        memberIds.add(ev.id);
        changed = true;
      }
    }
  }

  const matched = orderedCandidates.filter((ev) => ev.id === normalizedRoot || (
    memberIds.has(ev.id) && replyTagIds(ev).length > 0
  ));
  matched.sort((a, b) => {
    if (a.created_at !== b.created_at) return a.created_at - b.created_at;
    if (a.id === normalizedRoot && b.id !== normalizedRoot) return -1;
    if (b.id === normalizedRoot && a.id !== normalizedRoot) return 1;
    return a.id.localeCompare(b.id);
  });
  return matched;
}

function resolveProfileNames(events: readonly RawNostrEvent[]): Map<string, string> {
  const latestByPk = new Map<string, RawNostrEvent>();
  for (const ev of events) {
    if (!verifyNostrEvent(ev) || ev.kind !== 0) continue;
    const pk = ev.pubkey.toLowerCase();
    const prev = latestByPk.get(pk);
    if (!prev || ev.created_at >= prev.created_at) {
      latestByPk.set(pk, ev);
    }
  }
  const names = new Map<string, string>();
  for (const [pk, ev] of latestByPk.entries()) {
    try {
      const parsed = JSON.parse(ev.content) as Record<string, unknown>;
      const clean = sanitizeBuzzAuthorName(parsed?.display_name ?? parsed?.name);
      if (clean) names.set(pk, clean);
    } catch {
      // Ignore invalid kind 0 JSON metadata.
    }
  }
  return names;
}

export async function readBuzzThreadsForComments(
  comments: readonly BuzzCommentLike[],
  options: BuzzReadOptions = {},
): Promise<BuzzThreadsReadResult> {
  const now = options.now ?? (() => new Date());
  const fetchedAt = now().toISOString();
  const links = extractBuzzLinksFromComments(comments);

  let config: BuzzReaderConfig;
  try {
    config = resolveBuzzReaderConfig(options.env, {
      relayUrl: options.relayUrl,
      identityFile: options.identityFile,
      allowedChannels: options.allowedChannels,
    });
  } catch (err) {
    const rawRelayCandidates = [
      ...relayRedactionStrings(options.relayUrl),
      ...relayRedactionStrings(options.env?.STAPLE_BUZZ_RELAY),
      ...relayRedactionStrings(options.env?.BUZZ_RELAY),
    ];
    return {
      configured: false,
      status: "error",
      readOnly: true,
      links,
      threads: [],
      message: redactBuzzSecrets(err, rawRelayCandidates),
      fetchedAt,
    };
  }

  if (links.length === 0) {
    return {
      configured: config.configured,
      status: "no_thread",
      readOnly: true,
      links: [],
      threads: [],
      message: null,
      fetchedAt,
    };
  }

  if (!config.relayUrl || !config.identityFile || config.allowedChannels.length === 0) {
    const missing: string[] = [];
    if (!config.relayUrl) missing.push("STAPLE_BUZZ_RELAY");
    if (!config.identityFile) missing.push("STAPLE_BUZZ_IDENTITY_FILE");
    if (config.allowedChannels.length === 0) missing.push("STAPLE_BUZZ_CHANNELS");
    return {
      configured: false,
      status: "unconfigured",
      readOnly: true,
      links,
      threads: [],
      message: `Live Buzz thread preview is not configured (set ${missing.join(", ")} on the server).`,
      fetchedAt,
    };
  }

  const allowedChannelSet = new Set(config.allowedChannels);
  if (links.some((link) => !allowedChannelSet.has(link.channel))) {
    return {
      configured: true,
      status: "error",
      readOnly: true,
      links: [],
      threads: [],
      message: "Buzz channel not allowed.",
      fetchedAt,
    };
  }

  const secretStrings = [config.identityFile, ...relayRedactionStrings(config.relayUrl)];
  let identity: BuzzIdentity;
  try {
    identity = loadBuzzIdentityFromFile(config.identityFile);
    secretStrings.push(Buffer.from(identity.skBytes).toString("hex"));
  } catch (err) {
    return {
      configured: true,
      status: "error",
      readOnly: true,
      links,
      threads: [],
      message: redactBuzzSecrets(err, secretStrings),
      fetchedAt,
    };
  }

  const queryTimeoutMs = options.queryTimeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS;
  const profileTimeoutMs = options.profileTimeoutMs ?? DEFAULT_PROFILE_TIMEOUT_MS;
  const channelQueryLimit = options.channelQueryLimit ?? DEFAULT_CHANNEL_QUERY_LIMIT;

  let connection: ReadOnlyBuzzConnection | null = null;
  try {
    connection = await connectReadOnlyBuzz(identity, {
      relayUrl: config.relayUrl,
      connectTimeoutMs: options.connectTimeoutMs,
      authGraceMs: options.authGraceMs,
      createWebSocket: options.createWebSocket,
      secretStrings,
    });

    const channelCache = new Map<string, RawNostrEvent[]>();
    const rawThreads: Array<{ link: BuzzThreadLink; events: RawNostrEvent[] }> = [];
    const authorPubkeys = new Set<string>();

    for (const link of links) {
      let channelEvents = channelCache.get(link.channel);
      if (!channelEvents) {
        channelEvents = await connection.query(
          { kinds: [9], "#h": [link.channel], limit: channelQueryLimit },
          queryTimeoutMs,
        );
        channelCache.set(link.channel, channelEvents);
      }

      const combined = [...channelEvents];
      const hasRootInChannelBatch = combined.some(
        (ev) => verifyNostrEvent(ev) && ev.id.toLowerCase() === link.threadRoot,
      );
      if (!hasRootInChannelBatch) {
        const [rootEvents, replyEvents] = await Promise.all([
          connection.query({ ids: [link.threadRoot], limit: 1 }, queryTimeoutMs),
          connection.query(
            { kinds: [9], "#h": [link.channel], "#e": [link.threadRoot], limit: channelQueryLimit },
            queryTimeoutMs,
          ),
        ]);
        combined.push(...rootEvents, ...replyEvents);
      }

      const filtered = filterBuzzThreadEvents(combined, link.channel, link.threadRoot);
      for (const ev of filtered) {
        authorPubkeys.add(ev.pubkey);
      }
      rawThreads.push({ link, events: filtered });
    }

    let profileNames = new Map<string, string>();
    if (authorPubkeys.size > 0) {
      try {
        const authors = Array.from(authorPubkeys);
        const profileEvents = await connection.query(
          { kinds: [0], authors, limit: Math.max(authors.length * 2, 10) },
          profileTimeoutMs,
        );
        profileNames = resolveProfileNames(profileEvents);
      } catch {
        // Best-effort profile lookup; fall back to short pubkey when unavailable.
      }
    }

    const threads: BuzzThreadView[] = rawThreads.map(({ link, events }) => ({
      link: link.link,
      channel: link.channel,
      threadRoot: link.threadRoot,
      linkedMessageId: link.linkedMessageId,
      status: events.length > 0 ? "ok" : "empty",
      messages: events.map((ev) => ({
        id: ev.id,
        pubkey: ev.pubkey,
        shortPubkey: ev.pubkey.slice(0, 8),
        authorName: profileNames.get(ev.pubkey) ?? null,
        isRoot: ev.id === link.threadRoot,
        replyToId: ev.id === link.threadRoot ? null : primaryReplyTargetId(ev),
        createdAt: new Date(ev.created_at * 1000).toISOString(),
        createdAtUnix: ev.created_at,
        text: sanitizeBuzzText(ev.content),
      })),
    }));

    return {
      configured: true,
      status: "ok",
      readOnly: true,
      links,
      threads,
      message: null,
      fetchedAt,
    };
  } catch (err) {
    return {
      configured: true,
      status: "error",
      readOnly: true,
      links,
      threads: [],
      message: redactBuzzSecrets(err, secretStrings),
      fetchedAt,
    };
  } finally {
    connection?.close();
  }
}
