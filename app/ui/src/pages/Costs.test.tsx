// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Costs } from "./Costs";

const quotaWindows = vi.hoisted(() => vi.fn());
const paidPlans = vi.hoisted(() => vi.fn());

vi.mock("../api/costs", () => ({
  costsApi: new Proxy({}, { get: (_target, name) => name === "quotaWindows" ? quotaWindows : name === "paidPlans" ? paidPlans : () => new Promise(() => {}) }),
}));
vi.mock("../api/budgets", () => ({ budgetsApi: new Proxy({}, { get: () => () => new Promise(() => {}) }) }));
vi.mock("../api/subscriptions", () => ({ subscriptionsApi: new Proxy({}, { get: () => () => new Promise(() => {}) }) }));
vi.mock("../context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1", selectedCompany: { id: "company-1", name: "Acme" } }) }));
vi.mock("../context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: false }) }));
vi.mock("../context/BreadcrumbContext", () => ({ useBreadcrumbs: () => ({ setBreadcrumbs: vi.fn() }) }));
vi.mock("@/lib/router", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/router")>(),
  useSearchParams: () => [params, vi.fn()],
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to}>{children}</a>,
}));
const params = vi.hoisted(() => new URLSearchParams("tab=providers"));
// The page's own charts and cards for spending aren't under test, and nothing was spent.
vi.mock("../components/ProviderQuotaCard", () => ({ ProviderQuotaCard: ({ provider, rows, quotaWindows }: any) => <div data-testid="provider">{`${provider}: ${rows.length} rows, ${quotaWindows.length} limits`}</div> }));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root, page: HTMLDivElement;
beforeEach(() => { page = document.body.appendChild(document.createElement("div")); root = createRoot(page); });
afterEach(() => { act(() => root.unmount()); page.remove(); vi.clearAllMocks(); });

async function open() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => { root.render(<QueryClientProvider client={client}><Costs embedded /></QueryClientProvider>); });
  await vi.waitFor(async () => { await act(async () => { await Promise.resolve(); }); expect(page.textContent).toContain("Claude"); });
}

const claude = { provider: "anthropic", name: "Claude", remainingPercent: 38, resetsAt: null, checkedAt: new Date().toISOString(), runsOutAt: null, leftAtResetPercent: 28, resetMovedAt: null, resetMovedFrom: null };
const limit = { label: "5h", usedPercent: 10, resetsAt: null, valueLabel: null };

it("shows the paid plans, and a provider whose limits can be read, with no spending recorded", async () => {
  paidPlans.mockResolvedValue([claude]);
  quotaWindows.mockResolvedValue([{ provider: "openai", ok: true, windows: [limit] }, { provider: "anthropic", ok: false, windows: [] }]);
  await open();
  await vi.waitFor(() => expect([...page.querySelectorAll('[data-testid="provider"]')].map(card => card.textContent)).toEqual(["openai: 0 rows, 1 limits"]));
  expect(paidPlans).toHaveBeenCalledWith("company-1");
  expect(page.textContent).toContain("38% left");
  expect(page.textContent).not.toContain("No cost events in this period.");
});

it("still says there was no spending when no provider has anything to show", async () => {
  paidPlans.mockResolvedValue([claude]);
  quotaWindows.mockResolvedValue([{ provider: "anthropic", ok: false, windows: [] }]);
  await open();
  await vi.waitFor(() => expect(page.textContent).toContain("No cost events in this period."));
  expect(page.querySelectorAll('[data-testid="provider"]')).toHaveLength(0);
});
