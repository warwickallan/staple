import { LOW_TRUST_REVIEW_PRESET, type PermissionKey } from "@paperclipai/shared";

/** Direct grants for newly activated standard agents. Existing agents are not backfilled. */
export const NEW_STANDARD_AGENT_DEFAULT_GRANT_KEYS = [
  "agents:read",
  "agents:configure",
  "agents:suggest-changes",
  "skills:create",
  "skills:suggest-changes",
  "tools:manage_connections",
  "tools:manage_profiles",
  "tools:view_audit",
  "audit:view_agent_actions",
  "tools:use",
  "tools:manage_runtime",
  "inbox:manage",
  "tasks:assign",
  "tasks:assign_scope",
  "tasks:manage_active_checkouts",
] as const satisfies readonly PermissionKey[];

export function newStandardAgentGrantScope(
  permissionKey: PermissionKey,
  agentId: string,
): Record<string, unknown> | null {
  // Same reporting subtree as task assignment. A null scope is company-wide,
  // and that stays reserved for a grant an operator saved.
  if (permissionKey === "tasks:assign_scope" || permissionKey === "tasks:manage_active_checkouts") {
    return { subtreeRootAgentId: agentId };
  }
  if (permissionKey === "inbox:manage") return { responsibleUserOnly: true };
  return null;
}

export type NormalizedAgentPermissions = Record<string, unknown> & {
  canCreateAgents: boolean;
  canCreateSkills: boolean;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Mirrors the agent-source low-trust markers consumed by
 * resolveCoreTrustPreset: the low-trust review preset (top-level or inside
 * authorizationPolicy) or a low-trust boundary. Defaults must never grant
 * agent-creation authority to a low-trust agent.
 */
export function permissionsImplyLowTrust(permissions: unknown): boolean {
  const record = asRecord(permissions);
  if (!record) return false;
  const authorizationPolicy = asRecord(record.authorizationPolicy);
  return (
    record.trustPreset === LOW_TRUST_REVIEW_PRESET ||
    authorizationPolicy?.trustPreset === LOW_TRUST_REVIEW_PRESET ||
    asRecord(record.reviewPreset)?.id === LOW_TRUST_REVIEW_PRESET ||
    asRecord(authorizationPolicy?.reviewPreset)?.id === LOW_TRUST_REVIEW_PRESET ||
    asRecord(authorizationPolicy?.trustBoundary) !== null
  );
}

export function defaultAgentPermissions(): NormalizedAgentPermissions {
  return {
    canCreateAgents: false,
    canCreateSkills: true,
  };
}

/**
 * Records who turned off a CEO's hiring through the permissions control.
 * Legacy packages also preserve this record when exporting or restoring a seat.
 */
export const CEO_HIRING_DENIAL_KEY = "ceoHiringDeniedBy";
export type CeoHiringDenial = { actorType: "user" | "agent"; actorId: string | null; at: string };

export function ceoHiringDenial(permissions: unknown): CeoHiringDenial | null {
  const denial = asRecord(asRecord(permissions)?.[CEO_HIRING_DENIAL_KEY]);
  return denial && (denial.actorType === "user" || denial.actorType === "agent") && typeof denial.at === "string"
    ? { actorType: denial.actorType, actorId: typeof denial.actorId === "string" ? denial.actorId : null, at: denial.at }
    : null;
}

export function normalizeAgentPermissions(permissions: unknown): NormalizedAgentPermissions {
  const defaults = defaultAgentPermissions();
  const record = asRecord(permissions);
  if (!record) {
    return defaults;
  }

  const { [CEO_HIRING_DENIAL_KEY]: _denial, ...rest } = record;
  const denial = ceoHiringDenial(record);
  const canCreateAgents = record.canCreateAgents === true;
  return {
    ...rest,
    ...(canCreateAgents === false && denial ? { [CEO_HIRING_DENIAL_KEY]: denial } : {}),
    canCreateAgents,
    canCreateSkills:
      typeof record.canCreateSkills === "boolean"
        ? record.canCreateSkills
        : defaults.canCreateSkills,
  };
}
