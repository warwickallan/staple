// @vitest-environment jsdom
import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Agent, Goal, Project } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";

const apiMocks = vi.hoisted(() => ({
  getCurrentBoardAccess: vi.fn(),
  listUserDirectory: vi.fn(),
  listMembers: vi.fn(),
  listAgents: vi.fn(),
  listGoals: vi.fn(),
  createGoal: vi.fn(),
  createProject: vi.fn(),
  environmentOptions: vi.fn(),
  getSession: vi.fn(),
  getExperimental: vi.fn(),
}));

const dialogState = vi.hoisted(() => ({
  open: false,
  defaults: {} as { parentId?: string },
  close: vi.fn(),
}));

vi.mock("@/api/access", () => ({
  accessApi: {
    getCurrentBoardAccess: apiMocks.getCurrentBoardAccess,
    listUserDirectory: apiMocks.listUserDirectory,
    listMembers: apiMocks.listMembers,
  },
}));

vi.mock("@/api/agents", () => ({
  agentsApi: {
    list: apiMocks.listAgents,
  },
}));

vi.mock("@/api/goals", () => ({
  goalsApi: {
    list: apiMocks.listGoals,
    create: apiMocks.createGoal,
  },
}));

vi.mock("@/api/projects", () => ({
  projectsApi: {
    create: apiMocks.createProject,
    environmentOptions: apiMocks.environmentOptions,
    gitAuthorization: vi.fn(async () => ({ grantId: null, authorizedByUserId: null, options: [] })),
    setGitAuthorization: vi.fn(),
    repositoryOptions: vi.fn(async () => ({ repositories: [], connectionCount: 0, failedConnectionCount: 0 })),
  },
}));

vi.mock("@/api/secrets", () => ({
  secretsApi: {
    list: vi.fn(async () => []),
    listUserSecretDefinitions: vi.fn(async () => []),
    create: vi.fn(),
    rotate: vi.fn(),
  },
}));

vi.mock("@/api/auth", () => ({
  authApi: {
    getSession: apiMocks.getSession,
  },
}));

vi.mock("@/api/instanceSettings", () => ({
  instanceSettingsApi: {
    getExperimental: apiMocks.getExperimental,
  },
}));

vi.mock("@/api/assets", () => ({
  assetsApi: {
    uploadImage: vi.fn(),
  },
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", issuePrefix: "ST" },
  }),
  useOptionalCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", issuePrefix: "ST" },
  }),
}));

vi.mock("@/context/DialogContext", () => ({
  useDialog: () => ({
    newGoalOpen: dialogState.open,
    newGoalDefaults: dialogState.defaults,
    closeNewGoal: dialogState.close,
  }),
}));

vi.mock("@/hooks/useWorkspaceIsolationControls", () => ({
  useWorkspaceIsolationControls: () => ({ visible: false, loaded: true }),
}));

vi.mock("@/lib/router", () => ({
  Link: ({ to, children, ...props }: { to: string; children: ReactNode } & ComponentProps<"a">) => (
    <a href={to} {...props}>{children}</a>
  ),
  useCaseHref: () => (...segments: string[]) => `/cases/${segments.join("/")}`,
}));

vi.mock("./InlineEditor", () => ({
  InlineEditor: ({ value, placeholder }: { value: string; placeholder?: string }) => (
    <p>{value || placeholder}</p>
  ),
}));

vi.mock("./ProjectRepositories", () => ({
  ProjectRepositories: () => <div data-testid="mock-project-repositories" />,
}));

vi.mock("./ProjectGitAuthorization", () => ({
  ProjectGitAuthorization: () => <div data-testid="mock-project-git-authorization" />,
}));

vi.mock("./ProjectAccessMembers", () => ({
  ProjectAccessMembers: () => <div data-testid="mock-project-access-members" />,
}));

vi.mock("./ProjectRepositoryInput", () => ({
  ProjectRepositoryInput: () => <div data-testid="mock-project-repository-input" />,
  repositoryOptionsKey: (companyId: string) => ["project-repositories", companyId],
}));

vi.mock("./MarkdownEditor", () => ({
  MarkdownEditor: ({
    value,
    onChange,
    placeholder,
  }: {
    value: string;
    onChange: (value: string) => void;
    placeholder?: string;
  }) => (
    <textarea
      aria-label="Goal description"
      placeholder={placeholder}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  ),
}));

vi.mock("@/features/connections/ConnectionSetupFlow", () => ({
  ConnectionSetupFlow: () => <div />,
}));

import { createProjectFieldSaveQueue } from "@/lib/projectFieldSaveQueue";
import { GoalProperties } from "./GoalProperties";
import { GoalTree } from "./GoalTree";
import { NewGoalDialog } from "./NewGoalDialog";
import { NewProjectForm } from "./NewProjectDialog";
import { ProjectGoalPicker } from "./ProjectGoalPicker";
import { ProjectProperties, type ProjectConfigFieldKey, type ProjectFieldSaveState } from "./ProjectProperties";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeAgent(id: string, name: string, status: Agent["status"] = "idle"): Agent {
  return {
    id,
    companyId: "company-1",
    name,
    role: "engineer",
    status,
  } as unknown as Agent;
}

function makeGoal(id: string, title: string, overrides: Partial<Goal> = {}): Goal {
  const now = new Date("2026-12-01T00:00:00Z");
  return {
    id,
    companyId: "company-1",
    title,
    description: null,
    level: "team",
    status: "active",
    parentId: null,
    ownerAgentId: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeProject(overrides: Partial<Project> = {}): Project {
  const now = new Date("2026-12-01T00:00:00Z");
  return {
    id: "project-1",
    companyId: "company-1",
    urlKey: "project-1",
    goalId: null,
    goalIds: [],
    goals: [],
    name: "Core Platform",
    description: "Platform delivery",
    status: "planned",
    leadAgentId: null,
    decisionOwnerUserId: null,
    targetDate: null,
    color: "#3b82f6",
    icon: null,
    visibility: "open",
    privacyOwnerUserId: "user-1",
    personalOwnerUserId: null,
    pauseReason: null,
    pausedAt: null,
    executionWorkspacePolicy: null,
    codebase: {
      workspaceId: null,
      repoUrl: null,
      repoRef: null,
      defaultRef: null,
      repoName: null,
      localFolder: null,
      managedFolder: "/managed",
      effectiveLocalFolder: "/managed",
      origin: "managed_checkout",
    },
    workspaces: [],
    primaryWorkspace: null,
    env: null,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as unknown as Project;
}

function changeSelect(select: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
  setter?.call(select, value);
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

function changeInput(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("Project lead, goal link, and goal ownership UI", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;
  const originalScrollIntoView = Element.prototype.scrollIntoView;

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    Element.prototype.scrollIntoView = () => {};
    vi.clearAllMocks();

    dialogState.open = false;
    dialogState.defaults = {};

    apiMocks.getSession.mockResolvedValue({ user: { id: "user-1" }, session: { userId: "user-1" } });
    apiMocks.getCurrentBoardAccess.mockResolvedValue({
      user: { id: "user-1", email: "user1@example.test", name: "User One", image: null },
      userId: "user-1",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
      memberships: [{ companyId: "company-1", membershipRole: "admin", status: "active" }],
      source: "session",
      keyId: null,
    });
    apiMocks.listUserDirectory.mockResolvedValue({
      users: [
        {
          principalId: "user-1",
          status: "active",
          membershipRole: "admin",
          user: { id: "user-1", email: "alice@example.test", name: "Alice Sponsor", image: null },
        },
        {
          principalId: "user-2",
          status: "active",
          membershipRole: "member",
          user: { id: "user-2", email: "bob@example.test", name: "Bob Member", image: null },
        },
      ],
    });
    apiMocks.listAgents.mockResolvedValue([
      makeAgent("agent-1", "Lead Alice", "idle"),
      makeAgent("agent-2", "Lead Bob", "running"),
      makeAgent("agent-term", "Retired Agent", "terminated"),
      makeAgent("agent-pending", "Pending Agent", "pending_approval"),
    ]);
    apiMocks.listGoals.mockResolvedValue([
      makeGoal("goal-root", "Company North Star", { level: "company" }),
      makeGoal("goal-1", "Reliability SLA", { parentId: "goal-root" }),
      makeGoal("goal-2", "Ship API v2", { parentId: "goal-root" }),
      makeGoal("goal-child", "Sub-goal under Ship API v2", { parentId: "goal-2" }),
    ]);
    apiMocks.environmentOptions.mockResolvedValue({ groups: [], defaultEnvironmentId: null, error: null });
    apiMocks.getExperimental.mockResolvedValue({});

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    client.clear();
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
    Element.prototype.scrollIntoView = originalScrollIntoView;
  });

  async function renderTree(node: ReactNode) {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TooltipProvider>{node}</TooltipProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  function createDeferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  it("edits project lead, decision owner (via user-directory), and linked goals, and keeps state on reload", async () => {
    const onFieldUpdate = vi.fn(async () => undefined);
    const initialProject = makeProject();

    await renderTree(
      <ProjectProperties
        project={initialProject}
        repositories={<div data-testid="repos" />}
        onFieldUpdate={onFieldUpdate}
      />,
    );

    expect(apiMocks.listUserDirectory).toHaveBeenCalledWith("company-1");
    expect(apiMocks.listMembers).not.toHaveBeenCalled();

    const leadSelect = container.querySelector<HTMLSelectElement>('[data-testid="project-lead-agent"]')!;
    const leadOptionValues = [...leadSelect.options].map((option) => option.value);
    expect(leadOptionValues).toContain("agent-1");
    expect(leadOptionValues).toContain("agent-2");
    expect(leadOptionValues).not.toContain("agent-term");
    expect(leadOptionValues).not.toContain("agent-pending");

    await act(async () => {
      changeSelect(leadSelect, "agent-1");
    });
    expect(onFieldUpdate).toHaveBeenCalledWith("lead_agent", { leadAgentId: "agent-1" });

    const sponsorSelect = container.querySelector<HTMLSelectElement>('[data-testid="project-decision-owner"]')!;
    await act(async () => {
      changeSelect(sponsorSelect, "user-1");
    });
    expect(onFieldUpdate).toHaveBeenCalledWith("decision_owner", { decisionOwnerUserId: "user-1" });

    const addGoalTrigger = container.querySelector<HTMLButtonElement>('[data-testid="project-add-goal"]')!;
    await act(async () => {
      addGoalTrigger.click();
    });
    const goalOption = [...document.body.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')]
      .find((button) => button.textContent?.includes("Reliability SLA"))!;
    await act(async () => {
      goalOption.click();
    });
    expect(onFieldUpdate).toHaveBeenCalledWith("goals", { goalIds: ["goal-1"] });

    // Re-render simulating a page reload with persisted backend values
    const reloadedProject = makeProject({
      leadAgentId: "agent-1",
      decisionOwnerUserId: "user-1",
      goalId: "goal-1",
      goalIds: ["goal-1"],
      goals: [{ id: "goal-1", title: "Reliability SLA" }],
    });
    await renderTree(
      <ProjectProperties
        project={reloadedProject}
        repositories={<div data-testid="repos" />}
        onFieldUpdate={onFieldUpdate}
      />,
    );

    expect(container.querySelector<HTMLSelectElement>('[data-testid="project-lead-agent"]')!.value).toBe("agent-1");
    expect(container.querySelector<HTMLSelectElement>('[data-testid="project-decision-owner"]')!.value).toBe("user-1");
    expect(container.querySelector('[data-testid="project-goals"]')!.textContent).toContain("Reliability SLA");

    const removeGoalBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Remove goal Reliability SLA"]')!;
    await act(async () => {
      removeGoalBtn.click();
    });
    expect(onFieldUpdate).toHaveBeenCalledWith("goals", { goalIds: [] });
  });

  it("keeps both intended goal picks when two picks happen during a delayed save", async () => {
    const deferred1 = createDeferred<void>();
    const deferred2 = createDeferred<void>();
    const onFieldUpdate = vi.fn()
      .mockReturnValueOnce(deferred1.promise)
      .mockReturnValueOnce(deferred2.promise);

    await renderTree(
      <ProjectProperties
        project={makeProject()}
        repositories={<div data-testid="repos" />}
        onFieldUpdate={onFieldUpdate}
      />,
    );

    const addGoalTrigger = container.querySelector<HTMLButtonElement>('[data-testid="project-add-goal"]')!;
    await act(async () => {
      addGoalTrigger.click();
    });

    const firstOption = [...document.body.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')]
      .find((button) => button.textContent?.includes("Reliability SLA"))!;
    await act(async () => {
      firstOption.click();
    });
    expect(onFieldUpdate).toHaveBeenNthCalledWith(1, "goals", { goalIds: ["goal-1"] });

    // Second pick while the first save promise is still delayed
    const secondOption = [...document.body.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')]
      .find((button) => button.textContent?.includes("Ship API v2"))!;
    await act(async () => {
      secondOption.click();
    });
    expect(onFieldUpdate).toHaveBeenNthCalledWith(2, "goals", { goalIds: ["goal-1", "goal-2"] });

    const goalsSection = container.querySelector('[data-testid="project-goals"]')!;
    expect(goalsSection.textContent).toContain("Reliability SLA");
    expect(goalsSection.textContent).toContain("Ship API v2");

    // Even if an intermediate refetch or first save settles with only goal-1 while the second save
    // is still in flight, the intended two-goal selection must not be overwritten.
    await act(async () => {
      deferred1.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await renderTree(
      <ProjectProperties
        project={makeProject({
          goalId: "goal-1",
          goalIds: ["goal-1"],
          goals: [{ id: "goal-1", title: "Reliability SLA" }],
        })}
        repositories={<div data-testid="repos" />}
        onFieldUpdate={onFieldUpdate}
      />,
    );
    expect(goalsSection.textContent).toContain("Reliability SLA");
    expect(goalsSection.textContent).toContain("Ship API v2");

    await act(async () => {
      deferred2.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(goalsSection.textContent).toContain("Reliability SLA");
    expect(goalsSection.textContent).toContain("Ship API v2");
  });

  it("accumulates rapid picks in standalone ProjectGoalPicker before props update", async () => {
    const onChange = vi.fn();
    await renderTree(
      <ProjectGoalPicker
        goals={[
          makeGoal("goal-1", "Reliability SLA"),
          makeGoal("goal-2", "Ship API v2"),
        ]}
        selectedGoalIds={[]}
        onChange={onChange}
      />,
    );

    const standaloneTrigger = container.querySelector<HTMLButtonElement>('[data-testid="project-goal-picker-trigger"]')!;
    await act(async () => {
      standaloneTrigger.click();
    });
    const pick1 = [...document.body.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')]
      .find((button) => button.textContent?.includes("Reliability SLA"))!;
    const pick2 = [...document.body.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')]
      .find((button) => button.textContent?.includes("Ship API v2"))!;
    await act(async () => {
      pick1.click();
      pick2.click();
    });
    expect(onChange).toHaveBeenNthCalledWith(1, ["goal-1"]);
    expect(onChange).toHaveBeenNthCalledWith(2, ["goal-1", "goal-2"]);
  });

  it("reverts optimistic goal selection if the latest save fails", async () => {
    let rejectSave!: (reason?: unknown) => void;
    const failingSave = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSave = reject;
        }),
    );

    await renderTree(
      <ProjectProperties
        project={makeProject()}
        repositories={<div data-testid="repos" />}
        onFieldUpdate={failingSave}
      />,
    );

    const addGoalTrigger = container.querySelector<HTMLButtonElement>('[data-testid="project-add-goal"]')!;
    await act(async () => {
      addGoalTrigger.click();
    });
    const firstOption = [...document.body.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')]
      .find((button) => button.textContent?.includes("Reliability SLA"))!;
    await act(async () => {
      firstOption.click();
    });
    expect(container.querySelector('[data-testid="project-goals"]')!.textContent).toContain("Reliability SLA");

    await act(async () => {
      rejectSave(new Error("save denied"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.querySelector('[data-testid="project-goals"]')!.textContent).not.toContain("Reliability SLA");
  });

  it("isolates queued goal saves, indicators, and optimistic state across two projects during navigation", async () => {
    const projectA = makeProject({ id: "project-a", urlKey: "project-a", name: "Alpha" });
    const projectB = makeProject({ id: "project-b", urlKey: "project-b", name: "Beta" });
    const projectsById = new Map<string, Project>([
      ["project-a", projectA],
      ["project-b", projectB],
    ]);
    const fieldStates: Record<string, Partial<Record<ProjectConfigFieldKey, ProjectFieldSaveState>>> = {};
    const saveCalls: Array<{
      projectId: string;
      field: ProjectConfigFieldKey;
      goalIds: string[];
      deferred: ReturnType<typeof createDeferred<Project>>;
    }> = [];

    const queue = createProjectFieldSaveQueue<
      ProjectConfigFieldKey,
      Record<string, unknown>,
      Project
    >({
      save: async (projectId, field, data) => {
        const deferred = createDeferred<Project>();
        saveCalls.push({
          projectId,
          field,
          goalIds: [...((data.goalIds as string[] | undefined) ?? [])],
          deferred,
        });
        return deferred.promise;
      },
      onStateChange: (projectId, field, state) => {
        fieldStates[projectId] = {
          ...fieldStates[projectId],
          [field]: state,
        };
      },
      onSettledSuccess: (projectId, _field, _payload, updated) => {
        projectsById.set(projectId, updated);
      },
    });

    const renderProject = (projectId: string) =>
      renderTree(
        <ProjectProperties
          key={projectId}
          project={projectsById.get(projectId)!}
          repositories={<div data-testid="repos" />}
          onFieldUpdate={(field, data) => queue.enqueue(projectId, field, data)}
          getFieldSaveState={(field) => fieldStates[projectId]?.[field] ?? "idle"}
        />,
      );

    await renderProject("project-a");
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="project-add-goal"]')!.click();
    });
    const pickA1 = [...document.body.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')]
      .find((button) => button.textContent?.includes("Reliability SLA"))!;
    await act(async () => {
      pickA1.click();
    });
    const pickA2 = [...document.body.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')]
      .find((button) => button.textContent?.includes("Ship API v2"))!;
    await act(async () => {
      pickA2.click();
    });

    expect(saveCalls).toHaveLength(1);
    expect(saveCalls[0]!.projectId).toBe("project-a");
    expect(saveCalls[0]!.goalIds).toEqual(["goal-1"]);

    // Navigate to Project B while Project A's first save is in flight and second pick is queued
    await renderProject("project-b");
    const goalsRowB = container.querySelector('[data-testid="project-goals"]')!.parentElement!.parentElement!;
    expect(goalsRowB.textContent).not.toContain("Reliability SLA");
    expect(goalsRowB.textContent).not.toContain("Saving");

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="project-add-goal"]')!.click();
    });
    const pickB1 = [...document.body.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')]
      .find((button) => button.textContent?.includes("Company North Star"))!;
    await act(async () => {
      pickB1.click();
    });

    expect(saveCalls).toHaveLength(2);
    expect(saveCalls[1]!.projectId).toBe("project-b");
    expect(saveCalls[1]!.goalIds).toEqual(["goal-root"]);

    // Resolve Project B first; Project A must keep its queued edit and saving state
    await act(async () => {
      saveCalls[1]!.deferred.resolve(
        makeProject({
          id: "project-b",
          urlKey: "project-b",
          name: "Beta",
          goalId: "goal-root",
          goalIds: ["goal-root"],
          goals: [{ id: "goal-root", title: "Company North Star" }],
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await renderProject("project-b");
    const goalsSectionB = container.querySelector('[data-testid="project-goals"]')!;
    expect(goalsSectionB.textContent).toContain("Company North Star");
    expect(goalsSectionB.textContent).not.toContain("Reliability SLA");
    expect(goalsSectionB.parentElement!.parentElement!.textContent).toContain("Saved");
    expect(fieldStates["project-b"]?.goals).toBe("saved");
    expect(fieldStates["project-a"]?.goals).toBe("saving");

    // Resolve Project A's first save; its queued ["goal-1", "goal-2"] save must run next
    await act(async () => {
      saveCalls[0]!.deferred.resolve(
        makeProject({
          id: "project-a",
          urlKey: "project-a",
          name: "Alpha",
          goalId: "goal-1",
          goalIds: ["goal-1"],
          goals: [{ id: "goal-1", title: "Reliability SLA" }],
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(saveCalls).toHaveLength(3);
    expect(saveCalls[2]!.projectId).toBe("project-a");
    expect(saveCalls[2]!.goalIds).toEqual(["goal-1", "goal-2"]);

    await act(async () => {
      saveCalls[2]!.deferred.resolve(
        makeProject({
          id: "project-a",
          urlKey: "project-a",
          name: "Alpha",
          goalId: "goal-1",
          goalIds: ["goal-1", "goal-2"],
          goals: [
            { id: "goal-1", title: "Reliability SLA" },
            { id: "goal-2", title: "Ship API v2" },
          ],
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    await renderProject("project-b");
    expect(container.querySelector('[data-testid="project-goals"]')!.textContent).toContain("Company North Star");
    expect(container.querySelector('[data-testid="project-goals"]')!.textContent).not.toContain("Reliability SLA");

    await renderProject("project-a");
    const goalsSectionA = container.querySelector('[data-testid="project-goals"]')!;
    expect(goalsSectionA.textContent).toContain("Reliability SLA");
    expect(goalsSectionA.textContent).toContain("Ship API v2");
    expect(goalsSectionA.parentElement!.parentElement!.textContent).toContain("Saved");
    expect(fieldStates["project-a"]?.goals).toBe("saved");
  });

  it("does not leak optimistic overrides or errors across projects when ProjectProperties switches projects", async () => {
    const projectA = makeProject({ id: "project-a", urlKey: "project-a", name: "Alpha" });
    const projectB = makeProject({ id: "project-b", urlKey: "project-b", name: "Beta" });
    const deferredByProject = new Map<string, ReturnType<typeof createDeferred<void>>>();

    const makeUpdater = (projectId: string) =>
      vi.fn(() => {
        const deferred = createDeferred<void>();
        deferredByProject.set(projectId, deferred);
        return deferred.promise;
      });

    const updateA = makeUpdater("project-a");
    const updateB = makeUpdater("project-b");

    await renderTree(
      <ProjectProperties
        project={projectA}
        repositories={<div data-testid="repos" />}
        onFieldUpdate={updateA}
      />,
    );
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="project-add-goal"]')!.click();
    });
    const pickA = [...document.body.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')]
      .find((button) => button.textContent?.includes("Reliability SLA"))!;
    await act(async () => {
      pickA.click();
    });
    expect(container.querySelector('[data-testid="project-goals"]')!.textContent).toContain("Reliability SLA");

    await renderTree(
      <ProjectProperties
        project={projectB}
        repositories={<div data-testid="repos" />}
        onFieldUpdate={updateB}
      />,
    );
    expect(container.querySelector('[data-testid="project-goals"]')!.textContent).not.toContain("Reliability SLA");

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="project-add-goal"]')!.click();
    });
    const pickB = [...document.body.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')]
      .find((button) => button.textContent?.includes("Ship API v2"))!;
    await act(async () => {
      pickB.click();
    });
    expect(container.querySelector('[data-testid="project-goals"]')!.textContent).toContain("Ship API v2");

    await act(async () => {
      deferredByProject.get("project-a")!.reject(new Error("project-a failed"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.querySelector('[data-testid="project-goals"]')!.textContent).toContain("Ship API v2");
    expect(container.querySelector('[data-testid="project-goals"]')!.textContent).not.toContain("Reliability SLA");

    await act(async () => {
      deferredByProject.get("project-b")!.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.querySelector('[data-testid="project-goals"]')!.textContent).toContain("Ship API v2");
  });

  it("locks ProjectProperties and GoalProperties for viewer members", async () => {
    apiMocks.getCurrentBoardAccess.mockResolvedValue({
      user: { id: "user-1", email: "viewer@example.test", name: "Viewer", image: null },
      userId: "user-1",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
      memberships: [{ companyId: "company-1", membershipRole: "viewer", status: "active" }],
      source: "session",
      keyId: null,
    });

    await renderTree(
      <ProjectProperties
        project={makeProject({
          leadAgentId: "agent-1",
          decisionOwnerUserId: "user-1",
          goalId: "goal-1",
          goalIds: ["goal-1"],
          goals: [{ id: "goal-1", title: "Reliability SLA" }],
        })}
        repositories={<div data-testid="repos" />}
        onUpdate={vi.fn()}
        onArchive={vi.fn()}
      />,
    );

    expect(container.querySelector<HTMLSelectElement>('[data-testid="project-lead-agent"]')!.disabled).toBe(true);
    expect(container.querySelector<HTMLSelectElement>('[data-testid="project-decision-owner"]')!.disabled).toBe(true);
    expect(container.querySelector('[data-testid="project-add-goal"]')).toBeNull();
    expect(container.textContent).not.toContain("Danger Zone");

    const goalUpdate = vi.fn();
    await renderTree(
      <GoalProperties
        goal={makeGoal("goal-2", "Ship API v2", { parentId: "goal-root", ownerAgentId: "agent-1" })}
        onUpdate={goalUpdate}
      />,
    );

    expect(container.querySelector('[data-testid="goal-owner-agent"]')).toBeNull();
    expect(container.querySelector('[data-testid="goal-parent-goal"]')).toBeNull();
    expect(container.textContent).toContain("Lead Alice");
    expect(container.textContent).toContain("Company North Star");
  });

  it("submits leadAgentId, decisionOwnerUserId, and goalIds from NewProjectForm", async () => {
    apiMocks.createProject.mockResolvedValue(makeProject({ id: "project-created", name: "Launch" }));
    const onClose = vi.fn();

    await renderTree(<NewProjectForm companyId="company-1" onClose={onClose} />);

    const nameInput = document.body.querySelector<HTMLInputElement>('input[aria-label="Project name"]')!;
    const leadSelect = document.body.querySelector<HTMLSelectElement>('[data-testid="new-project-lead-agent"]')!;
    const sponsorSelect = document.body.querySelector<HTMLSelectElement>('[data-testid="new-project-decision-owner"]')!;
    const addGoalTrigger = document.body.querySelector<HTMLButtonElement>('[data-testid="new-project-add-goal"]')!;

    await act(async () => {
      changeInput(nameInput, "Launch");
      changeSelect(leadSelect, "agent-2");
      changeSelect(sponsorSelect, "user-2");
      addGoalTrigger.click();
    });

    const goalCheckbox = [...document.body.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')]
      .find((button) => button.textContent?.includes("Reliability SLA"))!;
    await act(async () => {
      goalCheckbox.click();
    });

    const submitBtn = [...document.body.querySelectorAll<HTMLButtonElement>("button[type='submit']")]
      .find((btn) => btn.textContent?.includes("Create project"))!;
    await act(async () => {
      submitBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(apiMocks.createProject).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        name: "Launch",
        leadAgentId: "agent-2",
        decisionOwnerUserId: "user-2",
        goalIds: ["goal-1"],
      }),
    );
    expect(onClose).toHaveBeenCalled();
  });

  it("edits GoalProperties owner and parent goal while excluding self and descendants", async () => {
    const onUpdate = vi.fn();
    await renderTree(
      <GoalProperties
        goal={makeGoal("goal-2", "Ship API v2", { parentId: null, ownerAgentId: null })}
        onUpdate={onUpdate}
      />,
    );

    const ownerSelect = container.querySelector<HTMLSelectElement>('[data-testid="goal-owner-agent"]')!;
    expect([...ownerSelect.options].map((option) => option.value)).not.toContain("agent-term");

    await act(async () => {
      changeSelect(ownerSelect, "agent-1");
    });
    expect(onUpdate).toHaveBeenCalledWith({ ownerAgentId: "agent-1" });

    const parentSelect = container.querySelector<HTMLSelectElement>('[data-testid="goal-parent-goal"]')!;
    const parentValues = [...parentSelect.options].map((option) => option.value);
    expect(parentValues).toContain("goal-root");
    expect(parentValues).not.toContain("goal-2");
    expect(parentValues).not.toContain("goal-child");

    await act(async () => {
      changeSelect(parentSelect, "goal-root");
    });
    expect(onUpdate).toHaveBeenCalledWith({ parentId: "goal-root" });
  });

  it("creates a goal with ownerAgentId in NewGoalDialog", async () => {
    dialogState.open = true;
    apiMocks.createGoal.mockResolvedValue(makeGoal("goal-new", "Cut p99 latency", { ownerAgentId: "agent-1" }));

    await renderTree(<NewGoalDialog />);

    const titleInput = document.body.querySelector<HTMLInputElement>('input[placeholder="Goal title"]')!;
    const ownerTrigger = document.body.querySelector<HTMLButtonElement>('[data-testid="new-goal-owner-trigger"]')!;

    await act(async () => {
      changeInput(titleInput, "Cut p99 latency");
      ownerTrigger.click();
    });

    const ownerOption = [...document.body.querySelectorAll<HTMLButtonElement>("button")]
      .find((btn) => btn.textContent === "Lead Alice")!;
    await act(async () => {
      ownerOption.click();
    });

    const createBtn = [...document.body.querySelectorAll<HTMLButtonElement>("button")]
      .find((btn) => btn.textContent?.includes("Create goal"))!;
    await act(async () => {
      createBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(apiMocks.createGoal).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        title: "Cut p99 latency",
        ownerAgentId: "agent-1",
      }),
    );
  });

  it("renders cyclic goal hierarchies safely in GoalTree without hiding goals", async () => {
    const cyclicGoals = [
      makeGoal("cycle-a", "Cycle Goal A", { parentId: "cycle-b" }),
      makeGoal("cycle-b", "Cycle Goal B", { parentId: "cycle-a" }),
      makeGoal("self-c", "Self Cycle Goal", { parentId: "self-c" }),
    ];

    await renderTree(<GoalTree goals={cyclicGoals} goalLink={(goal) => `/goals/${goal.id}`} />);

    expect(container.textContent).toContain("Cycle Goal A");
    expect(container.textContent).toContain("Cycle Goal B");
    expect(container.textContent).toContain("Self Cycle Goal");
  });
});
