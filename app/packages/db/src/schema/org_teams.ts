import { index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { agents } from "./agents.js";
import { channels } from "./channels.js";
import { companies } from "./companies.js";
import { goals } from "./goals.js";
import { projects } from "./projects.js";
import { responsibilities } from "./responsibilities.js";

/** An organizational team. A chat channel is optional and is not the team. */
export const orgTeams = pgTable(
  "org_teams",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    leadAgentId: uuid("lead_agent_id").notNull().references(() => agents.id),
    channelId: uuid("channel_id").references(() => channels.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyIdx: index("org_teams_company_idx").on(table.companyId),
    leadIdx: index("org_teams_lead_idx").on(table.leadAgentId),
  }),
);

/** An agent may belong to more than one team. The lead is also a member. */
export const orgTeamMembers = pgTable(
  "org_team_members",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    teamId: uuid("team_id").notNull().references(() => orgTeams.id, { onDelete: "cascade" }),
    agentId: uuid("agent_id").notNull().references(() => agents.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    teamAgentUq: uniqueIndex("org_team_members_team_agent_uq").on(table.teamId, table.agentId),
    agentIdx: index("org_team_members_company_agent_idx").on(table.companyId, table.agentId),
  }),
);

/** Objectives are existing goals, not a second copy of the text. */
export const orgTeamObjectives = pgTable(
  "org_team_objectives",
  {
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    teamId: uuid("team_id").notNull().references(() => orgTeams.id, { onDelete: "cascade" }),
    goalId: uuid("goal_id").notNull().references(() => goals.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: uniqueIndex("org_team_objectives_team_goal_uq").on(table.teamId, table.goalId),
  }),
);

/** Workload is the open issues on the projects linked here. */
export const orgTeamProjects = pgTable(
  "org_team_projects",
  {
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    teamId: uuid("team_id").notNull().references(() => orgTeams.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: uniqueIndex("org_team_projects_team_project_uq").on(table.teamId, table.projectId),
  }),
);

/** Responsibilities linked to a team reuse existing rows and their bars/measures. */
export const orgTeamResponsibilities = pgTable(
  "org_team_responsibilities",
  {
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    teamId: uuid("team_id").notNull().references(() => orgTeams.id, { onDelete: "cascade" }),
    responsibilityId: uuid("responsibility_id")
      .notNull()
      .references(() => responsibilities.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /** The owner who consented to the link; a link only shows while this is still the responsibility's owner. */
    linkedByUserId: text("linked_by_user_id"),
  },
  (table) => ({
    teamResponsibilityUq: uniqueIndex("org_team_responsibilities_team_responsibility_uq").on(
      table.teamId,
      table.responsibilityId,
    ),
    companyIdx: index("org_team_responsibilities_company_idx").on(table.companyId),
  }),
);
