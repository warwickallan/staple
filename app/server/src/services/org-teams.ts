import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, notInArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  agents,
  channels,
  goals,
  issues,
  orgTeamMembers,
  orgTeamObjectives,
  orgTeamProjects,
  orgTeams,
  projects,
} from "@paperclipai/db";
import { conflict, forbidden, notFound, unprocessable } from "../errors.js";

const CLOSED_ISSUE_STATUSES = ["done", "cancelled"];

export type OrgTeamActor =
  | { kind: "board"; companyId: string; userId: string }
  | { kind: "agent"; companyId: string; agentId: string };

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
  items: WorkloadItem[];
};

export type OrgTeamRepository = {
  agentInCompany(companyId: string, agentId: string): Promise<boolean>;
  goalInCompany(companyId: string, goalId: string): Promise<boolean>;
  projectInCompany(companyId: string, projectId: string): Promise<boolean>;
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
  openIssues(companyId: string, projectIds: string[]): Promise<WorkloadItem[]>;
  listTeams(companyId: string): Promise<OrgTeamRecord[]>;
  teamsForAgent(companyId: string, agentId: string): Promise<OrgTeamRecord[]>;
};

export type MemoryOrgTeamSeed = {
  agents: { companyId: string; id: string }[];
  goals: { companyId: string; id: string }[];
  projects: { companyId: string; id: string }[];
  channels: { companyId: string; id: string }[];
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

function has(rows: { companyId: string; id: string }[], companyId: string, id: string) {
  return rows.some((row) => row.companyId === companyId && row.id === id);
}

export function createMemoryOrgTeamRepository(seed: MemoryOrgTeamSeed): OrgTeamRepository {
  const teams = new Map<string, OrgTeamRecord>();
  const members: { teamId: string; companyId: string; agentId: string }[] = [];
  const objectives: { teamId: string; companyId: string; goalId: string }[] = [];
  const links: { teamId: string; companyId: string; projectId: string }[] = [];

  return {
    agentInCompany: async (companyId, agentId) => has(seed.agents, companyId, agentId),
    goalInCompany: async (companyId, goalId) => has(seed.goals, companyId, goalId),
    projectInCompany: async (companyId, projectId) => has(seed.projects, companyId, projectId),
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
    openIssues: async (companyId, projectIds) => {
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

async function workload(repo: OrgTeamRepository, team: OrgTeamRecord): Promise<OrgTeamWorkload> {
  const [memberAgentIds, objectiveIds, projectIds] = await Promise.all([
    repo.memberIds(team.id),
    repo.objectiveIds(team.id),
    repo.projectIds(team.id),
  ]);
  const items = await repo.openIssues(team.companyId, projectIds);
  return {
    ...team,
    memberAgentIds: [...memberAgentIds].sort(),
    objectives: [...objectiveIds].sort().map((goalId) => ({ goalId })),
    projectIds,
    items,
  };
}

export function orgTeamService(repo: OrgTeamRepository) {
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

    workload: async (actor: OrgTeamActor, teamId: string) => {
      const team = await requireTeam(repo, actor, teamId);
      await assertMember(repo, actor, team);
      return workload(repo, team);
    },
  };
}
