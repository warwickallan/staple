import { z } from "zod";

export const createOrgTeamSchema = z.object({
  name: z.string().trim().min(1),
  leadAgentId: z.string().uuid(),
  channelId: z.string().uuid().nullable().optional(),
});

export type CreateOrgTeam = z.infer<typeof createOrgTeamSchema>;

export const setOrgTeamChannelSchema = z.object({
  channelId: z.string().uuid().nullable(),
});

export type SetOrgTeamChannel = z.infer<typeof setOrgTeamChannelSchema>;

export const addOrgTeamMemberSchema = z.object({
  agentId: z.string().uuid(),
});

export type AddOrgTeamMember = z.infer<typeof addOrgTeamMemberSchema>;

export const addOrgTeamObjectiveSchema = z.object({
  goalId: z.string().uuid(),
});

export type AddOrgTeamObjective = z.infer<typeof addOrgTeamObjectiveSchema>;

export const linkOrgTeamProjectSchema = z.object({
  projectId: z.string().uuid(),
});

export type LinkOrgTeamProject = z.infer<typeof linkOrgTeamProjectSchema>;

export const linkOrgTeamResponsibilitySchema = z.object({
  responsibilityId: z.string().uuid(),
});

export type LinkOrgTeamResponsibility = z.infer<typeof linkOrgTeamResponsibilitySchema>;
