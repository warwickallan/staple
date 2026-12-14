import type { PermissionKey } from "@paperclipai/shared";

export interface PortableAgentPermissionGrantLike {
  permissionKey: PermissionKey;
  scope?: Record<string, unknown> | null;
}

export interface ResolvedUpdatedAgentGrantChange {
  permissionKey: PermissionKey;
  enabled: boolean;
  scope: Record<string, unknown> | null;
}

export interface ResolveUpdatedAgentGrantsInput {
  role: string;
  permissions: Record<string, unknown> | null | undefined;
  permissionGrants: readonly PortableAgentPermissionGrantLike[] | null | undefined;
  ceoHiringDenied?: boolean;
  lowTrust?: boolean;
}

const PERMISSION_FLAG_TO_GRANT_KEY = [
  { flag: "canCreateAgents", permissionKey: "agents:create" },
  { flag: "canAssignTasks", permissionKey: "tasks:assign" },
] as const satisfies readonly { flag: string; permissionKey: PermissionKey }[];

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Resolves explicit grant additions and revocations for an UPDATE agent import.
 *
 * Legacy boolean flags (`canCreateAgents`, `canAssignTasks`) may only revoke
 * when explicitly `false`; `true` and omitted flags are no-ops so legacy flags
 * never create grants or widen existing scopes. Positive grants come solely
 * from explicit `permissionGrants` entries (which carry `{ permissionKey, scope }`,
 * with any `enabled: false` entries dropped during normalization).
 */
export function resolveUpdatedAgentGrants(
  input: ResolveUpdatedAgentGrantsInput,
): ResolvedUpdatedAgentGrantChange[] {
  const permissions = isPlainRecord(input.permissions) ? input.permissions : null;
  const ceoHiringDenied = input.role === "ceo" && Boolean(input.ceoHiringDenied);
  const lowTrust = Boolean(input.lowTrust);

  const revokedKeys = new Set<PermissionKey>();
  for (const { flag, permissionKey } of PERMISSION_FLAG_TO_GRANT_KEY) {
    if (permissions?.[flag] === false) {
      revokedKeys.add(permissionKey);
    }
  }
  if (ceoHiringDenied) {
    revokedKeys.add("agents:create");
  }

  const changesByKey = new Map<PermissionKey, ResolvedUpdatedAgentGrantChange>();
  for (const grant of input.permissionGrants ?? []) {
    if (revokedKeys.has(grant.permissionKey)) continue;
    if (grant.permissionKey === "agents:create" && lowTrust) continue;
    changesByKey.set(grant.permissionKey, {
      permissionKey: grant.permissionKey,
      enabled: true,
      scope: isPlainRecord(grant.scope) ? grant.scope : null,
    });
  }

  for (const permissionKey of revokedKeys) {
    changesByKey.set(permissionKey, {
      permissionKey,
      enabled: false,
      scope: null,
    });
  }

  return Array.from(changesByKey.values());
}
