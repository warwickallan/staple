// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DispositionRecoveryNotice, DispositionRecoveryProvider, type DispositionRecoveryContextValue,
  type DispositionRecoverySnapshot } from "./DispositionRecoveryNotice";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.body.appendChild(document.createElement("div")); root = createRoot(container); });
afterEach(() => { act(() => root.unmount()); container.remove(); });

function show(reason: string, status: "in_progress" | "blocked", active = true) {
  const snapshot: DispositionRecoverySnapshot = { kind: "disposition_repair_escalated", actionId: "action", attemptCount: 1, maxAttempts: 2,
    reason, assigneeAgentId: "agent" };
  const issue = { status, assigneeAgentId: "agent", executionRunId: null, checkoutRunId: null, executionState: null, blockedBy: [],
    activeRecoveryAction: active ? { id: "action", status: "active", kind: "deliberate_wait_without_target", ownerType: "board",
      returnOwnerAgentId: "agent", wakePolicy: { type: "board_escalation" } } : null } as DispositionRecoveryContextValue["issue"];
  act(() => root.render(<DispositionRecoveryProvider value={{ issue, onRetry: vi.fn(async () => {}) }}>
    <DispositionRecoveryNotice snapshot={snapshot} /></DispositionRecoveryProvider>));
  return { text: container.textContent ?? "", retry: [...container.querySelectorAll("button")].find(button => button.textContent === "Retry agent") };
}

it("says what to do after a spent follow-up, and offers no Retry that wouldn't work", () => {
  const { text, retry } = show("automatic_follow_up_limit", "in_progress");
  expect(text).toContain("without saying whether this task is done, so Paperclip has stopped starting it. "
    + "Mark the task done if it is, or comment to tell the agent what to do.");
  expect(retry).toBeUndefined();
  expect(text).not.toContain("Retry");
});

it("offers Retry after a spent follow-up once the task is Blocked", () => {
  expect(show("automatic_follow_up_limit", "blocked").retry?.disabled).toBe(false);
});

it("asks for nothing once a spent follow-up has been answered", () => {
  const { text, retry } = show("automatic_follow_up_limit", "in_progress", false);
  expect(text).toContain("so Paperclip stopped starting it.");
  expect(text).not.toContain("Mark the task done");
  expect(retry).toBeUndefined();
});

it("leaves the other notices as they were", () => {
  expect(show("unchanged_source_state_exhausted", "blocked").retry?.disabled).toBe(false);
  const { text, retry } = show("unchanged_source_state_exhausted", "in_progress");
  expect(retry?.disabled).toBe(true);
  expect(text).toContain("Retry unavailable.");
});
