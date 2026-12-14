// @vitest-environment jsdom
import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Agent, Goal } from "@paperclipai/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";

const apiMocks = vi.hoisted(() => ({
  getCurrentBoardAccess: vi.fn(),
  listUserDirectory: vi.fn(),
  listMembers: vi.fn(),
  listAgents: vi.fn(),
  listGoals: vi.fn(),
  createGoal: vi.fn(),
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

vi.mock("@/lib/router", () => ({
  Link: ({ to, children, ...props }: { to: string; children: ReactNode } & ComponentProps<"a">) => (
    <a href={to} {...props}>{children}</a>
  ),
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

import { GoalProperties } from "./GoalProperties";
import { NewGoalDialog } from "./NewGoalDialog";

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
    ownerUserId: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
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

describe("Goal ownerUserId UI", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    vi.clearAllMocks();
    dialogState.open = false;
    dialogState.defaults = {};

    apiMocks.getCurrentBoardAccess.mockResolvedValue({
      user: { id: "user-1", email: "alice@example.test", name: "Alice Sponsor", image: null },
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
    ]);
    apiMocks.listGoals.mockResolvedValue([]);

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

  it("loads user-directory (never listMembers) and switches between human, agent, and no owner", async () => {
    const onUpdate = vi.fn();
    await renderTree(
      <GoalProperties
        goal={makeGoal("goal-1", "Reliability SLA")}
        onUpdate={onUpdate}
      />,
    );

    expect(apiMocks.listUserDirectory).toHaveBeenCalledWith("company-1");
    expect(apiMocks.listMembers).not.toHaveBeenCalled();

    const ownerSelect = container.querySelector<HTMLSelectElement>('[data-testid="goal-owner-agent"]')!;
    const optgroupLabels = [...ownerSelect.querySelectorAll("optgroup")].map((group) => group.label);
    expect(optgroupLabels).toEqual(["People", "Agents"]);
    const optionValues = [...ownerSelect.options].map((option) => option.value);
    expect(optionValues).toEqual(["", "user:user-1", "user:user-2", "agent-1", "agent-2"]);

    await act(async () => {
      changeSelect(ownerSelect, "user:user-1");
    });
    expect(onUpdate).toHaveBeenNthCalledWith(1, { ownerUserId: "user-1" });

    // Re-render with persisted human owner, then switch to agent
    await renderTree(
      <GoalProperties
        goal={makeGoal("goal-1", "Reliability SLA", { ownerUserId: "user-1", ownerAgentId: null })}
        onUpdate={onUpdate}
      />,
    );
    const ownerSelectAfterHuman = container.querySelector<HTMLSelectElement>('[data-testid="goal-owner-agent"]')!;
    expect(ownerSelectAfterHuman.value).toBe("user:user-1");

    await act(async () => {
      changeSelect(ownerSelectAfterHuman, "agent-1");
    });
    expect(onUpdate).toHaveBeenNthCalledWith(2, { ownerAgentId: "agent-1", ownerUserId: null });

    // Re-render with persisted agent owner, then switch to user-2 and clear
    await renderTree(
      <GoalProperties
        goal={makeGoal("goal-1", "Reliability SLA", { ownerAgentId: "agent-1", ownerUserId: null })}
        onUpdate={onUpdate}
      />,
    );
    const ownerSelectAfterAgent = container.querySelector<HTMLSelectElement>('[data-testid="goal-owner-agent"]')!;
    expect(ownerSelectAfterAgent.value).toBe("agent-1");

    await act(async () => {
      changeSelect(ownerSelectAfterAgent, "user:user-2");
    });
    expect(onUpdate).toHaveBeenNthCalledWith(3, { ownerUserId: "user-2", ownerAgentId: null });

    await act(async () => {
      changeSelect(ownerSelectAfterAgent, "");
    });
    expect(onUpdate).toHaveBeenNthCalledWith(4, { ownerAgentId: null, ownerUserId: null });
  });

  it("renders a fallback option when ownerUserId is absent from user-directory", async () => {
    await renderTree(
      <GoalProperties
        goal={makeGoal("goal-1", "Legacy Goal", { ownerUserId: "user-missing-99" })}
        onUpdate={vi.fn()}
      />,
    );

    const ownerSelect = container.querySelector<HTMLSelectElement>('[data-testid="goal-owner-agent"]')!;
    expect(ownerSelect.value).toBe("user:user-missing-99");
    expect([...ownerSelect.options].some((option) => option.textContent?.includes("Selected user (user-mis)"))).toBe(
      true,
    );
  });

  it("displays resolved human owner name read-only for viewers without exposing an editable select", async () => {
    apiMocks.getCurrentBoardAccess.mockResolvedValue({
      user: { id: "user-2", email: "bob@example.test", name: "Bob Member", image: null },
      userId: "user-2",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
      memberships: [{ companyId: "company-1", membershipRole: "viewer", status: "active" }],
      source: "session",
      keyId: null,
    });

    await renderTree(
      <GoalProperties
        goal={makeGoal("goal-1", "Human Goal", { ownerUserId: "user-1" })}
        onUpdate={vi.fn()}
      />,
    );

    expect(apiMocks.listUserDirectory).toHaveBeenCalledWith("company-1");
    expect(apiMocks.listMembers).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="goal-owner-agent"]')).toBeNull();
    expect(container.textContent).toContain("Alice Sponsor");
  });

  it("submits ownerUserId from NewGoalDialog People group without sending ownerAgentId", async () => {
    dialogState.open = true;
    apiMocks.createGoal.mockResolvedValue(makeGoal("goal-new", "Cut incidents", { ownerUserId: "user-1" }));

    await renderTree(<NewGoalDialog />);

    expect(apiMocks.listUserDirectory).toHaveBeenCalledWith("company-1");
    expect(apiMocks.listMembers).not.toHaveBeenCalled();

    const titleInput = document.body.querySelector<HTMLInputElement>('input[placeholder="Goal title"]')!;
    const ownerTrigger = document.body.querySelector<HTMLButtonElement>('[data-testid="new-goal-owner-trigger"]')!;
    expect(ownerTrigger.textContent).toContain("Owner");

    await act(async () => {
      changeInput(titleInput, "Cut incidents");
      ownerTrigger.click();
    });

    expect(document.body.textContent).toContain("People");
    expect(document.body.textContent).toContain("Agents");

    const userOption = [...document.body.querySelectorAll<HTMLButtonElement>("button")]
      .find((btn) => btn.textContent === "Alice Sponsor")!;
    await act(async () => {
      userOption.click();
    });

    expect(ownerTrigger.textContent).toContain("Alice Sponsor");

    const createBtn = [...document.body.querySelectorAll<HTMLButtonElement>("button")]
      .find((btn) => btn.textContent?.includes("Create goal"))!;
    await act(async () => {
      createBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(apiMocks.createGoal).toHaveBeenCalledWith(
      "company-1",
      expect.objectContaining({
        title: "Cut incidents",
        ownerUserId: "user-1",
      }),
    );
    const payload = apiMocks.createGoal.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(payload.ownerAgentId).toBeUndefined();
  });
});
