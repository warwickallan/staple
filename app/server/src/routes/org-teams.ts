import { Router } from "express";
import type { Request } from "express";
import type { Db } from "@paperclipai/db";
import {
  addOrgTeamMemberSchema,
  addOrgTeamObjectiveSchema,
  createOrgTeamSchema,
  isUuidLike,
  linkOrgTeamProjectSchema,
  linkOrgTeamResponsibilitySchema,
  setOrgTeamChannelSchema,
} from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { badRequest, forbidden, notFound } from "../errors.js";
import { accessService } from "../services/access.js";
import { logActivity } from "../services/activity-log.js";
import { authorizationDeniedDetails, issueReadSqlCondition } from "../services/authorization.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { orgTeamDbRepository, orgTeamService, type OrgTeamActor } from "../services/org-teams.js";
import { responsibilitiesDisabledError } from "../services/responsibilities-disabled.js";
import { AGENT_PERSON_RULE, agentActsForResponsibilityOwner, agentPersonInCompany } from "./agent-person-authz.js";
import { assertBoard, assertCompanyAccess, getActorInfo, hasCompanyAccess } from "./authz.js";

function actorFor(
  req: Request,
  companyId: string,
  extras: { actingForUserId?: string | null; hasCompanyScopeRead?: boolean } = {},
): OrgTeamActor {
  if (req.actor.type === "agent") {
    if (!req.actor.agentId) throw forbidden("Agent access required");
    return {
      kind: "agent",
      companyId,
      agentId: req.actor.agentId,
      ...(extras.actingForUserId !== undefined ? { actingForUserId: extras.actingForUserId } : {}),
      ...(extras.hasCompanyScopeRead !== undefined ? { hasCompanyScopeRead: extras.hasCompanyScopeRead } : {}),
    };
  }
  if (req.actor.type === "board") {
    return { kind: "board", companyId, userId: req.actor.userId ?? "" };
  }
  throw forbidden("Board or agent access required");
}

export function orgTeamRoutes(db: Db) {
  const router = Router();
  const access = accessService(db);
  const settings = instanceSettingsService(db);

  async function isResponsibilitiesEnabled(): Promise<boolean> {
    const experimental = await settings.getExperimental();
    return experimental.enableResponsibilities === true;
  }

  async function assertResponsibilitiesEnabled() {
    if (!(await isResponsibilitiesEnabled())) throw responsibilitiesDisabledError();
  }

  async function assertAgentCompanyScope(req: Request, companyId: string) {
    if (req.actor.type !== "agent") return;
    const decision = await access.decide({
      actor: req.actor,
      action: "company_scope:read",
      resource: { type: "company", companyId },
    });
    if (!decision.allowed) {
      throw forbidden(
        "Responsibilities are outside this agent's authorization boundary",
        authorizationDeniedDetails(decision),
      );
    }
  }

  async function actingPersonUserId(req: Request, companyId: string): Promise<string | null> {
    if (req.actor.type !== "agent") return null;
    const person = await agentPersonInCompany(db, req, companyId);
    if (!person) return null;
    if (req.actor.authorizingUserId && req.actor.authorizingUserId !== person.userId) return null;
    return person.userId;
  }

  const svc = orgTeamService(orgTeamDbRepository(db), {
    responsibilitiesEnabled: isResponsibilitiesEnabled,
  });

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
    const baseActor = actorFor(req, team.companyId);
    const hasCompanyScopeRead = baseActor.kind === "agent"
      ? (await access.decide({
          actor: req.actor,
          action: "company_scope:read",
          resource: { type: "company", companyId: team.companyId },
        })).allowed
      : true;
    // Team membership never widens task privacy (#13). A viewer denied issue:read in this company gets no
    // task items at all; everyone else gets only the items their own read condition allows.
    const canReadIssues = (await access.decide({
      actor: req.actor,
      action: "issue:read",
      resource: { type: "issue", companyId: team.companyId },
    })).allowed;
    res.json(await svc.workload(
      baseActor.kind === "agent" ? { ...baseActor, hasCompanyScopeRead } : baseActor,
      team.id,
      canReadIssues
        ? { issueReadCondition: await issueReadSqlCondition(db, req.actor) }
        : { issueReadDenied: true },
    ));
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
    await assertResponsibilitiesEnabled();
    const team = await loadTeam(req, req.params.id as string);
    await assertAgentCompanyScope(req, team.companyId);
    let actingForUserId: string | null = null;
    if (req.actor.type === "board") {
      if (!req.actor.userId) {
        throw forbidden("Only the person who owns this responsibility can link it to a team");
      }
    } else if (req.actor.type === "agent") {
      actingForUserId = await actingPersonUserId(req, team.companyId);
      if (!actingForUserId) {
        throw forbidden(
          `Only the person who owns this responsibility can link it to a team, and this agent's run does not act for such a person. ${AGENT_PERSON_RULE}.`,
        );
      }
    }
    const link = await svc.linkResponsibility(
      actorFor(req, team.companyId, { actingForUserId, hasCompanyScopeRead: true }),
      team.id,
      req.body.responsibilityId,
      {
        canLinkForOwner: async (ownerUserId) => {
          if (req.actor.type === "board") return req.actor.userId === ownerUserId;
          return Boolean(await agentActsForResponsibilityOwner(db, req, team.companyId, ownerUserId));
        },
      },
    );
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
    await assertResponsibilitiesEnabled();
    const team = await loadTeam(req, req.params.id as string);
    const responsibilityId = req.params.responsibilityId as string;
    if (responsibilityId !== responsibilityId.trim() || !isUuidLike(responsibilityId)) {
      throw badRequest("Invalid responsibility ID");
    }
    await assertAgentCompanyScope(req, team.companyId);
    let actingForUserId: string | null = null;
    if (req.actor.type === "agent" && req.actor.agentId !== team.leadAgentId) {
      actingForUserId = await actingPersonUserId(req, team.companyId);
      if (!actingForUserId) {
        throw forbidden(
          `Only the responsibility owner, team lead, or board can unlink a responsibility from a team. ${AGENT_PERSON_RULE}.`,
        );
      }
    }
    const removed = await svc.unlinkResponsibility(
      actorFor(req, team.companyId, { actingForUserId, hasCompanyScopeRead: true }),
      team.id,
      responsibilityId,
      {
        canUnlinkForOwner: async (ownerUserId) => {
          if (req.actor.type === "board") return true;
          if (req.actor.type === "agent" && req.actor.agentId === team.leadAgentId) return true;
          return Boolean(await agentActsForResponsibilityOwner(db, req, team.companyId, ownerUserId));
        },
      },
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
      details: { responsibilityId },
    });
    res.json(removed);
  });

  return router;
}
