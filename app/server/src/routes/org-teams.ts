import { Router } from "express";
import type { Request } from "express";
import type { Db } from "@paperclipai/db";
import {
  addOrgTeamMemberSchema,
  addOrgTeamObjectiveSchema,
  createOrgTeamSchema,
  linkOrgTeamProjectSchema,
  linkOrgTeamResponsibilitySchema,
  setOrgTeamChannelSchema,
} from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { forbidden, notFound } from "../errors.js";
import { logActivity } from "../services/activity-log.js";
import { orgTeamDbRepository, orgTeamService, type OrgTeamActor } from "../services/org-teams.js";
import { assertBoard, assertCompanyAccess, getActorInfo, hasCompanyAccess } from "./authz.js";

function actorFor(req: Request, companyId: string): OrgTeamActor {
  if (req.actor.type === "agent") {
    if (!req.actor.agentId) throw forbidden("Agent access required");
    return { kind: "agent", companyId, agentId: req.actor.agentId };
  }
  if (req.actor.type === "board") {
    return { kind: "board", companyId, userId: req.actor.userId ?? "board" };
  }
  throw forbidden("Board or agent access required");
}

export function orgTeamRoutes(db: Db) {
  const router = Router();
  const svc = orgTeamService(orgTeamDbRepository(db));

  async function loadTeam(req: Request, teamId: string) {
    const team = await svc.find(teamId);
    if (!team || !hasCompanyAccess(req, team.companyId)) throw notFound("Team not found");
    assertCompanyAccess(req, team.companyId);
    return team;
  }

  router.get("/companies/:companyId/org-teams", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    res.json(await svc.list(actorFor(req, companyId)));
  });

  router.post("/companies/:companyId/org-teams", validate(createOrgTeamSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    assertBoard(req);
    const team = await svc.create(actorFor(req, companyId), { ...req.body, companyId });
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "org_team.created",
      entityType: "org_team",
      entityId: team.id,
      details: { name: team.name, leadAgentId: team.leadAgentId, channelId: team.channelId },
    });
    res.status(201).json(team);
  });

  router.get("/org-teams/:id/workload", async (req, res) => {
    const team = await loadTeam(req, req.params.id as string);
    res.json(await svc.workload(actorFor(req, team.companyId), team.id));
  });

  router.patch("/org-teams/:id", validate(setOrgTeamChannelSchema), async (req, res) => {
    const team = await loadTeam(req, req.params.id as string);
    const updated = await svc.setChannel(actorFor(req, team.companyId), team.id, req.body.channelId);
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: team.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "org_team.channel_set",
      entityType: "org_team",
      entityId: team.id,
      details: { channelId: updated.channelId },
    });
    res.json(updated);
  });

  router.post("/org-teams/:id/members", validate(addOrgTeamMemberSchema), async (req, res) => {
    const team = await loadTeam(req, req.params.id as string);
    const membership = await svc.addMember(actorFor(req, team.companyId), team.id, req.body.agentId);
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: team.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "org_team.member_added",
      entityType: "org_team",
      entityId: team.id,
      details: { agentId: req.body.agentId },
    });
    res.status(201).json(membership);
  });

  router.delete("/org-teams/:id/members/:agentId", async (req, res) => {
    const team = await loadTeam(req, req.params.id as string);
    const membership = await svc.removeMember(actorFor(req, team.companyId), team.id, req.params.agentId as string);
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: team.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "org_team.member_removed",
      entityType: "org_team",
      entityId: team.id,
      details: { agentId: req.params.agentId },
    });
    res.json(membership);
  });

  router.post("/org-teams/:id/objectives", validate(addOrgTeamObjectiveSchema), async (req, res) => {
    const team = await loadTeam(req, req.params.id as string);
    const objective = await svc.addObjective(actorFor(req, team.companyId), team.id, req.body.goalId);
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: team.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "org_team.objective_added",
      entityType: "org_team",
      entityId: team.id,
      details: { goalId: req.body.goalId },
    });
    res.status(201).json(objective);
  });

  router.post("/org-teams/:id/projects", validate(linkOrgTeamProjectSchema), async (req, res) => {
    const team = await loadTeam(req, req.params.id as string);
    const link = await svc.linkProject(actorFor(req, team.companyId), team.id, req.body.projectId);
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: team.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "org_team.project_linked",
      entityType: "org_team",
      entityId: team.id,
      details: { projectId: req.body.projectId },
    });
    res.status(201).json(link);
  });

  router.post("/org-teams/:id/responsibilities", validate(linkOrgTeamResponsibilitySchema), async (req, res) => {
    const team = await loadTeam(req, req.params.id as string);
    const link = await svc.linkResponsibility(actorFor(req, team.companyId), team.id, req.body.responsibilityId);
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: team.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "org_team.responsibility_linked",
      entityType: "org_team",
      entityId: team.id,
      details: { responsibilityId: req.body.responsibilityId },
    });
    res.status(201).json(link);
  });

  router.delete("/org-teams/:id/responsibilities/:responsibilityId", async (req, res) => {
    const team = await loadTeam(req, req.params.id as string);
    const removed = await svc.unlinkResponsibility(
      actorFor(req, team.companyId),
      team.id,
      req.params.responsibilityId as string,
    );
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId: team.companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      action: "org_team.responsibility_unlinked",
      entityType: "org_team",
      entityId: team.id,
      details: { responsibilityId: req.params.responsibilityId },
    });
    res.json(removed);
  });

  return router;
}
