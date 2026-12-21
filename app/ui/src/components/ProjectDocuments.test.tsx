// @vitest-environment jsdom
// GH-31: the project Docs tab: pages shown as a tree, a new page created under a parent, a save that loses a race
// keeps the person's text and says so, and an earlier version restored.

import { act as reactAct } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/api-error";
import { buildProjectDocumentTree, ProjectDocuments } from "./ProjectDocuments";
import type { ProjectDocumentSummary } from "../api/projectDocuments";

const api = vi.hoisted(() => ({
  list: vi.fn(),
  get: vi.fn(),
  upsert: vi.fn(),
  remove: vi.fn(),
  revisions: vi.fn(),
  restore: vi.fn(),
  addLink: vi.fn(),
  removeLink: vi.fn(),
  exportUrl: (projectId: string, key: string) => `/api/projects/${projectId}/documents/${key}/export.md`,
}));
vi.mock("../api/projectDocuments", () => ({ projectDocumentsApi: api }));
vi.mock("./MarkdownEditor", () => ({
  MarkdownEditor: ({ value, onChange, ariaLabel }: { value: string; onChange: (v: string) => void; ariaLabel?: string }) => (
    <textarea aria-label={ariaLabel} value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
async function act(callback: () => void | Promise<void>) {
  await reactAct(async () => {
    await callback();
    await settle();
  });
}

function page(key: string, parentKey: string | null, title: string, revision = 1): ProjectDocumentSummary {
  return {
    id: `doc-${key}`, companyId: "c1", projectId: "p1", key, parentDocumentId: parentKey ? `doc-${parentKey}` : null, parentKey,
    title, format: "markdown", latestRevisionId: `rev-${key}-${revision}`, latestRevisionNumber: revision,
    createdByAgentId: null, createdByUserId: "u1", updatedByAgentId: null, updatedByUserId: "u1",
    createdAt: "2026-12-20T09:00:00.000Z", updatedAt: "2026-12-20T09:00:00.000Z",
  };
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function render() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(() => root!.render(<QueryClientProvider client={queryClient}><ProjectDocuments projectId="p1" /></QueryClientProvider>));
  await act(() => undefined);
}

async function byLabel<T extends Element>(label: string): Promise<T> {
  return vi.waitFor(() => {
    const el = container!.querySelector<T>(`[aria-label="${label}"]`);
    if (!el) throw new Error(`No element labelled "${label}"`);
    return el;
  });
}
async function button(text: string): Promise<HTMLButtonElement> {
  return vi.waitFor(() => {
    const el = [...container!.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);
    if (!el) throw new Error(`No button "${text}"`);
    return el;
  });
}
async function type(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype
    : el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(() => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
}
async function click(el: Element) {
  await act(() => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

describe("ProjectDocuments (GH-31)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.list.mockResolvedValue([page("release-steps", "runbook", "Release steps"), page("runbook", null, "Runbook"), page("about", null, "About")]);
    api.get.mockImplementation(async (_p: string, key: string) => ({ ...page(key, key === "release-steps" ? "runbook" : null, key === "runbook" ? "Runbook" : "Release steps"), body: "# v1\n", links: [] }));
    api.revisions.mockResolvedValue([]);
  });
  afterEach(() => {
    // The tree-order test renders nothing, so there may be no root to unmount.
    if (root) reactAct(() => root!.unmount());
    container?.remove();
    root = null;
    container = null;
  });

  it("orders pages as a tree with each subpage under its parent", () => {
    const rows = buildProjectDocumentTree([page("release-steps", "runbook", "Release steps"), page("runbook", null, "Runbook"), page("about", null, "About"), page("lost", "gone", "Lost")]);
    expect(rows.map((r) => [r.doc.key, r.depth])).toEqual([["about", 0], ["lost", 0], ["runbook", 0], ["release-steps", 1]]);
  });

  it("shows the tree and creates a new page under the chosen parent", async () => {
    await render();
    const nav = await byLabel<HTMLElement>("Project pages");
    await vi.waitFor(() => {
      expect([...nav.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["About", "Runbook", "Release steps"]);
    });
    expect((nav.querySelectorAll("button")[2] as HTMLElement).style.paddingLeft).toBe("1.5rem");

    api.upsert.mockResolvedValue({ ...page("rollback", "runbook", "Rollback"), body: "# Rollback\n" });
    await type(await byLabel<HTMLInputElement>("Page title"), "Rollback");
    await type(await byLabel<HTMLSelectElement>("Parent page"), "runbook");
    await click(await button("Create page"));
    await vi.waitFor(() => {
      expect(api.upsert).toHaveBeenCalledWith("p1", "rollback", expect.objectContaining({ title: "Rollback", parentKey: "runbook", baseRevisionId: null }));
    });
  });

  it("keeps the person's text and says so when someone else saved first", async () => {
    await render();
    await click(await button("Runbook"));
    const editor = await byLabel<HTMLTextAreaElement>("Page text");
    await vi.waitFor(() => expect(editor.value).toBe("# v1\n"));
    await type(editor, "# my edit\n");
    api.upsert.mockRejectedValue(new ApiError("Document was updated by someone else", 409, { error: "Document was updated by someone else" }));
    await click(await button("Save"));
    await vi.waitFor(() => {
      expect(api.upsert).toHaveBeenCalledWith("p1", "runbook", expect.objectContaining({ body: "# my edit\n", baseRevisionId: "rev-runbook-1" }));
      expect(container!.querySelector('[role="alert"]')?.textContent).toContain("Someone else saved this page");
    });
    expect((await byLabel<HTMLTextAreaElement>("Page text")).value).toBe("# my edit\n");

    api.get.mockResolvedValue({ ...page("runbook", null, "Runbook", 2), body: "# their edit\n", links: [] });
    await click(await button("Keep my text and save over theirs next"));
    await vi.waitFor(() => {
      expect(container!.textContent).toContain("Version 2");
    });
    expect((await byLabel<HTMLTextAreaElement>("Page text")).value).toBe("# my edit\n");
    api.upsert.mockResolvedValue({ ...page("runbook", null, "Runbook", 3), body: "# my edit\n" });
    await click(await button("Save"));
    await vi.waitFor(() => {
      expect(api.upsert).toHaveBeenLastCalledWith("p1", "runbook", expect.objectContaining({ body: "# my edit\n", baseRevisionId: "rev-runbook-2" }));
    });
  });

  it("restores an earlier version", async () => {
    api.get.mockResolvedValue({ ...page("runbook", null, "Runbook", 2), body: "# v2\n", links: [] });
    api.revisions.mockResolvedValue([
      { id: "rev-runbook-2", revisionNumber: 2, title: "Runbook", body: "# v2\n", changeSummary: null, createdByAgentId: "a1", createdByUserId: null, createdAt: "2026-12-20T09:05:00.000Z" },
      { id: "rev-runbook-1", revisionNumber: 1, title: "Runbook", body: "# v1\n", changeSummary: null, createdByAgentId: null, createdByUserId: "u1", createdAt: "2026-12-20T09:00:00.000Z" },
    ]);
    api.restore.mockResolvedValue({ ...page("runbook", null, "Runbook", 3), body: "# v1\n" });
    await render();
    await click(await button("Runbook"));
    await vi.waitFor(() => {
      expect(container!.textContent).toContain("by an agent");
    });
    await click(await button("Restore version 1"));
    await vi.waitFor(() => {
      expect(api.restore).toHaveBeenCalledWith("p1", "runbook", "rev-runbook-1");
    });
  });
});
