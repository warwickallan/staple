/** A new hire is a peer. A living chief executive still receives them. */
export const PEER_HIRE_ROLE = "general" as const;

export function newAgentHirePlacement(
  existingAgents: ReadonlyArray<{ id: string; role: string; status: string }>,
): { role: typeof PEER_HIRE_ROLE; reportsTo?: string } {
  const leader = existingAgents.find((agent) => agent.role === "ceo" && agent.status !== "terminated");
  return {
    role: PEER_HIRE_ROLE,
    ...(leader ? { reportsTo: leader.id } : {}),
  };
}
