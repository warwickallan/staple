// @vitest-environment jsdom
// GH-14: GoalDetail is read-only for people who can't edit the company's resources (the same rule as ProjectDetail):
// no inline editors, no "Sub Goal" button, and GoalProperties gets no onUpdate. Editors still get all of them.
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getGoal: vi.fn(),
  listGoals: vi.fn(),
  boardAccess: vi.fn(),
  openPanel: vi.fn(),
}));

vi.mock("../api/goals", () => ({ goalsApi: { get: mocks.getGoal, list: mocks.listGoals, update: vi.fn() } }));
vi.mock("../api/assets", () => ({ assetsApi: { uploadImage: vi.fn() } }));
vi.mock("../api/access", () => ({ accessApi: { getCurrentBoardAccess: mocks.boardAccess } }));
vi.mock("@/lib/company-projects-query", () => ({
  companyProjectsQuery: (companyId: string) => ({ queryKey: ["projects", companyId], queryFn: async () => [] }),
}));
vi.mock("@/lib/router", () => ({ useParams: () => ({ goalId: "goal-1" }) }));
vi.mock("../context/PanelContext", () => ({
  usePanel: () => ({ openPanel: mocks.openPanel, closePanel: vi.fn(), panelVisible: false, setPanelVisible: vi.fn() }),
}));
vi.mock("../context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1", setSelectedCompanyId: vi.fn() }) }));
vi.mock("../context/DialogContext", () => ({ useDialogActions: () => ({ openNewGoal: vi.fn() }) }));
vi.mock("../context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("../components/GoalProperties", () => ({
  GoalProperties: () => <div data-testid="goal-properties" />,
}));
vi.mock("../components/GoalTree", () => ({ GoalTree: () => <div /> }));
vi.mock("../components/InlineEditor", () => ({ InlineEditor: ({ value }: { value: string }) => <span data-testid="inline-editor">{value}</span> }));
vi.mock("../components/EntityRow", () => ({ EntityRow: () => <div /> }));

import { GoalDetail } from "./GoalDetail";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const goal = {
  id: "goal-1", companyId: "company-1", title: "Grow revenue", description: "Twice last year", level: "team",
  status: "active", parentId: null, ownerAgentId: null, ownerUserId: null, createdAt: new Date(), updatedAt: new Date(),
};

function access(role: "admin" | "viewer") {
  return {
    userId: "user-1", isInstanceAdmin: false, source: "session", companyIds: ["company-1"],
    memberships: [{ companyId: "company-1", membershipRole: role, status: "active" }],
  };
}

describe("GH-14: GoalDetail read-only gating", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getGoal.mockResolvedValue(goal);
    mocks.listGoals.mockResolvedValue([goal]);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    document.body.innerHTML = "";
  });

  // The properties panel is handed to openPanel as an element; read the props it was given last.
  function panelProps() {
    const calls = mocks.openPanel.mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    return (calls.at(-1)![0] as { props: { onUpdate?: unknown } }).props;
  }

  async function render(node: ReactNode) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => root.render(<QueryClientProvider client={client}>{node}</QueryClientProvider>));
    for (let i = 0; i < 4; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  }

  it("a viewer sees the goal as plain text, with no editors, no Sub Goal button and no property updates", async () => {
    mocks.boardAccess.mockResolvedValue(access("viewer"));
    await render(<GoalDetail />);
    expect(container.textContent).toContain("Grow revenue");
    expect(container.textContent).toContain("Twice last year");
    expect(container.querySelectorAll('[data-testid="inline-editor"]').length).toBe(0);
    expect([...container.querySelectorAll("button")].some((b) => b.textContent?.includes("Sub Goal"))).toBe(false);
    expect(panelProps().onUpdate).toBeUndefined();
  });

  it("an admin gets the inline editors, the Sub Goal button and property updates", async () => {
    mocks.boardAccess.mockResolvedValue(access("admin"));
    await render(<GoalDetail />);
    expect(container.querySelectorAll('[data-testid="inline-editor"]').length).toBe(2);
    expect([...container.querySelectorAll("button")].some((b) => b.textContent?.includes("Sub Goal"))).toBe(true);
    expect(typeof panelProps().onUpdate).toBe("function");
  });
});
