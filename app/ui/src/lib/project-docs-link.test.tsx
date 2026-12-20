// @vitest-environment jsdom
// GH-293: a search result links to a project page by project id with ?page=<key>. On load the project page redirects
// to its canonical address; the page must survive that redirect, so a reload of the link still opens it.

import { act as reactAct } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { projectDocsRedirectPath } from "./project-docs-link";

const doc = {
  id: "doc-runbook", companyId: "c1", projectId: "p1", key: "release-runbook", parentDocumentId: null, parentKey: null,
  title: "Release runbook", format: "markdown", latestRevisionId: "rev-1", latestRevisionNumber: 1,
  createdByAgentId: null, createdByUserId: "u1", updatedByAgentId: null, updatedByUserId: "u1",
  createdAt: "2026-12-20T09:00:00.000Z", updatedAt: "2026-12-20T09:00:00.000Z",
};
const api = vi.hoisted(() => ({
  list: vi.fn(), get: vi.fn(), revisions: vi.fn(async () => []),
  upsert: vi.fn(), remove: vi.fn(), restore: vi.fn(), addLink: vi.fn(), removeLink: vi.fn(),
  exportUrl: () => "/api/projects/p1/documents/release-runbook/export.md",
}));
vi.mock("../api/projectDocuments", () => ({ projectDocumentsApi: api }));
vi.mock("../components/MarkdownEditor", () => ({
  MarkdownEditor: ({ value, ariaLabel }: { value: string; ariaLabel?: string }) => <textarea aria-label={ariaLabel} value={value} readOnly />,
}));

import { ProjectDocuments } from "../components/ProjectDocuments";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  if (root) reactAct(() => root!.unmount());
  container?.remove();
  root = null;
  container = null;
  window.history.replaceState(null, "", "/");
});

describe("project Docs deep link survives the canonical redirect (GH-293)", () => {
  it("keeps ?page= when redirecting to the canonical project address", () => {
    expect(projectDocsRedirectPath("ops-handbook", "?page=release-runbook")).toBe("/projects/ops-handbook/docs?page=release-runbook");
    expect(projectDocsRedirectPath("ops-handbook", "")).toBe("/projects/ops-handbook/docs");
    // Only the page is carried over, encoded.
    expect(projectDocsRedirectPath("ops-handbook", "?page=a%20b&tab=x")).toBe("/projects/ops-handbook/docs?page=a%20b");
  });

  it("opens the linked page after a reload of the search link and the redirect", async () => {
    api.list.mockResolvedValue([doc]);
    api.get.mockResolvedValue({ ...doc, body: "# Release runbook\n", links: [] });
    // The search result's link, by project id, as a reload would load it ...
    const searchLink = new URL("http://staple.test/OPS/projects/11111111-1111-4111-8111-111111111111/docs?page=release-runbook");
    // ... and where ProjectDetail's redirect sends it.
    window.history.replaceState(null, "", `/OPS${projectDocsRedirectPath("ops-handbook", searchLink.search)}`);

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await reactAct(async () => {
      root!.render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <ProjectDocuments projectId="p1" />
        </QueryClientProvider>,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await reactAct(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(window.location.search).toBe("?page=release-runbook");
    expect(api.get).toHaveBeenCalledWith("p1", "release-runbook");
    expect(container.querySelector('[aria-current="page"]')?.textContent).toBe("Release runbook");
  });
});
