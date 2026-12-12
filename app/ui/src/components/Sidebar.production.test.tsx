// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryKeys } from "../lib/queryKeys";
import { Sidebar } from "./Sidebar.production";

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", name: "Staple", issuePrefix: "PAP" },
  }),
}));

vi.mock("../context/DialogContext", () => ({
  useDialogActions: () => ({ openNewIssue: vi.fn() }),
}));

vi.mock("../context/SidebarContext", () => ({
  useSidebar: () => ({
    sidebarOpen: true,
    setSidebarOpen: vi.fn(),
    toggleSidebar: vi.fn(),
    isMobile: false,
  }),
}));

vi.mock("../hooks/useInboxBadge", () => ({
  useInboxBadge: () => ({ inbox: 0, failedRuns: 0 }),
}));

vi.mock("../hooks/useAttentionViews", () => ({
  useAttentionBadge: () => ({ count: 0 }),
}));

vi.mock("../hooks/useResponsibilitiesEnabled", () => ({
  useResponsibilitiesEnabled: () => ({ enabled: false }),
}));

vi.mock("../hooks/useSharedPolling", () => ({
  useSharedPollingQuery: () => ({
    isLeader: true,
    enabled: true,
    refetchInterval: false,
    publish: () => {},
  }),
  usePublishSharedQueryData: () => {},
}));

vi.mock("../api/heartbeats", () => ({
  heartbeatsApi: { liveRunsForCompany: vi.fn(async () => []) },
}));

vi.mock("../api/instanceSettings", () => ({
  instanceSettingsApi: {
    getExperimental: vi.fn(async () => ({
      enableApps: false,
      enableCases: false,
      enableConferenceRoomChat: false,
      enableDecisions: false,
      enableGoalsSidebarLink: false,
      enableIsolatedWorkspaces: false,
      enableStatusCards: false,
    })),
  },
}));

vi.mock("./SidebarCompanyMenu.production", () => ({
  SidebarCompanyMenu: () => <div data-testid="company-menu" />,
}));

vi.mock("./SidebarAgents.production", () => ({
  SidebarAgents: () => <div data-testid="sidebar-agents" />,
}));

vi.mock("./SidebarProjects", () => ({
  SidebarProjects: () => null,
}));

vi.mock("./SidebarStarredProjects.production", () => ({
  SidebarStarredProjects: () => null,
}));

vi.mock("@/plugins/slots", () => ({
  PluginSlotOutlet: () => null,
}));

vi.mock("@/plugins/launchers", () => ({
  PluginLauncherOutlet: () => null,
}));

const flagsOff = {
  enableApps: false,
  enableCases: false,
  enableConferenceRoomChat: false,
  enableDecisions: false,
  enableGoalsSidebarLink: false,
  enableIsolatedWorkspaces: false,
  enableStatusCards: false,
};

function sectionByLabel(root: ParentNode, label: string): HTMLElement {
  const match = Array.from(root.querySelectorAll('[data-slot="sidebar-group-label"]')).find(
    (el) => el.textContent === label,
  );
  const section = match?.closest('[data-slot="collapsible"]');
  if (!section) throw new Error(`missing ${label} section`);
  return section as HTMLElement;
}

describe("Sidebar production approvals link", () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    flushSync(() => root?.unmount());
    root = null;
    container.remove();
  });

  it("renders one Company Approvals item on the existing approvals route", () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    queryClient.setQueryData(queryKeys.instance.experimentalSettings, flagsOff);
    queryClient.setQueryData(queryKeys.liveRuns("company-1"), []);

    root = createRoot(container);
    flushSync(() => {
      root!.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/PAP/dashboard"]}>
            <Sidebar />
          </MemoryRouter>
        </QueryClientProvider>,
      );
    });

    const company = sectionByLabel(container, "Company");
    const work = sectionByLabel(container, "Work");
    const approvals = company.querySelector('a[href="/PAP/approvals"]');
    const org = company.querySelector('a[href="/PAP/org"]');

    expect(org).not.toBeNull();
    expect(approvals).not.toBeNull();
    expect(approvals?.textContent).toBe("Approvals");
    expect(approvals?.querySelector("svg")).not.toBeNull();
    expect(approvals?.className).toBe(org?.className);
    expect(container.querySelectorAll('a[href="/PAP/approvals"]')).toHaveLength(1);
    expect(work.querySelector('a[href="/PAP/approvals"]')).toBeNull();
    expect(container.querySelector('a[href="/PAP/goals"]')).toBeNull();
    expect(container.querySelector('a[href="/PAP/decisions"]')).toBeNull();
  });
});
