import { createHash, createPublicKey, verify, type KeyObject } from "node:crypto";
import { isIP } from "node:net";

export const MAX_PHONE_CLOCK_SKEW_SECONDS = 60;
export const PHONE_REPLAY_RETENTION_SECONDS = 180;
export const PHONE_MAX_BODY_BYTES = 64 * 1024;

export interface ParsedPhoneKey {
  keyObject: KeyObject;
  spkiDer: Buffer;
  canonicalBase64: string;
  fingerprint: string;
}

const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const DECIMAL_SECONDS_RE = /^\d+$/;

export function decodeStrictBase64(input: unknown): Buffer | null {
  if (typeof input !== "string" || input.length === 0) return null;
  if (input.length % 4 !== 0 || !STRICT_BASE64_RE.test(input)) return null;
  const decoded = Buffer.from(input, "base64");
  if (decoded.length === 0) return null;
  // Round-trip catches non-canonical trailing pad bits.
  if (decoded.toString("base64") !== input) return null;
  return decoded;
}

export function sha256Hex(input: Buffer | string): string {
  return createHash("sha256").update(input).digest("hex");
}

export function formatKeyFingerprint(spkiDer: Buffer): string {
  // First 16 lowercase hex chars of SHA-256(SPKI DER), grouped in fours to match the Android app.
  const prefix = sha256Hex(spkiDer).slice(0, 16);
  return prefix.match(/.{4}/g)!.join(" ");
}

export function parseP256PublicKey(base64SpkiDer: unknown): ParsedPhoneKey | null {
  const der = decodeStrictBase64(base64SpkiDer);
  if (!der) return null;
  try {
    const keyObject = createPublicKey({ key: der, format: "der", type: "spki" });
    if (keyObject.asymmetricKeyType !== "ec") return null;
    if (keyObject.asymmetricKeyDetails?.namedCurve !== "prime256v1") return null;
    const spkiDer = keyObject.export({ format: "der", type: "spki" });
    // Reject trailing bytes or non-canonical DER wrappers.
    if (Buffer.compare(der, spkiDer) !== 0) return null;
    return {
      keyObject,
      spkiDer,
      canonicalBase64: spkiDer.toString("base64"),
      fingerprint: formatKeyFingerprint(spkiDer),
    };
  } catch {
    return null;
  }
}

export function buildPhoneSignedPayload(
  method: string,
  pathWithQuery: string,
  timeHeader: string,
  rawBody: Buffer,
): string {
  return `${method.toUpperCase()}\n${pathWithQuery}\n${timeHeader}\n${sha256Hex(rawBody)}`;
}

export function parseAndValidatePhoneTimestamp(
  timeHeader: unknown,
  nowMs: number = Date.now(),
  maxSkewSeconds: number = MAX_PHONE_CLOCK_SKEW_SECONDS,
): { ok: true; timeString: string; unixSeconds: number } | { ok: false; reason: string } {
  if (typeof timeHeader !== "string" || !DECIMAL_SECONDS_RE.test(timeHeader)) {
    return { ok: false, reason: "X-Staple-Time must be decimal unix seconds" };
  }
  const unixSeconds = Number(timeHeader);
  if (!Number.isSafeInteger(unixSeconds) || unixSeconds < 0) {
    return { ok: false, reason: "X-Staple-Time is out of range" };
  }
  const nowSeconds = Math.floor(nowMs / 1000);
  if (Math.abs(nowSeconds - unixSeconds) > maxSkewSeconds) {
    return { ok: false, reason: "Request timestamp is outside the allowed 60-second window" };
  }
  return { ok: true, timeString: timeHeader, unixSeconds };
}

export function verifyPhoneRequestSignature(input: {
  publicKeyBase64: string;
  signatureBase64: unknown;
  method: string;
  pathWithQuery: string;
  timeHeader: string;
  rawBody: Buffer;
}): boolean {
  const signature = decodeStrictBase64(input.signatureBase64);
  if (!signature) return false;
  const parsedKey = parseP256PublicKey(input.publicKeyBase64);
  if (!parsedKey) return false;
  const payload = buildPhoneSignedPayload(
    input.method,
    input.pathWithQuery,
    input.timeHeader,
    input.rawBody,
  );
  try {
    // Node defaults to DER-encoded ECDSA signatures (matches Android SHA256withECDSA).
    return verify("sha256", Buffer.from(payload, "utf8"), parsedKey.keyObject, signature);
  } catch {
    return false;
  }
}

/**
 * Key replay protection by device id + canonical signed message (not raw DER
 * signature bytes) so ECDSA (r, n-s) signature malleability cannot bypass it.
 */
export function computePhoneReplayKey(
  deviceId: string,
  method: string,
  pathWithQuery: string,
  timeHeader: string,
  rawBody: Buffer,
): string {
  const payload = buildPhoneSignedPayload(method, pathWithQuery, timeHeader, rawBody);
  return sha256Hex(`${deviceId}\0${payload}`);
}

function normalizeIp(value: string | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim().toLowerCase().replace(/^\[([^\]]+)\]$/, "$1");
  const version = isIP(trimmed);
  if (version === 0) return null;
  if (version === 4) return trimmed;
  try {
    const canonical = new URL(`http://[${trimmed}]`).hostname.slice(1, -1);
    const mapped = /^::ffff:([\da-f]+):([\da-f]+)$/.exec(canonical);
    if (!mapped) return canonical;
    const high = parseInt(mapped[1]!, 16);
    const low = parseInt(mapped[2]!, 16);
    return [high >> 8, high & 255, low >> 8, low & 255].join(".");
  } catch {
    return null;
  }
}

export function isPrivateIpAddress(value: string | undefined): boolean {
  const ip = normalizeIp(value);
  if (!ip) return false;
  const version = isIP(ip);
  if (version === 4) {
    const parts = ip.split(".").map((segment) => Number(segment));
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return false;
    }
    const [a, b] = parts;
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 10) return true; // 10.0.0.0/8 RFC 1918
    if (a === 172 && b! >= 16 && b! <= 31) return true; // 172.16.0.0/12 RFC 1918
    if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC 1918
    if (a === 100 && b! >= 64 && b! <= 127) return true; // 100.64.0.0/10 RFC 6598 / Tailscale
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
    return false;
  }
  if (version === 6) {
    if (ip === "::1") return true; // IPv6 loopback
    const firstHextetText = ip.split(":")[0] || "0";
    const firstHextet = parseInt(firstHextetText, 16);
    if (!Number.isFinite(firstHextet)) return false;
    if ((firstHextet & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA (includes Tailscale IPv6)
    if ((firstHextet & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    return false;
  }
  return false;
}

function extractHeaderStrings(value: string | string[] | undefined): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  return [];
}

function extractForwardedForAddresses(forwardedValues: string[]): string[] | null {
  const addresses: string[] = [];
  for (const header of forwardedValues) {
    for (const entry of header.split(",")) {
      for (const param of entry.split(";")) {
        const trimmed = param.trim();
        if (!/^for=/i.test(trimmed)) continue;
        let raw = trimmed.slice(4).trim();
        if (raw.startsWith('"') && raw.endsWith('"')) raw = raw.slice(1, -1);
        if (raw.startsWith("[")) {
          const endBracket = raw.indexOf("]");
          if (endBracket === -1) return null;
          raw = raw.slice(1, endBracket);
        } else if (raw.includes(":") && raw.indexOf(":") === raw.lastIndexOf(":")) {
          // IPv4:port
          raw = raw.slice(0, raw.indexOf(":"));
        }
        addresses.push(raw);
      }
    }
  }
  return addresses;
}

export function isPrivateNetworkPhoneRequest(input: {
  deploymentExposure: string;
  remoteAddress: string | undefined;
  headers: Record<string, string | string[] | undefined>;
}): boolean {
  if (input.deploymentExposure === "public") return false;
  if (!isPrivateIpAddress(input.remoteAddress)) return false;

  const xffValues = extractHeaderStrings(input.headers["x-forwarded-for"]);
  for (const value of xffValues) {
    const hops = value.split(",").map((entry) => entry.trim()).filter(Boolean);
    if (hops.length === 0) return false;
    if (hops.some((hop) => !isPrivateIpAddress(hop))) return false;
  }

  const forwardedValues = extractHeaderStrings(input.headers["forwarded"]);
  if (forwardedValues.length > 0) {
    const forAddresses = extractForwardedForAddresses(forwardedValues);
    if (forAddresses === null || forAddresses.some((addr) => !isPrivateIpAddress(addr))) {
      return false;
    }
  }

  return true;
}

export function sanitizeHttpUrl(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}
