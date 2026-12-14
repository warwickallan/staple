import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeNostrEventId,
  decodeNsec,
  extractBuzzLinksFromComments,
  extractBuzzLinksFromText,
  filterBuzzThreadEvents,
  getPublicKeyHex,
  loadBuzzIdentityFromFile,
  parseAllowedBuzzChannels,
  parseBuzzLink,
  readBuzzThreadsForComments,
  redactBuzzSecrets,
  resolveBuzzReaderConfig,
  sanitizeBuzzAuthorName,
  sanitizeBuzzText,
  signBip340,
  verifyBip340,
  verifyNostrEvent,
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

const TEST_SK_HEX = "11".repeat(32);
const TEST_SK_BYTES = Uint8Array.from(Buffer.from(TEST_SK_HEX, "hex"));
const TEST_NSEC = encodeBech32("nsec", TEST_SK_BYTES);
const TEST_AUTHOR_SK_A = Uint8Array.from(Buffer.from("22".repeat(32), "hex"));
const TEST_AUTHOR_SK_B = Uint8Array.from(Buffer.from("33".repeat(32), "hex"));
const TEST_AUTHOR_PK_A = getPublicKeyHex(TEST_AUTHOR_SK_A);
const TEST_AUTHOR_PK_B = getPublicKeyHex(TEST_AUTHOR_SK_B);
const TEST_CHANNEL_A = "11111111-2222-3333-4444-555555555555";
const TEST_CHANNEL_B = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const TEST_ROOT_ID = "a".repeat(64);
const TEST_REPLY_1_ID = "b".repeat(64);
const TEST_REPLY_2_ID = "c".repeat(64);
const TEST_ALT_ROOT_ID = "d".repeat(64);

function makeSignedEvent(
  skBytes: Uint8Array,
  input: {
    kind: number;
    created_at: number;
    tags: string[][];
    content: string;
  },
): RawNostrEvent & { sig: string } {
  const pubkey = getPublicKeyHex(skBytes);
  const base = {
    pubkey,
    created_at: input.created_at,
    kind: input.kind,
    tags: input.tags,
    content: input.content,
  };
  const id = computeNostrEventId(base);
  const { sigHex } = signBip340(Buffer.from(id, "hex"), skBytes);
  return { ...base, id, sig: sigHex };
}

class MockBuzzSocket extends EventEmitter implements BuzzRelaySocket {
  readyState = 0;
  sentFrames: unknown[][] = [];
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
    this.sentFrames.push(parsed);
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

const tempDirs: string[] = [];

function createTempIdentityFile(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "staple-buzz-test-"));
  tempDirs.push(dir);
  const filePath = join(dir, "identity.txt");
  writeFileSync(filePath, content, "utf8");
  return filePath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("buzz-thread parsing and sanitization", () => {
  it("parses valid buzz://message links matching PR #101 format", () => {
    const uri = `buzz://message?channel=${TEST_CHANNEL_A}&id=${TEST_REPLY_1_ID}&thread=${TEST_ROOT_ID}`;
    expect(parseBuzzLink(uri)).toEqual({
      link: `buzz://message?channel=${TEST_CHANNEL_A}&id=${TEST_ROOT_ID}&thread=${TEST_ROOT_ID}`,
      channel: TEST_CHANNEL_A,
      linkedMessageId: TEST_REPLY_1_ID,
      threadRoot: TEST_ROOT_ID,
    });
  });

  it("extracts links cleanly from comments, strips trailing punctuation, and deduplicates by root", () => {
    const rootUri = `buzz://message?channel=${TEST_CHANNEL_A}&id=${TEST_ROOT_ID}&thread=${TEST_ROOT_ID}`;
    const replyUri = `buzz://message?channel=${TEST_CHANNEL_A}&id=${TEST_REPLY_1_ID}&thread=${TEST_ROOT_ID}`;
    const otherUri = `buzz://message?channel=${TEST_CHANNEL_B}&id=${TEST_ALT_ROOT_ID}&thread=${TEST_ALT_ROOT_ID}`;

    expect(extractBuzzLinksFromText(`See (${rootUri}). Ignored: buzz://message?channel=bad`)).toEqual([
      {
        link: rootUri,
        channel: TEST_CHANNEL_A,
        threadRoot: TEST_ROOT_ID,
        linkedMessageId: TEST_ROOT_ID,
      },
    ]);

    const deduped = extractBuzzLinksFromComments([
      { body: `Started from ${rootUri}` },
      { body: `Follow-up reply: ${replyUri}] and second thread ${otherUri}` },
    ]);
    expect(deduped).toHaveLength(2);
    expect(deduped[0]).toMatchObject({
      channel: TEST_CHANNEL_A,
      threadRoot: TEST_ROOT_ID,
      linkedMessageId: TEST_ROOT_ID,
    });
    expect(deduped[1]).toMatchObject({
      channel: TEST_CHANNEL_B,
      threadRoot: TEST_ALT_ROOT_ID,
      linkedMessageId: TEST_ALT_ROOT_ID,
    });
  });

  it("strips control characters while keeping newlines and tabs", () => {
    expect(sanitizeBuzzText("hello\u0000\u0007\n\tworld\u001b[31m")).toBe("hello\n\tworld[31m");
    expect(sanitizeBuzzAuthorName("  Car\u0000bon\n  ")).toBe("Carbon");
  });

  it("redacts nsec tokens and explicit secret strings/paths", () => {
    const leaked = `Cannot read C:\\secret\\path\\id.txt with ${TEST_NSEC}`;
    const redacted = redactBuzzSecrets(new Error(leaked), ["C:\\secret\\path\\id.txt"]);
    expect(redacted).not.toContain("C:\\secret\\path\\id.txt");
    expect(redacted).not.toContain(TEST_NSEC);
    expect(redacted).toContain("[redacted]");
    expect(redacted).toContain("[redacted-nsec]");
  });
});

describe("buzz-thread crypto, identity, and config", () => {
  it("decodes nsec and produces BIP-340 Schnorr signatures that self-verify", () => {
    const decoded = decodeNsec(TEST_NSEC);
    expect(Buffer.from(decoded).toString("hex")).toBe(TEST_SK_HEX);
    const pubkey = getPublicKeyHex(decoded);
    expect(pubkey).toMatch(/^[0-9a-f]{64}$/);

    const msg = new Uint8Array(32).fill(7);
    const { pkHex, sigHex } = signBip340(msg, decoded);
    expect(pkHex).toBe(pubkey);
    expect(sigHex).toMatch(/^[0-9a-f]{128}$/);
    expect(verifyBip340(msg, pkHex, sigHex)).toBe(true);
    msg[0] ^= 0xff;
    expect(verifyBip340(msg, pkHex, sigHex)).toBe(false);
  });

  it("passes all 19 official BIP-340 test-vectors.csv rows (signing, verify-valid, and verify-fail)", () => {
    const vectors: ReadonlyArray<{
      index: number;
      skHex: string | null;
      pkHex: string;
      auxRandHex: string | null;
      msgHex: string;
      sigHex: string;
      expectedValid: boolean;
      comment: string;
    }> = [
      {
        index: 0,
        skHex: "0000000000000000000000000000000000000000000000000000000000000003",
        pkHex: "F9308A019258C31049344F85F89D5229B531C845836F99B08601F113BCE036F9",
        auxRandHex: "0000000000000000000000000000000000000000000000000000000000000000",
        msgHex: "0000000000000000000000000000000000000000000000000000000000000000",
        sigHex: "E907831F80848D1069A5371B402410364BDF1C5F8307B0084C55F1CE2DCA821525F66A4A85EA8B71E482A74F382D2CE5EBEEE8FDB2172F477DF4900D310536C0",
        expectedValid: true,
        comment: "",
      },
      {
        index: 1,
        skHex: "B7E151628AED2A6ABF7158809CF4F3C762E7160F38B4DA56A784D9045190CFEF",
        pkHex: "DFF1D77F2A671C5F36183726DB2341BE58FEAE1DA2DECED843240F7B502BA659",
        auxRandHex: "0000000000000000000000000000000000000000000000000000000000000001",
        msgHex: "243F6A8885A308D313198A2E03707344A4093822299F31D0082EFA98EC4E6C89",
        sigHex: "6896BD60EEAE296DB48A229FF71DFE071BDE413E6D43F917DC8DCF8C78DE33418906D11AC976ABCCB20B091292BFF4EA897EFCB639EA871CFA95F6DE339E4B0A",
        expectedValid: true,
        comment: "",
      },
      {
        index: 2,
        skHex: "C90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74020BBEA63B14E5C9",
        pkHex: "DD308AFEC5777E13121FA72B9CC1B7CC0139715309B086C960E18FD969774EB8",
        auxRandHex: "C87AA53824B4D7AE2EB035A2B5BBBCCC080E76CDC6D1692C4B0B62D798E6D906",
        msgHex: "7E2D58D8B3BCDF1ABADEC7829054F90DDA9805AAB56C77333024B9D0A508B75C",
        sigHex: "5831AAEED7B44BB74E5EAB94BA9D4294C49BCF2A60728D8B4C200F50DD313C1BAB745879A5AD954A72C45A91C3A51D3C7ADEA98D82F8481E0E1E03674A6F3FB7",
        expectedValid: true,
        comment: "",
      },
      {
        index: 3,
        skHex: "0B432B2677937381AEF05BB02A66ECD012773062CF3FA2549E44F58ED2401710",
        pkHex: "25D1DFF95105F5253C4022F628A996AD3A0D95FBF21D468A1B33F8C160D8F517",
        auxRandHex: "FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF",
        msgHex: "FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF",
        sigHex: "7EB0509757E246F19449885651611CB965ECC1A187DD51B64FDA1EDC9637D5EC97582B9CB13DB3933705B32BA982AF5AF25FD78881EBB32771FC5922EFC66EA3",
        expectedValid: true,
        comment: "test fails if msg is reduced modulo p or n",
      },
      {
        index: 4,
        skHex: null,
        pkHex: "D69C3509BB99E412E68B0FE8544E72837DFA30746D8BE2AA65975F29D22DC7B9",
        auxRandHex: null,
        msgHex: "4DF3C3F68FCC83B27E9D42C90431A72499F17875C81A599B566C9889B9696703",
        sigHex: "00000000000000000000003B78CE563F89A0ED9414F5AA28AD0D96D6795F9C6376AFB1548AF603B3EB45C9F8207DEE1060CB71C04E80F593060B07D28308D7F4",
        expectedValid: true,
        comment: "",
      },
      {
        index: 5,
        skHex: null,
        pkHex: "EEFDEA4CDB677750A420FEE807EACF21EB9898AE79B9768766E4FAA04A2D4A34",
        auxRandHex: null,
        msgHex: "243F6A8885A308D313198A2E03707344A4093822299F31D0082EFA98EC4E6C89",
        sigHex: "6CFF5C3BA86C69EA4B7376F31A9BCB4F74C1976089B2D9963DA2E5543E17776969E89B4C5564D00349106B8497785DD7D1D713A8AE82B32FA79D5F7FC407D39B",
        expectedValid: false,
        comment: "public key not on the curve",
      },
      {
        index: 6,
        skHex: null,
        pkHex: "DFF1D77F2A671C5F36183726DB2341BE58FEAE1DA2DECED843240F7B502BA659",
        auxRandHex: null,
        msgHex: "243F6A8885A308D313198A2E03707344A4093822299F31D0082EFA98EC4E6C89",
        sigHex: "FFF97BD5755EEEA420453A14355235D382F6472F8568A18B2F057A14602975563CC27944640AC607CD107AE10923D9EF7A73C643E166BE5EBEAFA34B1AC553E2",
        expectedValid: false,
        comment: "has_even_y(R) is false",
      },
      {
        index: 7,
        skHex: null,
        pkHex: "DFF1D77F2A671C5F36183726DB2341BE58FEAE1DA2DECED843240F7B502BA659",
        auxRandHex: null,
        msgHex: "243F6A8885A308D313198A2E03707344A4093822299F31D0082EFA98EC4E6C89",
        sigHex: "1FA62E331EDBC21C394792D2AB1100A7B432B013DF3F6FF4F99FCB33E0E1515F28890B3EDB6E7189B630448B515CE4F8622A954CFE545735AAEA5134FCCDB2BD",
        expectedValid: false,
        comment: "negated message",
      },
      {
        index: 8,
        skHex: null,
        pkHex: "DFF1D77F2A671C5F36183726DB2341BE58FEAE1DA2DECED843240F7B502BA659",
        auxRandHex: null,
        msgHex: "243F6A8885A308D313198A2E03707344A4093822299F31D0082EFA98EC4E6C89",
        sigHex: "6CFF5C3BA86C69EA4B7376F31A9BCB4F74C1976089B2D9963DA2E5543E177769961764B3AA9B2FFCB6EF947B6887A226E8D7C93E00C5ED0C1834FF0D0C2E6DA6",
        expectedValid: false,
        comment: "negated s value",
      },
      {
        index: 9,
        skHex: null,
        pkHex: "DFF1D77F2A671C5F36183726DB2341BE58FEAE1DA2DECED843240F7B502BA659",
        auxRandHex: null,
        msgHex: "243F6A8885A308D313198A2E03707344A4093822299F31D0082EFA98EC4E6C89",
        sigHex: "0000000000000000000000000000000000000000000000000000000000000000123DDA8328AF9C23A94C1FEECFD123BA4FB73476F0D594DCB65C6425BD186051",
        expectedValid: false,
        comment: "sG - eP is infinite (x=0)",
      },
      {
        index: 10,
        skHex: null,
        pkHex: "DFF1D77F2A671C5F36183726DB2341BE58FEAE1DA2DECED843240F7B502BA659",
        auxRandHex: null,
        msgHex: "243F6A8885A308D313198A2E03707344A4093822299F31D0082EFA98EC4E6C89",
        sigHex: "00000000000000000000000000000000000000000000000000000000000000017615FBAF5AE28864013C099742DEADB4DBA87F11AC6754F93780D5A1837CF197",
        expectedValid: false,
        comment: "sG - eP is infinite (x=1)",
      },
      {
        index: 11,
        skHex: null,
        pkHex: "DFF1D77F2A671C5F36183726DB2341BE58FEAE1DA2DECED843240F7B502BA659",
        auxRandHex: null,
        msgHex: "243F6A8885A308D313198A2E03707344A4093822299F31D0082EFA98EC4E6C89",
        sigHex: "4A298DACAE57395A15D0795DDBFD1DCB564DA82B0F269BC70A74F8220429BA1D69E89B4C5564D00349106B8497785DD7D1D713A8AE82B32FA79D5F7FC407D39B",
        expectedValid: false,
        comment: "sig[0:32] is not an X coordinate on the curve",
      },
      {
        index: 12,
        skHex: null,
        pkHex: "DFF1D77F2A671C5F36183726DB2341BE58FEAE1DA2DECED843240F7B502BA659",
        auxRandHex: null,
        msgHex: "243F6A8885A308D313198A2E03707344A4093822299F31D0082EFA98EC4E6C89",
        sigHex: "FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2F69E89B4C5564D00349106B8497785DD7D1D713A8AE82B32FA79D5F7FC407D39B",
        expectedValid: false,
        comment: "sig[0:32] is equal to field size",
      },
      {
        index: 13,
        skHex: null,
        pkHex: "DFF1D77F2A671C5F36183726DB2341BE58FEAE1DA2DECED843240F7B502BA659",
        auxRandHex: null,
        msgHex: "243F6A8885A308D313198A2E03707344A4093822299F31D0082EFA98EC4E6C89",
        sigHex: "6CFF5C3BA86C69EA4B7376F31A9BCB4F74C1976089B2D9963DA2E5543E177769FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141",
        expectedValid: false,
        comment: "sig[32:64] is equal to curve order",
      },
      {
        index: 14,
        skHex: null,
        pkHex: "FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC30",
        auxRandHex: null,
        msgHex: "243F6A8885A308D313198A2E03707344A4093822299F31D0082EFA98EC4E6C89",
        sigHex: "6CFF5C3BA86C69EA4B7376F31A9BCB4F74C1976089B2D9963DA2E5543E17776969E89B4C5564D00349106B8497785DD7D1D713A8AE82B32FA79D5F7FC407D39B",
        expectedValid: false,
        comment: "public key is not a valid X coordinate because it exceeds the field size",
      },
      {
        index: 15,
        skHex: "0340034003400340034003400340034003400340034003400340034003400340",
        pkHex: "778CAA53B4393AC467774D09497A87224BF9FAB6F6E68B23086497324D6FD117",
        auxRandHex: "0000000000000000000000000000000000000000000000000000000000000000",
        msgHex: "",
        sigHex: "71535DB165ECD9FBBC046E5FFAEA61186BB6AD436732FCCC25291A55895464CF6069CE26BF03466228F19A3A62DB8A649F2D560FAC652827D1AF0574E427AB63",
        expectedValid: true,
        comment: "message of size 0 (added 2022-12)",
      },
      {
        index: 16,
        skHex: "0340034003400340034003400340034003400340034003400340034003400340",
        pkHex: "778CAA53B4393AC467774D09497A87224BF9FAB6F6E68B23086497324D6FD117",
        auxRandHex: "0000000000000000000000000000000000000000000000000000000000000000",
        msgHex: "11",
        sigHex: "08A20A0AFEF64124649232E0693C583AB1B9934AE63B4C3511F3AE1134C6A303EA3173BFEA6683BD101FA5AA5DBC1996FE7CACFC5A577D33EC14564CEC2BACBF",
        expectedValid: true,
        comment: "message of size 1 (added 2022-12)",
      },
      {
        index: 17,
        skHex: "0340034003400340034003400340034003400340034003400340034003400340",
        pkHex: "778CAA53B4393AC467774D09497A87224BF9FAB6F6E68B23086497324D6FD117",
        auxRandHex: "0000000000000000000000000000000000000000000000000000000000000000",
        msgHex: "0102030405060708090A0B0C0D0E0F1011",
        sigHex: "5130F39A4059B43BC7CAC09A19ECE52B5D8699D1A71E3C52DA9AFDB6B50AC370C4A482B77BF960F8681540E25B6771ECE1E5A37FD80E5A51897C5566A97EA5A5",
        expectedValid: true,
        comment: "message of size 17 (added 2022-12)",
      },
      {
        index: 18,
        skHex: "0340034003400340034003400340034003400340034003400340034003400340",
        pkHex: "778CAA53B4393AC467774D09497A87224BF9FAB6F6E68B23086497324D6FD117",
        auxRandHex: "0000000000000000000000000000000000000000000000000000000000000000",
        msgHex: "99999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999",
        sigHex: "403B12B0D8555A344175EA7EC746566303321E5DBFA8BE6F091635163ECA79A8585ED3E3170807E7C03B720FC54C7B23897FCBA0E9D0B4A06894CFD249F22367",
        expectedValid: true,
        comment: "message of size 100 (added 2022-12)",
      },
    ];

    for (const vec of vectors) {
      const msg = Uint8Array.from(Buffer.from(vec.msgHex, "hex"));
      if (vec.skHex !== null && vec.auxRandHex !== null) {
        const sk = Uint8Array.from(Buffer.from(vec.skHex, "hex"));
        const auxRand = Uint8Array.from(Buffer.from(vec.auxRandHex, "hex"));
        expect(getPublicKeyHex(sk), `vector ${vec.index} pubkey`).toBe(vec.pkHex.toLowerCase());
        const signed = signBip340(msg, sk, auxRand);
        expect(signed.pkHex, `vector ${vec.index} sign pkHex`).toBe(vec.pkHex.toLowerCase());
        expect(signed.sigHex, `vector ${vec.index} sign sigHex`).toBe(vec.sigHex.toLowerCase());
      }
      expect(
        verifyBip340(msg, vec.pkHex.toLowerCase(), vec.sigHex.toLowerCase()),
        `vector ${vec.index} verify (${vec.comment || "valid"})`,
      ).toBe(vec.expectedValid);
    }
  });

  it("resolves config fail-closed when relay, identity, or channels are unset/blank and validates relay URLs", () => {
    expect(resolveBuzzReaderConfig({})).toEqual({
      configured: false,
      relayUrl: null,
      identityFile: null,
      allowedChannels: [],
    });
    expect(resolveBuzzReaderConfig({ STAPLE_BUZZ_IDENTITY_FILE: "/etc/buzz/id.txt" })).toEqual({
      configured: false,
      relayUrl: null,
      identityFile: "/etc/buzz/id.txt",
      allowedChannels: [],
    });
    expect(resolveBuzzReaderConfig({ STAPLE_BUZZ_RELAY: "", STAPLE_BUZZ_IDENTITY_FILE: "/etc/buzz/id.txt", STAPLE_BUZZ_CHANNELS: TEST_CHANNEL_A })).toEqual({
      configured: false,
      relayUrl: null,
      identityFile: "/etc/buzz/id.txt",
      allowedChannels: [TEST_CHANNEL_A],
    });
    expect(resolveBuzzReaderConfig({ STAPLE_BUZZ_RELAY: "   \t ", STAPLE_BUZZ_IDENTITY_FILE: "/etc/buzz/id.txt", STAPLE_BUZZ_CHANNELS: TEST_CHANNEL_A })).toEqual({
      configured: false,
      relayUrl: null,
      identityFile: "/etc/buzz/id.txt",
      allowedChannels: [TEST_CHANNEL_A],
    });
    // Relay + identity without STAPLE_BUZZ_CHANNELS must still be unconfigured (fail closed).
    expect(resolveBuzzReaderConfig({ STAPLE_BUZZ_RELAY: "wss://relay.example.com:8443", STAPLE_BUZZ_IDENTITY_FILE: "/etc/buzz/id.txt" })).toEqual({
      configured: false,
      relayUrl: "wss://relay.example.com:8443",
      identityFile: "/etc/buzz/id.txt",
      allowedChannels: [],
    });
    expect(resolveBuzzReaderConfig({
      STAPLE_BUZZ_RELAY: "wss://relay.example.com:8443",
      STAPLE_BUZZ_IDENTITY_FILE: "/etc/buzz/id.txt",
      STAPLE_BUZZ_CHANNELS: ` ${TEST_CHANNEL_A.toUpperCase()} , invalid-uuid , ${TEST_CHANNEL_B} , ${TEST_CHANNEL_A} `,
    })).toEqual({
      configured: true,
      relayUrl: "wss://relay.example.com:8443",
      identityFile: "/etc/buzz/id.txt",
      allowedChannels: [TEST_CHANNEL_A, TEST_CHANNEL_B],
    });
    expect(resolveBuzzReaderConfig({
      BUZZ_RELAY: "wss://relay.example.com:8443",
      STAPLE_BUZZ_IDENTITY_FILE: "/etc/buzz/id.txt",
      STAPLE_BUZZ_CHANNELS: TEST_CHANNEL_A,
    })).toEqual({
      configured: true,
      relayUrl: "wss://relay.example.com:8443",
      identityFile: "/etc/buzz/id.txt",
      allowedChannels: [TEST_CHANNEL_A],
    });
    expect(parseAllowedBuzzChannels("not-a-uuid, , 1234")).toEqual([]);

    // Non-websocket schemes are rejected.
    expect(() => resolveBuzzReaderConfig({ STAPLE_BUZZ_RELAY: "https://relay.example.com" })).toThrow(/ws:\/\/ or wss:\/\//);

    // Plaintext ws:// is rejected for non-localhost hosts and allowed only for loopback.
    expect(() => resolveBuzzReaderConfig({ STAPLE_BUZZ_RELAY: "ws://example.com:8080" })).toThrow(/ws:\/\/ is only allowed for localhost/);
    expect(() => resolveBuzzReaderConfig({ STAPLE_BUZZ_RELAY: "ws://10.0.0.5:8080" })).toThrow(/ws:\/\/ is only allowed for localhost/);
    for (const localWs of ["ws://localhost:8080", "ws://127.0.0.1:8080", "ws://[::1]:8080"]) {
      expect(resolveBuzzReaderConfig({
        STAPLE_BUZZ_RELAY: localWs,
        STAPLE_BUZZ_IDENTITY_FILE: "/etc/buzz/id.txt",
        STAPLE_BUZZ_CHANNELS: TEST_CHANNEL_A,
      })).toEqual({
        configured: true,
        relayUrl: localWs,
        identityFile: "/etc/buzz/id.txt",
        allowedChannels: [TEST_CHANNEL_A],
      });
    }
  });

  it("loads identity file in labeled or bare nsec format and redacts errors", () => {
    const fileA = createTempIdentityFile(`# read-only buzz identity\npubkey: npub1placeholder\nnsec: ${TEST_NSEC}\n`);
    const idA = loadBuzzIdentityFromFile(fileA);
    expect(idA.pkHex).toBe(getPublicKeyHex(TEST_SK_BYTES));

    const fileB = createTempIdentityFile(`${TEST_NSEC}\n`);
    expect(loadBuzzIdentityFromFile(fileB).pkHex).toBe(idA.pkHex);

    expect(() => loadBuzzIdentityFromFile("Z:\\missing\\secret\\buzz-id.txt")).toThrow();
    const badFile = createTempIdentityFile(`bad:${TEST_NSEC}corrupt`);
    try {
      loadBuzzIdentityFromFile(badFile);
      expect.unreachable("should reject malformed nsec");
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).not.toContain(badFile);
      expect(msg).not.toContain(TEST_NSEC);
    }
  });
});

describe("filterBuzzThreadEvents and live read-only query", () => {
  it("filters direct and transitive thread replies within the target channel chronologically and drops tampered events", () => {
    const rootEv = makeSignedEvent(TEST_AUTHOR_SK_A, {
      created_at: 100,
      kind: 9,
      tags: [["h", TEST_CHANNEL_A]],
      content: "Thread root",
    });
    const reply1Ev = makeSignedEvent(TEST_AUTHOR_SK_B, {
      created_at: 200,
      kind: 9,
      tags: [["h", TEST_CHANNEL_A], ["e", rootEv.id]],
      content: "First reply",
    });
    const reply2Ev = makeSignedEvent(TEST_AUTHOR_SK_B, {
      created_at: 300,
      kind: 9,
      tags: [["h", TEST_CHANNEL_A], ["e", rootEv.id, "", "root"], ["e", reply1Ev.id, "", "reply"]],
      content: "Second reply",
    });
    const wrongChannelEv = makeSignedEvent(TEST_AUTHOR_SK_A, {
      created_at: 250,
      kind: 9,
      tags: [["h", TEST_CHANNEL_B], ["e", rootEv.id, "", "root"]],
      content: "Wrong channel",
    });
    const unrelatedEv = makeSignedEvent(TEST_AUTHOR_SK_A, {
      created_at: 150,
      kind: 9,
      tags: [["h", TEST_CHANNEL_A]],
      content: "Unrelated message in same channel",
    });
    const tamperedIdEv: RawNostrEvent = {
      ...makeSignedEvent(TEST_AUTHOR_SK_B, {
        created_at: 210,
        kind: 9,
        tags: [["h", TEST_CHANNEL_A], ["e", rootEv.id, "", "root"]],
        content: "Tampered id reply",
      }),
      id: "f".repeat(64),
    };
    const validForSigTamper = makeSignedEvent(TEST_AUTHOR_SK_B, {
      created_at: 220,
      kind: 9,
      tags: [["h", TEST_CHANNEL_A], ["e", rootEv.id, "", "root"]],
      content: "Tampered sig reply",
    });
    const tamperedSigEv: RawNostrEvent = {
      ...validForSigTamper,
      sig: `${validForSigTamper.sig.slice(0, -1)}${validForSigTamper.sig.endsWith("0") ? "1" : "0"}`,
    };

    expect(verifyNostrEvent(rootEv)).toBe(true);
    expect(verifyNostrEvent(tamperedIdEv)).toBe(false);
    expect(verifyNostrEvent(tamperedSigEv)).toBe(false);
    expect(verifyNostrEvent({ ...rootEv, content: "mutated" })).toBe(false);

    const events: RawNostrEvent[] = [
      reply2Ev,
      wrongChannelEv,
      tamperedIdEv,
      tamperedSigEv,
      rootEv,
      reply1Ev,
      unrelatedEv,
    ];

    const filtered = filterBuzzThreadEvents(events, TEST_CHANNEL_A, rootEv.id);
    expect(filtered.map((ev) => ev.id)).toEqual([
      rootEv.id,
      reply1Ev.id,
      reply2Ev.id,
    ]);
  });

  it("returns no_thread when comments have no buzz:// links", async () => {
    const result = await readBuzzThreadsForComments([{ body: "Plain task update" }], { env: {} });
    expect(result).toMatchObject({
      configured: false,
      status: "no_thread",
      readOnly: true,
      links: [],
      threads: [],
    });
  });

  it("fails closed with unconfigured status when relay, identity file, or STAPLE_BUZZ_CHANNELS is missing", async () => {
    const uri = `buzz://message?channel=${TEST_CHANNEL_A}&id=${TEST_ROOT_ID}&thread=${TEST_ROOT_ID}`;
    const result = await readBuzzThreadsForComments([{ body: `Thread: ${uri}` }], { env: {} });
    expect(result.configured).toBe(false);
    expect(result.status).toBe("unconfigured");
    expect(result.readOnly).toBe(true);
    expect(result.links).toHaveLength(1);
    expect(result.threads).toEqual([]);
    expect(result.message).toContain("STAPLE_BUZZ_RELAY");
    expect(result.message).toContain("STAPLE_BUZZ_IDENTITY_FILE");
    expect(result.message).toContain("STAPLE_BUZZ_CHANNELS");

    const identityFile = createTempIdentityFile(`nsec: ${TEST_NSEC}\n`);
    for (const relayEnv of [{}, { STAPLE_BUZZ_RELAY: "" }, { STAPLE_BUZZ_RELAY: "   " }]) {
      let dialed = false;
      const missingRelayResult = await readBuzzThreadsForComments([{ body: `Thread: ${uri}` }], {
        env: { STAPLE_BUZZ_IDENTITY_FILE: identityFile, STAPLE_BUZZ_CHANNELS: TEST_CHANNEL_A, ...relayEnv },
        createWebSocket: () => {
          dialed = true;
          throw new Error("should not dial when relay is unconfigured");
        },
      });
      expect(dialed).toBe(false);
      expect(missingRelayResult.configured).toBe(false);
      expect(missingRelayResult.status).toBe("unconfigured");
      expect(missingRelayResult.readOnly).toBe(true);
      expect(missingRelayResult.links).toHaveLength(1);
      expect(missingRelayResult.threads).toEqual([]);
      expect(missingRelayResult.message).toContain("STAPLE_BUZZ_RELAY");
    }

    for (const channelsEnv of [{}, { STAPLE_BUZZ_CHANNELS: "" }, { STAPLE_BUZZ_CHANNELS: "  , not-a-uuid " }]) {
      let dialed = false;
      const missingChannelsResult = await readBuzzThreadsForComments([{ body: `Thread: ${uri}` }], {
        env: {
          STAPLE_BUZZ_IDENTITY_FILE: identityFile,
          STAPLE_BUZZ_RELAY: "wss://relay.example.test",
          ...channelsEnv,
        },
        createWebSocket: () => {
          dialed = true;
          throw new Error("should not dial when STAPLE_BUZZ_CHANNELS is unconfigured");
        },
      });
      expect(dialed).toBe(false);
      expect(missingChannelsResult.configured).toBe(false);
      expect(missingChannelsResult.status).toBe("unconfigured");
      expect(missingChannelsResult.threads).toEqual([]);
      expect(missingChannelsResult.message).toContain("STAPLE_BUZZ_CHANNELS");
    }
  });

  it("fails closed with 'channel not allowed' and zero channel info leaked when a linked channel is not in STAPLE_BUZZ_CHANNELS", async () => {
    const identityFile = createTempIdentityFile(`nsec: ${TEST_NSEC}\n`);
    const disallowedUri = `buzz://message?channel=${TEST_CHANNEL_B}&id=${TEST_ALT_ROOT_ID}&thread=${TEST_ALT_ROOT_ID}`;
    const allowedUri = `buzz://message?channel=${TEST_CHANNEL_A}&id=${TEST_ROOT_ID}&thread=${TEST_ROOT_ID}`;

    for (const comments of [
      [{ body: `Private thread: ${disallowedUri}` }],
      [{ body: `Allowed: ${allowedUri}` }, { body: `Disallowed: ${disallowedUri}` }],
    ]) {
      let dialed = false;
      const result = await readBuzzThreadsForComments(comments, {
        env: {
          STAPLE_BUZZ_IDENTITY_FILE: identityFile,
          STAPLE_BUZZ_RELAY: "wss://relay.example.test",
          STAPLE_BUZZ_CHANNELS: TEST_CHANNEL_A,
        },
        createWebSocket: () => {
          dialed = true;
          throw new Error("should not dial for disallowed channel");
        },
      });
      expect(dialed).toBe(false);
      expect(result.status).toBe("error");
      expect(result.configured).toBe(true);
      expect(result.links).toEqual([]);
      expect(result.threads).toEqual([]);
      expect(result.message?.toLowerCase()).toContain("channel not allowed");
      expect(JSON.stringify(result)).not.toContain(TEST_CHANNEL_B);
      expect(JSON.stringify(result)).not.toContain(TEST_ALT_ROOT_ID);
    }
  });

  it("rejects non-localhost ws:// relay URLs fail-closed without dialing or leaking the relay host", async () => {
    const identityFile = createTempIdentityFile(`nsec: ${TEST_NSEC}\n`);
    const uri = `buzz://message?channel=${TEST_CHANNEL_A}&id=${TEST_ROOT_ID}&thread=${TEST_ROOT_ID}`;
    let dialed = false;

    const result = await readBuzzThreadsForComments([{ body: uri }], {
      env: {
        STAPLE_BUZZ_IDENTITY_FILE: identityFile,
        STAPLE_BUZZ_RELAY: "ws://example.com:8080",
        STAPLE_BUZZ_CHANNELS: TEST_CHANNEL_A,
      },
      createWebSocket: () => {
        dialed = true;
        throw new Error("should not dial non-localhost ws://");
      },
    });

    expect(dialed).toBe(false);
    expect(result.configured).toBe(false);
    expect(result.status).toBe("error");
    expect(result.threads).toEqual([]);
    expect(result.message).toContain("wss://");
    expect(result.message).not.toContain("example.com");
  });

  it("performs NIP-42 AUTH, verifies event id+sig, drops tampered events, and enforces strict read-only frames", async () => {
    const identityFile = createTempIdentityFile(`nsec: ${TEST_NSEC}\n`);
    const rootEvent = makeSignedEvent(TEST_AUTHOR_SK_A, {
      created_at: 1_700_000_000,
      kind: 9,
      tags: [["h", TEST_CHANNEL_A]],
      content: "Root message\u0000!",
    });
    const replyEvent = makeSignedEvent(TEST_AUTHOR_SK_B, {
      created_at: 1_700_000_060,
      kind: 9,
      tags: [["h", TEST_CHANNEL_A], ["e", rootEvent.id, "", "root"]],
      content: "Reply from peer",
    });
    const tamperedSigReply: RawNostrEvent = {
      ...makeSignedEvent(TEST_AUTHOR_SK_B, {
        created_at: 1_700_000_090,
        kind: 9,
        tags: [["h", TEST_CHANNEL_A], ["e", rootEvent.id, "", "root"]],
        content: "Injected forged reply",
      }),
      sig: "0".repeat(128),
    };
    const tamperedIdReply: RawNostrEvent = {
      ...makeSignedEvent(TEST_AUTHOR_SK_B, {
        created_at: 1_700_000_095,
        kind: 9,
        tags: [["h", TEST_CHANNEL_A], ["e", rootEvent.id, "", "root"]],
        content: "Injected bad id reply",
      }),
      id: "e".repeat(64),
    };
    const profileA = makeSignedEvent(TEST_AUTHOR_SK_A, {
      created_at: 1_700_000_010,
      kind: 0,
      tags: [],
      content: JSON.stringify({ display_name: "Mack" }),
    });
    const forgedProfileB: RawNostrEvent = {
      ...makeSignedEvent(TEST_AUTHOR_SK_B, {
        created_at: 1_700_000_015,
        kind: 0,
        tags: [],
        content: JSON.stringify({ display_name: "ForgedName" }),
      }),
      sig: "1".repeat(128),
    };

    let authed = false;
    let socketInstance: MockBuzzSocket | null = null;
    const challenge = "challenge-xyz";
    const uri = `buzz://message?channel=${TEST_CHANNEL_A}&id=${replyEvent.id}&thread=${rootEvent.id}`;

    const result = await readBuzzThreadsForComments([{ body: `See ${uri}` }], {
      env: {
        STAPLE_BUZZ_IDENTITY_FILE: identityFile,
        BUZZ_RELAY: "wss://relay.example.test",
        STAPLE_BUZZ_CHANNELS: TEST_CHANNEL_A,
      },
      createWebSocket: () => {
        socketInstance = new MockBuzzSocket((frame, sock) => {
          const [verb, arg1, arg2] = frame;
          if (verb === "AUTH") {
            const authEvent = arg1 as RawNostrEvent;
            expect(authEvent.kind).toBe(22242);
            expect(authEvent.pubkey).toBe(getPublicKeyHex(TEST_SK_BYTES));
            expect(computeNostrEventId(authEvent)).toBe(authEvent.id);
            expect(authEvent.tags).toEqual([
              ["relay", "wss://relay.example.test"],
              ["challenge", challenge],
            ]);
            expect(
              verifyBip340(
                Buffer.from(authEvent.id, "hex"),
                authEvent.pubkey,
                authEvent.sig!,
              ),
            ).toBe(true);
            authed = true;
            sock.emit("message", JSON.stringify(["OK", authEvent.id, true, ""]));
            return;
          }
          if (verb === "REQ") {
            expect(authed).toBe(true);
            const subId = arg1 as string;
            const filter = arg2 as Record<string, unknown>;
            const kinds = filter.kinds as number[] | undefined;
            if (Array.isArray(kinds) && kinds.includes(9) && !("#e" in filter)) {
              // Omit root from first channel batch to exercise fallback { ids } + { #e } query.
              sock.emit("message", JSON.stringify(["EVENT", subId, replyEvent]));
              sock.emit("message", JSON.stringify(["EVENT", subId, tamperedSigReply]));
              sock.emit("message", JSON.stringify(["EVENT", subId, tamperedIdReply]));
            } else if (Array.isArray(filter.ids) && filter.ids.includes(rootEvent.id)) {
              sock.emit("message", JSON.stringify(["EVENT", subId, rootEvent]));
            } else if (Array.isArray(kinds) && kinds.includes(9) && "#e" in filter) {
              sock.emit("message", JSON.stringify(["EVENT", subId, replyEvent]));
            } else if (Array.isArray(kinds) && kinds.includes(0)) {
              sock.emit("message", JSON.stringify(["EVENT", subId, profileA]));
              sock.emit("message", JSON.stringify(["EVENT", subId, forgedProfileB]));
            }
            sock.emit("message", JSON.stringify(["EOSE", subId]));
          }
        });
        queueMicrotask(() => {
          socketInstance?.emit("message", JSON.stringify(["AUTH", challenge]));
        });
        return socketInstance;
      },
    });

    expect(socketInstance).not.toBeNull();
    const sentVerbs = socketInstance!.sentFrames.map((f) => f[0]);
    expect(sentVerbs).not.toContain("EVENT");
    expect(sentVerbs.every((verb) => verb === "AUTH" || verb === "REQ" || verb === "CLOSE")).toBe(true);

    expect(result.status).toBe("ok");
    expect(result.configured).toBe(true);
    expect(result.readOnly).toBe(true);
    expect(result.threads).toHaveLength(1);
    expect(result.threads[0]!.status).toBe("ok");
    expect(result.threads[0]!.messages.map((m) => ({
      id: m.id,
      authorName: m.authorName,
      shortPubkey: m.shortPubkey,
      isRoot: m.isRoot,
      text: m.text,
    }))).toEqual([
      {
        id: rootEvent.id,
        authorName: "Mack",
        shortPubkey: TEST_AUTHOR_PK_A.slice(0, 8),
        isRoot: true,
        text: "Root message!",
      },
      {
        id: replyEvent.id,
        authorName: null,
        shortPubkey: TEST_AUTHOR_PK_B.slice(0, 8),
        isRoot: false,
        text: "Reply from peer",
      },
    ]);
  });

  it("returns empty thread status when relay has zero matching events", async () => {
    const identityFile = createTempIdentityFile(`nsec: ${TEST_NSEC}\n`);
    const uri = `buzz://message?channel=${TEST_CHANNEL_A}&id=${TEST_ROOT_ID}&thread=${TEST_ROOT_ID}`;

    const result = await readBuzzThreadsForComments([{ body: uri }], {
      env: {
        STAPLE_BUZZ_IDENTITY_FILE: identityFile,
        STAPLE_BUZZ_RELAY: "wss://relay.example.test",
        STAPLE_BUZZ_CHANNELS: TEST_CHANNEL_A,
      },
      authGraceMs: 10,
      createWebSocket: () =>
        new MockBuzzSocket((frame, sock) => {
          if (frame[0] === "REQ") {
            sock.emit("message", JSON.stringify(["EOSE", frame[1]]));
          }
        }),
    });

    expect(result.status).toBe("ok");
    expect(result.threads[0]).toMatchObject({
      status: "empty",
      messages: [],
    });
  });

  it("redacts secrets, identity file path, and relay hostname when relay errors occur", async () => {
    const identityFile = createTempIdentityFile(`nsec: ${TEST_NSEC}\n`);
    const uri = `buzz://message?channel=${TEST_CHANNEL_A}&id=${TEST_ROOT_ID}&thread=${TEST_ROOT_ID}`;
    const relayHost = "private-relay.internal.test";
    const relayUrl = `wss://${relayHost}:8443/ws`;

    const result = await readBuzzThreadsForComments([{ body: uri }], {
      env: {
        STAPLE_BUZZ_IDENTITY_FILE: identityFile,
        STAPLE_BUZZ_RELAY: relayUrl,
        STAPLE_BUZZ_CHANNELS: TEST_CHANNEL_A,
      },
      authGraceMs: 10,
      createWebSocket: () =>
        new MockBuzzSocket((_frame, sock) => {
          sock.emit(
            "error",
            new Error(
              `getaddrinfo ENOTFOUND ${relayHost} connecting to ${relayUrl} reading ${identityFile} with ${TEST_NSEC} and ${TEST_SK_HEX}`,
            ),
          );
        }),
    });

    expect(result.status).toBe("error");
    expect(result.threads).toEqual([]);
    expect(result.message).toBeTruthy();
    expect(result.message).not.toContain(relayHost);
    expect(result.message).not.toContain(relayUrl);
    expect(result.message).not.toContain(identityFile);
    expect(result.message).not.toContain(TEST_NSEC);
    expect(result.message).not.toContain(TEST_SK_HEX);
  });
});
