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
 * Only permissions explicitly stated by the imported package (`permissions` boolean
 * flags or `permissionGrants` entries) produce changes; omitted permissions are
 * left untouched so older packages do not wipe existing grants.
 */
export function resolveUpdatedAgentGrants(
  input: ResolveUpdatedAgentGrantsInput,
): ResolvedUpdatedAgentGrantChange[] {
  const permissions = isPlainRecord(input.permissions) ? input.permissions : null;
  const ceoHiringDenied = input.role === "ceo" && Boolean(input.ceoHiringDenied);
  const lowTrust = Boolean(input.lowTrust);

  const explicitFlagState = new Map<PermissionKey, boolean>();
  for (const { flag, permissionKey } of PERMISSION_FLAG_TO_GRANT_KEY) {
    const rawValue = permissions?.[flag];
    if (typeof rawValue !== "boolean") continue;
    const effective = permissionKey === "agents:create" && (ceoHiringDenied || lowTrust)
      ? false
      : rawValue;
    explicitFlagState.set(permissionKey, effective);
  }
  if (ceoHiringDenied) {
    explicitFlagState.set("agents:create", false);
  }

  const changesByKey = new Map<PermissionKey, ResolvedUpdatedAgentGrantChange>();
  for (const grant of input.permissionGrants ?? []) {
    if (grant.permissionKey === "agents:create" && (ceoHiringDenied || lowTrust)) continue;
    if (explicitFlagState.get(grant.permissionKey) === false) continue;
    changesByKey.set(grant.permissionKey, {
      permissionKey: grant.permissionKey,
      enabled: true,
      scope: isPlainRecord(grant.scope) ? grant.scope : null,
    });
  }

  for (const [permissionKey, enabled] of explicitFlagState) {
    if (!enabled) {
      changesByKey.set(permissionKey, {
        permissionKey,
        enabled: false,
        scope: null,
      });
      continue;
    }
    if (!changesByKey.has(permissionKey)) {
      changesByKey.set(permissionKey, {
        permissionKey,
        enabled: true,
        scope: null,
      });
    }
  }

  return Array.from(changesByKey.values());
}
