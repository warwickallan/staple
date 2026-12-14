import { describe, expect, it, vi } from "vitest";
import { leaveHumanLedWizard, startHumanLedOnboarding } from "./start-human-led";

const now = () => new Date("2026-12-13T20:00:00.000Z");

describe("start human-led", () => {
  it("does nothing when the company has not been created", async () => {
    const updateCompany = vi.fn();
    const onSaved = vi.fn();
    await expect(startHumanLedOnboarding({
      companyId: null,
      now,
      updateCompany,
      onSaved,
    })).resolves.toEqual({ status: "skipped" });
    expect(updateCompany).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("records the finish and then closes onboarding", async () => {
    const updateCompany = vi.fn(async () => undefined);
    const onSaved = vi.fn();
    await expect(startHumanLedOnboarding({
      companyId: "company-1",
      now,
      updateCompany,
      onSaved,
    })).resolves.toEqual({ status: "saved" });
    expect(updateCompany).toHaveBeenCalledWith("company-1", {
      onboardingCompletedAt: "2026-12-13T20:00:00.000Z",
    });
    expect(onSaved).toHaveBeenCalledWith("company-1");
  });

  it("leaves onboarding open when the save fails", async () => {
    const updateCompany = vi.fn(async () => {
      throw new Error("board only");
    });
    const onSaved = vi.fn();
    await expect(startHumanLedOnboarding({
      companyId: "company-1",
      now,
      updateCompany,
      onSaved,
    })).resolves.toEqual({ status: "failed", message: "board only" });
    expect(onSaved).not.toHaveBeenCalled();
  });
});

describe("leaving a human-led finish", () => {
  function leave(pathname: string, issuePrefix: string | null = "WEB") {
    const calls: string[] = [];
    const wizard = { createdCompanyId: "company-1" as string | null, step: 3 };
    leaveHumanLedWizard({
      companyId: "company-1",
      issuePrefix,
      pathname,
      selectCompany: (companyId) => calls.push(`select:${companyId}`),
      reset: () => {
        wizard.createdCompanyId = null;
        wizard.step = 1;
        calls.push("reset");
      },
      close: () => calls.push("close"),
      dismissRoute: () => calls.push("dismiss"),
      navigate: (path) => calls.push(`navigate:${path}`),
    });
    return { calls, wizard };
  }

  it("leaves /onboarding for the new company and clears the wizard", () => {
    const { calls, wizard } = leave("/onboarding");
    expect(calls).toEqual([
      "select:company-1",
      "reset",
      "close",
      "dismiss",
      "navigate:/WEB",
    ]);
    expect(wizard).toEqual({ createdCompanyId: null, step: 1 });
  });

  it("leaves a prefixed onboarding path for that company's home", () => {
    expect(leave("/WEB/onboarding").calls).toContain("navigate:/WEB");
  });

  it("goes to the instance home when the new company has no prefix yet", () => {
    expect(leave("/onboarding", null).calls).toContain("navigate:/");
  });

  it("closes a dialog that is not on the onboarding route without navigating", () => {
    const { calls, wizard } = leave("/WEB/dashboard");
    expect(calls).toEqual(["select:company-1", "reset", "close", "dismiss"]);
    expect(wizard.createdCompanyId).toBeNull();
  });
});
