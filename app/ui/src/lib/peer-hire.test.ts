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
  ])("%s files the hire as a peer", (file) => {
    const text = source(file);
    expect(text).not.toContain('role: existing.length ? "general" : "ceo"');
    expect(text).not.toContain("reportsTo: leader.id");
    expect(text).toContain("newAgentHirePlacement(");
  });

  it("returns a general peer and does not assign a manager", () => {
    expect(newAgentHirePlacement()).toEqual({ role: "general" });
    expect(newAgentHirePlacement()).not.toHaveProperty("reportsTo");
  });
});
