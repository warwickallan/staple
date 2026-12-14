export type TeamResponsibilityActor =
  | { kind: "board"; userId: string }
  | {
      kind: "agent";
      agentId: string;
      actingForUserId?: string | null;
      hasCompanyScopeRead?: boolean;
    };

export type TeamResponsibilityDecision =
  | { allowed: true }
  | { allowed: false; message: string };

export type TeamResponsibilityUnlinkAttemptDecision =
  | { allowed: true; isBoardOrLead: boolean }
  | { allowed: false; message: string };

const STRICT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isStrictUuid(value: string): boolean {
  return STRICT_UUID_RE.test(value);
}

/**
 * Linked team responsibilities are visible only while `enableResponsibilities` is
 * on and the reader is not a low-trust / restricted-scope agent.
 */
export function canReadTeamLinkedResponsibilities(input: {
  responsibilitiesEnabled: boolean;
  actor: TeamResponsibilityActor;
  agentImpliesLowTrust: boolean;
}): boolean {
  if (!input.responsibilitiesEnabled) return false;
  if (input.actor.kind === "board") return true;
  if (input.actor.hasCompanyScopeRead === false || input.agentImpliesLowTrust) return false;
  return true;
}

/**
 * Pre-lookup check for linking a responsibility to a team: rejects restricted
 * agents and agents not acting for any person before querying `responsibilities`.
 */
export function evaluateTeamResponsibilityLinkAttempt(input: {
  actor: TeamResponsibilityActor;
  agentImpliesLowTrust: boolean;
}): TeamResponsibilityDecision {
  if (input.actor.kind === "board") {
    return input.actor.userId
      ? { allowed: true }
      : { allowed: false, message: "Only the person who owns this responsibility can link it to a team" };
  }
  if (input.actor.hasCompanyScopeRead === false || input.agentImpliesLowTrust) {
    return { allowed: false, message: "Responsibilities are outside this agent's authorization boundary" };
  }
  if (!input.actor.actingForUserId) {
    return { allowed: false, message: "Only the person who owns this responsibility can link it to a team" };
  }
  return { allowed: true };
}

/**
 * Consent check for linking a responsibility to a team: only the responsibility
 * owner (matching board user or directed agent acting for that owner) may link.
 */
export function evaluateTeamResponsibilityLink(input: {
  actor: TeamResponsibilityActor;
  responsibilityOwnerUserId: string;
  agentImpliesLowTrust: boolean;
  canActForOwner?: boolean;
}): TeamResponsibilityDecision {
  const attempt = evaluateTeamResponsibilityLinkAttempt({
    actor: input.actor,
    agentImpliesLowTrust: input.agentImpliesLowTrust,
  });
  if (!attempt.allowed) return attempt;
  const allowed = input.canActForOwner ?? (
    input.actor.kind === "board"
      ? input.actor.userId === input.responsibilityOwnerUserId
      : input.actor.actingForUserId === input.responsibilityOwnerUserId
  );
  return allowed
    ? { allowed: true }
    : { allowed: false, message: "Only the person who owns this responsibility can link it to a team" };
}

/**
 * Pre-lookup check for unlinking: board and standard-scope team leads may
 * always proceed; non-lead agents must act for a person and pass company scope.
 */
export function evaluateTeamResponsibilityUnlinkAttempt(input: {
  actor: TeamResponsibilityActor;
  teamLeadAgentId: string;
  agentImpliesLowTrust: boolean;
}): TeamResponsibilityUnlinkAttemptDecision {
  if (input.actor.kind === "board") return { allowed: true, isBoardOrLead: true };
  if (input.actor.hasCompanyScopeRead === false || input.agentImpliesLowTrust) {
    return { allowed: false, message: "Responsibilities are outside this agent's authorization boundary" };
  }
  const isLead = input.actor.agentId === input.teamLeadAgentId;
  if (!isLead && !input.actor.actingForUserId) {
    return { allowed: false, message: "Only the responsibility owner, team lead, or board can unlink a responsibility from a team" };
  }
  return { allowed: true, isBoardOrLead: isLead };
}

/**
 * Authorizes unlinking a responsibility from a team for the owner, team lead,
 * or board, without revealing link/existence status to non-owner non-lead agents.
 */
export function evaluateTeamResponsibilityUnlink(input: {
  actor: TeamResponsibilityActor;
  teamLeadAgentId: string;
  responsibilityOwnerUserId: string | null;
  agentImpliesLowTrust: boolean;
  canActForOwner?: boolean;
}): TeamResponsibilityDecision {
  const attempt = evaluateTeamResponsibilityUnlinkAttempt({
    actor: input.actor,
    teamLeadAgentId: input.teamLeadAgentId,
    agentImpliesLowTrust: input.agentImpliesLowTrust,
  });
  if (!attempt.allowed) return attempt;
  if (attempt.isBoardOrLead) return { allowed: true };
  const allowedByOwner = input.responsibilityOwnerUserId
    ? (input.canActForOwner ?? (input.actor.kind === "agent" && input.actor.actingForUserId === input.responsibilityOwnerUserId))
    : false;
  return allowedByOwner
    ? { allowed: true }
    : { allowed: false, message: "Only the responsibility owner, team lead, or board can unlink a responsibility from a team" };
}
