import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readPaidPlans } from "../services/paid-plans.js";

describe("readPaidPlans", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "paid-plans-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const AT = "2026-12-20T12:00:00.000Z";
  const save = (pools: unknown, trend: unknown = []) => writeFileSync(join(dir, "snapshot.json"), JSON.stringify({ generatedAt: AT, pools, trend, account: "secret@example.com" }));
  const pool = (name: string, remainingPercent: unknown, more = {}) => ({ pool: name, remainingPercent, resetsAt: "2026-12-22T12:00:00Z", fetchedAt: "2026-12-20T11:50:00Z", source: "secret-source", ...more });
  const history = (...rows: [string, string | null][]) => writeFileSync(join(dir, "usage-history.jsonl"), rows.map(([timestamp, resetsAt]) => JSON.stringify({ timestamp, pools: [{ pool: "openai", resetsAt }] })).join("\n"));
  const plan = async (provider: string) => (await readPaidPlans(dir)).find(row => row.provider === provider)!;

  it("gives the four plans in order, with what is left at the reset or when they run out, and nothing else from the files", async () => {
    save([pool("grok", 13), pool("anthropic", 38), pool("openai", 99), pool("google-gemini", 31), pool("another", 5)], [
      { pool: "anthropic", status: "ok", projectedRemainingAtReset: 27.6, runsOutInHours: null, sampleAt: AT },
      { pool: "google-gemini", status: "ok", projectedRemainingAtReset: 0, runsOutInHours: 6.5, sampleAt: AT },
      { pool: "openai", status: "too-short", sampleAt: AT },
    ]);
    const plans = await readPaidPlans(dir);
    expect(plans.map(row => [row.name, row.remainingPercent, row.leftAtResetPercent, row.runsOutAt])).toEqual([
      ["Claude", 38, 27.6, null], ["OpenAI", 99, null, null], ["Gemini", 31, null, "2026-12-20T18:30:00.000Z"], ["Grok", 13, null, null],
    ]);
    expect(plans[0]).toMatchObject({ provider: "anthropic", resetsAt: "2026-12-22T12:00:00.000Z", checkedAt: "2026-12-20T11:50:00.000Z", resetMovedAt: null, resetMovedFrom: null });
    expect(JSON.stringify(plans)).not.toContain("secret");
  });

  it("says a reset moved only when it changed before it was due, and by more than the readers' own jitter", async () => {
    save([pool("openai", 99)]);
    history(["2026-12-10T00:00:00Z", "2026-12-15T00:00:00Z"], ["2026-12-11T00:00:00Z", "2026-12-15T00:05:00Z"], ["2026-12-15T01:00:00Z", "2026-12-22T00:00:00Z"]);
    expect(await plan("openai")).toMatchObject({ resetMovedAt: null, resetMovedFrom: null });
    history(["2026-12-10T00:00:00Z", "2026-12-15T00:00:00Z"], ["2026-12-12T00:00:00Z", "2026-12-19T00:00:00Z"], ["2026-12-13T00:00:00Z", null], ["2026-12-14T00:00:00Z", "2026-12-21T00:00:00Z"]);
    expect(await plan("openai")).toMatchObject({ resetMovedAt: "2026-12-14T00:00:00.000Z", resetMovedFrom: "2026-12-19T00:00:00.000Z" });
    expect((await plan("anthropic")).resetMovedAt).toBeNull();
  });

  it("shows no figure, never a full or an empty plan, when the files are missing, damaged or make no sense", async () => {
    const figures = async () => (await readPaidPlans(dir)).map(row => row.remainingPercent);
    expect(await figures()).toEqual([null, null, null, null]);
    for (const text of ["", "{\"pools\": [", "null", "[]", "{\"pools\": {}}", "{\"pools\": [null, 3]}"]) { writeFileSync(join(dir, "snapshot.json"), text); expect(await figures(), text).toEqual([null, null, null, null]); }
    for (const bad of [-1, 101, "38", null, undefined]) { save([pool("anthropic", bad)], [{ pool: "anthropic", status: "ok", projectedRemainingAtReset: 20, sampleAt: AT }]); expect(await plan("anthropic"), String(bad)).toMatchObject({ remainingPercent: null, leftAtResetPercent: null, runsOutAt: null }); }
    save([pool("anthropic", 38, { resetsAt: "soon", fetchedAt: 5 })]); writeFileSync(join(dir, "usage-history.jsonl"), "{half a line\nnull\n{\"timestamp\":\"x\"}\n");
    expect(await plan("anthropic")).toMatchObject({ remainingPercent: 38, resetsAt: null, checkedAt: null });
  });

  it("has nothing to show where no folder is set", async () => {
    expect(await readPaidPlans("")).toEqual([]);
  });
});
