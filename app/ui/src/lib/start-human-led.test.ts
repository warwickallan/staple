import { describe, expect, it, vi } from "vitest";
import { startHumanLedOnboarding } from "./start-human-led";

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
