import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  approvals,
  chatGitHubReviews,
  companies,
  companyMemberships,
  externalObjects,
  phoneDevices,
  phoneRequestReplays,
} from "@paperclipai/db";
import { isUuidLike, type DeploymentMode } from "@paperclipai/shared";
import {
  badRequest,
  conflict,
  forbidden,
  notFound,
  tooManyRequests,
  unauthorized,
  unprocessable,
  HttpError,
} from "../errors.js";
import { formatApprovalDetail, formatApprovalTitle, readTrimmedString } from "../lib/approval-words.js";
import { redactEventPayload } from "../redaction.js";
import { approvalService } from "./approvals.js";
import type { AuthorizationActor } from "./authorization.js";
import { ownerQuestionService } from "./owner-questions.js";
import { cardsThatMoved, HAPPENING_DAYS } from "./phone-happening.js";
import {
  PHONE_REPLAY_RETENTION_SECONDS,
  computePhoneReplayKey,
  parseAndValidatePhoneTimestamp,
  parseP256PublicKey,
  sanitizeHttpUrl,
  verifyPhoneRequestSignature,
} from "./phone-crypto.js";

const MAX_DEVICE_NAME_LENGTH = 100;
const MAX_PENDING_PAIR_APPROVALS = 10;
const FEED_INFO_LIMIT = 50;

const FINISHED_REVIEW_STATES = [
  "completed",
  "incomplete",
  "error",
  "superseded",
  "manual_required",
] as const;

const EXTERNAL_BUILD_TYPES = new Set([
  "workflow_run",
  "build",
  "ci_build",
  "package_build",
]);
const EXTERNAL_CHECK_TYPES = new Set([
  "check_run",
  "check_suite",
  "commit_status",
  "github_check",
  "review",
]);
const EXTERNAL_RELEASE_TYPES = new Set(["release", "deployment"]);
const AWAITING_GO_STATUS_KEYS = new Set([
  "awaiting_go",
  "awaiting_approval",
  "pending_approval",
]);

export type PhoneNeedsYouItem = {
  id: string;
  kind: "approval" | "release";
  title: string;
  detail: string;
  createdAt: string;
  url: string;
  /** GH-504. A fingerprint of the words shown: a decision that sends it back is refused if they have changed since. */
  wording?: string;
  canPassBack: boolean;
  /** Set when it was passed back before and has been asked again in new words. */
  passedBack: { at: string; reason: string | null } | null;
};

export type PhoneInfoItem = {
  id: string;
  kind: "card" | "build" | "release" | "check";
  title: string;
  status: string;
  at: string;
  url: string;
};

/** GH-409: a question an agent is waiting on, most urgent first. */
export type PhoneQuestionItem = {
  id: string;
  card: string | null;
  cardTitle: string;
  askedBy: string | null;
  question: string;
  because: string | null;
  choices: { id: string; label: string; detail: string | null; pick: boolean }[];
  ownWords: boolean;
  /** False when it needs the board: several questions in one, several choices allowed, or too long or odd to read on a phone. */
  canAnswer: boolean;
  neededBy: string | null;
  askedAt: string;
  wording: string;
  url: string;
  canPassBack: boolean;
  passedBack: { at: string; reason: string | null } | null;
};

export type PhoneFeedResponse = {
  needsYou: PhoneNeedsYouItem[];
  questions: PhoneQuestionItem[];
  info: PhoneInfoItem[];
};

export type AuthenticatedPhoneDevice = {
  device: typeof phoneDevices.$inferSelect;
  ownerUserId: string;
};

export type PhoneServiceOptions = {
  companyId?: string | null;
  deploymentMode?: DeploymentMode;
  now?: () => number;
};

function approvalKindOf(payload: Record<string, unknown>): "approval" | "release" {
  return payload.kind === "release" ? "release" : "approval";
}

function approvalWording(type: string, payload: Record<string, unknown>): string {
  const shown = redactEventPayload(payload) ?? {};
  return createHash("sha256")
    .update(JSON.stringify([formatApprovalTitle(type, shown), formatApprovalDetail(type, shown)]))
    .digest("hex");
}

function passedBackBefore(payload: Record<string, unknown>): { at: string; reason: string | null } | null {
  const before = payload.passedBack as { at?: unknown; reason?: unknown } | null | undefined;
  return before && typeof before.at === "string"
    ? { at: before.at, reason: typeof before.reason === "string" ? before.reason : null }
    : null;
}

function isExternalReleaseAwaitingGo(row: typeof externalObjects.$inferSelect): boolean {
  if (!EXTERNAL_RELEASE_TYPES.has(row.objectType)) return false;
  if (row.isTerminal) return false;
  if (row.statusCategory === "waiting") return true;
  if (row.statusKey && AWAITING_GO_STATUS_KEYS.has(row.statusKey.toLowerCase())) return true;
  return row.data?.awaitingGo === true;
}

function buildBoardUrl(baseUrl: string | null, prefix: string, relativePath: string): string {
  const path = `/${encodeURIComponent(prefix)}${relativePath}`;
  if (!baseUrl) return path;
  return `${baseUrl.replace(/\/+$/, "")}${path}`;
}

/**
 * GH-409: an answer screen is a paired browser whose key can save an answer to an ordinary question and do nothing else.
 * Neither key column holds a usable key for it, so the feed and decide checks refuse it, in a server older than this one too.
 */
const ANSWERS_ONLY = "answers-only";
const isAnswerScreen = (device: typeof phoneDevices.$inferSelect) => device.decideKey === ANSWERS_ONLY;

export function phoneService(db: Db, opts: PhoneServiceOptions = {}) {
  const approvalsSvc = approvalService(db);
  const questionsSvc = ownerQuestionService(db);
  const now = opts.now ?? (() => Date.now());
  const deploymentMode: DeploymentMode = opts.deploymentMode ?? "local_trusted";

  async function resolvePairingCompanyId(): Promise<string> {
    const configured = opts.companyId?.trim() || process.env.STAPLE_PHONE_COMPANY_ID?.trim() || null;
    if (configured) {
      if (!isUuidLike(configured)) {
        throw new HttpError(503, "STAPLE_PHONE_COMPANY_ID must be a valid company UUID");
      }
      const [company] = await db
        .select({ id: companies.id })
        .from(companies)
        .where(eq(companies.id, configured));
      if (!company) {
        throw new HttpError(503, "Configured pairing company was not found");
      }
      return company.id;
    }

    const activeCompanies = await db
      .select({ id: companies.id })
      .from(companies)
      .where(eq(companies.status, "active"))
      .orderBy(asc(companies.createdAt));
    if (activeCompanies.length === 1) {
      return activeCompanies[0]!.id;
    }
    if (activeCompanies.length === 0) {
      throw new HttpError(503, "No active company is available for phone pairing");
    }
    throw new HttpError(
      503,
      "Multiple active companies exist; configure STAPLE_PHONE_COMPANY_ID for phone pairing",
    );
  }

  async function pair(input: {
    deviceName: unknown;
    publicKey: unknown;
    /** Left out for an answer screen. */
    decideKey?: unknown;
    answersOnly?: boolean;
  }): Promise<{
    deviceId: string;
    status: "pending";
    companyId: string;
    approvalId: string;
    deviceName: string;
    publicKeyFingerprint: string;
    decideKeyFingerprint: string;
  }> {
    const trimmedName = typeof input.deviceName === "string" ? input.deviceName.trim() : "";
    if (trimmedName.length === 0 || trimmedName.length > MAX_DEVICE_NAME_LENGTH) {
      throw badRequest("deviceName must be a non-empty string up to 100 characters");
    }

    const feedKey = parseP256PublicKey(input.publicKey);
    if (!feedKey) {
      throw badRequest("publicKey must be a valid base64-encoded EC P-256 SubjectPublicKeyInfo DER key");
    }
    const decideKey = input.answersOnly ? { canonicalBase64: ANSWERS_ONLY, fingerprint: ANSWERS_ONLY, spkiDer: null } : parseP256PublicKey(input.decideKey);
    if (!decideKey) {
      throw badRequest("decideKey must be a valid base64-encoded EC P-256 SubjectPublicKeyInfo DER key");
    }
    if (decideKey.spkiDer && Buffer.compare(feedKey.spkiDer, decideKey.spkiDer) === 0) {
      throw badRequest("decideKey must be a different key from publicKey");
    }

    const companyId = await resolvePairingCompanyId();

    const [pendingRow] = await db
      .select({ pendingCount: sql<number>`count(*)::int` })
      .from(approvals)
      .where(
        and(
          eq(approvals.companyId, companyId),
          eq(approvals.status, "pending"),
          eq(approvals.type, "request_board_approval"),
          sql`${approvals.payload} ->> 'kind' = 'phone_pair'`,
        ),
      );
    if ((pendingRow?.pendingCount ?? 0) >= MAX_PENDING_PAIR_APPROVALS) {
      throw tooManyRequests("Too many pending phone pairing requests; approve or reject existing requests first");
    }

    const deviceId = randomUUID();
    const currentTime = new Date(now());
    const approval = await approvalsSvc.create(companyId, {
      type: "request_board_approval",
      requestedByAgentId: null,
      requestedByUserId: null,
      status: "pending",
      payload: {
        kind: "phone_pair",
        title: input.answersOnly ? "Let this screen save your answers?" : "Pair this phone?",
        summary: input.answersOnly
          ? `"${trimmedName}" could save the answers you press there, to ordinary questions only. It could never approve anything. ` +
            `Anyone using that browser while it's open could press for you. Confirm its key matches before approving.\n` +
            `Screen key: ${feedKey.fingerprint}`
          : `Pair "${trimmedName}". Confirm both key fingerprints match the app before approving.\n` +
            `Phone key: ${feedKey.fingerprint}\n` +
            `Fingerprint key: ${decideKey.fingerprint}`,
        ...(input.answersOnly ? { answersOnly: true } : {}),
        deviceId,
        deviceName: trimmedName,
        publicKeyFingerprint: feedKey.fingerprint,
        decideKeyFingerprint: decideKey.fingerprint,
      },
      decisionNote: null,
      decidedByUserId: null,
      decidedAt: null,
      updatedAt: currentTime,
    });

    await db.insert(phoneDevices).values({
      id: deviceId,
      companyId,
      approvalId: approval.id,
      deviceName: trimmedName,
      publicKey: input.answersOnly ? `${ANSWERS_ONLY}:${feedKey.canonicalBase64}` : feedKey.canonicalBase64,
      publicKeyFingerprint: feedKey.fingerprint,
      decideKey: decideKey.canonicalBase64,
      decideKeyFingerprint: decideKey.fingerprint,
      createdAt: currentTime,
      updatedAt: currentTime,
    });

    return {
      deviceId,
      status: "pending" as const,
      companyId,
      approvalId: approval.id,
      deviceName: trimmedName,
      publicKeyFingerprint: feedKey.fingerprint,
      decideKeyFingerprint: decideKey.fingerprint,
    };
  }

  async function authenticateRequest(input: {
    deviceId: unknown;
    timeHeader: unknown;
    signatureHeader: unknown;
    method: string;
    pathWithQuery: string;
    rawBody: Buffer;
    keyKind: "feed" | "decide" | "answer";
  }): Promise<AuthenticatedPhoneDevice> {
    if (typeof input.deviceId !== "string" || !isUuidLike(input.deviceId.trim())) {
      throw unauthorized("Missing or invalid X-Staple-Device header");
    }
    const deviceId = input.deviceId.trim();
    const nowMs = now();
    const timeCheck = parseAndValidatePhoneTimestamp(input.timeHeader, nowMs);
    if (!timeCheck.ok) {
      throw unauthorized(timeCheck.reason);
    }
    if (typeof input.signatureHeader !== "string" || input.signatureHeader.length === 0) {
      throw unauthorized("Missing X-Staple-Signature header");
    }

    const [device] = await db
      .select()
      .from(phoneDevices)
      .where(eq(phoneDevices.id, deviceId));
    if (!device) {
      throw unauthorized("Unknown phone device");
    }
    if (device.revokedAt !== null) {
      throw isAnswerScreen(device)
        ? forbidden("This screen was switched off on the board, so nothing was saved", { code: "screen_switched_off" })
        : forbidden("Phone device has been revoked");
    }
    if (isAnswerScreen(device) !== (input.keyKind === "answer")) {
      throw forbidden(isAnswerScreen(device) ? "This screen can only save answers to ordinary questions" : "This is for answer screens only");
    }
    if (!device.approvalId) {
      throw forbidden("Phone device pairing approval is missing");
    }

    const [pairingApproval] = await db
      .select({
        id: approvals.id,
        companyId: approvals.companyId,
        status: approvals.status,
        decidedByUserId: approvals.decidedByUserId,
        payload: approvals.payload,
      })
      .from(approvals)
      .where(
        and(
          eq(approvals.id, device.approvalId),
          eq(approvals.companyId, device.companyId),
        ),
      );
    if (!pairingApproval) {
      throw forbidden("Phone device pairing approval is missing");
    }
    if (pairingApproval.status === "rejected" || pairingApproval.status === "cancelled") {
      throw forbidden("Phone device pairing was rejected or cancelled");
    }
    if (pairingApproval.status !== "approved") {
      throw forbidden("Phone device is waiting for approval on the board");
    }
    // A yes counts only for this phone and these keys, so only while the request still says what was asked.
    const asked = pairingApproval.payload;
    if (
      asked.kind !== "phone_pair" ||
      asked.deviceId !== device.id ||
      asked.publicKeyFingerprint !== device.publicKeyFingerprint ||
      asked.decideKeyFingerprint !== device.decideKeyFingerprint
    ) {
      throw forbidden("Phone device pairing request was changed; pair the phone again");
    }

    const ownerUserId = device.pairedByUserId?.trim() || pairingApproval.decidedByUserId?.trim() || null;
    if (!ownerUserId) {
      throw forbidden("Phone device has no approving user");
    }
    // A screen also counts only if its request said it was one, and the name on the yes is a person's.
    if (isAnswerScreen(device) && (asked.answersOnly !== true || ownerUserId === "local-board" || ownerUserId === "board")) {
      throw forbidden("A person signed in to the board has to approve this screen");
    }

    // Verify strictly against the key designated for this endpoint:
    // publicKey for /feed, decideKey for /decide, and an answer screen's only key for /screen/answer.
    const keyBase64 =
      input.keyKind === "decide" ? device.decideKey
      : input.keyKind === "answer" ? device.publicKey.slice(ANSWERS_ONLY.length + 1)
      : device.publicKey;
    const valid = verifyPhoneRequestSignature({
      publicKeyBase64: keyBase64,
      signatureBase64: input.signatureHeader,
      method: input.method,
      pathWithQuery: input.pathWithQuery,
      timeHeader: timeCheck.timeString,
      rawBody: input.rawBody,
    });
    if (!valid) {
      throw unauthorized("Invalid phone request signature");
    }

    // Record the replay key only after cryptographic verification succeeds so
    // an unauthenticated attacker cannot poison valid request timestamps.
    const replayKey = computePhoneReplayKey(
      device.id,
      input.method,
      input.pathWithQuery,
      timeCheck.timeString,
      input.rawBody,
    );
    const nowDate = new Date(nowMs);
    const expiresAt = new Date(nowMs + PHONE_REPLAY_RETENTION_SECONDS * 1000);

    await db
      .delete(phoneRequestReplays)
      .where(lt(phoneRequestReplays.expiresAt, nowDate));

    const inserted = await db
      .insert(phoneRequestReplays)
      .values({
        replayKey,
        deviceId: device.id,
        expiresAt,
        createdAt: nowDate,
      })
      .onConflictDoNothing({ target: phoneRequestReplays.replayKey })
      .returning({ replayKey: phoneRequestReplays.replayKey });
    if (inserted.length === 0) {
      throw unauthorized("Replayed phone request refused");
    }

    await db
      .update(phoneDevices)
      .set({
        ...(device.pairedByUserId ? {} : { pairedByUserId: ownerUserId }),
        lastSeenAt: nowDate,
        updatedAt: nowDate,
      })
      .where(eq(phoneDevices.id, device.id));

    return {
      device: device.pairedByUserId ? device : { ...device, pairedByUserId: ownerUserId },
      ownerUserId,
    };
  }

  /** The person the phone belongs to, so the phone shows only cards that person can open. */
  function ownerActor(companyId: string, userId: string): AuthorizationActor & { userId: string } {
    return {
      type: "board",
      userId,
      companyIds: [companyId],
      source: deploymentMode === "local_trusted" && userId === "local-board" ? "local_implicit" : "session",
    };
  }

  async function assertOwnerCanDecide(companyId: string, ownerUserId: string): Promise<void> {
    if (deploymentMode === "local_trusted" && ownerUserId === "local-board") {
      return;
    }
    const [membership] = await db
      .select({
        status: companyMemberships.status,
        membershipRole: companyMemberships.membershipRole,
      })
      .from(companyMemberships)
      .where(
        and(
          eq(companyMemberships.companyId, companyId),
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.principalId, ownerUserId),
        ),
      );
    if (!membership || membership.status !== "active" || membership.membershipRole === "viewer") {
      throw forbidden("Paired device owner is not authorized to decide approvals for this company");
    }
  }

  async function getFeed(
    device: typeof phoneDevices.$inferSelect,
    options: { baseUrl?: string | null; ownerUserId: string },
  ): Promise<PhoneFeedResponse> {
    const [company] = await db
      .select({ issuePrefix: companies.issuePrefix })
      .from(companies)
      .where(eq(companies.id, device.companyId));
    const prefix = company?.issuePrefix?.trim() || "STA";
    const baseUrl = sanitizeHttpUrl(options.baseUrl ?? null);

    const since = new Date(now() - HAPPENING_DAYS * 24 * 60 * 60 * 1000);

    const [ownerQuestions, pendingApprovals, resolvedReleaseApprovals, movedCards, finishedReviews, extObjects] =
      await Promise.all([
        questionsSvc.forOwner(device.companyId, ownerActor(device.companyId, options.ownerUserId)),
        db
          .select({
            id: approvals.id,
            type: approvals.type,
            payload: approvals.payload,
            createdAt: approvals.createdAt,
          })
          .from(approvals)
          .where(and(eq(approvals.companyId, device.companyId), eq(approvals.status, "pending")))
          .orderBy(desc(approvals.createdAt)),
        db
          .select({
            id: approvals.id,
            type: approvals.type,
            status: approvals.status,
            payload: approvals.payload,
            decidedAt: approvals.decidedAt,
            updatedAt: approvals.updatedAt,
          })
          .from(approvals)
          .where(
            and(
              eq(approvals.companyId, device.companyId),
              inArray(approvals.status, ["approved", "rejected", "cancelled"]),
              sql`${approvals.payload} ->> 'kind' = 'release'`,
            ),
          )
          .orderBy(desc(approvals.updatedAt))
          .limit(FEED_INFO_LIMIT),
        cardsThatMoved(db, device.companyId, ownerActor(device.companyId, options.ownerUserId), since),
        db
          .select({
            id: chatGitHubReviews.id,
            repository: chatGitHubReviews.repository,
            pullNumber: chatGitHubReviews.pullNumber,
            state: chatGitHubReviews.state,
            conclusion: chatGitHubReviews.conclusion,
            checkUrl: chatGitHubReviews.checkUrl,
            summaryUrl: chatGitHubReviews.summaryUrl,
            updatedAt: chatGitHubReviews.updatedAt,
            createdAt: chatGitHubReviews.createdAt,
          })
          .from(chatGitHubReviews)
          .where(
            and(
              eq(chatGitHubReviews.companyId, device.companyId),
              inArray(chatGitHubReviews.state, [...FINISHED_REVIEW_STATES]),
              gte(chatGitHubReviews.updatedAt, since),
            ),
          )
          .orderBy(desc(chatGitHubReviews.updatedAt))
          .limit(FEED_INFO_LIMIT),
        db
          .select()
          .from(externalObjects)
          .where(eq(externalObjects.companyId, device.companyId))
          .orderBy(desc(externalObjects.updatedAt))
          .limit(FEED_INFO_LIMIT * 2),
      ]);

    const needsYou: PhoneNeedsYouItem[] = [];
    for (const row of pendingApprovals) {
      const payload = redactEventPayload(row.payload ?? {}) ?? {};
      const kind = approvalKindOf(payload);
      needsYou.push({
        id: row.id,
        kind,
        title: formatApprovalTitle(row.type, payload),
        detail: formatApprovalDetail(row.type, payload),
        createdAt: row.createdAt.toISOString(),
        url: buildBoardUrl(baseUrl, prefix, `/approvals/${encodeURIComponent(row.id)}`),
        wording: approvalWording(row.type, row.payload ?? {}),
        canPassBack: payload.kind !== "phone_pair",
        passedBack: passedBackBefore(payload),
      });
    }

    const info: PhoneInfoItem[] = [];

    for (const obj of extObjects) {
      const safeExternalUrl = sanitizeHttpUrl(obj.sanitizedCanonicalUrl);
      const fallbackUrl = buildBoardUrl(baseUrl, prefix, "/activity");
      const title =
        readTrimmedString(obj.displayTitle) ??
        readTrimmedString(obj.displayKey) ??
        obj.objectType;
      const atDate = obj.lastChangedAt ?? obj.updatedAt ?? obj.createdAt;
      if (isExternalReleaseAwaitingGo(obj)) {
        needsYou.push({
          id: obj.id,
          kind: "release",
          title,
          detail:
            readTrimmedString(obj.statusLabel) ??
            readTrimmedString(obj.data?.summary) ??
            "Waiting for your go",
          createdAt: atDate.toISOString(),
          url: safeExternalUrl ?? fallbackUrl,
          // Not an agent's question: there is nobody to pass it back to.
          canPassBack: false,
          passedBack: null,
        });
        continue;
      }

      const infoKind: "build" | "release" | "check" | null = EXTERNAL_BUILD_TYPES.has(obj.objectType)
        ? "build"
        : EXTERNAL_CHECK_TYPES.has(obj.objectType)
          ? "check"
          : EXTERNAL_RELEASE_TYPES.has(obj.objectType)
            ? "release"
            : null;
      if (infoKind) {
        info.push({
          id: obj.id,
          kind: infoKind,
          title,
          status:
            readTrimmedString(obj.statusLabel) ??
            readTrimmedString(obj.statusKey) ??
            obj.statusCategory,
          at: atDate.toISOString(),
          url: safeExternalUrl ?? fallbackUrl,
        });
      }
    }

    for (const card of movedCards) {
      info.push({
        id: card.id,
        kind: "card",
        title: card.title,
        status: card.status,
        at: card.at.toISOString(),
        url: buildBoardUrl(baseUrl, prefix, `/issues/${encodeURIComponent(card.card ?? card.id)}`),
      });
    }

    for (const review of finishedReviews) {
      const safeUrl = sanitizeHttpUrl(review.checkUrl) ?? sanitizeHttpUrl(review.summaryUrl);
      info.push({
        id: review.id,
        kind: "check",
        title: `${review.repository}#${review.pullNumber}`,
        status: review.conclusion ?? review.state,
        at: (review.updatedAt ?? review.createdAt).toISOString(),
        url: safeUrl ?? buildBoardUrl(baseUrl, prefix, "/activity"),
      });
    }

    for (const row of resolvedReleaseApprovals) {
      const payload = redactEventPayload(row.payload ?? {}) ?? {};
      info.push({
        id: row.id,
        kind: "release",
        title: formatApprovalTitle(row.type, payload),
        status: row.status,
        at: (row.decidedAt ?? row.updatedAt).toISOString(),
        url: buildBoardUrl(baseUrl, prefix, `/approvals/${encodeURIComponent(row.id)}`),
      });
    }

    needsYou.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    info.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));

    // One that can be answered here is never cut: what is shown is what the answer is saved against.
    const clip = (text: string) => (text.length > 2000 ? `${text.slice(0, 400)}…` : text);
    return {
      needsYou,
      questions: ownerQuestions.map((item) => ({
        id: item.row.interaction.id,
        card: item.row.card,
        cardTitle: item.row.cardTitle,
        askedBy: item.row.askedBy,
        question: clip(item.question),
        because: item.because && clip(item.because),
        choices: item.canAnswer ? item.choices : [],
        ownWords: item.ownWords,
        canAnswer: item.canAnswer,
        neededBy: item.neededBy,
        askedAt: item.row.interaction.createdAt.toISOString(),
        wording: item.wording,
        url: buildBoardUrl(baseUrl, prefix, `/issues/${encodeURIComponent(item.row.card ?? item.row.interaction.issueId)}`),
        canPassBack: true,
        passedBack: passedBackBefore({ passedBack: item.payload.ownerQuestion?.passedBack }),
      })),
      info: info.filter((item) => Date.parse(item.at) >= since.getTime()).slice(0, FEED_INFO_LIMIT),
    };
  }

  async function decide(input: {
    device: typeof phoneDevices.$inferSelect;
    ownerUserId: string;
    id: unknown;
    decision: unknown;
    note?: unknown;
    /** The words the person was shown. An older app doesn't send it. */
    wording?: string;
    beforeApply?: (approval: typeof approvals.$inferSelect) => Promise<void>;
  }) {
    if (typeof input.id !== "string" || !isUuidLike(input.id.trim())) {
      throw badRequest("id must be a valid approval UUID");
    }
    if (input.decision !== "approve" && input.decision !== "reject") {
      throw badRequest('decision must be "approve" or "reject"');
    }
    if (input.note !== undefined && input.note !== null && typeof input.note !== "string") {
      throw badRequest("note must be a string");
    }
    const approvalId = input.id.trim();
    const rawNote = typeof input.note === "string" ? input.note.trim() : "";
    if (rawNote.length > 4000) {
      throw badRequest("note must be at most 4000 characters");
    }

    await assertOwnerCanDecide(input.device.companyId, input.ownerUserId);

    const existing = await approvalsSvc.getById(approvalId);
    if (!existing || existing.companyId !== input.device.companyId) {
      throw notFound("Approval not found");
    }

    const payload = existing.payload ?? {};
    if (payload.kind === "release") {
      throw forbidden("Release go-live approvals must be confirmed on the board");
    }
    if (payload.kind === "phone_pair") {
      throw forbidden("Phone pairing approvals must be decided on the board");
    }
    if (existing.status !== "pending") {
      throw unprocessable("Only pending approvals can be decided from the phone");
    }
    assertSameWording(existing, input.wording);

    const recordedNote = rawNote
      ? `${rawNote} [via paired phone: ${input.device.deviceName}]`
      : `Decided via paired phone: ${input.device.deviceName}`;

    if (input.beforeApply) {
      await input.beforeApply(existing);
    }

    const result =
      input.decision === "approve"
        ? await approvalsSvc.approve(approvalId, input.ownerUserId, recordedNote)
        : await approvalsSvc.reject(approvalId, input.ownerUserId, recordedNote);

    return {
      approval: result.approval,
      applied: result.applied,
      recordedNote,
    };
  }

  function assertSameWording(existing: typeof approvals.$inferSelect, wording: string | undefined) {
    if (wording !== undefined && wording !== approvalWording(existing.type, existing.payload ?? {})) {
      throw conflict("This changed after you opened it, so nothing was saved", { code: "question_changed" });
    }
  }

  /** GH-504. What is being passed back, checked against what the person saw. `done`: this same pass back already went through. */
  async function findToPassBack(input: {
    device: typeof phoneDevices.$inferSelect;
    ownerUserId: string;
    kind: "approval" | "question";
    id: string;
    wording: string;
    reason: string | null;
  }) {
    const { companyId } = input.device;
    if (!isUuidLike(input.id)) throw badRequest("id must be a valid id");
    await assertOwnerCanDecide(companyId, input.ownerUserId);
    if (input.kind === "question") {
      return { kind: "question" as const, ...(await questionsSvc.findToPassBack(companyId, ownerActor(companyId, input.ownerUserId), input)) };
    }
    const existing = await approvalsSvc.getById(input.id);
    if (!existing || existing.companyId !== companyId) throw notFound("Approval not found");
    if (existing.payload?.kind === "phone_pair") throw forbidden("Phone pairing approvals must be decided on the board");
    if (existing.status === "revision_requested") {
      // The phone sends again when it never heard back.
      if (existing.decidedByUserId === input.ownerUserId && existing.decisionNote === input.reason) return { kind: "approval" as const, done: true };
      throw conflict("This was already passed back, so nothing was saved", { code: "question_closed" });
    }
    if (existing.status !== "pending") throw conflict("This was already answered, so nothing was saved", { code: "question_answered" });
    assertSameWording(existing, input.wording);
    return { kind: "approval" as const, done: false };
  }

  async function answerQuestion(input: {
    device: typeof phoneDevices.$inferSelect;
    ownerUserId: string;
    answer: { id: string; wording: string; choice?: string; words?: string };
  }) {
    await assertOwnerCanDecide(input.device.companyId, input.ownerUserId);
    return questionsSvc.answer(
      input.device.companyId,
      ownerActor(input.device.companyId, input.ownerUserId),
      input.answer,
      isAnswerScreen(input.device) ? input.device.deviceName : undefined,
    );
  }

  async function getDeviceById(deviceId: string) {
    if (!isUuidLike(deviceId)) return null;
    const [device] = await db
      .select()
      .from(phoneDevices)
      .where(eq(phoneDevices.id, deviceId));
    return device ?? null;
  }

  async function revokeDevice(input: {
    device: typeof phoneDevices.$inferSelect;
    revokedByUserId: string;
  }) {
    const currentTime = new Date(now());
    const [updated] = await db
      .update(phoneDevices)
      .set({
        revokedAt: currentTime,
        revokedByUserId: input.revokedByUserId,
        updatedAt: currentTime,
      })
      .where(and(eq(phoneDevices.id, input.device.id), sql`${phoneDevices.revokedAt} is null`))
      .returning();
    return updated ?? input.device;
  }

  return {
    pair,
    authenticateRequest,
    getFeed,
    decide,
    answerQuestion,
    findToPassBack,
    getDeviceById,
    revokeDevice,
  };
}
