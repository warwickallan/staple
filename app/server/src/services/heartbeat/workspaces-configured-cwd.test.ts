import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { agents, Db } from "@paperclipai/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHeartbeatWorkspaceResolver } from "./workspaces.js";

let testRoot: string;

beforeEach(async () => {
  testRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-configured-cwd-"));
  vi.stubEnv("PAPERCLIP_HOME", testRoot);
  vi.stubEnv("PAPERCLIP_INSTANCE_ID", "configured-cwd-test");
  vi.stubEnv("PAPERCLIP_MULTI_PROJECT_WORKSPACE_SYNC", "false");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(testRoot, { recursive: true, force: true });
});

const agent = { id: "agent-one", companyId: "company-one" } as typeof agents.$inferSelect;

// A projectless run reads no rows; the database is only bound, as in workspaces.test.ts.
function resolver() {
  const query: Record<string, unknown> = {};
  query.from = () => query;
  query.where = () => query;
  query.orderBy = async () => [];
  query.then = (resolve: (value: unknown[]) => unknown) => Promise.resolve([]).then(resolve);
  return createHeartbeatWorkspaceResolver({ select: () => query } as unknown as Db);
}

const resolveConfigured = (configuredCwd: string) =>
  resolver().resolveWorkspaceForRun(agent, {}, null, { configuredCwd });

describe("configured agent working directory", () => {
  it("rejects a relative path instead of resolving it under the server cwd", async () => {
    const relative = path.join("some", "relative-dir");
    await expect(resolveConfigured(relative)).rejects.toMatchObject({
      code: "workspace_validation_failed",
      message: expect.stringContaining("must be an absolute path"),
      resultJson: { workspaceValidation: { reason: "configured_workspace_unavailable", resolvedWorkspaceSource: "agent_home" } },
    });
    expect(await fs.stat(path.resolve(relative)).catch(() => null)).toBeNull();
  });

  it.skipIf(process.platform === "win32")("rejects a Windows drive path on a POSIX server", async () => {
    await expect(resolveConfigured("C:\\work")).rejects.toMatchObject({
      code: "workspace_validation_failed",
      message: expect.stringContaining("must be an absolute path"),
    });
    expect(await fs.stat(path.resolve("C:\\work")).catch(() => null)).toBeNull();
  });

  it("creates a missing absolute path and reports the configured directory", async () => {
    const missing = path.join(testRoot, "not-yet-there");
    const result = await resolveConfigured(missing);
    expect(result).toMatchObject({ cwd: missing, projectId: null, workspaceId: null });
    expect((await fs.stat(missing)).isDirectory()).toBe(true);
  });

  it("reports a configured path whose parent is a regular file (ENOTDIR)", async () => {
    const file = path.join(testRoot, "a-file");
    await fs.writeFile(file, "x");
    await expect(resolveConfigured(path.join(file, "child"))).rejects.toMatchObject({
      code: "workspace_validation_failed",
      message: expect.stringContaining("ENOTDIR"),
      resultJson: { workspaceValidation: { reason: "configured_workspace_unavailable", resolvedWorkspaceSource: "agent_home" } },
    });
  });
});
