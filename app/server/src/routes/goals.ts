import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import { createGoalSchema, updateGoalSchema } from "@paperclipai/shared";
import { trackGoalCreated } from "@paperclipai/shared/telemetry";
import { validateGoalMutationBody } from "../middleware/validate.js";
import { goalService, logActivity } from "../services/index.js";
import { accessService } from "../services/access.js";
import { forbidden, unprocessable } from "../errors.js";
import { authorizationDeniedDetails } from "../services/authorization.js";
import { assertCompanyAccess, getAccessibleResource, getActorInfo } from "./authz.js";
import { getTelemetryClient } from "../telemetry.js";

export function goalRoutes(db: Db) {
  const router = Router();
  const svc = goalService(db);

  async function assertAgentCanMutateGoal(req: Request, companyId: string) {
    if (req.actor.type !== "agent") return;
    const decision = await accessService(db).decide({
      actor: req.actor,
      action: "goal:mutate",
      resource: { type: "company", companyId },
    });
    if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
  }

  /**
   * Human goal ownership (`ownerUserId`) is board-only and must name an active
   * company member. Agents may update non-human-owned goals' `ownerAgentId`,
   * but cannot set, clear, or replace an existing `ownerUserId`.
   */
  async function assertGoalOwnerUser(
    req: Request,
    companyId: string,
    ownerUserId: unknown,
    ownerAgentId: unknown = undefined,
    currentOwnerUserId: string | null = null,
  ) {
    if (req.actor.type !== "board") {
      if (ownerUserId !== undefined) {
        throw forbidden("Only board users can set or clear a goal's human owner");
      }
      if (currentOwnerUserId && ownerAgentId !== undefined && ownerAgentId !== null) {
        throw forbidden("Only board users can replace a goal's human owner");
      }
      return;
    }
    if (ownerUserId === undefined || ownerUserId === currentOwnerUserId) return;
    if (typeof ownerUserId !== "string") return;
    const membership = await accessService(db).getMembership(companyId, "user", ownerUserId);
    if (membership?.status !== "active") {
      throw unprocessable("Goal owner user must be an active member of this company");
    }
  }

  router.get("/companies/:companyId/goals", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const result = await svc.list(companyId);
    res.json(result);
  });

  router.get("/goals/:id", async (req, res) => {
    const id = req.params.id as string;
    const goal = await getAccessibleResource(req, res, svc.getById(id), "Goal not found");
    if (!goal) return;
    res.json(goal);
  });

  router.post("/companies/:companyId/goals", validateGoalMutationBody(createGoalSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    await assertAgentCanMutateGoal(req, companyId);
    await assertGoalOwnerUser(req, companyId, req.body.ownerUserId, req.body.ownerAgentId);
    const goal = await svc.create(companyId, req.body);
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "goal.created",
      entityType: "goal",
      entityId: goal.id,
      details: { title: goal.title },
    });
    const telemetryClient = getTelemetryClient();
    if (telemetryClient) {
      trackGoalCreated(telemetryClient, { goalLevel: goal.level });
    }
    res.status(201).json(goal);
  });

  router.patch("/goals/:id", validateGoalMutationBody(updateGoalSchema), async (req, res) => {
    const id = req.params.id as string;
    const existing = await getAccessibleResource(req, res, svc.getById(id), "Goal not found");
    if (!existing) return;
    await assertAgentCanMutateGoal(req, existing.companyId);
    await assertGoalOwnerUser(
      req,
      existing.companyId,
      req.body.ownerUserId,
      req.body.ownerAgentId,
      existing.ownerUserId ?? null,
    );
    const goal = await svc.update(id, req.body);
    if (!goal) {
      res.status(404).json({ error: "Goal not found" });
      return;
    }

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: goal.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "goal.updated",
      entityType: "goal",
      entityId: goal.id,
      details: req.body,
    });

    res.json(goal);
  });

  router.delete("/goals/:id", async (req, res) => {
    const id = req.params.id as string;
    const existing = await getAccessibleResource(req, res, svc.getById(id), "Goal not found");
    if (!existing) return;
    await assertAgentCanMutateGoal(req, existing.companyId);
    const goal = await svc.remove(id);
    if (!goal) {
      res.status(404).json({ error: "Goal not found" });
      return;
    }

    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: goal.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "goal.deleted",
      entityType: "goal",
      entityId: goal.id,
    });

    res.json(goal);
  });

  return router;
}
