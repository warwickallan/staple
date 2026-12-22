// GH-337: scripts/staple-test-install.mjs asks the program's own `doctor` whether a release would start before live is
// stopped. This runs that check against the real CLI, so a change to doctor's wording or paths fails here, not on live.
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { writeConfig } from "../config/store.js";
import type { PaperclipConfig } from "../config/schema.js";
import {
  buildNextManifest,
  flipCurrentAtomic,
  resolveInstallStorePaths,
  writeInstallManifestAtomic,
  writeManagedShim,
} from "../install-store.js";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const script = (name: string) => import(pathToFileURL(path.join(repo, "scripts", name)).href);
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function liveHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "live-start-check-"));
  roots.push(home);
  const instance = path.join(home, ".paperclip/instances/default");
  const config: PaperclipConfig = {
    $meta: { version: 1, updatedAt: "2026-12-22T00:00:00.000Z", source: "configure" },
    database: {
      mode: "embedded-postgres",
      embeddedPostgresDataDir: path.join(instance, "db"),
      embeddedPostgresPort: 55432,
      backup: { enabled: true, intervalMinutes: 60, retentionDays: 30, dir: path.join(instance, "backups") },
    },
    logging: { mode: "file", logDir: path.join(instance, "logs") },
    server: { deploymentMode: "local_trusted", exposure: "private", host: "127.0.0.1", port: 45_991, allowedHostnames: [], serveUi: true },
    auth: { baseUrlMode: "auto", disableSignUp: false },
    telemetry: { enabled: true },
    storage: {
      provider: "local_disk",
      localDisk: { baseDir: path.join(instance, "data/storage") },
      s3: { bucket: "paperclip", region: "us-east-1", prefix: "", forcePathStyle: false },
    },
    secrets: { provider: "local_encrypted", strictMode: false, localEncrypted: { keyFilePath: path.join(instance, "secrets/master.key") } },
  };
  const configPath = path.join(instance, "config.json");
  writeConfig(config, configPath);
  fs.writeFileSync(path.join(instance, ".env"), "PAPERCLIP_AGENT_JWT_SECRET=synthetic-for-this-test\n");

  // An install folder whose program is this checkout's real CLI.
  const dir = path.join(home, "installs/new");
  const pkg = path.join(dir, "node_modules/paperclipai");
  fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ type: "module", version: "new" }));
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
  const cli = pathToFileURL(path.join(repo, "app/cli/src/index.ts")).href;
  fs.writeFileSync(path.join(pkg, "dist/index.js"), `await import(${JSON.stringify(tsx)});\nawait import(${JSON.stringify(cli)});\n`);

  // The record the CLI's own installer leaves behind.
  const paths = resolveInstallStorePaths({ paperclipHome: path.join(home, ".paperclip"), homeDir: home });
  const payloadPath = path.join(paths.installsRoot, "npm", "2026.1207.0");
  fs.mkdirSync(payloadPath, { recursive: true });
  flipCurrentAtomic(payloadPath, paths);
  writeInstallManifestAtomic(
    buildNextManifest({ source: "npm", version: "2026.1207.0", channel: "latest", payloadPath, installedAt: "2026-12-07T00:00:00.000Z" }, null),
    paths,
  );
  writeManagedShim(paths);
  return { dir, configPath, payloadPath, env: { HOME: home, PAPERCLIP_HOME: path.join(home, ".paperclip"), PAPERCLIP_INSTANCE_ID: "default" } };
}

describe("the live installer's start-up check, against the real CLI", () => {
  it("passes a sound install, and refuses the 22 Dec one, naming the missing folder", async () => {
    const { willItStart } = await script("staple-test-install.mjs");
    const { dir, configPath, payloadPath, env } = liveHome();
    expect(willItStart({ dir, config: configPath, env })).toBeNull();

    fs.rmSync(payloadPath, { recursive: true });
    const why = willItStart({ dir, config: configPath, env });
    expect(why).toHaveLength(1);
    expect(why[0]).toContain("Managed install store: Manifest payload is missing");
    expect(why[0]).toContain(payloadPath);
  }, 120_000);

  it("takes nothing but a clear pass as a pass", async () => {
    const { startProblems } = await script("staple-test-install.mjs");
    expect(startProblems("")).not.toBeNull();
    expect(startProblems("Everything is lovely")).not.toBeNull();
    expect(startProblems("✗ Config file: bad\nAll checks passed!")).toEqual(["Config file: bad"]);
  });

  it("the clean-up keep-list covers every path the CLI's install record uses", async () => {
    const { startNeeds } = await script("disk-room.mjs");
    const paths = resolveInstallStorePaths({ paperclipHome: "/home/paperclip/.paperclip", homeDir: "/home/paperclip" });
    const { paperclipHome: _home, ...read } = paths;
    for (const [name, value] of Object.entries(read)) {
      expect(startNeeds(value.replaceAll("\\", "/").replace(/^[A-Za-z]:/, "")), `${name} (${value}) is kept`).toBe(true);
    }
    expect(startNeeds("/home/paperclip/installs/2026.1101.0")).toBe(false);
  });
});
