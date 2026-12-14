// @vitest-environment jsdom

import { act as reactAct, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Issue } from "@paperclipai/shared";
import type { IssueBuzzThreadResponse } from "@/api/issues";
import { MemoryRouter } from "@/lib/router";
import { TooltipProvider } from "@/components/ui/tooltip";

const mockGetBuzzThread = vi.fn();

vi.mock("@/api/issues", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/issues")>();
  return {
    ...actual,
    issuesApi: {
      ...actual.issuesApi,
      getBuzzThread: (...args: unknown[]) => mockGetBuzzThread(...args),
    },
  };
});

vi.mock("@/api/file-resources", () => ({
  fileResourcesApi: {
    listRecent: vi.fn().mockResolvedValue([]),
  },
}));

vi.mock("@/hooks/useAgentChatEnabled", () => ({
  useAgentChatEnabled: () => ({ enabled: false }),
}));

vi.mock("@/hooks/useCoordinatorWorkspaceEnabled", () => ({
  useCoordinatorWorkspaceEnabled: () => ({ enabled: false }),
}));

vi.mock("@/hooks/useTaskBrowsers", () => ({
  useTaskBrowsers: () => ({ data: [] }),
}));

vi.mock("@/hooks/useIssueDocuments", () => ({
  useIssueDocuments: () => ({ data: [] }),
}));

vi.mock("@/hooks/useIssuePlanDocument", () => ({
  useIssuePlanDocument: () => ({ data: null }),
}));

vi.mock("@/hooks/useIssueArtifactUploads", () => ({
  useIssueArtifactUploads: () => ({
    files: [],
    isDragging: false,
    onDrop: vi.fn(),
    onDragOver: vi.fn(),
    onDragLeave: vi.fn(),
    onFileInputChange: vi.fn(),
    uploading: false,
  }),
}));

vi.mock("@/components/IssueProperties", () => ({
  IssueProperties: ({ issue }: { issue: Issue }) => (
    <div data-testid="issue-properties-stub">Properties for {issue.identifier ?? issue.id}</div>
  ),
}));

vi.mock("@/components/QueryView", () => ({
  useQueryView: () => ({}),
}));

vi.mock("@/components/coordinator/CoordinatorConversationTasksPanel", () => ({
  CoordinatorConversationTasksPanel: () => null,
}));

vi.mock("@/components/chat/AgentWorkPanels", () => ({
  AgentArtifactsPanel: () => null,
  AgentTasksPanel: () => null,
}));

vi.mock("@/plugins/slots", () => ({
  PluginSlotMount: () => null,
}));

vi.mock("@/context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "22222222-2222-4222-8222-222222222222",
    selectedCompany: {
      id: "22222222-2222-4222-8222-222222222222",
      name: "GH17 Test Co",
      issuePrefix: "GH",
    },
  }),
}));

import { BuzzThreadPanel } from "./BuzzThreadPanel";
import { TaskSidePanel } from "./task-side-panel/TaskSidePanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function act(callback: () => void | Promise<void>) {
  if (typeof reactAct === "function") {
    await reactAct(callback);
    return;
  }
  let result: void | Promise<void> = undefined;
  flushSync(() => {
    result = callback();
  });
  await result;
}

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  const now = new Date("2026-12-14T09:00:00.000Z");
  return {
    id: "11111111-1111-4111-8111-111111111111",
    companyId: "22222222-2222-4222-8222-222222222222",
    projectId: null,
    projectWorkspaceId: null,
    goalId: null,
    parentId: null,
    title: "Promoted Buzz thread task",
    description: null,
    status: "todo",
    priority: "medium",
    assigneeAgentId: null,
    assigneeUserId: null,
    checkoutRunId: null,
    executionRunId: null,
    executionAgentNameKey: null,
    executionLockedAt: null,
    createdByAgentId: "33333333-3333-4333-8333-333333333333",
    createdByUserId: null,
    issueNumber: 17,
    identifier: "GH-17",
    originKind: "manual",
    originId: null,
    originRunId: null,
    requestDepth: 0,
    billingCode: null,
    assigneeAdapterOverrides: null,
    executionWorkspaceId: null,
    executionWorkspacePreference: null,
    executionWorkspaceSettings: null,
    startedAt: null,
    completedAt: null,
    cancelledAt: null,
    hiddenAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as Issue;
}

function makeLiveBuzzResponse(issueId = "11111111-1111-4111-8111-111111111111"): IssueBuzzThreadResponse {
  const channel = "44444444-4444-4444-8444-444444444444";
  const rootId = "a".repeat(64);
  const link = `buzz://message?channel=${channel}&id=${rootId}&thread=${rootId}`;
  return {
    issueId,
    configured: true,
    status: "ok",
    readOnly: true,
    links: [{ link, channel, threadRoot: rootId, linkedMessageId: rootId }],
    threads: [
      {
        link,
        channel,
        threadRoot: rootId,
        linkedMessageId: rootId,
        status: "ok",
        messages: [
          {
            id: rootId,
            pubkey: "1".repeat(64),
            shortPubkey: "11111111",
            authorName: "Marley Human",
            isRoot: true,
            replyToId: null,
            createdAt: "2026-12-14T09:00:00.000Z",
            createdAtUnix: 1797238800,
            text: "Should we promote this to a card?",
          },
          {
            id: "b".repeat(64),
            pubkey: "2".repeat(64),
            shortPubkey: "22222222",
            authorName: "Carbon Buzz Agent",
            isRoot: false,
            replyToId: rootId,
            createdAt: "2026-12-14T09:01:00.000Z",
            createdAtUnix: 1797238860,
            text: "Yes, keep it read-only beside the card.",
          },
        ],
      },
    ],
    message: null,
    fetchedAt: "2026-12-14T09:02:00.000Z",
  };
}

function renderWithQuery(node: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  return {
    client,
    mount: () =>
      act(async () => {
        root!.render(
          <MemoryRouter>
            <TooltipProvider>
              <QueryClientProvider client={client}>{node}</QueryClientProvider>
            </TooltipProvider>
          </MemoryRouter>,
        );
      }),
  };
}

async function flushUi() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
  }
}

describe("BuzzThread side-by-side UI integration (GH-17)", () => {
  beforeEach(() => {
    localStorage.clear();
    mockGetBuzzThread.mockReset();
    if (typeof window !== "undefined" && !window.requestAnimationFrame) {
      window.requestAnimationFrame = (cb) => window.setTimeout(cb, 0);
    }
    if (typeof Element !== "undefined" && typeof Element.prototype.scrollTo !== "function") {
      Element.prototype.scrollTo = vi.fn();
    }
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
    }
    root = null;
    container?.remove();
    container = null;
  });

  it("auto-inserts the read-only Buzz tab in TaskSidePanel alongside card properties with zero compose controls", async () => {
    mockGetBuzzThread.mockResolvedValue(makeLiveBuzzResponse());
    const issue = makeIssue();
    const { mount } = renderWithQuery(
      <TaskSidePanel
        issue={issue}
        accountScope="test-user"
        onUpdate={vi.fn()}
        fileTabsEnabled={false}
        inline
      />,
    );
    await mount();
    await vi.waitFor(async () => {
      await flushUi();
      const tabs = Array.from(container!.querySelectorAll('[role="tab"]'));
      expect(tabs.some((el) => el.textContent?.includes("Buzz"))).toBe(true);
    });

    const tabs = Array.from(container!.querySelectorAll('[role="tab"]'));
    const buzzTab = tabs.find((el) => el.textContent?.includes("Buzz"));
    expect(buzzTab).toBeDefined();

    await act(async () => {
      (buzzTab as HTMLElement).click();
    });
    await vi.waitFor(async () => {
      await flushUi();
      expect(container!.textContent).toContain("Marley Human");
    });
    expect(container!.textContent).toContain("Carbon Buzz Agent");
    expect(container!.textContent).toContain("Should we promote this to a card?");
    expect(container!.textContent).toContain("Yes, keep it read-only beside the card.");
    expect(container!.textContent).toContain("Read-only");

    // Zero compose / reply / write controls anywhere in the Buzz panel
    expect(container!.querySelectorAll("textarea")).toHaveLength(0);
    const inputs = Array.from(container!.querySelectorAll("input"));
    expect(inputs.every((i) => i.type === "file" || i.getAttribute("aria-label")?.includes("Search"))).toBe(true);
    const buttons = Array.from(container!.querySelectorAll("button")).map((b) =>
      (b.textContent ?? "").toLowerCase(),
    );
    expect(buttons.some((label) => /\b(reply|send|post|compose)\b/.test(label))).toBe(false);
  });

  it("omits the Buzz tab in TaskSidePanel when no Buzz thread is linked", async () => {
    mockGetBuzzThread.mockResolvedValue({
      issueId: "55555555-5555-4555-8555-555555555555",
      configured: true,
      status: "no_thread",
      readOnly: true,
      links: [],
      threads: [],
      message: null,
      fetchedAt: "2026-12-14T09:02:00.000Z",
    } satisfies IssueBuzzThreadResponse);

    const { mount } = renderWithQuery(
      <TaskSidePanel
        issue={makeIssue({ id: "55555555-5555-4555-8555-555555555555" })}
        accountScope="test-user"
        onUpdate={vi.fn()}
        fileTabsEnabled={false}
        inline
      />,
    );
    await mount();
    await flushUi();

    const tabs = Array.from(container!.querySelectorAll('[role="tab"]'));
    expect(tabs.some((el) => el.textContent?.includes("Buzz"))).toBe(false);
  });

  it("renders compact BuzzThreadPanel beside classic properties when linked and hides when unlinked", async () => {
    mockGetBuzzThread.mockResolvedValueOnce(makeLiveBuzzResponse("66666666-6666-4666-8666-666666666666"));
    const linked = renderWithQuery(
      <BuzzThreadPanel issueId="66666666-6666-4666-8666-666666666666" compact hideWhenNoThread />,
    );
    await linked.mount();
    await vi.waitFor(async () => {
      await flushUi();
      expect(container!.textContent).toContain("Marley Human");
    });
    expect(container!.textContent).toContain("Carbon Buzz Agent");
    expect(container!.querySelectorAll("textarea")).toHaveLength(0);

    await act(async () => {
      root!.unmount();
    });
    container?.remove();
    root = null;
    container = null;

    mockGetBuzzThread.mockResolvedValueOnce({
      issueId: "77777777-7777-4777-8777-777777777777",
      configured: true,
      status: "no_thread",
      readOnly: true,
      links: [],
      threads: [],
      message: null,
      fetchedAt: "2026-12-14T09:02:00.000Z",
    } satisfies IssueBuzzThreadResponse);
    const unlinked = renderWithQuery(
      <BuzzThreadPanel issueId="77777777-7777-4777-8777-777777777777" compact hideWhenNoThread />,
    );
    await unlinked.mount();
    await flushUi();
    expect(container!.textContent).toBe("");
  });
});
