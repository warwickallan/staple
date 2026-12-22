// @vitest-environment jsdom
// GH-328: the Docs tab after the design pass. The page key comes from the title, a task links by the number people see
// (STA-19) and never shows a bare validation error, a decision is picked by title, History names who saved each
// version, and an empty project and a failed load each say what happened and what to do.

import { act as reactAct } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../api/api-error";
import { pageKeyFor, parseTaskReference, ProjectDocuments } from "./ProjectDocuments";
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
const issues = vi.hoisted(() => ({ get: vi.fn() }));
const decisions = vi.hoisted(() => ({ list: vi.fn() }));
const agents = vi.hoisted(() => ({ list: vi.fn() }));
const access = vi.hoisted(() => ({ listUserDirectory: vi.fn() }));
vi.mock("../api/projectDocuments", () => ({ projectDocumentsApi: api }));
vi.mock("../api/issues", () => ({ issuesApi: issues }));
vi.mock("../api/decisions", () => ({ decisionsApi: decisions }));
vi.mock("../api/agents", () => ({ agentsApi: agents }));
vi.mock("../api/access", () => ({ accessApi: access }));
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

const ISSUE_ID = "11111111-2222-4333-8444-555555555555";
const DECISION_ID = "99999999-8888-4777-8666-555555555555";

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
const alerts = () => [...container!.querySelectorAll('[role="alert"]')].map((el) => el.textContent ?? "");

describe("page keys and task numbers (GH-328)", () => {
  it("makes the key from the title and never reuses a taken one", () => {
    expect(pageKeyFor("Rollback plan", [])).toBe("rollback-plan");
    expect(pageKeyFor("  Release: steps & checks!  ", [])).toBe("release-steps-checks");
    expect(pageKeyFor("Runbook", ["runbook"])).toBe("runbook-2");
    expect(pageKeyFor("Runbook", ["runbook", "runbook-2"])).toBe("runbook-3");
    expect(pageKeyFor("!!!", [])).toBe("page");
    expect(pageKeyFor("x".repeat(200), []).length).toBe(60);
  });

  it("reads a task number in any case, takes a raw id, and refuses anything else", () => {
    expect(parseTaskReference(" sta-19 ")).toEqual({ kind: "number", value: "STA-19" });
    expect(parseTaskReference(ISSUE_ID)).toEqual({ kind: "id", value: ISSUE_ID });
    expect(parseTaskReference("19")).toBeNull();
    expect(parseTaskReference("STA-")).toBeNull();
    expect(parseTaskReference("fix the login")).toBeNull();
  });
});

describe("ProjectDocuments design pass (GH-328)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.list.mockResolvedValue([page("runbook", null, "Runbook"), page("about", null, "About")]);
    api.get.mockImplementation(async (_p: string, key: string) => ({ ...page(key, null, key === "runbook" ? "Runbook" : "About"), body: "# v1\n", links: [] }));
    api.revisions.mockResolvedValue([]);
    agents.list.mockResolvedValue([{ id: "a1", name: "Keel" }]);
    access.listUserDirectory.mockResolvedValue({ users: [{ principalId: "u1", status: "active", user: { id: "u1", name: "Warwick", email: null, image: null } }] });
    decisions.list.mockResolvedValue([]);
  });
  afterEach(() => {
    if (root) reactAct(() => root!.unmount());
    container?.remove();
    root = null;
    container = null;
  });

  it("creates a page with a key made from its title, with no key box to fill in", async () => {
    await render();
    expect(container!.querySelector('[aria-label="Page key"]')).toBeNull();
    expect((await button("Create page")).disabled).toBe(true);
    api.upsert.mockResolvedValue({ ...page("runbook-2", null, "Runbook"), body: "# Runbook\n" });
    await type(await byLabel<HTMLInputElement>("Page title"), "Runbook");
    await click(await button("Create page"));
    await vi.waitFor(() => {
      // The title is the heading; the text starts empty so the title doesn't show twice.
      expect(api.upsert).toHaveBeenCalledWith("p1", "runbook-2", expect.objectContaining({ title: "Runbook", body: "", parentKey: null, baseRevisionId: null }));
    });
  });

  it("folds the new-page form away while a page is open, so the page sits under the list on a phone", async () => {
    await render();
    const form = await byLabel<HTMLFormElement>("New page");
    const details = form.closest("details")!;
    expect(details.open).toBe(true);
    await click(await button("Runbook"));
    await vi.waitFor(() => expect(details.open).toBe(false));
    expect(details.querySelector("summary")!.textContent).toBe("New page");
  });

  it("links a task by the number people see", async () => {
    issues.get.mockResolvedValue({ id: ISSUE_ID, identifier: "STA-19", title: "Fix the link box" });
    api.addLink.mockResolvedValue([]);
    await render();
    await click(await button("Runbook"));
    await type(await byLabel<HTMLInputElement>("Task number"), "sta-19");
    await click(await button("Link"));
    await vi.waitFor(() => {
      expect(issues.get).toHaveBeenCalledWith("STA-19");
      expect(api.addLink).toHaveBeenCalledWith("p1", "runbook", { targetType: "issue", targetId: ISSUE_ID });
    });
  });

  it("says plainly when a task number doesn't exist, and never shows a bare validation error", async () => {
    issues.get.mockRejectedValue(new ApiError("Issue not found", 404, { error: "Issue not found" }));
    await render();
    await click(await button("Runbook"));
    await type(await byLabel<HTMLInputElement>("Task number"), "STA-999");
    await click(await button("Link"));
    await vi.waitFor(() => {
      expect(alerts().join(" ")).toContain("There is no task STA-999");
    });
    expect(api.addLink).not.toHaveBeenCalled();

    await type(await byLabel<HTMLInputElement>("Task number"), "the login task");
    await click(await button("Link"));
    await vi.waitFor(() => {
      expect(alerts().join(" ")).toContain("Type a task number such as STA-19");
    });
    expect(api.addLink).not.toHaveBeenCalled();
    expect(container!.textContent).not.toContain("Validation error");
  });

  it("says when a task is in another company", async () => {
    issues.get.mockResolvedValue({ id: ISSUE_ID, identifier: "OTH-3", title: "Elsewhere" });
    api.addLink.mockRejectedValue(new ApiError("Issue not found", 404, { error: "Issue not found" }));
    await render();
    await click(await button("Runbook"));
    await type(await byLabel<HTMLInputElement>("Task number"), "OTH-3");
    await click(await button("Link"));
    await vi.waitFor(() => {
      expect(alerts().join(" ")).toContain("Task OTH-3 isn't in this company");
    });
  });

  it("picks a decision by its title", async () => {
    decisions.list.mockResolvedValue([{ id: DECISION_ID, title: "Ship the Docs tab in Release 7" }]);
    api.addLink.mockResolvedValue([]);
    await render();
    await click(await button("Runbook"));
    await type(await byLabel<HTMLSelectElement>("Link type"), "decision");
    const picker = await byLabel<HTMLSelectElement>("Decision");
    expect([...picker.options].map((o) => o.textContent)).toEqual(["Choose a decision", "Ship the Docs tab in Release 7"]);
    expect((await button("Link")).disabled).toBe(true);
    await type(picker, DECISION_ID);
    await click(await button("Link"));
    await vi.waitFor(() => {
      expect(decisions.list).toHaveBeenCalledWith("c1", {});
      expect(api.addLink).toHaveBeenCalledWith("p1", "runbook", { targetType: "decision", targetId: DECISION_ID });
    });
  });

  it("says so when the company has no decisions", async () => {
    await render();
    await click(await button("Runbook"));
    await type(await byLabel<HTMLSelectElement>("Link type"), "decision");
    await vi.waitFor(() => {
      expect(container!.textContent).toContain("No decisions in this company yet.");
    });
    expect(container!.querySelector('[aria-label="Decision"]')).toBeNull();
    expect((await button("Link")).disabled).toBe(true);
  });

  it("shows a private task or decision as private, still removable, beside one the reader can open (GH-330)", async () => {
    const link = { documentId: "doc-runbook", createdAt: "2026-12-22T09:00:00.000Z" };
    api.get.mockResolvedValue({ ...page("runbook", null, "Runbook"), body: "# v1\n", links: [
      { ...link, id: "l1", targetType: "issue", targetId: null, target: null, private: true },
      { ...link, id: "l2", targetType: "decision", targetId: null, target: null, private: true },
      { ...link, id: "l3", targetType: "issue", targetId: ISSUE_ID, target: { id: ISSUE_ID, identifier: "STA-19", title: "Fix the login" }, private: false },
      { ...link, id: "l4", targetType: "issue", targetId: DECISION_ID, target: null, private: false },
    ] });
    await render();
    await click(await button("Runbook"));
    const links = await byLabel<HTMLElement>("Links");
    await vi.waitFor(() => {
      expect([...links.querySelectorAll("li")].map((li) => li.textContent)).toEqual([
        "Private taskRemove", "Private decisionRemove", "TaskSTA-19 Fix the loginRemove", "TaskNo longer existsRemove",
      ]);
    });
  });

  it("names who saved each version", async () => {
    api.get.mockResolvedValue({ ...page("runbook", null, "Runbook", 3), body: "# v3\n", links: [] });
    api.revisions.mockResolvedValue([
      { id: "rev-runbook-3", revisionNumber: 3, title: "Runbook", body: "# v3\n", changeSummary: null, createdByAgentId: "gone", createdByUserId: null, createdAt: "2026-12-20T09:10:00.000Z" },
      { id: "rev-runbook-2", revisionNumber: 2, title: "Runbook", body: "# v2\n", changeSummary: null, createdByAgentId: "a1", createdByUserId: null, createdAt: "2026-12-20T09:05:00.000Z" },
      { id: "rev-runbook-1", revisionNumber: 1, title: "Runbook", body: "# v1\n", changeSummary: null, createdByAgentId: null, createdByUserId: "u1", createdAt: "2026-12-20T09:00:00.000Z" },
    ]);
    await render();
    await click(await button("Runbook"));
    const history = await byLabel<HTMLElement>("History");
    await vi.waitFor(() => {
      const rows = [...history.querySelectorAll("li")].map((li) => li.textContent ?? "");
      expect(rows[0]).toContain("by an agent");
      expect(rows[0]).toContain("Current");
      expect(rows[1]).toContain("by Keel");
      expect(rows[2]).toContain("by Warwick");
    });
  });

  it("labels unsaved changes and goes back to saved after Save", async () => {
    await render();
    await click(await button("Runbook"));
    const editor = await byLabel<HTMLTextAreaElement>("Page text");
    await vi.waitFor(() => expect(container!.textContent).toContain("Version 1, saved"));
    await type(editor, "# v2\n");
    expect(container!.textContent).toContain("Version 1, unsaved changes");
    api.upsert.mockResolvedValue({ ...page("runbook", null, "Runbook", 2), body: "# v2\n" });
    api.get.mockResolvedValue({ ...page("runbook", null, "Runbook", 2), body: "# v2\n", links: [] });
    await click(await button("Save"));
    await vi.waitFor(() => expect(container!.textContent).toContain("Version 2, saved"));
  });

  it("invites a first page when the project has none", async () => {
    api.list.mockResolvedValue([]);
    await render();
    await vi.waitFor(() => {
      expect(container!.textContent).toContain("No pages yet.");
      expect(container!.textContent).toContain("Give your first page a title under New page.");
    });
    expect((await button("Create page")).dataset.variant).toBe("default");
  });

  it("says when the pages fail to load, and tries again", async () => {
    api.list.mockRejectedValue(new ApiError("Server unavailable", 503, { error: "Server unavailable" }));
    await render();
    await vi.waitFor(() => {
      expect(alerts().join(" ")).toContain("Couldn't load this project's pages.");
    });
    api.list.mockResolvedValue([page("runbook", null, "Runbook")]);
    await click(await button("Try again"));
    await vi.waitFor(() => {
      expect([...(container!.querySelector('[aria-label="Project pages"]')!.querySelectorAll("button"))].map((b) => b.textContent)).toEqual(["Runbook"]);
    });
  });
});
