// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import type { PaidPlanUsage } from "@paperclipai/shared";
import { expect, it } from "vitest";
import { PaidPlansPanel, planOutlook } from "./PaidPlansPanel";

const HOUR = 3_600_000;
const from = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();
const plan = (more: Partial<PaidPlanUsage> = {}): PaidPlanUsage => ({
  provider: "anthropic", name: "Claude", remainingPercent: 38.4, resetsAt: from(48), checkedAt: from(-0.5),
  runsOutAt: null, leftAtResetPercent: 27.6, resetMovedAt: null, resetMovedFrom: null, ...more,
});
function show(plans: PaidPlanUsage[] | undefined, failed = false) {
  const page = document.createElement("div");
  page.innerHTML = renderToStaticMarkup(<PaidPlansPanel plans={plans} failed={failed} />);
  return page;
}

it("says what becomes of the rest of a plan", () => {
  expect(planOutlook(plan())).toBe("At the last day's pace about 28% goes to waste.");
  expect(planOutlook(plan({ leftAtResetPercent: 0.3 }))).toBe("At the last day's pace it is all used by the reset.");
  expect(planOutlook(plan({ leftAtResetPercent: null, runsOutAt: from(5) }))).toMatch(/^At the last day's pace it runs out about .+, before it resets\.$/);
  expect(planOutlook(plan({ leftAtResetPercent: null, runsOutAt: from(-0.1) }))).toBe("At the last day's pace it has run out by now.");
  expect(planOutlook(plan({ leftAtResetPercent: null }))).toBe("Not enough history yet to say what will be left.");
});

it("makes no forecast from an old figure, one from before a reset, or none", () => {
  expect(planOutlook(plan({ checkedAt: from(-2.1) }))).toBe("This figure is too old to say what will be left.");
  expect(planOutlook(plan({ checkedAt: null }))).toBe("This figure is too old to say what will be left.");
  expect(planOutlook(plan({ resetsAt: from(-0.2) }))).toBe("It was due to reset since this was checked, so more may be left now.");
  expect(planOutlook(plan({ remainingPercent: null }))).toBe("No figure for this plan yet.");
});

it("shows each plan with what is left, its age and when its reset moved", () => {
  const page = show([plan({ resetMovedAt: from(-14), resetMovedFrom: from(100) }), plan({ provider: "xai", name: "Grok", remainingPercent: 13, checkedAt: from(-5) }), plan({ provider: "google", name: "Gemini", remainingPercent: null })]);
  const text = (name: string) => page.querySelector(`[aria-label="${name}"]`)!.textContent!;
  expect(text("Claude")).toMatch(/38% left.*resets .*28% goes to waste.*Checked 30m ago\. The reset date last moved on .+; before that it was .+\./);
  expect(text("Claude")).not.toContain("Old figure");
  expect(text("Grok")).toMatch(/13% left.*too old to say.*Old figure\. Checked 5h ago\.$/);
  expect(text("Gemini")).toBe("GeminiNo figure for this plan yet.");
  expect(page.querySelectorAll('[role="progressbar"]')).toHaveLength(2);
  expect(page.querySelector('[role="progressbar"]')!.getAttribute("aria-valuenow")).toBe("62");
});

it("is not there when nothing is set up, and says so when the figures can't be read", () => {
  expect(show(undefined).innerHTML).toBe("");
  expect(show([]).innerHTML).toBe("");
  expect(show(undefined, true).textContent).toContain("What is left of the plans couldn't be read.");
  expect(show([plan()], true).textContent).toMatch(/These are the last ones\..*38% left/);
});
