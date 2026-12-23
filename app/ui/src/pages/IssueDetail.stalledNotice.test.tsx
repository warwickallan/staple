// @vitest-environment jsdom
import { act, forwardRef, useImperativeHandle, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, Issue, IssueRecoveryAction } from "@paperclipai/shared";
import { BreadcrumbProvider } from "../context/BreadcrumbContext";
import { PanelProvider } from "../context/PanelContext";
import { ThemeProvider } from "../context/ThemeContext";
import { ToastProvider } from "../context/ToastContext";
import { DialogProvider } from "../context/DialogContext";
import { buildRepeatedAutomaticRunsNoticeSeed, buildStrandedRecoveryEscalationNotice } from "../../../server/src/services/recovery/stranded-notice";
import { IssueDetail } from "./IssueDetail";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const COMPANY_ID = "company-1";
const AGENT: Agent = {
  id: "agent-cos",
  companyId: COMPANY_ID,
  name: "Chief of Staff",
  urlKey: "chief-of-staff",
  role: "ceo",
  title: "Chief of Staff",
  icon: null,
  status: "idle",
  reportsTo: null,
  capabilities: null,
  adapterType: "claude_local",
  adapterConfig: {},
  runtimeConfig: {},
  budgetMonthlyCents: 0,
  spentMonthlyCents: 0,
  pauseReason: null,
  pausedAt: null,
  permissions: { canCreateAgents: false },
  lastHeartbeatAt: null,
  metadata: null,
  createdAt: new Date("2026-08-01T10:00:00Z"),
  updatedAt: new Date("2026-08-01T10:00:00Z"),
};

const BASE_ISSUE: Issue = {
  id: "11111111-1111-4111-8111-111111111111",
  companyId: COMPANY_ID,
  projectId: null,
  projectWorkspaceId: null,
  goalId: null,
  parentId: null,
  title: "Stalled task",
  description: "The agent keeps finishing without saying whether this is done.",
  status: "in_progress",
  priority: "medium",
  reviewPolicy: null,
  assigneeAgentId: AGENT.id,
  assigneeUserId: null,
  responsibleUserId: null,
  checkoutRunId: null,
  executionRunId: null,
  executionAgentNameKey: null,
  executionLockedAt: null,
  createdByAgentId: null,
  createdByUserId: "user-1",
  issueNumber: 6794,
  identifier: "PAP-6794",
  originKind: "manual",
  originId: null,
  originRunId: null,
  requestDepth: 0,
  billingCode: null,
  assigneeAdapterOverrides: null,
  executionPolicy: null,
  executionState: null,
  executionWorkspaceId: null,
  executionWorkspacePreference: null,
  executionWorkspaceSettings: null,
  startedAt: null,
  completedAt: null,
  cancelledAt: null,
  hiddenAt: null,
  project: null,
  goal: null,
  currentExecutionWorkspace: null,
  workProducts: [],
  mentionedProjects: [],
  myLastTouchAt: null,
  lastExternalCommentAt: null,
  lastActivityAt: null,
  isUnreadForMe: false,
  workMode: "standard",
  createdAt: new Date("2026-08-01T10:00:00Z"),
  updatedAt: new Date("2026-08-01T10:00:00Z"),
};

const testState = vi.hoisted(() => ({
  isMobile: false,
  issue: null as Issue | null,
  comments: [] as unknown[],
  runs: [] as unknown[],
  resolved: [] as unknown[],
}));

const stableMocks = vi.hoisted(() => {
  const companyId = "company-1";
  const selectedCompany = { id: companyId, name: "Paperclip", issuePrefix: "PAP" };
  const companies = [selectedCompany];
  return {
    setSidebarOpen: vi.fn(),
    toggleSidebar: vi.fn(),
    companyContext: {
      selectedCompanyId: companyId,
      selectedCompany,
      companies,
      setSelectedCompanyId: vi.fn(),
    },
    optionalCompanyContext: {
      selectedCompanyId: companyId,
      selectedCompany,
      companies,
    },
    pluginSlots: { slots: [] },
    pluginLaunchers: { launchers: [] },
  };
});

vi.mock("../components/MarkdownEditor", () => {
  const MarkdownEditor = forwardRef(function MockMarkdownEditor(
    {
      value,
      onChange,
      placeholder,
      disabled,
    }: {
      value: string;
      onChange: (value: string) => void;
      placeholder?: string;
      disabled?: boolean;
    },
    ref: React.ForwardedRef<{ focus: () => void; insertMarkdown?: (value: string) => void }>,
  ) {
    useImperativeHandle(ref, () => ({
      focus: () => {},
      insertMarkdown: () => {},
    }));
    return (
      <textarea
        data-testid="mock-markdown-editor"
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      />
    );
  });
  return { MarkdownEditor };
});

vi.mock("../context/SidebarContext", () => ({
  useSidebar: () => ({
    isMobile: testState.isMobile,
    sidebarOpen: false,
    setSidebarOpen: stableMocks.setSidebarOpen,
    toggleSidebar: stableMocks.toggleSidebar,
  }),
}));

vi.mock("../context/CompanyContext", () => ({
  useCompany: () => stableMocks.companyContext,
  useOptionalCompany: () => stableMocks.optionalCompanyContext,
}));

vi.mock("../context/LiveUpdatesProvider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../context/LiveUpdatesProvider")>();
  return {
    ...actual,
    useTaskRunLiveUpdates: () => ({
      subscribe: () => () => undefined,
    }),
    useTranscriptLiveStream: () => ({
      events: [],
      connected: false,
    }),
  };
});

vi.mock("../context/DesignSandboxContext", () => ({
  useDesignSandbox: () => false,
}));

vi.mock("../hooks/useStreamlinedUiEnabled", () => ({
  useStreamlinedUiEnabled: () => ({ enabled: true, loaded: true }),
}));

vi.mock("../hooks/useClassicTaskInterfaceEnabled", () => ({
  useClassicTaskInterfaceEnabled: () => ({ enabled: false, loaded: true }),
}));

vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ enabled: false, loaded: true, userId: "user-1" }),
}));

vi.mock("@/plugins/slots", () => ({
  usePluginSlots: () => stableMocks.pluginSlots,
  PluginSlotOutlet: () => null,
  PluginSlotMount: () => null,
}));

vi.mock("@/plugins/launchers", () => ({
  usePluginLaunchers: () => stableMocks.pluginLaunchers,
  PluginLauncherOutlet: () => null,
}));

vi.mock("../components/task-side-panel", () => ({ TaskSidePanel: () => null }));

vi.mock("@/lib/router", async () => {
  const actual = await vi.importActual<typeof import("react-router-dom")>("react-router-dom");
  return {
    ...actual,
    Link: ({ to, children, ...props }: { to: string; children: ReactNode } & React.ComponentProps<"a">) => (
      <a href={to} {...props}>{children}</a>
    ),
  };
});

function installMockFetch() {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const pathname = new URL(rawUrl, "http://localhost").pathname;
    const method = (init?.method ?? "GET").toUpperCase();
    const json = (data: unknown) =>
      new Response(JSON.stringify(data), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });

    if (pathname === "/api/auth/get-session") {
      return json({ session: { id: "session-1", userId: "user-1" }, user: { id: "user-1", email: "riley@example.com", name: "Riley Board", image: null }, sentryDsn: null });
    }
    if (pathname === "/api/instance/settings/experimental") {
      return json({ enableStreamlinedUi: true, enableAgentChat: true, enableChatConnectors: true });
    }
    if (pathname === "/api/workspace-preferences/me") {
      return json({ userId: "user-1", coordinatorWorkspaceEnabled: false, updatedAt: null });
    }
    if (pathname === "/api/cli-auth/me") {
      return json({ source: "local_implicit", isInstanceAdmin: true, companyIds: [COMPANY_ID], memberships: [] });
    }
    if (pathname === `/api/companies/${COMPANY_ID}/agents`) {
      return json([AGENT]);
    }
    if (pathname === `/api/companies/${COMPANY_ID}/access/user-directory`) {
      return json({ users: [{ principalId: "user-1", status: "active", user: { name: "Riley Board" } }] });
    }
    if (method === "POST" && pathname.endsWith("/recovery-actions/resolve")) {
      testState.resolved.push(JSON.parse(String(init?.body)));
      testState.issue = { ...testState.issue!, status: "todo", activeRecoveryAction: null };
      return json({ issue: testState.issue, recoveryAction: null });
    }
    if (/^\/api\/issues\/[^/]+\/comments$/.test(pathname)) return json(testState.comments);
    if (/^\/api\/issues\/[^/]+\/runs$/.test(pathname)) return json(testState.runs);
    if (/^\/api\/issues\/[^/]+$/.test(pathname)) return json(testState.issue);
    if (/^\/api\/issues\/[^/]+\/recent-comments$/.test(pathname)) {
      return json({ comments: testState.comments, hasMore: false, latestCommentId: null });
    }
    if (/^\/api\/issues\/[^/]+\/queued-comments$/.test(pathname)) {
      return json({ queues: [], items: [], revision: "rev-1" });
    }
    if (/^\/api\/issues\/[^/]+\/tree-control\/state$/.test(pathname)) {
      return json({ activePauseHold: null });
    }
    if (/^\/api\/issues\/[^/]+\/documents\/plan$/.test(pathname)) {
      return new Response(JSON.stringify({ error: "Not found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (/^\/api\/issues\/[^/]+\/chat-binding$/.test(pathname)) {
      return json(null);
    }
    if (/^\/api\/issues\/[^/]+\/(active-run|runner-goal)$/.test(pathname)) {
      return json(null);
    }
    if (/^\/api\/companies\/[^/]+\/email\/tasks\/[^/]+$/.test(pathname)) {
      return json(null);
    }
    return json([]);
  }) as typeof fetch;

  return () => {
    globalThis.fetch = originalFetch;
  };
}

const RUN_ID = "33333333-3333-4333-8333-333333333333";
const ACTION_ID = "55555555-5555-4555-8555-555555555555";
/** Every page must show this one, so a missing notice was left out and not just never loaded. */
const EARLIER = "Please finish the shelf list.";
const WORDS = "The agent keeps finishing its runs without saying whether this task is done";

/** The task as the server stores and returns it: the notice comes from the server's own builder. */
function storeStalledTask(options: {
  ownerType?: IssueRecoveryAction["ownerType"];
  interruption?: Partial<NonNullable<Issue["interruption"]>>;
  runStatus?: "succeeded" | "failed";
} = {}) {
  const runStatus = options.runStatus ?? "succeeded";
  const notice = buildStrandedRecoveryEscalationNotice({
    seed: buildRepeatedAutomaticRunsNoticeSeed(),
    recoveryCause: "successful_run_missing_state",
    recoveryActionId: ACTION_ID,
    recoveryOwner: null,
    sourceRun: { id: RUN_ID, agentId: AGENT.id, status: runStatus },
  });
  // What hid it: the server files this notice as its own to handle, whoever owns the action.
  expect(notice.metadata.recoveryResponsibility).toBe("system");
  testState.comments = [{
    id: "77777777-7777-4777-8777-777777777777", companyId: COMPANY_ID, issueId: BASE_ISSUE.id,
    authorType: "user", authorAgentId: null, authorUserId: "user-1", body: EARLIER, presentation: null, metadata: null,
    createdAt: "2026-08-01T10:00:30.000Z", updatedAt: "2026-08-01T10:00:30.000Z",
  }, {
    id: "66666666-6666-4666-8666-666666666666", companyId: COMPANY_ID, issueId: BASE_ISSUE.id,
    authorType: "system", authorAgentId: null, authorUserId: null, ...notice,
    createdAt: "2026-08-01T10:05:00.000Z", updatedAt: "2026-08-01T10:05:00.000Z",
  }];
  testState.runs = [{
    runId: RUN_ID, status: runStatus, agentId: AGENT.id, adapterType: "claude_local", runtimeMode: "legacy",
    createdAt: "2026-08-01T10:01:00.000Z", startedAt: "2026-08-01T10:01:00.000Z", finishedAt: "2026-08-01T10:04:00.000Z",
    invocationSource: "automation", usageJson: null, resultJson: null,
    execution: runStatus === "failed" ? null : {
      phase: "completed", label: "Completed", cause: null, lastConfirmedActivityAt: null, retryAt: null, attempt: 1, maxAttempts: 1,
      recoveryOwner: null, nextAction: null, permittedActions: [], predecessorRunId: null, successorRunId: null,
    },
  }];
  testState.issue = {
    ...BASE_ISSUE,
    status: "blocked",
    activeRecoveryAction: {
      id: ACTION_ID, companyId: COMPANY_ID, sourceIssueId: BASE_ISSUE.id, recoveryIssueId: null,
      kind: "stranded_assigned_issue", status: "active", ownerType: options.ownerType ?? "board",
      ownerAgentId: null, ownerUserId: null, previousOwnerAgentId: AGENT.id, returnOwnerAgentId: AGENT.id,
      cause: "successful_run_missing_state", fingerprint: "stalled", evidence: { latestRunId: RUN_ID },
      nextAction: "Press Retry.", wakePolicy: null, monitorPolicy: null, attemptCount: 1, maxAttempts: 1,
      timeoutAt: null, lastAttemptAt: null, outcome: null, resolutionNote: null, resolvedAt: null,
      createdAt: "2026-08-01T10:05:00.000Z", updatedAt: "2026-08-01T10:05:00.000Z",
    },
    // A run that ended cleanly reads as resolved, although the task is stopped.
    interruption: {
      intentId: null, responsibility: "system", state: "resolved", nextRetryAt: null, canRetry: false,
      userAction: null, sourceRunIds: [RUN_ID], observedRunId: RUN_ID, observedRunStatus: runStatus,
      ...options.interruption,
    },
  };
}

describe("a stalled task's page (GH-379)", () => {
  let container: HTMLDivElement;
  let root: Root;
  let client: QueryClient;
  let restoreFetch: () => void;

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    testState.isMobile = false;
    testState.resolved = [];
    restoreFetch = installMockFetch();
    globalThis.ResizeObserver ??= class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, writable: true, value: vi.fn() });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    container.remove();
    restoreFetch();
  });

  async function flush() {
    for (let i = 0; i < 10; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    }
  }

  async function openTask() {
    const providers = (children: ReactNode) => (
      <QueryClientProvider client={client}>
        <ThemeProvider>
          <ToastProvider>
            <DialogProvider>
              <PanelProvider>
                <BreadcrumbProvider>
                  <MemoryRouter initialEntries={["/PAP/issues/PAP-6794"]}>{children}</MemoryRouter>
                </BreadcrumbProvider>
              </PanelProvider>
            </DialogProvider>
          </ToastProvider>
        </ThemeProvider>
      </QueryClientProvider>
    );
    await act(async () => {
      root.render(providers(
        <Routes>
          <Route path="/:companyPrefix/issues/:issueId" element={<IssueDetail />} />
        </Routes>,
      ));
    });
    await flush();
    expect(container.textContent).toContain("Stalled task");
    expect(container.textContent).toContain(EARLIER);
  }

  const retryButtons = () => [...container.querySelectorAll("button")].filter((button) => button.textContent?.trim() === "Retry");

  it.each([["desktop", false], ["phone", true]] as const)("shows the notice's words and a Retry that restarts the task (%s)", async (_name, isMobile) => {
    testState.isMobile = isMobile;
    storeStalledTask();
    await openTask();

    expect(container.textContent).toContain("Agent needs attention");
    expect(container.textContent).toContain(WORDS);
    expect(container.textContent).toContain("Mark the task done if it is");
    expect(retryButtons()).toHaveLength(1);

    await act(async () => retryButtons()[0]!.click());
    await flush();
    expect(testState.resolved).toMatchObject([{ actionId: ACTION_ID, outcome: "restored", sourceIssueStatus: "todo" }]);
    expect(container.textContent).not.toContain(WORDS);
    expect(retryButtons()).toHaveLength(0);
  });

  it.each(["system", "agent"] as const)("keeps the notice hidden while the %s owns the recovery", async (ownerType) => {
    storeStalledTask({ ownerType });
    await openTask();
    expect(container.textContent).not.toContain(WORDS);
    expect(retryButtons()).toHaveLength(0);
  });

  it("does not repeat a failed run that already has its own card and Retry", async () => {
    storeStalledTask({ runStatus: "failed", interruption: { state: "failed", canRetry: true } });
    await openTask();
    expect(container.textContent).not.toContain(WORDS);
    expect(retryButtons()).toHaveLength(1);
  });
});
