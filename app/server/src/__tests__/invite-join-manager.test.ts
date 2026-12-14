import { describe, expect, it } from "vitest";
import { resolveJoinRequestAgentManagerId } from "../routes/access.js";

describe("resolveJoinRequestAgentManagerId", () => {
  it("approves an external join with no manager when the company has no chief executive", async () => {
    const managerId = await resolveJoinRequestAgentManagerId([], async () => true);
    expect(managerId).toBeNull();
  });

  it("returns null when no available agent has an invite grant", async () => {
    const managerId = await resolveJoinRequestAgentManagerId([
      { id: "without-grant", status: "idle", reportsTo: null },
      { id: "pending", status: "pending_approval", reportsTo: null },
      { id: "paused", status: "paused", reportsTo: null },
      { id: "terminated", status: "terminated", reportsTo: null },
      { id: "setup", status: "idle", reportsTo: null, lifecycleHolds: ["setup"] },
    ], async (agentId) => agentId !== "without-grant");

    expect(managerId).toBeNull();
  });

  it("prefers a granted root agent to a granted agent with a manager", async () => {
    const managerId = await resolveJoinRequestAgentManagerId([
      { id: "child", status: "idle", reportsTo: "ungranted-root" },
      { id: "ungranted-root", status: "idle", reportsTo: null },
      { id: "granted-root", status: "idle", reportsTo: null },
    ], async (agentId) => agentId !== "ungranted-root");

    expect(managerId).toBe("granted-root");
  });

  it("selects the first granted agent when no root agent is granted", async () => {
    const managerId = await resolveJoinRequestAgentManagerId([
      { id: "child-1", status: "idle", reportsTo: "ungranted-root" },
      { id: "child-2", status: "idle", reportsTo: "ungranted-root" },
      { id: "ungranted-root", status: "idle", reportsTo: null },
    ], async (agentId) => agentId !== "ungranted-root");

    expect(managerId).toBe("child-1");
  });
});
