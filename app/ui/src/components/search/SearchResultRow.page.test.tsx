// @vitest-environment jsdom
// GH-293: a project page found by company search renders as its own row (title, project name, snippet) and links to
// the page in the project's Docs tab; the Docs tab opens the page named in ?page=.

import { act as reactAct, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CompanySearchResult } from "@paperclipai/shared";

vi.mock("@/lib/router", () => ({
  Link: ({ to, children, ...rest }: { to: string; children: ReactNode }) => <a href={to} {...rest}>{children}</a>,
}));
const api = vi.hoisted(() => ({
  list: vi.fn(async () => [{
    id: "doc-runbook", companyId: "c1", projectId: "p1", key: "runbook", parentDocumentId: null, parentKey: null,
    title: "Runbook", format: "markdown", latestRevisionId: "rev-1", latestRevisionNumber: 1,
    createdByAgentId: null, createdByUserId: "u1", updatedByAgentId: null, updatedByUserId: "u1",
    createdAt: "2026-12-20T09:00:00.000Z", updatedAt: "2026-12-20T09:00:00.000Z",
  }]),
  get: vi.fn(async () => ({
    id: "doc-runbook", companyId: "c1", projectId: "p1", key: "runbook", parentDocumentId: null, parentKey: null,
    title: "Runbook", format: "markdown", latestRevisionId: "rev-1", latestRevisionNumber: 1,
    createdByAgentId: null, createdByUserId: "u1", updatedByAgentId: null, updatedByUserId: "u1",
    createdAt: "2026-12-20T09:00:00.000Z", updatedAt: "2026-12-20T09:00:00.000Z", body: "# Runbook\n", links: [],
  })),
  revisions: vi.fn(async () => []),
  upsert: vi.fn(), remove: vi.fn(), restore: vi.fn(), addLink: vi.fn(), removeLink: vi.fn(),
  exportUrl: () => "/api/projects/p1/documents/runbook/export.md",
}));
vi.mock("../../api/projectDocuments", () => ({ projectDocumentsApi: api }));
vi.mock("../MarkdownEditor", () => ({
  MarkdownEditor: ({ value, ariaLabel }: { value: string; ariaLabel?: string }) => <textarea aria-label={ariaLabel} value={value} readOnly />,
}));

import { SearchResultRow } from "./SearchResultRow";
import { ProjectDocuments } from "../ProjectDocuments";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function render(node: ReactNode) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await reactAct(async () => {
    root!.render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{node}</QueryClientProvider>);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await reactAct(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

afterEach(() => {
  if (root) reactAct(() => root!.unmount());
  container?.remove();
  root = null;
  container = null;
  window.history.replaceState(null, "", "/");
});

describe("project pages in search (GH-293)", () => {
  it("renders a page result with its title and project, linking to the page in the Docs tab", async () => {
    const result: CompanySearchResult = {
      id: "doc-runbook",
      type: "page",
      score: 90,
      title: "Release runbook",
      href: "/OPS/projects/p1/docs?page=runbook",
      matchedFields: ["document"],
      sourceLabel: "Ops handbook",
      snippet: "Tag, then run the zephyrquill check.",
      snippets: [],
      updatedAt: "2026-12-20T09:00:00.000Z",
      previewImageUrl: null,
    };
    await render(<SearchResultRow result={result} />);
    const link = container!.querySelector('a[data-result-type="page"]');
    expect(link?.getAttribute("href")).toBe("/OPS/projects/p1/docs?page=runbook");
    expect(link?.textContent).toContain("Release runbook");
    expect(link?.textContent).toContain("zephyrquill");
  });

  it("opens the page named in ?page= when the Docs tab loads", async () => {
    window.history.replaceState(null, "", "/OPS/projects/p1/docs?page=runbook");
    await render(<ProjectDocuments projectId="p1" />);
    expect(api.get).toHaveBeenCalledWith("p1", "runbook");
    expect(container!.querySelector('[aria-current="page"]')?.textContent).toBe("Runbook");
  });
});
