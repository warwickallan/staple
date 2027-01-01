// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApprovalDetail } from "./ApprovalDetail";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({ get: vi.fn(), listComments: vi.fn(async () => []), listIssues: vi.fn(async () => []) }));
vi.mock("../api/approvals", () => ({ approvalsApi: api }));
vi.mock("../api/agents", () => ({ agentsApi: { list: vi.fn(async () => []) } }));
vi.mock("../context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1", setSelectedCompanyId: vi.fn() }) }));
vi.mock("../context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("../components/ApprovalPayload", () => ({
  approvalLabel: () => "Approval", typeIcon: {}, defaultTypeIcon: () => null, ApprovalPayloadRenderer: () => null,
}));
vi.mock("@/lib/router", () => ({
  Link: ({ children }: { children?: ReactNode }) => <a>{children}</a>,
  useNavigate: () => vi.fn(),
  useParams: () => ({ approvalId: "approval-1" }),
  useSearchParams: () => [new URLSearchParams(), vi.fn()],
}));

describe("GH-504 an approval that was passed back", () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    document.body.innerHTML = "";
  });

  it.each([
    ["an agent", { requestedByAgentId: "agent-1", requestedByUserId: null }, false],
    ["a person", { requestedByAgentId: null, requestedByUserId: "user-1" }, true],
  ])("asked by %s: Approve and Reject stay, and asking again is left to whoever asked", async (_who, asker, offered) => {
    api.get.mockResolvedValue({
      id: "approval-1", companyId: "company-1", type: "request_board_approval", status: "revision_requested",
      payload: { title: "Switch it on?" }, decisionNote: null, decidedByUserId: "user-1", decidedAt: null,
      createdAt: new Date("2026-12-29T10:00:00Z"), updatedAt: new Date("2026-12-29T11:00:00Z"), ...asker,
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => root.render(<QueryClientProvider client={client}><ApprovalDetail /></QueryClientProvider>));
    const names = () => [...host.querySelectorAll("button")].map((el) => el.textContent?.trim());
    await vi.waitFor(() => expect(names()).toContain("Approve"));
    expect(names()).toContain("Reject");
    expect(names().includes("Mark resubmitted")).toBe(offered);
  });
});
