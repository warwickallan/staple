import { execFileSync, spawn } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(packageDir, "dist");
const hadDistBefore = existsSync(distDir);
const tempRoots: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function runNpm(args: string[], cwd: string): string {
  const bundledNpmCli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  if (existsSync(bundledNpmCli)) {
    return execFileSync(process.execPath, [bundledNpmCli, ...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  }
  return execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", args, {
    cwd,
    encoding: "utf8",
    shell: process.platform === "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function findSymlinks(rootDir: string): string[] {
  const found: string[] = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of readdirSync(current)) {
      const fullPath = path.join(current, entry);
      const stats = lstatSync(fullPath);
      if (stats.isSymbolicLink()) found.push(fullPath);
      else if (stats.isDirectory()) stack.push(fullPath);
    }
  }
  return found;
}

async function runWorkerHandshake(
  workerPath: string,
  manifest: unknown,
): Promise<Array<{ id?: number; result?: unknown; error?: unknown }>> {
  const child = spawn(process.execPath, [workerPath], {
    cwd: path.dirname(workerPath),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
  const responses: Array<{ id?: number; result?: unknown; error?: unknown }> = [];
  let buffer = "";
  let onMessage: (() => void) | null = null;

  child.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    while (buffer.includes("\n")) {
      const newline = buffer.indexOf("\n");
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) responses.push(JSON.parse(line) as { id?: number; result?: unknown; error?: unknown });
    }
    onMessage?.();
  });

  const waitForCount = (count: number) =>
    new Promise<void>((resolve, reject) => {
      if (responses.length >= count) { resolve(); return; }
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`Timed out waiting for worker RPC response ${count}; stderr=${stderr}`));
      }, 5000);
      const finish = (err?: Error) => {
        clearTimeout(timer);
        onMessage = null;
        if (err) reject(err);
        else resolve();
      };
      onMessage = () => {
        if (responses.length >= count) finish();
      };
      child.once("exit", (code) => {
        if (responses.length < count) finish(new Error(`Worker exited early with code ${code}; stderr=${stderr}`));
      });
    });

  try {
    child.stdin.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { manifest, config: {}, instanceInfo: { instanceId: "pkg-test", hostVersion: "1.0.0" }, apiVersion: 1 },
    })}\n`);
    await waitForCount(1);

    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "health", params: {} })}\n`);
    await waitForCount(2);

    child.stdin.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "validateConfig",
      params: { config: { repo: "warwickallan/staple", label: "card", company: "co-1" } },
    })}\n`);
    await waitForCount(3);

    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "shutdown", params: {} })}\n`);
    await waitForCount(4);
    child.stdin.end();

    const exitCode = await new Promise<number | null>((resolve) => child.once("exit", resolve));
    expect(exitCode).toBe(0);
    expect(stderr).toBe("");
    return responses;
  } finally {
    if (child.exitCode === null && !child.killed) child.kill();
  }
}

afterAll(() => {
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
  if (!hadDistBefore) rmSync(distDir, { recursive: true, force: true });
});

describe("standalone plugin packaging", () => {
  it("declares no runtime workspace dependencies and packs dist artifacts", () => {
    const pkg = JSON.parse(readFileSync(path.join(packageDir, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      files?: string[];
      paperclipPlugin?: { manifest?: string; worker?: string };
    };
    expect(pkg.dependencies).toBeUndefined();
    expect(pkg.devDependencies?.["@paperclipai/plugin-sdk"]).toBe("workspace:*");
    expect(pkg.files).toContain("dist");
    expect(pkg.paperclipPlugin).toEqual({
      manifest: "./dist/manifest.js",
      worker: "./dist/worker.js",
    });
  });

  it("installs its packed tarball standalone with zero workspace links and runs manifest + worker", async () => {
    execFileSync(process.execPath, [path.join(packageDir, "esbuild.config.mjs")], {
      cwd: packageDir,
      stdio: "pipe",
    });

    const packDir = makeTempDir("gh44-pack-");
    runNpm(["pack", "--ignore-scripts", "--pack-destination", packDir], packageDir);
    const tarballs = readdirSync(packDir).filter((name) => name.endsWith(".tgz"));
    expect(tarballs).toHaveLength(1);

    const installDir = makeTempDir("gh44-install-");
    writeFileSync(
      path.join(installDir, "package.json"),
      JSON.stringify({ private: true, name: "standalone-plugin-consumer", version: "1.0.0" }, null, 2),
    );
    runNpm(
      ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", path.join(packDir, tarballs[0]!)],
      installDir,
    );

    const scopeEntries = readdirSync(path.join(installDir, "node_modules", "@paperclipai"));
    expect(scopeEntries).toEqual(["plugin-github-card-sync"]);
    expect(findSymlinks(path.join(installDir, "node_modules"))).toEqual([]);

    const installedRoot = path.join(installDir, "node_modules", "@paperclipai", "plugin-github-card-sync");
    const installedPkg = JSON.parse(readFileSync(path.join(installedRoot, "package.json"), "utf8")) as {
      paperclipPlugin: { manifest: string; worker: string };
    };
    const manifestPath = path.resolve(installedRoot, installedPkg.paperclipPlugin.manifest);
    const workerPath = path.resolve(installedRoot, installedPkg.paperclipPlugin.worker);

    // Import inside an isolated Node process rooted in os.tmpdir() so Node cannot walk into monorepo node_modules.
    const probeScript = `
      import { pathToFileURL } from "node:url";
      const manifestMod = await import(${JSON.stringify(pathToFileURL(manifestPath).href)});
      const workerMod = await import(${JSON.stringify(pathToFileURL(workerPath).href)});
      process.stdout.write(JSON.stringify({
        manifest: manifestMod.default,
        hasSetup: typeof workerMod.default?.definition?.setup === "function",
      }));
    `;
    const probeRaw = execFileSync(process.execPath, ["--input-type=module", "-e", probeScript], {
      cwd: installDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const probe = JSON.parse(probeRaw) as { manifest: { id: string; entrypoints: { worker: string } }; hasSetup: boolean };
    expect(probe.manifest.id).toBe("staple.github-card-sync");
    expect(probe.manifest.entrypoints.worker).toBe("./dist/worker.js");
    expect(probe.hasSetup).toBe(true);

    const rpcResponses = await runWorkerHandshake(workerPath, probe.manifest);
    expect(rpcResponses).toEqual([
      { jsonrpc: "2.0", id: 1, result: { ok: true, supportedMethods: ["validateConfig", "configChanged"] } },
      { jsonrpc: "2.0", id: 2, result: { status: "ok" } },
      { jsonrpc: "2.0", id: 3, result: { ok: true } },
      { jsonrpc: "2.0", id: 4, result: null },
    ]);
  }, 30_000);
});
