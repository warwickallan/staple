import { describe, expect, it } from "vitest";
import { createMemoryOrgTeamRepository, orgTeamService } from "../services/org-teams.js";

// Gap on origin/main: an agent has a single reportsTo parent, and "teams" is a
// catalog package plus a chat adapter. Nothing lets two organizational teams
// share one specialist, each with its own lead, objectives, workload, and an
// optional channel, with membership as the permission boundary.
const companyId = "company-1";
const otherCompanyId = "company-2";

function board(company = companyId, userId = "warwick") {
  return { kind: "board" as const, companyId: company, userId };
}

function agent(
  agentId: string,
  company = companyId,
  extras: { actingForUserId?: string | null; hasCompanyScopeRead?: boolean } = {},
) {
  return { kind: "agent" as const, companyId: company, agentId, ...extras };
}

function harness() {
  const repo = createMemoryOrgTeamRepository({
    agents: [
      { companyId, id: "lead-a" },
      { companyId, id: "lead-b" },
      { companyId, id: "specialist" },
      { companyId, id: "outsider" },
      { companyId: otherCompanyId, id: "other-lead" },
    ],
    goals: [
      { companyId, id: "goal-a" },
      { companyId, id: "goal-b" },
      { companyId: otherCompanyId, id: "goal-other" },
    ],
    projects: [
      { companyId, id: "project-a" },
      { companyId, id: "project-b" },
    ],
    channels: [
      { companyId, id: "channel-a" },
      { companyId: otherCompanyId, id: "channel-other" },
    ],
    responsibilities: [
      {
        id: "resp-a",
        companyId,
        ownerUserId: "warwick",
        title: "Platform uptime",
        status: "active",
        metricKind: "percentage",
        metricName: "API uptime",
        metricUnit: "%",
        metricDirection: "at_least",
        metricTarget: 99,
        metricCurrent: 99.5,
      },
      {
        id: "resp-b",
        companyId,
        ownerUserId: "alex",
        title: "Release cadence",
        status: "active",
        metricKind: "volume",
        metricName: "Shipped releases",
        metricUnit: "releases",
        metricDirection: "at_least",
        metricTarget: 4,
        metricCurrent: 3,
      },
      {
        id: "resp-other",
        companyId: otherCompanyId,
        ownerUserId: "other-owner",
        title: "Other company responsibility",
        status: "active",
      },
    ],
    responsibilityLinks: [
      { companyId, responsibilityId: "resp-a", routineId: "routine-a-1" },
      { companyId, responsibilityId: "resp-a", routineId: "routine-a-2" },
      { companyId, responsibilityId: "resp-a", projectId: "project-a" },
      { companyId, responsibilityId: "resp-b", routineId: "routine-b-1" },
    ],
    issues: [
      {
        id: "issue-a",
        companyId,
        projectId: "project-a",
        assigneeAgentId: "specialist",
        title: "Platform review",
        status: "todo",
        createdAt: "2026-12-13T09:00:00.000Z",
      },
      {
        id: "issue-a-done",
        companyId,
        projectId: "project-a",
        assigneeAgentId: "lead-a",
        title: "Already finished",
        status: "done",
        createdAt: "2026-12-13T08:00:00.000Z",
      },
      {
        id: "issue-b",
        companyId,
        projectId: "project-b",
        assigneeAgentId: "specialist",
        title: "Product copy",
        status: "in_progress",
        createdAt: "2026-12-13T10:00:00.000Z",
      },
      {
        id: "issue-b-cancelled",
        companyId,
        projectId: "project-b",
        assigneeAgentId: "lead-b",
        title: "Dropped",
        status: "cancelled",
        createdAt: "2026-12-13T07:00:00.000Z",
      },
      {
        id: "issue-elsewhere",
        companyId,
        projectId: "project-unlinked",
        assigneeAgentId: "specialist",
        title: "Not this team's project",
        status: "todo",
        createdAt: "2026-12-13T11:00:00.000Z",
      },
    ],
  });
  return orgTeamService(repo);
}

describe("organizational teams", () => {
  it("lets two teams share a specialist, each with a lead, objectives, workload, and an optional channel", async () => {
    const svc = harness();
    const platform = await svc.create(board(), {
      companyId,
      name: "Platform",
      leadAgentId: "lead-a",
    });
    const product = await svc.create(board(), {
      companyId,
      name: "Product",
      leadAgentId: "lead-b",
      channelId: null,
    });

    expect(platform.channelId).toBeNull();
    expect(product.channelId).toBeNull();

    const withChannel = await svc.setChannel(board(), platform.id, "channel-a");
    expect(withChannel.channelId).toBe("channel-a");

    await svc.addObjective(board(), platform.id, "goal-a");
    await svc.addObjective(board(), product.id, "goal-b");
    await svc.linkProject(board(), platform.id, "project-a");
    await svc.linkProject(board(), product.id, "project-b");
    await svc.addMember(board(), platform.id, "specialist");
    await svc.addMember(board(), product.id, "specialist");

    const specialist = agent("specialist");
    const platformWork = await svc.workload(specialist, platform.id);
    const productWork = await svc.workload(specialist, product.id);

    expect(platformWork.leadAgentId).toBe("lead-a");
    expect(platformWork.memberAgentIds).toEqual(["lead-a", "specialist"]);
    expect(platformWork.objectives.map((objective) => objective.goalId)).toEqual(["goal-a"]);
    expect(platformWork.channelId).toBe("channel-a");
    expect(platformWork.items.map((item) => item.id)).toEqual(["issue-a"]);

    expect(productWork.leadAgentId).toBe("lead-b");
    expect(productWork.memberAgentIds).toEqual(["lead-b", "specialist"]);
    expect(productWork.objectives.map((objective) => objective.goalId)).toEqual(["goal-b"]);
    expect(productWork.channelId).toBeNull();
    expect(productWork.items.map((item) => item.id)).toEqual(["issue-b"]);
  });

  it("scopes reads to members and writes to the lead or the board", async () => {
    const svc = harness();
    const platform = await svc.create(board(), {
      companyId,
      name: "Platform",
      leadAgentId: "lead-a",
    });
    const product = await svc.create(board(), {
      companyId,
      name: "Product",
      leadAgentId: "lead-b",
    });
    await svc.linkProject(board(), platform.id, "project-a");
    await svc.linkProject(board(), product.id, "project-b");
    await svc.addMember(board(), platform.id, "specialist");
    await svc.addMember(board(), product.id, "specialist");

    await expect(svc.workload(agent("lead-a"), product.id)).rejects.toMatchObject({ status: 403 });
    await expect(svc.workload(agent("outsider"), platform.id)).rejects.toMatchObject({ status: 403 });
    await expect(svc.workload(agent("specialist"), platform.id)).resolves.toMatchObject({
      items: [{ id: "issue-a" }],
    });
    await expect(svc.workload(agent("specialist"), product.id)).resolves.toMatchObject({
      items: [{ id: "issue-b" }],
    });
    await expect(svc.workload(board(), platform.id)).resolves.toMatchObject({
      leadAgentId: "lead-a",
    });

    await expect(svc.addMember(agent("specialist"), platform.id, "outsider")).rejects.toMatchObject({
      status: 403,
    });
    await expect(svc.addMember(agent("lead-a"), product.id, "outsider")).rejects.toMatchObject({
      status: 403,
    });
    await expect(svc.addMember(agent("lead-a"), platform.id, "outsider")).resolves.toMatchObject({
      memberAgentIds: ["lead-a", "outsider", "specialist"],
    });

    await expect(svc.create(agent("lead-a"), {
      companyId,
      name: "Shadow",
      leadAgentId: "lead-a",
    })).rejects.toMatchObject({ status: 403 });
  });

  it("rejects records from another company and a second membership", async () => {
    const svc = harness();
    const platform = await svc.create(board(), {
      companyId,
      name: "Platform",
      leadAgentId: "lead-a",
    });

    await expect(svc.addObjective(board(), platform.id, "goal-other")).rejects.toMatchObject({ status: 422 });
    await expect(svc.setChannel(board(), platform.id, "channel-other")).rejects.toMatchObject({ status: 422 });
    await expect(svc.addMember(board(), platform.id, "other-lead")).rejects.toMatchObject({ status: 422 });
    await expect(svc.addMember(board(), platform.id, "specialist")).resolves.toBeTruthy();
    await expect(svc.addMember(board(), platform.id, "specialist")).rejects.toMatchObject({ status: 409 });
    await expect(svc.removeMember(board(), platform.id, "lead-a")).rejects.toMatchObject({ status: 409 });
  });

  it("links and unlinks scoped team responsibilities with owner consent, health/metric summary, and routine count", async () => {
    const respSeed = [
      {
        id: "resp-a",
        companyId,
        ownerUserId: "warwick",
        title: "Platform uptime",
        status: "active",
        metricKind: "percentage",
        metricName: "API uptime",
        metricUnit: "%",
        metricDirection: "at_least",
        metricTarget: 99,
        metricCurrent: 99.5,
      },
      {
        id: "resp-b",
        companyId,
        ownerUserId: "alex",
        title: "Release cadence",
        status: "active",
        metricKind: "volume",
        metricName: "Shipped releases",
        metricUnit: "releases",
        metricDirection: "at_least",
        metricTarget: 4,
        metricCurrent: 3,
      },
      {
        id: "resp-other",
        companyId: otherCompanyId,
        ownerUserId: "other-owner",
        title: "Other company responsibility",
        status: "active",
      },
    ];
    const repo = createMemoryOrgTeamRepository({
      agents: [
        { companyId, id: "lead-a" },
        { companyId, id: "lead-b" },
        { companyId, id: "specialist" },
        { companyId, id: "guide" },
        { companyId, id: "outsider" },
      ],
      goals: [],
      projects: [],
      channels: [],
      responsibilities: respSeed,
      responsibilityLinks: [
        { companyId, responsibilityId: "resp-a", routineId: "routine-a-1" },
        { companyId, responsibilityId: "resp-a", routineId: "routine-a-2" },
        { companyId, responsibilityId: "resp-a", projectId: "project-a" },
        { companyId, responsibilityId: "resp-b", routineId: "routine-b-1" },
      ],
      issues: [],
    });
    const svc = orgTeamService(repo, { responsibilitiesEnabled: () => true });
    const platform = await svc.create(board(), { companyId, name: "Platform", leadAgentId: "lead-a" });
    const product = await svc.create(board(), { companyId, name: "Product", leadAgentId: "lead-b" });
    await svc.addMember(board(), platform.id, "specialist");
    await svc.addMember(board(), product.id, "specialist");

    // Non-owner board user and lead agent not acting for the owner are denied (403)
    await expect(svc.linkResponsibility(board(companyId, "alex"), platform.id, "resp-a")).rejects.toMatchObject({ status: 403 });
    await expect(svc.linkResponsibility(agent("lead-a"), platform.id, "resp-a")).rejects.toMatchObject({ status: 403 });
    await expect(
      svc.linkResponsibility(agent("lead-a", companyId, { actingForUserId: "alex" }), platform.id, "resp-a"),
    ).rejects.toMatchObject({ status: 403 });

    // Owner board user and agent acting for owner can link; cross-company -> 422; duplicate -> 409
    await expect(svc.linkResponsibility(board(companyId, "warwick"), platform.id, "resp-a")).resolves.toEqual({
      teamId: platform.id,
      responsibilityId: "resp-a",
    });
    await expect(
      svc.linkResponsibility(agent("lead-b", companyId, { actingForUserId: "alex" }), product.id, "resp-b"),
    ).resolves.toEqual({
      teamId: product.id,
      responsibilityId: "resp-b",
    });
    await expect(svc.linkResponsibility(board(), platform.id, "resp-other")).rejects.toMatchObject({ status: 422 });
    await expect(svc.linkResponsibility(board(companyId, "warwick"), platform.id, "resp-a")).rejects.toMatchObject({
      status: 409,
    });

    // Shared specialist reads both teams' responsibilities with derived health + routine count
    const platformWork = await svc.workload(agent("specialist"), platform.id);
    expect(platformWork.responsibilities).toEqual([
      expect.objectContaining({
        id: "resp-a",
        title: "Platform uptime",
        status: "active",
        health: "on_track",
        metricKind: "percentage",
        metricTarget: 99,
        metricCurrent: 99.5,
        linkedRoutineCount: 2,
      }),
    ]);

    const productWork = await svc.workload(agent("specialist"), product.id);
    expect(productWork.responsibilities).toEqual([
      expect.objectContaining({
        id: "resp-b",
        title: "Release cadence",
        status: "active",
        health: "at_risk",
        metricKind: "volume",
        metricTarget: 4,
        metricCurrent: 3,
        linkedRoutineCount: 1,
      }),
    ]);

    // Member, outsider, and another team's lead (not acting for owner) get 403 on mutations and non-member reads
    await expect(svc.linkResponsibility(agent("specialist"), platform.id, "resp-b")).rejects.toMatchObject({ status: 403 });
    await expect(svc.unlinkResponsibility(agent("specialist"), platform.id, "resp-a")).rejects.toMatchObject({ status: 403 });
    await expect(svc.linkResponsibility(agent("lead-a"), product.id, "resp-a")).rejects.toMatchObject({ status: 403 });
    await expect(svc.unlinkResponsibility(agent("lead-a"), product.id, "resp-b")).rejects.toMatchObject({ status: 403 });
    await expect(svc.workload(agent("lead-a"), product.id)).rejects.toMatchObject({ status: 403 });
    await expect(svc.workload(agent("outsider"), platform.id)).rejects.toMatchObject({ status: 403 });

    // Unlink works for team lead, non-lead agent acting for owner, and board; missing link -> 404
    await expect(svc.unlinkResponsibility(agent("lead-a"), platform.id, "resp-a")).resolves.toEqual({
      teamId: platform.id,
      responsibilityId: "resp-a",
    });
    await expect(svc.unlinkResponsibility(agent("lead-a"), platform.id, "resp-a")).rejects.toMatchObject({ status: 404 });
    expect((await svc.workload(agent("specialist"), platform.id)).responsibilities).toEqual([]);

    await expect(
      svc.unlinkResponsibility(agent("guide", companyId, { actingForUserId: "warwick" }), product.id, "resp-b"),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      svc.unlinkResponsibility(agent("guide", companyId, { actingForUserId: "alex" }), product.id, "resp-b"),
    ).resolves.toEqual({
      teamId: product.id,
      responsibilityId: "resp-b",
    });

    // Board can unlink even if not the owner
    await expect(svc.linkResponsibility(board(companyId, "alex"), product.id, "resp-b")).resolves.toEqual({
      teamId: product.id,
      responsibilityId: "resp-b",
    });
    await expect(svc.unlinkResponsibility(board(companyId, "warwick"), product.id, "resp-b")).resolves.toEqual({
      teamId: product.id,
      responsibilityId: "resp-b",
    });

    // Existing responsibility ownerUserId remains untouched
    expect(respSeed[0]?.ownerUserId).toBe("warwick");
    expect(respSeed[1]?.ownerUserId).toBe("alex");
  });

  it("hides linked responsibilities from low-trust members and gates responsibility ops when flag is off", async () => {
    let enabled = true;
    const repo = createMemoryOrgTeamRepository({
      agents: [
        { companyId, id: "lead-a" },
        { companyId, id: "specialist" },
        { companyId, id: "low-trust", permissions: { trustPreset: "low_trust_review" } },
      ],
      goals: [],
      projects: [],
      channels: [],
      responsibilities: [
        { id: "resp-a", companyId, ownerUserId: "warwick", title: "Platform uptime", status: "active" },
      ],
      responsibilityLinks: [],
      issues: [],
    });
    const svc = orgTeamService(repo, { responsibilitiesEnabled: () => enabled });
    const platform = await svc.create(board(), { companyId, name: "Platform", leadAgentId: "lead-a" });
    await svc.addMember(board(), platform.id, "specialist");
    await svc.addMember(board(), platform.id, "low-trust");
    await svc.linkResponsibility(board(companyId, "warwick"), platform.id, "resp-a");

    // Standard member sees linked responsibilities; low-trust member sees none (and cannot link/unlink)
    expect((await svc.workload(agent("specialist"), platform.id)).responsibilities).toHaveLength(1);
    expect((await svc.workload(agent("low-trust"), platform.id)).responsibilities).toEqual([]);
    expect(
      (await svc.workload(agent("specialist", companyId, { hasCompanyScopeRead: false }), platform.id)).responsibilities,
    ).toEqual([]);
    await expect(
      svc.linkResponsibility(agent("low-trust", companyId, { actingForUserId: "warwick" }), platform.id, "resp-a"),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      svc.unlinkResponsibility(agent("low-trust", companyId, { actingForUserId: "warwick" }), platform.id, "resp-a"),
    ).rejects.toMatchObject({ status: 403 });

    // When flag is off, link/unlink return 404 disabled and workload returns empty responsibilities
    enabled = false;
    await expect(svc.linkResponsibility(board(companyId, "warwick"), platform.id, "resp-a")).rejects.toMatchObject({
      status: 404,
      details: expect.objectContaining({ code: "responsibilities_disabled" }),
    });
    await expect(svc.unlinkResponsibility(board(companyId, "warwick"), platform.id, "resp-a")).rejects.toMatchObject({
      status: 404,
      details: expect.objectContaining({ code: "responsibilities_disabled" }),
    });
    expect((await svc.workload(board(), platform.id)).responsibilities).toEqual([]);
    expect((await svc.workload(agent("specialist"), platform.id)).responsibilities).toEqual([]);

    // Omitting responsibilitiesEnabled fails closed
    const defaultSvc = orgTeamService(repo);
    await expect(defaultSvc.linkResponsibility(board(), platform.id, "resp-a")).rejects.toMatchObject({ status: 404 });
    expect((await defaultSvc.workload(board(), platform.id)).responsibilities).toEqual([]);
  });
});
