import express, { Router, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import type { Db } from "@paperclipai/db";
import type { DeploymentExposure, DeploymentMode } from "@paperclipai/shared";
import { z } from "zod";
import { badRequest, forbidden, notFound, payloadTooLarge, unsupportedMediaType } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { resolvePrivateHostnameAllowSet } from "../middleware/private-hostname-guard.js";
import { attentionHandledDetails, attentionHandledFor } from "../services/attention-receipts.js";
import {
  heartbeatService,
  issueApprovalService,
  logActivity,
  phoneService,
} from "../services/index.js";
import { accessService } from "../services/access.js";
import { issueService } from "../services/issues.js";
import { actedOnSchema, askOwnerSchema, ownerQuestionService, withdrawOwnerQuestionSchema } from "../services/owner-questions.js";
import {
  PHONE_MAX_BODY_BYTES,
  isPrivateNetworkPhoneRequest,
  sanitizeHttpUrl,
} from "../services/phone-crypto.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { approvalReviewPathWakes, passBackApprovalAndNotify } from "./approvals.js";
import { withdrawIssueThreadInteractionAndNotify } from "./issues.js";
import { assertAuthenticated, assertBoard, assertCompanyAccess, getAccessibleResource, hasCompanyAccess } from "./authz.js";
import { validate } from "../middleware/validate.js";

const pairPhoneBodySchema = z
  .object({
    deviceName: z.string(),
    publicKey: z.string(),
    decideKey: z.string(),
  })
  .strict();

const pairScreenBodySchema = z.object({ screenName: z.string(), publicKey: z.string() }).strict();

const decidePhoneBodySchema = z
  .object({
    id: z.string(),
    decision: z.enum(["approve", "reject"]),
    note: z.string().optional().nullable(),
    /** The fingerprint of the words the person saw. An older app doesn't send it. */
    wording: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  })
  .strict();

const passBackPhoneBodySchema = z
  .object({
    kind: z.enum(["approval", "question"]),
    id: z.string(),
    wording: z.string().regex(/^[a-f0-9]{64}$/),
    reason: z.string().max(4000).optional().nullable(),
  })
  .strict();

const answerPhoneBodySchema = z
  .object({
    id: z.string(),
    /** The fingerprint of the exact wording the person saw. */
    wording: z.string().regex(/^[a-f0-9]{64}$/),
    choice: z.string().min(1).max(160).optional(),
    words: z.string().max(10_000).optional(),
  })
  .strict();

/** A screen sends one of the choices, pressed. Never words: those could be something it only thought it heard. */
const answerScreenBodySchema = z
  .object({ id: z.string(), wording: z.string().regex(/^[a-f0-9]{64}$/), choice: z.string().min(1).max(160) })
  .strict();

const rawPhoneBody = express.raw({
  inflate: false,
  limit: PHONE_MAX_BODY_BYTES,
  type: "*/*",
});

type RawBodyRequest = Request & { rawBody?: Buffer };
type BodyParserError = Error & { status?: number; type?: string };

/**
 * Capture the exact bytes received on /api/phone/* before any JSON parsing so
 * SHA-256 verification matches the wire payload regardless of key ordering or
 * whitespace. Safe to mount both at app level (before global express.json) and
 * as a fallback on standalone routers in tests.
 */
export const phoneBodyParser: RequestHandler = (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  const rawReq = req as RawBodyRequest;
  if (Buffer.isBuffer(rawReq.rawBody)) {
    next();
    return;
  }

  const contentLengthHeader = req.headers["content-length"];
  if (contentLengthHeader !== undefined) {
    if (Array.isArray(contentLengthHeader) || !/^\d+$/.test(contentLengthHeader)) {
      req.resume();
      next(badRequest("Invalid Content-Length header"));
      return;
    }
    if (BigInt(contentLengthHeader) > BigInt(PHONE_MAX_BODY_BYTES)) {
      req.resume();
      next(payloadTooLarge("Phone API request body is too large"));
      return;
    }
  }

  rawPhoneBody(req, res, (error?: unknown) => {
    if (error) {
      const parserError = error as BodyParserError;
      if (parserError.status === 413 || parserError.type === "entity.too.large") {
        next(payloadTooLarge("Phone API request body is too large"));
        return;
      }
      if (parserError.type === "encoding.unsupported") {
        next(unsupportedMediaType("Encoded phone API request bodies are not supported"));
        return;
      }
      next(error);
      return;
    }
    rawReq.rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    next();
  });
};

function requireRawBody(req: Request): Buffer {
  const rawBody = (req as RawBodyRequest).rawBody;
  return Buffer.isBuffer(rawBody) ? rawBody : Buffer.alloc(0);
}

function parseJsonBody(req: Request, rawBody: Buffer): unknown {
  const contentType = req.header("content-type")?.trim().toLowerCase() ?? "";
  if (!/^application\/json(?:\s*;|$)/.test(contentType)) {
    throw unsupportedMediaType("Content-Type must be application/json");
  }
  if (rawBody.length === 0) {
    throw badRequest("JSON request body is required");
  }
  try {
    return JSON.parse(rawBody.toString("utf8")) as unknown;
  } catch {
    throw badRequest("Request body must be valid UTF-8 JSON");
  }
}

function requireSingleHeader(req: Request, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()];
  if (typeof value === "string") return value;
  return undefined;
}

function createPrivateNetworkGuard(deploymentExposure: DeploymentExposure): RequestHandler {
  return (req, _res, next) => {
    const allowed = isPrivateNetworkPhoneRequest({
      deploymentExposure,
      remoteAddress: req.socket?.remoteAddress,
      headers: req.headers,
    });
    if (!allowed) {
      next(forbidden("Phone API is reachable on private networks only"));
      return;
    }
    next();
  };
}

function resolveFeedBaseUrl(
  req: Request,
  opts: { publicBaseUrl?: string; allowedHostnames?: string[]; bindHost?: string },
): string | null {
  const configured = sanitizeHttpUrl(opts.publicBaseUrl);
  if (configured) {
    return new URL(configured).origin;
  }
  const hostHeader = req.header("host")?.trim();
  if (!hostHeader) return null;
  const allowSet = resolvePrivateHostnameAllowSet({
    allowedHostnames: opts.allowedHostnames ?? [],
    bindHost: opts.bindHost ?? "127.0.0.1",
  });
  try {
    const parsed = new URL(`http://${hostHeader}`);
    const hostname = parsed.hostname.toLowerCase();
    if (!allowSet.has(hostname)) return null;
    const protocol = req.protocol === "https" ? "https" : "http";
    return `${protocol}://${parsed.host}`;
  } catch {
    return null;
  }
}

export type PhoneRoutesOptions = {
  deploymentMode?: DeploymentMode;
  deploymentExposure?: DeploymentExposure;
  allowedHostnames?: string[];
  bindHost?: string;
  publicBaseUrl?: string;
  companyId?: string | null;
  pluginWorkerManager?: PluginWorkerManager;
  now?: () => number;
};

/**
 * Phone-authenticated routes (pair, feed, decide). Mount before
 * boardMutationGuard() so paired-device signatures are evaluated directly and
 * never depend on ambient browser sessions or CSRF origin headers.
 */
export function phoneClientRoutes(db: Db, options: PhoneRoutesOptions = {}) {
  const router = Router();
  const svc = phoneService(db, {
    companyId: options.companyId,
    deploymentMode: options.deploymentMode,
    now: options.now,
  });
  const heartbeat = heartbeatService(db, {
    pluginWorkerManager: options.pluginWorkerManager,
  });
  const issueApprovalsSvc = issueApprovalService(db);
  const { approvalReviewPathContext, lostReviewPathIssueIds, queueAdditionalApprovalReviewPathWakes } =
    approvalReviewPathWakes(db, heartbeat);
  const privateOnly = createPrivateNetworkGuard(options.deploymentExposure ?? "private");

  async function pair(input: Parameters<typeof svc.pair>[0], res: Response) {
    const result = await svc.pair(input);
    await logActivity(db, {
      companyId: result.companyId,
      actorType: "system",
      actorId: "phone-pair",
      action: "phone.pair_requested",
      entityType: "phone_device",
      entityId: result.deviceId,
      details: {
        deviceName: result.deviceName,
        approvalId: result.approvalId,
        publicKeyFingerprint: result.publicKeyFingerprint,
        decideKeyFingerprint: result.decideKeyFingerprint,
      },
    });
    res.status(201).json({ deviceId: result.deviceId, status: result.status });
  }

  router.post("/phone/pair", privateOnly, phoneBodyParser, async (req, res) => {
    const parsed = pairPhoneBodySchema.safeParse(parseJsonBody(req, requireRawBody(req)));
    if (!parsed.success) {
      throw badRequest("Invalid pairing request", parsed.error.flatten());
    }
    await pair(parsed.data, res);
  });

  // GH-409: a browser that may save answers to ordinary questions, once a person has approved it on the board.
  router.post("/phone/screen/pair", privateOnly, phoneBodyParser, async (req, res) => {
    const parsed = pairScreenBodySchema.safeParse(parseJsonBody(req, requireRawBody(req)));
    if (!parsed.success) {
      throw badRequest("Invalid pairing request", parsed.error.flatten());
    }
    await pair({ deviceName: parsed.data.screenName, publicKey: parsed.data.publicKey, answersOnly: true }, res);
  });

  router.get("/phone/feed", privateOnly, phoneBodyParser, async (req, res) => {
    const rawBody = requireRawBody(req);
    const { device, ownerUserId } = await svc.authenticateRequest({
      deviceId: requireSingleHeader(req, "x-staple-device"),
      timeHeader: requireSingleHeader(req, "x-staple-time"),
      signatureHeader: requireSingleHeader(req, "x-staple-signature"),
      method: req.method,
      pathWithQuery: req.originalUrl,
      rawBody,
      keyKind: "feed",
    });
    const baseUrl = resolveFeedBaseUrl(req, options);
    const feed = await svc.getFeed(device, { baseUrl, ownerUserId });
    res.json(feed);
  });

  router.post("/phone/decide", privateOnly, phoneBodyParser, async (req, res) => {
    const rawBody = requireRawBody(req);
    // Authenticate with decideKey BEFORE parsing JSON so unauthenticated callers
    // cannot probe body parsing or malformed payload errors.
    const { device, ownerUserId } = await svc.authenticateRequest({
      deviceId: requireSingleHeader(req, "x-staple-device"),
      timeHeader: requireSingleHeader(req, "x-staple-time"),
      signatureHeader: requireSingleHeader(req, "x-staple-signature"),
      method: req.method,
      pathWithQuery: req.originalUrl,
      rawBody,
      keyKind: "decide",
    });
    const parsedBody = parseJsonBody(req, rawBody);
    const parsed = decidePhoneBodySchema.safeParse(parsedBody);
    if (!parsed.success) {
      throw badRequest("Invalid decision request", parsed.error.flatten());
    }

    let handledFor: Awaited<ReturnType<typeof attentionHandledFor>> = null;
    const { approval, applied, recordedNote } = await svc.decide({
      device,
      ownerUserId,
      id: parsed.data.id,
      decision: parsed.data.decision,
      note: parsed.data.note,
      wording: parsed.data.wording,
      beforeApply: async (existing) => {
        handledFor = await attentionHandledFor(
          db,
          existing.companyId,
          { sourceKind: "approval", sourceId: existing.id },
          ownerUserId,
        );
      },
    });

    if (applied) {
      const linkedIssues = await issueApprovalsSvc.listIssuesForApproval(approval.id);
      const linkedIssueIds = linkedIssues.map((issue) => issue.id);
      const primaryIssueId = linkedIssueIds[0] ?? null;
      const lostReviewIssueIds = await lostReviewPathIssueIds(approval.companyId, linkedIssues);
      const primaryReviewPathContext = primaryIssueId && lostReviewIssueIds.has(primaryIssueId)
        ? approvalReviewPathContext(approval.id)
        : null;
      const action = parsed.data.decision === "approve" ? "approval.approved" : "approval.rejected";
      const handledVerb = parsed.data.decision === "approve" ? "approved" : "rejected";

      await logActivity(db, {
        companyId: approval.companyId,
        actorType: "user",
        actorId: ownerUserId,
        action,
        entityType: "approval",
        entityId: approval.id,
        details: {
          type: approval.type,
          requestedByAgentId: approval.requestedByAgentId,
          linkedIssueIds,
          via: "phone",
          phoneDeviceId: device.id,
          phoneDeviceName: device.deviceName,
          decideKeyFingerprint: device.decideKeyFingerprint,
          ...attentionHandledDetails(
            handledFor,
            handledVerb,
            parsed.data.decision === "reject" ? { reason: recordedNote } : undefined,
          ),
        },
      });

      let primaryReviewPathWakeCovered = false;
      if (parsed.data.decision === "approve" && approval.requestedByAgentId) {
        try {
          const wakeRun = await heartbeat.wakeup(approval.requestedByAgentId, {
            source: "automation",
            triggerDetail: "system",
            reason: "approval_approved",
            payload: {
              approvalId: approval.id,
              approvalStatus: approval.status,
              issueId: primaryIssueId,
              issueIds: linkedIssueIds,
              ...(primaryReviewPathContext ?? {}),
            },
            requestedByActorType: "user",
            requestedByActorId: ownerUserId,
            contextSnapshot: {
              source: "approval.approved",
              approvalId: approval.id,
              approvalStatus: approval.status,
              issueId: primaryIssueId,
              issueIds: linkedIssueIds,
              taskId: primaryIssueId,
              wakeReason: "approval_approved",
              ...(primaryReviewPathContext ?? {}),
            },
          });
          primaryReviewPathWakeCovered = Boolean(wakeRun && primaryReviewPathContext);
          await logActivity(db, {
            companyId: approval.companyId,
            actorType: "user",
            actorId: ownerUserId,
            action: "approval.requester_wakeup_queued",
            entityType: "approval",
            entityId: approval.id,
            details: {
              requesterAgentId: approval.requestedByAgentId,
              wakeRunId: wakeRun?.id ?? null,
              linkedIssueIds,
            },
          });
        } catch (err) {
          logger.warn(
            { err, approvalId: approval.id, requestedByAgentId: approval.requestedByAgentId },
            "failed to queue requester wakeup after phone approval",
          );
          await logActivity(db, {
            companyId: approval.companyId,
            actorType: "user",
            actorId: ownerUserId,
            action: "approval.requester_wakeup_failed",
            entityType: "approval",
            entityId: approval.id,
            details: {
              requesterAgentId: approval.requestedByAgentId,
              linkedIssueIds,
              error: err instanceof Error ? err.message : String(err),
            },
          });
        }
      }

      await queueAdditionalApprovalReviewPathWakes({
        approvalId: approval.id,
        approvalStatus: approval.status,
        companyId: approval.companyId,
        linkedIssues,
        lostIssueIds: lostReviewIssueIds,
        alreadyWoken:
          primaryReviewPathWakeCovered && approval.requestedByAgentId && primaryIssueId
            ? { agentId: approval.requestedByAgentId, issueId: primaryIssueId }
            : null,
        requestedByUserId: ownerUserId,
      });
    }

    res.json({ ok: true });
  });

  // GH-409: the owner's answer to an agent's question, signed behind the fingerprint like a decision.
  const answerRoute = (keyKind: "decide" | "answer"): RequestHandler => async (req, res) => {
    const rawBody = requireRawBody(req);
    const { device, ownerUserId } = await svc.authenticateRequest({
      deviceId: requireSingleHeader(req, "x-staple-device"),
      timeHeader: requireSingleHeader(req, "x-staple-time"),
      signatureHeader: requireSingleHeader(req, "x-staple-signature"),
      method: req.method,
      pathWithQuery: req.originalUrl,
      rawBody,
      keyKind,
    });
    const parsed = (keyKind === "answer" ? answerScreenBodySchema : answerPhoneBodySchema).safeParse(parseJsonBody(req, rawBody));
    if (!parsed.success) {
      throw badRequest("Invalid answer", parsed.error.flatten());
    }
    const { row, saved } = await svc.answerQuestion({ device, ownerUserId, answer: parsed.data });
    if (saved) {
      await logActivity(db, {
        companyId: device.companyId,
        actorType: "user",
        actorId: ownerUserId,
        action: "issue.thread_interaction_answered",
        entityType: "issue",
        entityId: row.interaction.issueId,
        details: {
          interactionId: row.interaction.id,
          interactionKind: row.interaction.kind,
          interactionStatus: "answered",
          resolutionActorKind: "user",
          via: keyKind === "answer" ? "answer-screen" : "phone",
          phoneDeviceId: device.id,
          phoneDeviceName: device.deviceName,
          ...(keyKind === "answer"
            ? { screenKeyFingerprint: device.publicKeyFingerprint }
            : { decideKeyFingerprint: device.decideKeyFingerprint }),
        },
      });
    }
    res.json({ ok: true });
  };
  router.post("/phone/answer", privateOnly, phoneBodyParser, answerRoute("decide"));
  router.post("/phone/screen/answer", privateOnly, phoneBodyParser, answerRoute("answer"));

  // GH-504: the owner sends a question back to the agent who asked, with or without a reason. Never a yes or a no.
  router.post("/phone/pass-back", privateOnly, phoneBodyParser, async (req, res) => {
    const rawBody = requireRawBody(req);
    const { device, ownerUserId } = await svc.authenticateRequest({
      deviceId: requireSingleHeader(req, "x-staple-device"),
      timeHeader: requireSingleHeader(req, "x-staple-time"),
      signatureHeader: requireSingleHeader(req, "x-staple-signature"),
      method: req.method,
      pathWithQuery: req.originalUrl,
      rawBody,
      keyKind: "decide",
    });
    const parsed = passBackPhoneBodySchema.safeParse(parseJsonBody(req, rawBody));
    if (!parsed.success) {
      throw badRequest("Invalid pass back", parsed.error.flatten());
    }
    const { kind, id, wording } = parsed.data;
    const reason = parsed.data.reason?.trim() || null;
    const found = await svc.findToPassBack({ device, ownerUserId, kind, id, wording, reason });
    if (!found.done) {
      const via = {
        via: "phone",
        phoneDeviceId: device.id,
        phoneDeviceName: device.deviceName,
        decideKeyFingerprint: device.decideKeyFingerprint,
      };
      if (found.kind === "approval") {
        await passBackApprovalAndNotify({ db, heartbeat, approvalId: id, userId: ownerUserId, reason, via });
      } else {
        const issue = await issueService(db).getById(found.row.interaction.issueId);
        if (!issue) throw notFound("Question not found");
        await withdrawIssueThreadInteractionAndNotify({
          db,
          heartbeat,
          issue,
          interactionId: id,
          body: { passedBack: true, ...(reason ? { reason } : {}) },
          actor: {
            actorType: "user",
            actorId: ownerUserId,
            sessionId: null,
            agentId: null,
            runId: null,
            agentApiKeyId: null,
            actorSource: "session",
          },
          via,
        });
      }
    }
    res.json({ ok: true });
  });

  return router;
}

/**
 * GH-409: how an agent in a long-running chat asks the owner something, with
 * its own key and no run. It can ask on a card it may comment on, and follow
 * up its own question. It can't answer, and gains nothing else.
 */
export function ownerQuestionRoutes(db: Db) {
  const router = Router();
  const svc = ownerQuestionService(db);
  const access = accessService(db);

  const asker = (req: Request) => {
    if (req.actor.type !== "agent" || !req.actor.agentId || req.actor.source !== "agent_key") {
      throw forbidden("Only an agent using its own key can ask the owner a question here");
    }
    if (req.actor.runId) throw forbidden("Inside a run, ask with POST /api/issues/{id}/interactions");
    return req.actor.agentId;
  };

  async function cardFor(req: Request, res: Response) {
    const issue = await getAccessibleResource(req, res, issueService(db).getById(req.params.id as string), "Issue not found");
    if (!issue) return null;
    const about = {
      type: "issue" as const,
      companyId: issue.companyId,
      issueId: issue.id,
      projectId: issue.projectId,
      parentIssueId: issue.parentId,
      assigneeAgentId: issue.assigneeAgentId,
      assigneeUserId: issue.assigneeUserId,
      status: issue.status,
    };
    const { type: _type, companyId: _companyId, status: _status, ...scope } = about;
    const decide = (action: "issue:read" | "issue:comment") => access.decide({ actor: req.actor, action, resource: about, scope });
    if (!(await decide("issue:read")).allowed) {
      res.status(404).json({ error: "Issue not found" });
      return null;
    }
    const write = await decide("issue:comment");
    if (!write.allowed) throw forbidden(write.explanation);
    return issue;
  }

  router.get("/companies/:companyId/owner-questions", async (req, res) => {
    assertAuthenticated(req);
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    res.json({ questions: await svc.waiting(companyId, req.actor) });
  });

  router.post("/issues/:id/owner-questions", validate(askOwnerSchema), async (req, res) => {
    const agentId = asker(req);
    const issue = await cardFor(req, res);
    if (!issue) return;
    const { asked, alike } = await svc.ask(issue, req.body, { agentId, actor: req.actor });
    if (!asked) {
      res.status(409).json({
        error: "A question like this is already open or answered. Read it, and ask again only if yours is different, naming its id in seen.",
        alike,
      });
      return;
    }
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: "agent",
      actorId: agentId,
      agentId,
      agentApiKeyId: req.actor.keyId ?? null,
      action: "issue.thread_interaction_created",
      entityType: "issue",
      entityId: issue.id,
      details: { interactionId: asked.id, interactionKind: "ask_user_questions", interactionStatus: "pending", via: "owner-question" },
    });
    res.status(201).json(asked);
  });

  router.post("/issues/:id/owner-questions/:questionId/acted-on", validate(actedOnSchema), async (req, res) => {
    const agentId = asker(req);
    const issue = await cardFor(req, res);
    if (!issue) return;
    res.json(await svc.markActedOn(issue, req.params.questionId as string, req.body.did, agentId));
  });

  router.post("/issues/:id/owner-questions/:questionId/withdraw", validate(withdrawOwnerQuestionSchema), async (req, res) => {
    const agentId = asker(req);
    const issue = await cardFor(req, res);
    if (!issue) return;
    const question = await svc.withdraw(issue, req.params.questionId as string, req.body.reason, agentId);
    await logActivity(db, {
      companyId: issue.companyId,
      actorType: "agent",
      actorId: agentId,
      agentId,
      agentApiKeyId: req.actor.keyId ?? null,
      action: "issue.thread_interaction_withdrawn",
      entityType: "issue",
      entityId: issue.id,
      details: { interactionId: question.id, interactionKind: "ask_user_questions", reason: req.body.reason, via: "owner-question" },
    });
    res.json(question);
  });

  return router;
}

/**
 * Board-only phone device management routes. Mount after boardMutationGuard()
 * so browser-session revocations retain standard CSRF protection.
 */
export function phoneBoardRoutes(db: Db, options: PhoneRoutesOptions = {}) {
  const router = Router();
  const svc = phoneService(db, {
    companyId: options.companyId,
    deploymentMode: options.deploymentMode,
    now: options.now,
  });
  const privateOnly = createPrivateNetworkGuard(options.deploymentExposure ?? "private");

  router.get("/phone/device/:deviceId", privateOnly, async (req, res) => {
    assertBoard(req);
    const device = await svc.getDeviceById(req.params.deviceId as string);
    if (!device || !hasCompanyAccess(req, device.companyId)) {
      res.status(404).json({ error: "Device not found" });
      return;
    }
    res.json({ deviceId: device.id, name: device.deviceName, lastSeenAt: device.lastSeenAt, revokedAt: device.revokedAt });
  });

  router.delete("/phone/device/:deviceId", privateOnly, async (req, res) => {
    assertBoard(req);
    const deviceId = req.params.deviceId as string;
    const device = await svc.getDeviceById(deviceId);
    if (!device || !hasCompanyAccess(req, device.companyId)) {
      res.status(404).json({ error: "Device not found" });
      return;
    }
    assertCompanyAccess(req, device.companyId);

    const revokedByUserId = req.actor.userId ?? "board";
    const wasRevoked = device.revokedAt !== null;
    await svc.revokeDevice({ device, revokedByUserId });

    if (!wasRevoked) {
      await logActivity(db, {
        companyId: device.companyId,
        actorType: "user",
        actorId: revokedByUserId,
        action: "phone.device_revoked",
        entityType: "phone_device",
        entityId: device.id,
        details: {
          deviceName: device.deviceName,
          publicKeyFingerprint: device.publicKeyFingerprint,
          decideKeyFingerprint: device.decideKeyFingerprint,
        },
      });
    }

    res.json({ ok: true, deviceId: device.id, status: "revoked" });
  });

  return router;
}
