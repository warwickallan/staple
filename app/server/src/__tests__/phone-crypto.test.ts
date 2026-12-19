import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildPhoneSignedPayload,
  computePhoneReplayKey,
  decodeStrictBase64,
  formatKeyFingerprint,
  isPrivateIpAddress,
  isPrivateNetworkPhoneRequest,
  parseAndValidatePhoneTimestamp,
  parseP256PublicKey,
  sanitizeHttpUrl,
  sha256Hex,
  verifyPhoneRequestSignature,
} from "../services/phone-crypto.js";

const P256_ORDER =
  0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

function makeP256Pair() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spkiDer = publicKey.export({ format: "der", type: "spki" });
  return {
    publicKey,
    privateKey,
    spkiDer,
    publicKeyBase64: spkiDer.toString("base64"),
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
  offset += 1; // total length (< 128 for P-256)
  if (der[offset++] !== 0x02) throw new Error("Expected DER INTEGER r");
  const rLen = der[offset++]!;
  const r = BigInt(`0x${der.subarray(offset, offset + rLen).toString("hex")}`);
  offset += rLen;
  if (der[offset++] !== 0x02) throw new Error("Expected DER INTEGER s");
  const sLen = der[offset++]!;
  const s = BigInt(`0x${der.subarray(offset, offset + sLen).toString("hex")}`);
  const altS = P256_ORDER - s;
  const rEnc = encodeDerInteger(r);
  const sEnc = encodeDerInteger(altS);
  const seq = Buffer.concat([rEnc, sEnc]);
  return Buffer.concat([Buffer.from([0x30, seq.length]), seq]);
}

describe("phone-crypto contract", () => {
  it("parses valid base64 SPKI DER EC P-256 keys and formats grouped lowercase fingerprints", () => {
    const pair = makeP256Pair();
    const parsed = parseP256PublicKey(pair.publicKeyBase64);
    expect(parsed).not.toBeNull();
    expect(parsed!.canonicalBase64).toBe(pair.publicKeyBase64);

    const expectedHex = createHash("sha256").update(pair.spkiDer).digest("hex").slice(0, 16);
    const expectedGrouped = `${expectedHex.slice(0, 4)} ${expectedHex.slice(4, 8)} ${expectedHex.slice(8, 12)} ${expectedHex.slice(12, 16)}`;
    expect(parsed!.fingerprint).toBe(expectedGrouped);
    expect(parsed!.fingerprint).toMatch(/^[0-9a-f]{4} [0-9a-f]{4} [0-9a-f]{4} [0-9a-f]{4}$/);
    expect(formatKeyFingerprint(pair.spkiDer)).toBe(expectedGrouped);
  });

  it("rejects non-P-256 keys, non-canonical base64, whitespace, and trailing bytes", () => {
    const p384 = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
    expect(parseP256PublicKey(p384.publicKey.export({ format: "der", type: "spki" }).toString("base64"))).toBeNull();

    const ed25519 = generateKeyPairSync("ed25519");
    expect(parseP256PublicKey(ed25519.publicKey.export({ format: "der", type: "spki" }).toString("base64"))).toBeNull();

    const p256 = makeP256Pair();
    expect(parseP256PublicKey(` ${p256.publicKeyBase64}`)).toBeNull();
    expect(parseP256PublicKey(p256.publicKeyBase64.replace(/=+$/, ""))).toBeNull();
    expect(parseP256PublicKey(Buffer.concat([p256.spkiDer, Buffer.from([0])]).toString("base64"))).toBeNull();
    expect(decodeStrictBase64("not!base64")).toBeNull();
    expect(decodeStrictBase64("")).toBeNull();
  });

  it("signs and verifies exact raw body bytes, uppercase method, query string path, and empty GET body", () => {
    const feedKey = makeP256Pair();
    const decideKey = makeP256Pair();
    const time = "1797685000";

    const rawBody = Buffer.from('{\n  "decision": "approve",\n  "id": "11111111-1111-4111-8111-111111111111"\n}\n', "utf8");
    const expectedSigned = `POST\n/api/phone/decide\n${time}\n${sha256Hex(rawBody)}`;
    expect(buildPhoneSignedPayload("post", "/api/phone/decide", time, rawBody)).toBe(expectedSigned);

    const sig = sign("sha256", Buffer.from(expectedSigned, "utf8"), decideKey.privateKey);
    expect(
      verifyPhoneRequestSignature({
        publicKeyBase64: decideKey.publicKeyBase64,
        signatureBase64: sig.toString("base64"),
        method: "POST",
        pathWithQuery: "/api/phone/decide",
        timeHeader: time,
        rawBody,
      }),
    ).toBe(true);

    // Re-serialized JSON produces a different digest and must not verify.
    const reserialized = Buffer.from(JSON.stringify(JSON.parse(rawBody.toString("utf8"))), "utf8");
    expect(
      verifyPhoneRequestSignature({
        publicKeyBase64: decideKey.publicKeyBase64,
        signatureBase64: sig.toString("base64"),
        method: "POST",
        pathWithQuery: "/api/phone/decide",
        timeHeader: time,
        rawBody: reserialized,
      }),
    ).toBe(false);

    // Feed key must not verify a decide signature.
    expect(
      verifyPhoneRequestSignature({
        publicKeyBase64: feedKey.publicKeyBase64,
        signatureBase64: sig.toString("base64"),
        method: "POST",
        pathWithQuery: "/api/phone/decide",
        timeHeader: time,
        rawBody,
      }),
    ).toBe(false);

    // GET with query string and empty body uses sha256("").
    const getPath = "/api/phone/feed?refresh=1";
    const emptyBody = Buffer.alloc(0);
    const getSigned = `GET\n${getPath}\n${time}\ne3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`;
    expect(buildPhoneSignedPayload("GET", getPath, time, emptyBody)).toBe(getSigned);
    const getSig = sign("sha256", Buffer.from(getSigned, "utf8"), feedKey.privateKey);
    expect(
      verifyPhoneRequestSignature({
        publicKeyBase64: feedKey.publicKeyBase64,
        signatureBase64: getSig.toString("base64"),
        method: "GET",
        pathWithQuery: getPath,
        timeHeader: time,
        rawBody: emptyBody,
      }),
    ).toBe(true);
    // Changing or dropping the query string invalidates the signature.
    expect(
      verifyPhoneRequestSignature({
        publicKeyBase64: feedKey.publicKeyBase64,
        signatureBase64: getSig.toString("base64"),
        method: "GET",
        pathWithQuery: "/api/phone/feed",
        timeHeader: time,
        rawBody: emptyBody,
      }),
    ).toBe(false);
  });

  it("enforces the 60-second clock skew window with strict decimal unix seconds", () => {
    const nowMs = 1_797_685_000_000;
    const nowSec = 1_797_685_000;
    expect(parseAndValidatePhoneTimestamp(String(nowSec), nowMs).ok).toBe(true);
    expect(parseAndValidatePhoneTimestamp(String(nowSec - 60), nowMs).ok).toBe(true);
    expect(parseAndValidatePhoneTimestamp(String(nowSec + 60), nowMs).ok).toBe(true);
    expect(parseAndValidatePhoneTimestamp(String(nowSec - 61), nowMs).ok).toBe(false);
    expect(parseAndValidatePhoneTimestamp(String(nowSec + 61), nowMs).ok).toBe(false);
    expect(parseAndValidatePhoneTimestamp(`${nowSec}.5`, nowMs).ok).toBe(false);
    expect(parseAndValidatePhoneTimestamp(`+${nowSec}`, nowMs).ok).toBe(false);
    expect(parseAndValidatePhoneTimestamp(` ${nowSec}`, nowMs).ok).toBe(false);
    expect(parseAndValidatePhoneTimestamp("not-a-time", nowMs).ok).toBe(false);
  });

  it("computes identical replay keys for malleated ECDSA DER signatures", () => {
    const pair = makeP256Pair();
    const rawBody = Buffer.from("{}", "utf8");
    const payload = buildPhoneSignedPayload("POST", "/api/phone/decide", "1797685000", rawBody);
    const sig = sign("sha256", Buffer.from(payload, "utf8"), pair.privateKey);
    const malleated = malleateEcdsaDerSignature(sig);
    expect(Buffer.compare(sig, malleated)).not.toBe(0);
    expect(verify("sha256", Buffer.from(payload, "utf8"), pair.publicKey, malleated)).toBe(true);
    expect(computePhoneReplayKey("dev-1", "POST", "/api/phone/decide", "1797685000", rawBody)).toBe(
      computePhoneReplayKey("dev-1", "POST", "/api/phone/decide", "1797685000", rawBody),
    );
  });

  it("allows only private-network requests and blocks public internet exposure", () => {
    expect(isPrivateIpAddress("127.0.0.1")).toBe(true);
    expect(isPrivateIpAddress("::1")).toBe(true);
    expect(isPrivateIpAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivateIpAddress("100.64.0.10")).toBe(true);
    expect(isPrivateIpAddress("192.168.1.25")).toBe(true);
    expect(isPrivateIpAddress("10.0.0.5")).toBe(true);
    expect(isPrivateIpAddress("172.16.0.9")).toBe(true);
    expect(isPrivateIpAddress("fd7a:115c:a1e0::1")).toBe(true);
    expect(isPrivateIpAddress("203.0.113.5")).toBe(false);
    expect(isPrivateIpAddress("2001:db8::1")).toBe(false);
    expect(isPrivateIpAddress("::ffff:203.0.113.5")).toBe(false);

    expect(
      isPrivateNetworkPhoneRequest({
        deploymentExposure: "private",
        remoteAddress: "127.0.0.1",
        headers: {},
      }),
    ).toBe(true);
    expect(
      isPrivateNetworkPhoneRequest({
        deploymentExposure: "private",
        remoteAddress: "127.0.0.1",
        headers: { "x-forwarded-for": "100.64.0.10" },
      }),
    ).toBe(true);
    expect(
      isPrivateNetworkPhoneRequest({
        deploymentExposure: "public",
        remoteAddress: "127.0.0.1",
        headers: {},
      }),
    ).toBe(false);
    expect(
      isPrivateNetworkPhoneRequest({
        deploymentExposure: "private",
        remoteAddress: "203.0.113.5",
        headers: {},
      }),
    ).toBe(false);
    expect(
      isPrivateNetworkPhoneRequest({
        deploymentExposure: "private",
        remoteAddress: "127.0.0.1",
        headers: { "x-forwarded-for": "203.0.113.5" },
      }),
    ).toBe(false);
    expect(
      isPrivateNetworkPhoneRequest({
        deploymentExposure: "private",
        remoteAddress: "127.0.0.1",
        headers: { "x-forwarded-for": "not-an-ip" },
      }),
    ).toBe(false);
    expect(
      isPrivateNetworkPhoneRequest({
        deploymentExposure: "private",
        remoteAddress: "127.0.0.1",
        headers: { forwarded: 'for="[2001:db8::1]:443"' },
      }),
    ).toBe(false);
    expect(
      isPrivateNetworkPhoneRequest({
        deploymentExposure: "private",
        remoteAddress: "127.0.0.1",
        headers: { forwarded: "for=100.64.0.10:8443" },
      }),
    ).toBe(true);

    expect(sanitizeHttpUrl("https://example.test/path")).toBe("https://example.test/path");
    expect(sanitizeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeHttpUrl("data:text/plain,hi")).toBeNull();
  });
});
