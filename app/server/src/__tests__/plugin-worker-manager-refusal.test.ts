import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, expect, it, vi } from "vitest";
import { PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";

vi.mock("../middleware/logger.js", () => {
  const mockLogger: Record<string, unknown> = {
    trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn(), child: vi.fn(() => mockLogger),
  };
  return { logger: mockLogger, httpLogger: vi.fn() };
});

import { logger } from "../middleware/logger.js";
import { createPluginWorkerManager } from "../services/plugin-worker-manager.js";

const entrypointPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/plugin-worker-issue-update.cjs");

/** Runs a real worker process whose issue update the host rejects, and returns the error the worker received. */
async function rejectUpdate(error: Error) {
  const manager = createPluginWorkerManager();
  try {
    await manager.startWorker("test.plugin", {
      entrypointPath, config: {}, instanceInfo: { instanceId: "instance-1", hostVersion: "1.0.0" }, apiVersion: 1,
      manifest: { id: "test.plugin", apiVersion: 1, version: "1.0.0", displayName: "Test", description: "Test", author: "Staple", categories: ["automation"], capabilities: ["issues.update"], entrypoints: { worker: "worker.js" } },
      hostHandlers: { "issues.update": async () => { throw error; } },
    });
    await manager.call("test.plugin", "configChanged", { companyId: "company-1", config: {} });
    const health = await manager.call("test.plugin", "health", {});
    return (health as { details?: { error?: unknown } }).details?.error;
  } finally { await manager.stopAll(); }
}

beforeEach(() => { vi.mocked(logger.info).mockClear(); vi.mocked(logger.error).mockClear(); });

it("passes an expected refusal to the worker with its code, and logs it as ordinary information", async () => {
  const refusal = Object.assign(new Error("Issue update refused"), { code: PLUGIN_RPC_ERROR_CODES.ISSUE_NOT_IDLE });
  expect(await rejectUpdate(refusal)).toMatchObject({ code: PLUGIN_RPC_ERROR_CODES.ISSUE_NOT_IDLE, message: "Issue update refused" });
  expect(logger.info).toHaveBeenCalledWith({ method: "issues.update", reason: "Issue update refused" }, "host refused a conditional update");
  expect(logger.error).not.toHaveBeenCalledWith(expect.anything(), "host handler error");
});

it("still logs any other host error as an error", async () => {
  expect(await rejectUpdate(new Error("database is down"))).toMatchObject({ code: -32603 });
  expect(logger.error).toHaveBeenCalledWith({ method: "issues.update", err: "database is down" }, "host handler error");
});
