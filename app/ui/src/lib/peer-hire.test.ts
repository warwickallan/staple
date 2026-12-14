import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { newAgentHirePlacement } from "./peer-hire";

function source(file: string) {
  return readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
}

describe("new-agent hire does not require a chief executive", () => {
  it.each([
    "components/new-agent/AgentBasicsDialog.tsx",
    "components/new-agent/NewAgentSetup.tsx",
  ])("%s uses the shared hire placement", (file) => {
    expect(source(file)).toContain("newAgentHirePlacement(");
    expect(source(file)).not.toContain('role: existing.length ? "general" : "ceo"');
  });

  it("files the first hire as a general peer with no manager", () => {
    expect(newAgentHirePlacement([])).toEqual({ role: "general" });
  });

  it("stays general and reports to a living chief executive", () => {
    expect(newAgentHirePlacement([
      { id: "ceo-1", role: "ceo", status: "idle" },
      { id: "peer-1", role: "general", status: "idle" },
    ])).toEqual({ role: "general", reportsTo: "ceo-1" });
  });

  it("does not report to a terminated chief executive", () => {
    expect(newAgentHirePlacement([
      { id: "ceo-1", role: "ceo", status: "terminated" },
    ])).toEqual({ role: "general" });
  });
});
