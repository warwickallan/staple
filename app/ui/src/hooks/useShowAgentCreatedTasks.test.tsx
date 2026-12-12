// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { saveTaskCollectionPreferences, taskCollectionPreferencesStorageKey } from "../lib/task-collection-preferences";
import { useShowAgentCreatedTasks } from "./useShowAgentCreatedTasks";

const companyId = "company-1";
const collectionKey = "paperclip:issues-view";

let root: Root;
let host: HTMLDivElement;
let shown: boolean | undefined;

function Probe() {
  shown = useShowAgentCreatedTasks(companyId, collectionKey);
  return null;
}

function render() {
  flushSync(() => root.render(<Probe />));
}

beforeEach(() => {
  localStorage.clear();
  shown = undefined;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  localStorage.clear();
});

it("shows agent-created tasks when the browser has no stored choice", () => {
  render();
  expect(shown).toBe(true);
});

it("shows agent-created tasks when stored view state never recorded the choice", () => {
  saveTaskCollectionPreferences({ companyId, collectionKey }, {
    viewState: { statuses: ["todo"] },
    columns: [],
  });
  render();
  expect(shown).toBe(true);
});

it("keeps a stored opt-out hidden and a stored opt-in shown", () => {
  saveTaskCollectionPreferences({ companyId, collectionKey }, {
    viewState: { showAgentCreatedTasks: false },
    columns: [],
  });
  render();
  expect(shown).toBe(false);

  flushSync(() => root.unmount());
  saveTaskCollectionPreferences({ companyId, collectionKey }, {
    viewState: { showAgentCreatedTasks: true },
    columns: [],
  });
  root = createRoot(host);
  render();
  expect(shown).toBe(true);
});

it("shows agent-created tasks when the stored choice cannot be read", () => {
  localStorage.setItem(taskCollectionPreferencesStorageKey({ companyId, collectionKey }), "{");
  render();
  expect(shown).toBe(true);
});
