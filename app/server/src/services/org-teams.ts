import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNotNull, notInArray, sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents,
  channels,
  goals,
  issues,
  orgTeamMembers,
  orgTeamObjectives,
  orgTeamProjects,
  orgTeamResponsibilities,
  orgTeams,
  projects,
  responsibilities,
  responsibilityLinks,
} from "@paperclipai/db";
import { conflict, forbidden, notFound, unprocessable } from "../errors.js";
import { permissionsImplyLowTrust } from "../lib/agent-permissions.js";
import {
  canReadTeamLinkedResponsibilities,
  evaluateTeamResponsibilityLink,
  evaluateTeamResponsibilityLinkAttempt,
  evaluateTeamResponsibilityUnlink,
  evaluateTeamResponsibilityUnlinkAttempt,
} from "./org-team-responsibility-policy.js";
import { responsibilitiesDisabledError } from "./responsibilities-disabled.js";

const CLOSED_ISSUE_STATUSES = ["done", "cancelled"];
const RESPONSIBILITY_AT_RISK_THRESHOLD = 0.75;
const ANY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type OrgTeamResponsibilityHealth = "on_track" | "at_risk" | "behind" | "not_measured";

export type OrgTeamResponsibilitySummary = {
  id: string;
  title: string;
  status: string;
  health: OrgTeamResponsibilityHealth;
  healthOverride: string | null;
  metricKind: string | null;
  metricName: string | null;
  metricUnit: string | null;
  metricDirection: string | null;
  metricTarget: number | null;
  metricLow: number | null;
  metricHigh: number | null;
  metricCurrent: number | null;
  linkedRoutineCount: number;
};

export type OrgTeamActor =
  | { kind: "board"; companyId: string; userId: string }
  | {
      kind: "agent";
      companyId: string;
      agentId: string;
      actingForUserId?: string | null;
      hasCompanyScopeRead?: boolean;
    };

export type OrgTeamResponsibilityRef = {
  id: string;
  companyId: string;
  ownerUserId: string;
};

export type OrgTeamServiceOptions = {
  responsibilitiesEnabled?: () => boolean | Promise<boolean>;
};

export type OrgTeamRecord = {
  id: string;
  companyId: string;
  name: string;
  leadAgentId: string;
  channelId: string | null;
};

export type WorkloadItem = {
  id: string;
  title: string;
  status: string;
  projectId: string;
  assigneeAgentId: string | null;
};

export type OrgTeamWorkload = OrgTeamRecord & {
  memberAgentIds: string[];
  objectives: { goalId: string }[];
  projectIds: string[];
  responsibilities: OrgTeamResponsibilitySummary[];
  items: WorkloadItem[];
};

export type OrgTeamRepository = {
  agentInCompany(companyId: string, agentId: string): Promise<boolean>;
  isLowTrustAgent(companyId: string, agentId: string): Promise<boolean>;
  goalInCompany(companyId: string, goalId: string): Promise<boolean>;
  projectInCompany(companyId: string, projectId: string): Promise<boolean>;
  findResponsibility(companyId: string, responsibilityId: string): Promise<OrgTeamResponsibilityRef | null>;
  channelInCompany(companyId: string, channelId: string): Promise<boolean>;
  createTeam(team: OrgTeamRecord): Promise<void>;
  getTeam(id: string): Promise<OrgTeamRecord | null>;
  setChannel(id: string, channelId: string | null): Promise<void>;
  insertMember(teamId: string, companyId: string, agentId: string): Promise<boolean>;
  deleteMember(teamId: string, agentId: string): Promise<boolean>;
  memberIds(teamId: string): Promise<string[]>;
  addObjective(teamId: string, companyId: string, goalId: string): Promise<boolean>;
  objectiveIds(teamId: string): Promise<string[]>;
  linkProject(teamId: string, companyId: string, projectId: string): Promise<boolean>;
  projectIds(teamId: string): Promise<string[]>;
  /**
   * Links with the consenting owner recorded. Existing links are backfilled from the responsibility's current owner;
   * links whose owner later changes are hidden until the new owner re-links. A re-link by a different owner
   * refreshes the recorded linker (true); the same owner again is a duplicate (false).
   */
  linkResponsibility(
    teamId: string,
    companyId: string,
    responsibilityId: string,
    linkedByUserId: string,
  ): Promise<boolean>;
  unlinkResponsibility(teamId: string, responsibilityId: string): Promise<boolean>;
  linkedResponsibilities(companyId: string, teamId: string): Promise<OrgTeamResponsibilitySummary[]>;
  /** Open issues on the team's projects. `readCondition` is the viewer's issueReadSqlCondition, so a team view never
   * shows a task the viewer couldn't read elsewhere (private agent-created tasks, #13). */
  openIssues(companyId: string, projectIds: string[], readCondition?: SQL<boolean>): Promise<WorkloadItem[]>;
  listTeams(companyId: string): Promise<OrgTeamRecord[]>;
  teamsForAgent(companyId: string, agentId: string): Promise<OrgTeamRecord[]>;
};

export type MemoryOrgTeamResponsibilitySeed = {
  id: string;
  companyId: string;
  ownerUserId?: string;
  title: string;
  status: string;
  metricKind?: string | null;
  metricName?: string | null;
  metricUnit?: string | null;
  metricDirection?: string | null;
  metricTarget?: number | null;
  metricLow?: number | null;
  metricHigh?: number | null;
  metricCurrent?: number | null;
  healthOverride?: string | null;
};

export type MemoryOrgTeamResponsibilityLinkSeed = {
  companyId: string;
  responsibilityId: string;
  routineId?: string | null;
  projectId?: string | null;
  issueId?: string | null;
  skillId?: string | null;
};

export type MemoryOrgTeamSeed = {
  agents: { companyId: string; id: string; permissions?: Record<string, unknown> }[];
  goals: { companyId: string; id: string }[];
  projects: { companyId: string; id: string }[];
  channels: { companyId: string; id: string }[];
  responsibilities?: MemoryOrgTeamResponsibilitySeed[];
  responsibilityLinks?: MemoryOrgTeamResponsibilityLinkSeed[];
  issues: {
    id: string;
    companyId: string;
    projectId: string | null;
    assigneeAgentId: string | null;
    title: string;
    status: string;
    createdAt: string;
  }[];
};

function numberOrNull(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function deriveResponsibilityHealth(row: {
  metricKind: string | null;
  metricName: string | null;
  metricUnit: string | null;
  metricDirection: string | null;
  metricTarget: number | null;
  metricLow: number | null;
  metricHigh: number | null;
  metricCurrent: number | null;
  healthOverride: string | null;
}): OrgTeamResponsibilityHealth {
  if (row.healthOverride === "behind" || row.healthOverride === "at_risk" || row.healthOverride === "on_track") {
    return row.healthOverride;
  }
  const current = row.metricCurrent;
  if (!row.metricName?.trim() || current === null || !Number.isFinite(current)) {
    return "not_measured";
  }
  const kind = row.metricKind === "volume" || row.metricKind === "percentage" || row.metricKind === "yes_no" || row.metricKind === "range"
    ? row.metricKind
    : row.metricUnit?.trim() === "%" ? "percentage" : "volume";

  let attainment: number | null = null;
  if (kind === "yes_no") {
    attainment = current === 1 ? 1 : 0;
  } else if (kind === "range") {
    const low = row.metricLow;
    const high = row.metricHigh;
    if (low !== null && high !== null && high > low) {
      if (current >= low && current <= high) {
        attainment = 1;
      } else {
        const distance = current < low ? low - current : current - high;
        attainment = round4(Math.max(0, 1 - distance / (high - low)));
      }
    }
  } else {
    const target = row.metricTarget;
    if (target !== null && Number.isFinite(target)) {
      if (row.metricDirection === "at_most") {
        attainment = round4(target > 0 && current > 0 ? target / current : current <= target ? 1 : 0);
      } else {
        attainment = round4(target > 0 ? Math.max(0, current / target) : current >= target ? 1 : 0);
      }
    }
  }

  if (attainment === null) return "not_measured";
  if (attainment >= 1) return "on_track";
  if (attainment >= RESPONSIBILITY_AT_RISK_THRESHOLD) return "at_risk";
  return "behind";
}

function has(rows: { companyId: string; id: string }[], companyId: string, id: string) {
  return rows.some((row) => row.companyId === companyId && row.id === id);
}

export function createMemoryOrgTeamRepository(seed: MemoryOrgTeamSeed): OrgTeamRepository {
  const teams = new Map<string, OrgTeamRecord>();
  const members: { teamId: string; companyId: string; agentId: string }[] = [];
  const objectives: { teamId: string; companyId: string; goalId: string }[] = [];
  const links: { teamId: string; companyId: string; projectId: string }[] = [];
  const teamResponsibilities: {
    teamId: string;
    companyId: string;
    responsibilityId: string;
    linkedByUserId: string | null;
  }[] = [];

  return {
    agentInCompany: async (companyId, agentId) => has(seed.agents, companyId, agentId),
    isLowTrustAgent: async (companyId, agentId) => {
      const agent = seed.agents.find((row) => row.companyId === companyId && row.id === agentId);
      return agent ? permissionsImplyLowTrust(agent.permissions) : false;
    },
    goalInCompany: async (companyId, goalId) => has(seed.goals, companyId, goalId),
    projectInCompany: async (companyId, projectId) => has(seed.projects, companyId, projectId),
    findResponsibility: async (companyId, responsibilityId) => {
      const row = (seed.responsibilities ?? []).find(
        (candidate) => candidate.companyId === companyId && candidate.id === responsibilityId,
      );
      return row ? { id: row.id, companyId: row.companyId, ownerUserId: row.ownerUserId ?? "" } : null;
    },
    channelInCompany: async (companyId, channelId) => has(seed.channels, companyId, channelId),
    createTeam: async (team) => {
      teams.set(team.id, { ...team });
      members.push({ teamId: team.id, companyId: team.companyId, agentId: team.leadAgentId });
    },
    getTeam: async (id) => {
      const team = teams.get(id);
      return team ? { ...team } : null;
    },
    setChannel: async (id, channelId) => {
      const team = teams.get(id);
      if (team) team.channelId = channelId;
    },
    insertMember: async (teamId, companyId, agentId) => {
      if (members.some((member) => member.teamId === teamId && member.agentId === agentId)) return false;
      members.push({ teamId, companyId, agentId });
      return true;
    },
    deleteMember: async (teamId, agentId) => {
      const index = members.findIndex((member) => member.teamId === teamId && member.agentId === agentId);
      if (index < 0) return false;
      members.splice(index, 1);
      return true;
    },
    memberIds: async (teamId) => members.filter((member) => member.teamId === teamId).map((member) => member.agentId),
    addObjective: async (teamId, companyId, goalId) => {
      if (objectives.some((row) => row.teamId === teamId && row.goalId === goalId)) return false;
      objectives.push({ teamId, companyId, goalId });
      return true;
    },
    objectiveIds: async (teamId) => objectives.filter((row) => row.teamId === teamId).map((row) => row.goalId),
    linkProject: async (teamId, companyId, projectId) => {
      if (links.some((row) => row.teamId === teamId && row.projectId === projectId)) return false;
      links.push({ teamId, companyId, projectId });
      return true;
    },
    projectIds: async (teamId) => links.filter((row) => row.teamId === teamId).map((row) => row.projectId),
    linkResponsibility: async (teamId, companyId, responsibilityId, linkedByUserId) => {
      const existing = teamResponsibilities.find(
        (row) => row.teamId === teamId && row.responsibilityId === responsibilityId,
      );
      if (existing) {
        if (existing.linkedByUserId === linkedByUserId) return false;
        existing.linkedByUserId = linkedByUserId;
        return true;
      }
      teamResponsibilities.push({ teamId, companyId, responsibilityId, linkedByUserId });
      return true;
    },
    unlinkResponsibility: async (teamId, responsibilityId) => {
      const index = teamResponsibilities.findIndex(
        (row) => row.teamId === teamId && row.responsibilityId === responsibilityId,
      );
      if (index < 0) return false;
      teamResponsibilities.splice(index, 1);
      return true;
    },
    linkedResponsibilities: async (companyId, teamId) => {
      // Only links the current owner consented to are shown; a null or stale linker is hidden, not deleted.
      const linkedIds = new Set(
        teamResponsibilities
          .filter((row) => {
            if (row.companyId !== companyId || row.teamId !== teamId || row.linkedByUserId === null) return false;
            const owner = (seed.responsibilities ?? []).find(
              (candidate) => candidate.companyId === companyId && candidate.id === row.responsibilityId,
            )?.ownerUserId;
            return owner !== undefined && owner === row.linkedByUserId;
          })
          .map((row) => row.responsibilityId),
      );
      const routineLinks = seed.responsibilityLinks ?? [];
      return (seed.responsibilities ?? [])
        .filter((row) => row.companyId === companyId && linkedIds.has(row.id))
        .sort((left, right) => left.title.localeCompare(right.title) || left.id.localeCompare(right.id))
        .map((row) => {
          const metricKind = row.metricKind ?? null;
          const metricName = row.metricName ?? null;
          const metricUnit = row.metricUnit ?? null;
          const metricDirection = row.metricDirection ?? null;
          const metricTarget = numberOrNull(row.metricTarget);
          const metricLow = numberOrNull(row.metricLow);
          const metricHigh = numberOrNull(row.metricHigh);
          const metricCurrent = numberOrNull(row.metricCurrent);
          const healthOverride = row.healthOverride ?? null;
          const linkedRoutineCount = routineLinks.filter(
            (link) => link.companyId === companyId && link.responsibilityId === row.id && Boolean(link.routineId),
          ).length;
          return {
            id: row.id,
            title: row.title,
            status: row.status,
            health: deriveResponsibilityHealth({
              metricKind,
              metricName,
              metricUnit,
              metricDirection,
              metricTarget,
              metricLow,
              metricHigh,
              metricCurrent,
              healthOverride,
            }),
            healthOverride,
            metricKind,
            metricName,
            metricUnit,
            metricDirection,
            metricTarget,
            metricLow,
            metricHigh,
            metricCurrent,
            linkedRoutineCount,
          };
        });
    },
    openIssues: async (companyId, projectIds) => {
      const allowed = new Set(projectIds);
      return seed.issues
        .filter((issue) =>
          issue.companyId === companyId
          && issue.projectId !== null
          && allowed.has(issue.projectId)
          && !CLOSED_ISSUE_STATUSES.includes(issue.status))
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id))
        .map((issue) => ({
          id: issue.id,
          title: issue.title,
          status: issue.status,
          projectId: issue.projectId as string,
          assigneeAgentId: issue.assigneeAgentId,
        }));
    },
    listTeams: async (companyId) => [...teams.values()].filter((team) => team.companyId === companyId).map((team) => ({ ...team })),
    teamsForAgent: async (companyId, agentId) => {
      const ids = new Set(members.filter((member) => member.companyId === companyId && member.agentId === agentId).map((member) => member.teamId));
      return [...teams.values()].filter((team) => ids.has(team.id)).map((team) => ({ ...team }));
    },
  };
}

export function orgTeamDbRepository(db: Db): OrgTeamRepository {
  const teamColumns = {
    id: orgTeams.id,
    companyId: orgTeams.companyId,
    name: orgTeams.name,
    leadAgentId: orgTeams.leadAgentId,
    channelId: orgTeams.channelId,
  };

  return {
    agentInCompany: async (companyId, agentId) => {
      const [row] = await db.select({ id: agents.id }).from(agents)
        .where(and(eq(agents.id, agentId), eq(agents.companyId, companyId)));
      return Boolean(row);
    },
    isLowTrustAgent: async (companyId, agentId) => {
      const [row] = await db.select({ permissions: agents.permissions }).from(agents)
        .where(and(eq(agents.id, agentId), eq(agents.companyId, companyId)));
      return row ? permissionsImplyLowTrust(row.permissions) : false;
    },
    goalInCompany: async (companyId, goalId) => {
      const [row] = await db.select({ id: goals.id }).from(goals)
        .where(and(eq(goals.id, goalId), eq(goals.companyId, companyId)));
      return Boolean(row);
    },
    projectInCompany: async (companyId, projectId) => {
      const [row] = await db.select({ id: projects.id }).from(projects)
        .where(and(eq(projects.id, projectId), eq(projects.companyId, companyId)));
      return Boolean(row);
    },
    findResponsibility: async (companyId, responsibilityId) => {
      if (!ANY_UUID_RE.test(responsibilityId)) return null;
      const [row] = await db.select({
        id: responsibilities.id,
        companyId: responsibilities.companyId,
        ownerUserId: responsibilities.ownerUserId,
      }).from(responsibilities)
        .where(and(eq(responsibilities.id, responsibilityId), eq(responsibilities.companyId, companyId)));
      return row ?? null;
    },
    channelInCompany: async (companyId, channelId) => {
      const [row] = await db.select({ id: channels.id }).from(channels)
        .where(and(eq(channels.id, channelId), eq(channels.companyId, companyId)));
      return Boolean(row);
    },
    createTeam: async (team) => {
      await db.transaction(async (tx) => {
        await tx.insert(orgTeams).values(team);
        await tx.insert(orgTeamMembers).values({
          companyId: team.companyId,
          teamId: team.id,
          agentId: team.leadAgentId,
        });
      });
    },
    getTeam: async (id) => {
      const [row] = await db.select(teamColumns).from(orgTeams).where(eq(orgTeams.id, id));
      return row ?? null;
    },
    setChannel: async (id, channelId) => {
      await db.update(orgTeams).set({ channelId, updatedAt: new Date() }).where(eq(orgTeams.id, id));
    },
    insertMember: async (teamId, companyId, agentId) => {
      const inserted = await db.insert(orgTeamMembers).values({ companyId, teamId, agentId })
        .onConflictDoNothing({ target: [orgTeamMembers.teamId, orgTeamMembers.agentId] })
        .returning({ id: orgTeamMembers.id });
      return inserted.length > 0;
    },
    deleteMember: async (teamId, agentId) => {
      const removed = await db.delete(orgTeamMembers)
        .where(and(eq(orgTeamMembers.teamId, teamId), eq(orgTeamMembers.agentId, agentId)))
        .returning({ id: orgTeamMembers.id });
      return removed.length > 0;
    },
    memberIds: async (teamId) => {
      const rows = await db.select({ agentId: orgTeamMembers.agentId }).from(orgTeamMembers)
        .where(eq(orgTeamMembers.teamId, teamId));
      return rows.map((row) => row.agentId);
    },
    addObjective: async (teamId, companyId, goalId) => {
      const inserted = await db.insert(orgTeamObjectives).values({ companyId, teamId, goalId })
        .onConflictDoNothing({ target: [orgTeamObjectives.teamId, orgTeamObjectives.goalId] })
        .returning({ goalId: orgTeamObjectives.goalId });
      return inserted.length > 0;
    },
    objectiveIds: async (teamId) => {
      const rows = await db.select({ goalId: orgTeamObjectives.goalId }).from(orgTeamObjectives)
        .where(eq(orgTeamObjectives.teamId, teamId));
      return rows.map((row) => row.goalId);
    },
    linkProject: async (teamId, companyId, projectId) => {
      const inserted = await db.insert(orgTeamProjects).values({ companyId, teamId, projectId })
        .onConflictDoNothing({ target: [orgTeamProjects.teamId, orgTeamProjects.projectId] })
        .returning({ projectId: orgTeamProjects.projectId });
      return inserted.length > 0;
    },
    projectIds: async (teamId) => {
      const rows = await db.select({ projectId: orgTeamProjects.projectId }).from(orgTeamProjects)
        .where(eq(orgTeamProjects.teamId, teamId));
      return rows.map((row) => row.projectId);
    },
    linkResponsibility: async (teamId, companyId, responsibilityId, linkedByUserId) => {
      const inserted = await db.insert(orgTeamResponsibilities)
        .values({ companyId, teamId, responsibilityId, linkedByUserId })
        .onConflictDoUpdate({
          target: [orgTeamResponsibilities.teamId, orgTeamResponsibilities.responsibilityId],
          set: { linkedByUserId },
          setWhere: sql`${orgTeamResponsibilities.linkedByUserId} is distinct from ${linkedByUserId}`,
        })
        .returning({ responsibilityId: orgTeamResponsibilities.responsibilityId });
      return inserted.length > 0;
    },
    unlinkResponsibility: async (teamId, responsibilityId) => {
      if (!ANY_UUID_RE.test(responsibilityId)) return false;
      const removed = await db.delete(orgTeamResponsibilities)
        .where(and(
          eq(orgTeamResponsibilities.teamId, teamId),
          eq(orgTeamResponsibilities.responsibilityId, responsibilityId),
        ))
        .returning({ responsibilityId: orgTeamResponsibilities.responsibilityId });
      return removed.length > 0;
    },
    linkedResponsibilities: async (companyId, teamId) => {
      const rows = await db.select({
        id: responsibilities.id,
        title: responsibilities.title,
        status: responsibilities.status,
        healthOverride: responsibilities.healthOverride,
        metricKind: responsibilities.metricKind,
        metricName: responsibilities.metricName,
        metricUnit: responsibilities.metricUnit,
        metricDirection: responsibilities.metricDirection,
        metricTarget: responsibilities.metricTarget,
        metricLow: responsibilities.metricLow,
        metricHigh: responsibilities.metricHigh,
        metricCurrent: responsibilities.metricCurrent,
      })
        .from(orgTeamResponsibilities)
        .innerJoin(responsibilities, eq(responsibilities.id, orgTeamResponsibilities.responsibilityId))
        .where(and(
          eq(orgTeamResponsibilities.companyId, companyId),
          eq(orgTeamResponsibilities.teamId, teamId),
          eq(responsibilities.companyId, companyId),
          // Hide links whose owner changed (or that have no recorded linker); unlink still removes them.
          eq(responsibilities.ownerUserId, orgTeamResponsibilities.linkedByUserId),
        ))
        .orderBy(asc(responsibilities.title), asc(responsibilities.id));
      if (rows.length === 0) return [];
      const ids = rows.map((row) => row.id);
      const routineRows = await db.select({
        responsibilityId: responsibilityLinks.responsibilityId,
      })
        .from(responsibilityLinks)
        .where(and(
          eq(responsibilityLinks.companyId, companyId),
          inArray(responsibilityLinks.responsibilityId, ids),
          isNotNull(responsibilityLinks.routineId),
        ));
      const routineCounts = new Map<string, number>();
      for (const link of routineRows) {
        routineCounts.set(link.responsibilityId, (routineCounts.get(link.responsibilityId) ?? 0) + 1);
      }
      return rows.map((row) => {
        const metricTarget = numberOrNull(row.metricTarget);
        const metricLow = numberOrNull(row.metricLow);
        const metricHigh = numberOrNull(row.metricHigh);
        const metricCurrent = numberOrNull(row.metricCurrent);
        const healthOverride = row.healthOverride ?? null;
        return {
          id: row.id,
          title: row.title,
          status: row.status,
          health: deriveResponsibilityHealth({
            metricKind: row.metricKind ?? null,
            metricName: row.metricName ?? null,
            metricUnit: row.metricUnit ?? null,
            metricDirection: row.metricDirection ?? null,
            metricTarget,
            metricLow,
            metricHigh,
            metricCurrent,
            healthOverride,
          }),
          healthOverride,
          metricKind: row.metricKind ?? null,
          metricName: row.metricName ?? null,
          metricUnit: row.metricUnit ?? null,
          metricDirection: row.metricDirection ?? null,
          metricTarget,
          metricLow,
          metricHigh,
          metricCurrent,
          linkedRoutineCount: routineCounts.get(row.id) ?? 0,
        };
      });
    },
    openIssues: async (companyId, projectIds, readCondition) => {
      if (projectIds.length === 0) return [];
      const rows = await db.select({
        id: issues.id,
        title: issues.title,
        status: issues.status,
        projectId: issues.projectId,
        assigneeAgentId: issues.assigneeAgentId,
      }).from(issues).where(and(
        eq(issues.companyId, companyId),
        inArray(issues.projectId, projectIds),
        notInArray(issues.status, CLOSED_ISSUE_STATUSES),
        readCondition,
      )).orderBy(asc(issues.createdAt), asc(issues.id));
      return rows.flatMap((row) => row.projectId ? [{
        id: row.id,
        title: row.title,
        status: row.status,
        projectId: row.projectId,
        assigneeAgentId: row.assigneeAgentId,
      }] : []);
    },
    listTeams: async (companyId) => db.select(teamColumns).from(orgTeams).where(eq(orgTeams.companyId, companyId)),
    teamsForAgent: async (companyId, agentId) => db.select(teamColumns).from(orgTeams)
      .innerJoin(orgTeamMembers, eq(orgTeamMembers.teamId, orgTeams.id))
      .where(and(eq(orgTeams.companyId, companyId), eq(orgTeamMembers.agentId, agentId))),
  };
}

function assertSameCompany(actor: OrgTeamActor, companyId: string) {
  if (actor.companyId !== companyId) throw forbidden("Team is outside this company");
}

async function requireTeam(repo: OrgTeamRepository, actor: OrgTeamActor, teamId: string) {
  const team = await repo.getTeam(teamId);
  if (!team) throw notFound("Team not found");
  assertSameCompany(actor, team.companyId);
  return team;
}

async function assertMember(repo: OrgTeamRepository, actor: OrgTeamActor, team: OrgTeamRecord) {
  if (actor.kind === "board") return;
  const members = await repo.memberIds(team.id);
  if (!members.includes(actor.agentId)) throw forbidden("Team membership required");
}

async function assertLead(actor: OrgTeamActor, team: OrgTeamRecord) {
  if (actor.kind === "board") return;
  if (actor.agentId !== team.leadAgentId) throw forbidden("Team lead access required");
}

async function workload(
  repo: OrgTeamRepository,
  team: OrgTeamRecord,
  actor: OrgTeamActor,
  responsibilitiesEnabled: boolean,
  issueReadCondition?: SQL<boolean>,
  issueReadDenied = false,
): Promise<OrgTeamWorkload> {
  const agentImpliesLowTrust = actor.kind === "agent"
    ? await repo.isLowTrustAgent(team.companyId, actor.agentId)
    : false;
  const includeResponsibilities = canReadTeamLinkedResponsibilities({
    responsibilitiesEnabled,
    actor,
    agentImpliesLowTrust,
  });
  const [memberAgentIds, objectiveIds, projectIds, linkedResponsibilities] = await Promise.all([
    repo.memberIds(team.id),
    repo.objectiveIds(team.id),
    repo.projectIds(team.id),
    includeResponsibilities
      ? repo.linkedResponsibilities(team.companyId, team.id)
      : Promise.resolve([]),
  ]);
  // A viewer without issue:read sees no task ids or titles, whatever the read condition would allow.
  const items = issueReadDenied ? [] : await repo.openIssues(team.companyId, projectIds, issueReadCondition);
  return {
    ...team,
    memberAgentIds: [...memberAgentIds].sort(),
    objectives: [...objectiveIds].sort().map((goalId) => ({ goalId })),
    projectIds,
    responsibilities: linkedResponsibilities,
    items,
  };
}

export function orgTeamService(repo: OrgTeamRepository, opts: OrgTeamServiceOptions = {}) {
  const isResponsibilitiesEnabled = async () => Boolean(await opts.responsibilitiesEnabled?.());

  async function assertResponsibilitiesEnabled() {
    if (!(await isResponsibilitiesEnabled())) throw responsibilitiesDisabledError();
  }

  return {
    find: (teamId: string) => repo.getTeam(teamId),

    list: async (actor: OrgTeamActor) => {
      if (actor.kind === "board") return repo.listTeams(actor.companyId);
      return repo.teamsForAgent(actor.companyId, actor.agentId);
    },

    create: async (
      actor: OrgTeamActor,
      input: { companyId: string; name: string; leadAgentId: string; channelId?: string | null },
    ) => {
      if (actor.kind !== "board") throw forbidden("Board access required");
      assertSameCompany(actor, input.companyId);
      const name = input.name.trim();
      if (!name) throw unprocessable("Team name is required");
      if (!(await repo.agentInCompany(input.companyId, input.leadAgentId))) {
        throw unprocessable("Lead is not an agent in this company");
      }
      const channelId = input.channelId ?? null;
      if (channelId && !(await repo.channelInCompany(input.companyId, channelId))) {
        throw unprocessable("Channel is not in this company");
      }
      const team: OrgTeamRecord = {
        id: randomUUID(),
        companyId: input.companyId,
        name,
        leadAgentId: input.leadAgentId,
        channelId,
      };
      await repo.createTeam(team);
      return team;
    },

    setChannel: async (actor: OrgTeamActor, teamId: string, channelId: string | null) => {
      const team = await requireTeam(repo, actor, teamId);
      await assertLead(actor, team);
      if (channelId && !(await repo.channelInCompany(team.companyId, channelId))) {
        throw unprocessable("Channel is not in this company");
      }
      await repo.setChannel(team.id, channelId);
      return { ...team, channelId };
    },

    addObjective: async (actor: OrgTeamActor, teamId: string, goalId: string) => {
      const team = await requireTeam(repo, actor, teamId);
      await assertLead(actor, team);
      if (!(await repo.goalInCompany(team.companyId, goalId))) {
        throw unprocessable("Goal is not in this company");
      }
      if (!(await repo.addObjective(team.id, team.companyId, goalId))) {
        throw conflict("Objective is already on this team");
      }
      return { teamId: team.id, goalId };
    },

    linkProject: async (actor: OrgTeamActor, teamId: string, projectId: string) => {
      const team = await requireTeam(repo, actor, teamId);
      await assertLead(actor, team);
      if (!(await repo.projectInCompany(team.companyId, projectId))) {
        throw unprocessable("Project is not in this company");
      }
      if (!(await repo.linkProject(team.id, team.companyId, projectId))) {
        throw conflict("Project is already on this team");
      }
      return { teamId: team.id, projectId };
    },

    linkResponsibility: async (
      actor: OrgTeamActor,
      teamId: string,
      responsibilityId: string,
      linkOpts?: { canLinkForOwner?: (ownerUserId: string) => boolean | Promise<boolean> },
    ) => {
      await assertResponsibilitiesEnabled();
      const team = await requireTeam(repo, actor, teamId);
      const agentImpliesLowTrust = actor.kind === "agent"
        ? await repo.isLowTrustAgent(team.companyId, actor.agentId)
        : false;
      const attempt = evaluateTeamResponsibilityLinkAttempt({ actor, agentImpliesLowTrust });
      if (!attempt.allowed) throw forbidden(attempt.message);
      const responsibility = await repo.findResponsibility(team.companyId, responsibilityId);
      if (!responsibility) {
        throw unprocessable("Responsibility is not in this company");
      }
      const canActForOwner = linkOpts?.canLinkForOwner
        ? await linkOpts.canLinkForOwner(responsibility.ownerUserId)
        : undefined;
      const decision = evaluateTeamResponsibilityLink({
        actor,
        responsibilityOwnerUserId: responsibility.ownerUserId,
        agentImpliesLowTrust,
        canActForOwner,
      });
      if (!decision.allowed) throw forbidden(decision.message);
      // Consent is the owner's: a board owner, or an agent acting for the owner, so the linker is always the owner.
      if (!(await repo.linkResponsibility(team.id, team.companyId, responsibilityId, responsibility.ownerUserId))) {
        throw conflict("Responsibility is already on this team");
      }
      return { teamId: team.id, responsibilityId };
    },

    unlinkResponsibility: async (
      actor: OrgTeamActor,
      teamId: string,
      responsibilityId: string,
      unlinkOpts?: { canUnlinkForOwner?: (ownerUserId: string) => boolean | Promise<boolean> },
    ) => {
      await assertResponsibilitiesEnabled();
      const team = await requireTeam(repo, actor, teamId);
      const agentImpliesLowTrust = actor.kind === "agent"
        ? await repo.isLowTrustAgent(team.companyId, actor.agentId)
        : false;
      const attempt = evaluateTeamResponsibilityUnlinkAttempt({
        actor,
        teamLeadAgentId: team.leadAgentId,
        agentImpliesLowTrust,
      });
      if (!attempt.allowed) throw forbidden(attempt.message);
      if (!attempt.isBoardOrLead) {
        const responsibility = await repo.findResponsibility(team.companyId, responsibilityId);
        const canActForOwner = responsibility && unlinkOpts?.canUnlinkForOwner
          ? await unlinkOpts.canUnlinkForOwner(responsibility.ownerUserId)
          : undefined;
        const decision = evaluateTeamResponsibilityUnlink({
          actor,
          teamLeadAgentId: team.leadAgentId,
          responsibilityOwnerUserId: responsibility?.ownerUserId ?? null,
          agentImpliesLowTrust,
          canActForOwner,
        });
        if (!decision.allowed) throw forbidden(decision.message);
      }
      if (!(await repo.unlinkResponsibility(team.id, responsibilityId))) {
        throw notFound("Team responsibility link not found");
      }
      return { teamId: team.id, responsibilityId };
    },

    addMember: async (actor: OrgTeamActor, teamId: string, agentId: string) => {
      const team = await requireTeam(repo, actor, teamId);
      await assertLead(actor, team);
      if (!(await repo.agentInCompany(team.companyId, agentId))) {
        throw unprocessable("Agent is not in this company");
      }
      if (!(await repo.insertMember(team.id, team.companyId, agentId))) {
        throw conflict("Agent is already on this team");
      }
      const memberAgentIds = [...await repo.memberIds(team.id)].sort();
      return { teamId: team.id, memberAgentIds };
    },

    removeMember: async (actor: OrgTeamActor, teamId: string, agentId: string) => {
      const team = await requireTeam(repo, actor, teamId);
      await assertLead(actor, team);
      if (agentId === team.leadAgentId) throw conflict("The lead stays on the team");
      if (!(await repo.deleteMember(team.id, agentId))) throw notFound("Team member not found");
      const memberAgentIds = [...await repo.memberIds(team.id)].sort();
      return { teamId: team.id, memberAgentIds };
    },

    workload: async (
      actor: OrgTeamActor,
      teamId: string,
      opts: { issueReadCondition?: SQL<boolean>; issueReadDenied?: boolean } = {},
    ) => {
      const team = await requireTeam(repo, actor, teamId);
      await assertMember(repo, actor, team);
      return workload(repo, team, actor, await isResponsibilitiesEnabled(), opts.issueReadCondition, opts.issueReadDenied === true);
    },
  };
}
