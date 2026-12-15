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

describe("GH-14: project lead can be a person or an agent", () => {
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

  it("offers People and Agents; picking a person sends only leadUserId when there is no lead", async () => {
    const onFieldUpdate = vi.fn(async () => undefined);
    await renderTree(<ProjectProperties project={makeProject()} repositories={<div />} onFieldUpdate={onFieldUpdate} />);
    const select = container.querySelector<HTMLSelectElement>('[data-testid="project-lead-agent"]')!;
    const groups = [...select.querySelectorAll("optgroup")].map((g) => g.label);
    expect(groups).toEqual(["People", "Agents"]);
    const values = [...select.options].map((o) => o.value);
    expect(values).toEqual(expect.arrayContaining(["", "user:user-1", "user:user-2", "agent-1", "agent-2"]));
    expect(select.options[0]!.textContent).toBe("No lead");
    await act(async () => { changeSelect(select, "user:user-2"); });
    expect(onFieldUpdate).toHaveBeenCalledWith("lead_agent", { leadUserId: "user-2" });
  });

  it("picking a person on an agent-led project clears the agent lead", async () => {
    const onFieldUpdate = vi.fn(async () => undefined);
    await renderTree(<ProjectProperties project={makeProject({ leadAgentId: "agent-1" })} repositories={<div />} onFieldUpdate={onFieldUpdate} />);
    const select = container.querySelector<HTMLSelectElement>('[data-testid="project-lead-agent"]')!;
    expect(select.value).toBe("agent-1");
    await act(async () => { changeSelect(select, "user:user-1"); });
    expect(onFieldUpdate).toHaveBeenCalledWith("lead_agent", { leadUserId: "user-1", leadAgentId: null });
  });

  it("shows a human lead, and picking an agent or No lead clears the person", async () => {
    const onFieldUpdate = vi.fn(async () => undefined);
    await renderTree(<ProjectProperties project={makeProject({ leadUserId: "user-2" })} repositories={<div />} onFieldUpdate={onFieldUpdate} />);
    const select = container.querySelector<HTMLSelectElement>('[data-testid="project-lead-agent"]')!;
    expect(select.value).toBe("user:user-2");
    await act(async () => { changeSelect(select, "agent-2"); });
    expect(onFieldUpdate).toHaveBeenLastCalledWith("lead_agent", { leadAgentId: "agent-2", leadUserId: null });
    await act(async () => { changeSelect(select, ""); });
    expect(onFieldUpdate).toHaveBeenLastCalledWith("lead_agent", { leadAgentId: null, leadUserId: null });
  });

  it("NewProjectForm can create a project with a person lead (leadUserId only, no leadAgentId)", async () => {
    apiMocks.createProject.mockResolvedValue(makeProject({ id: "project-created", name: "Launch" }));
    const onClose = vi.fn();
    await renderTree(<NewProjectForm companyId="company-1" onClose={onClose} />);
    const nameInput = document.body.querySelector<HTMLInputElement>('input[aria-label="Project name"]')!;
    const leadSelect = document.body.querySelector<HTMLSelectElement>('[data-testid="new-project-lead-agent"]')!;
    expect([...leadSelect.querySelectorAll("optgroup")].map((g) => g.label)).toEqual(["People", "Agents"]);
    expect(leadSelect.options[0]!.textContent).toBe("No lead");
    await act(async () => {
      changeInput(nameInput, "Launch");
      changeSelect(leadSelect, "user:user-2");
    });
    const submitBtn = [...document.body.querySelectorAll<HTMLButtonElement>("button[type='submit']")]
      .find((btn) => btn.textContent?.includes("Create project"))!;
    await act(async () => {
      submitBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(apiMocks.createProject).toHaveBeenCalledTimes(1);
    const body = apiMocks.createProject.mock.calls[0]![1] as Record<string, unknown>;
    expect(body).toMatchObject({ name: "Launch", leadUserId: "user-2" });
    expect(body).not.toHaveProperty("leadAgentId");
    expect(onClose).toHaveBeenCalled();
  });
});