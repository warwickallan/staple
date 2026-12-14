// @vitest-environment node

// GH-13 guard (CI-first: written without a local vitest run).
// Pins what a fresh browser profile (empty localStorage) sees on the Tasks list,
// and that Clear filters resets the persisted choice too, not just the screen.

import { describe, expect, it } from "vitest";
import type { Issue } from "@paperclipai/shared";
import {
  applyIssueFilters,
  countActiveIssueFilters,
  defaultIssueFilterState,
  issueCreationRequestFilters,
  normalizeIssueFilterState,
  resolveStoredShowAgentCreatedTasks,
} from "./issue-filters";
import {
  loadTaskCollectionPreferences,
  saveTaskCollectionPreferences,
  taskCollectionPreferencesStorageKey,
} from "./task-collection-preferences";

function issue(id: string, overrides: Partial<Issue>): Issue {
  return {
    id,
    companyId: "company-1",
    status: "todo",
    priority: "medium",
    labelIds: [],
    projectId: null,
    createdByAgentId: null,
    createdByUserId: null,
    assigneeAgentId: null,
    assigneeUserId: null,
    originKind: "manual",
    ...overrides,
  } as Issue;
}

const human = issue("human", { createdByUserId: "user-1" });
const agentCreated = issue("agent", { createdByAgentId: "agent-1", scope: "agent" });
const routine = issue("routine", { createdByAgentId: "agent-1", originKind: "routine_execution", scope: "agent" });
const channel = issue("channel", { createdByUserId: "user-1", scope: "channel" });
const all = [human, agentCreated, routine, channel];

function memoryStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
  };
}

const location = { companyId: "company-1", collectionKey: "paperclip:issues-view" };
const load = (storage: ReturnType<typeof memoryStorage>) => loadTaskCollectionPreferences({
  ...location,
  storage,
  defaultViewState: { ...defaultIssueFilterState },
  defaultColumns: [] as string[],
  normalizeViewState: normalizeIssueFilterState,
  normalizeColumns: () => [] as string[],
});

describe("fresh browser profile on the Tasks list", () => {
  it("asks the server for agent-created tasks and applies no client filter", () => {
    const empty = load(memoryStorage());
    expect(empty.viewState.showAgentCreatedTasks).toBe(true);
    expect(issueCreationRequestFilters(empty.viewState, true)).toMatchObject({ includeAgentCreatedTasks: true });
    expect(applyIssueFilters(all, empty.viewState, "user-1", true).map((i) => i.id))
      .toEqual(["human", "agent", "routine", "channel"]);
    expect(countActiveIssueFilters(empty.viewState, true)).toBe(0);
  });

  it("starts with no status, assignee, creator, project or label narrowing", () => {
    const { viewState } = load(memoryStorage());
    for (const key of ["statuses", "priorities", "assignees", "creators", "labels", "projects", "workspaces", "externalObjectStatuses"] as const) {
      expect(viewState[key]).toEqual([]);
    }
    expect(viewState.liveOnly).toBe(false);
    expect(viewState.routineTasksOnly).toBe(false);
    expect(viewState.updatedWithin).toBeNull();
  });

  it("treats a stored value that is not a boolean as the shown default", () => {
    for (const bad of ["false", 0, null, undefined]) {
      expect(resolveStoredShowAgentCreatedTasks({ showAgentCreatedTasks: bad })).toBe(true);
    }
  });
});

describe("Clear filters resets the saved choice, not only the screen", () => {
  it("a saved opt-out hides agent work and counts as one filter, then Clear shows it again after reload", () => {
    const storage = memoryStorage();
    saveTaskCollectionPreferences(location, {
      viewState: { ...defaultIssueFilterState, showAgentCreatedTasks: false }, columns: [] as string[],
    }, storage);
    const hidden = load(storage).viewState;
    expect(hidden.showAgentCreatedTasks).toBe(false);
    expect(countActiveIssueFilters(hidden, true)).toBe(1);
    expect(applyIssueFilters(all, hidden, "user-1", true).map((i) => i.id)).toEqual(["human"]);

    // Clear filters writes defaultIssueFilterState through the same save path.
    saveTaskCollectionPreferences(location, { viewState: { ...defaultIssueFilterState }, columns: [] as string[] }, storage);
    const cleared = load(storage).viewState;
    expect(cleared.showAgentCreatedTasks).toBe(true);
    expect(countActiveIssueFilters(cleared, true)).toBe(0);
    expect(applyIssueFilters(all, cleared, "user-1", true)).toHaveLength(4);
    expect(storage.getItem(taskCollectionPreferencesStorageKey(location))).toContain('"showAgentCreatedTasks":true');
  });
});
