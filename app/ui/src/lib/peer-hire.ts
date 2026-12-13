/** A new hire is a peer. A chief executive is chosen later, never inferred. */
export const PEER_HIRE_ROLE = "general" as const;

export function newAgentHirePlacement(): { role: typeof PEER_HIRE_ROLE } {
  return { role: PEER_HIRE_ROLE };
}
