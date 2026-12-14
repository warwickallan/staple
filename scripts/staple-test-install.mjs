import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { constants, copyFileSync, lstatSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';

const SHA = /^[a-f0-9]{40}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]*$/;
// The installer passes --port as STAPLE_INSTALL_BASE (GH-36 live installer). Loopback only; default is the :3200 test copy.
export function installBase(value) {
  if (value === undefined || value === '') return 'http://127.0.0.1:3200';
  const m = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{1,4})$/.exec(value);
  assert.ok(m, 'STAPLE_INSTALL_BASE must be http://127.0.0.1:<port>');
  const port = Number(m[1]);   // not new URL(): it throws its own TypeError on ports above 65535
  assert.ok(port >= 1024 && port <= 65535, 'STAPLE_INSTALL_BASE port must be 1024-65535');
  return value;
}
const BASE = installBase(process.env.STAPLE_INSTALL_BASE);
const PORT = `:${new URL(BASE).port}`;

export function requireArtifactSha(sha) {
  assert.match(sha ?? '', SHA, 'local artifact requires a full lowercase 40-character main SHA');
  return sha;
}

export function resolveBackupPaths(configPath, instanceRoot, env = process.env) {
  const configuredHome = env.PAPERCLIP_HOME?.replace(/^~(?=$|\/)/, env.HOME || '/home/staple-test');
  assert.ok(!env.DATABASE_URL, 'DATABASE_URL is set; refusing an ambiguous database backup');
  assert.ok(!env.PAPERCLIP_CONFIG, 'PAPERCLIP_CONFIG is set; refusing an ambiguous instance config');
  assert.ok(!configuredHome || resolve(configuredHome) === resolve(instanceRoot, '..', '..'), 'PAPERCLIP_HOME is set to a different instance home; refusing an ambiguous database backup');
  assert.ok(!env.PAPERCLIP_INSTANCE_ID || env.PAPERCLIP_INSTANCE_ID === 'default', 'PAPERCLIP_INSTANCE_ID selects a different instance; refusing an ambiguous database backup');
  assert.ok(!env.PAPERCLIP_SECRETS_MASTER_KEY && !env.PAPERCLIP_SECRETS_MASTER_KEY_FILE, 'Secrets key is overridden by the process environment; refusing an ambiguous secrets backup');
  let config;
  try { config = JSON.parse(readFileSync(configPath, 'utf8')); }
  catch { throw new Error('Instance config is missing or invalid; refusing to switch'); }
  assert.ok(config && typeof config === 'object' && !Array.isArray(config), 'Instance config is invalid; refusing to switch');
  assert.ok(!config.database?.mode || config.database.mode === 'embedded-postgres', 'Instance uses external PostgreSQL; refusing to switch');
  assert.ok(!config.database?.connectionString, 'Instance config has a database connection string; refusing to switch');
  const raw = config.database?.embeddedPostgresDataDir;
  let databaseDir = raw ? String(raw) : join(instanceRoot, 'db');
  if (databaseDir.startsWith('~/')) databaseDir = join(env.HOME || '/home/staple-test', databaseDir.slice(2));
  if (raw && !isAbsolute(databaseDir)) throw new Error('Relative embedded database path is ambiguous; refusing to switch');
  databaseDir = resolve(databaseDir);
  const root = resolve(instanceRoot);
  const relativeDatabase = relative(root, databaseDir);
  const external = relativeDatabase === '..' || relativeDatabase.startsWith(`..${sep}`) || isAbsolute(relativeDatabase);
  if (!external) {
    const archivePath = relativeDatabase.split(sep).join('/');
    assert.ok(archivePath && archivePath !== '.', 'Embedded database path must be inside a child folder of the instance');
    assert.ok(!archivePath.split('/').some(part => part.startsWith('-')), 'Embedded database path contains an unsafe tar operand');
    const reserved = ['.env', 'config.json', 'secrets', 'data/storage'];
    assert.ok(!reserved.some(path => archivePath === path || archivePath.startsWith(`${path}/`) || path.startsWith(`${archivePath}/`)), 'Embedded database path conflicts with instance archive paths');
  }
  const keyPath = config.secrets?.localEncrypted?.keyFilePath;
  if (keyPath) {
    let resolvedKey = String(keyPath);
    if (resolvedKey.startsWith('~/')) resolvedKey = join(env.HOME || '/home/staple-test', resolvedKey.slice(2));
    assert.ok(isAbsolute(resolvedKey), 'Relative secrets key path is ambiguous; refusing to switch');
    resolvedKey = resolve(resolvedKey);
    const relativeKey = relative(join(root, 'secrets'), resolvedKey);
    assert.ok(relativeKey !== '..' && !relativeKey.startsWith(`..${sep}`) && !isAbsolute(relativeKey), 'Secrets key path is outside the instance secrets folder; refusing to switch');
  }
  return { databaseDir, databaseArchivePath: external ? 'external-db' : relativeDatabase.split(sep).join('/'), external };
}

export function checkInstanceEnv(envPath, expectedHome, expectedInstanceId = 'default', env = process.env) {
  const raw = readFileSync(envPath, 'utf8');
  assert.ok(!/^\s*(?:export\s+)?(?:DATABASE_URL|PAPERCLIP_CONFIG|PAPERCLIP_HOME|PAPERCLIP_INSTANCE_ID|PAPERCLIP_SECRETS_MASTER_KEY_FILE)\s*:/m.test(raw), 'Instance .env uses unsupported override syntax; refusing an ambiguous backup');
  let values;
  try { values = parseEnv(raw); }
  catch { throw new Error('Instance .env is invalid; refusing to switch'); }
  if (values.DATABASE_URL) throw new Error('Instance .env configures DATABASE_URL; refusing an ambiguous database backup');
  if (values.PAPERCLIP_CONFIG) throw new Error('Instance .env overrides PAPERCLIP_CONFIG; refusing an ambiguous instance backup');
  if (values.PAPERCLIP_SECRETS_MASTER_KEY_FILE) throw new Error('Instance .env overrides the secrets key file; refusing an ambiguous secrets backup');
  if (values.PAPERCLIP_HOME) {
    const resolvedHome = resolve(values.PAPERCLIP_HOME.replace(/^~(?=$|\/)/, env.HOME || '/home/staple-test'));
    if (resolvedHome !== resolve(expectedHome)) {
      throw new Error('Instance .env overrides PAPERCLIP_HOME; refusing an ambiguous instance backup');
    }
  }
  if (values.PAPERCLIP_INSTANCE_ID && values.PAPERCLIP_INSTANCE_ID !== expectedInstanceId) {
    throw new Error('Instance .env selects a different instance; refusing an ambiguous instance backup');
  }
  return true;
}

export function copyArtifactFolder(source, destination, sha) {
  requireArtifactSha(sha);
  assert.ok(lstatSync(resolve(source)).isDirectory(), 'artifact folder must be a real directory, not a symlink');
  const files = readdirSync(source);
  for (const file of files) {
    assert.ok(lstatSync(join(source, file)).isFile(), `artifact folder contains a symlink or non-regular file: ${file}`);
  }
  for (const file of files) {
    copyFileSync(join(source, file), join(destination, file), constants.COPYFILE_EXCL);
  }
  return verifyArtifact(destination, sha);
}

export function verifyArtifact(dir, requestedSha) {
  assert.match(requestedSha, SHA, 'main commit must be a full lowercase SHA');
  assert.ok(lstatSync(join(dir, 'manifest.json')).isFile(), 'manifest must be a regular file');
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.headSha, requestedSha, 'manifest headSha mismatch');
  assert.equal(manifest.stapleSha, requestedSha, 'manifest stapleSha mismatch');
  assert.equal(manifest.ref, 'refs/heads/main', 'artifact must come from main');
  assert.ok(['push', 'workflow_dispatch'].includes(manifest.event), 'unexpected build event');
  assert.match(manifest.version, VERSION, 'unsafe version');
  assert.ok(Array.isArray(manifest.files) && manifest.files.length >= 2, 'missing manifest files');

  const names = new Set();
  const packages = [];
  for (const entry of manifest.files) {
    assert.equal(typeof entry.file, 'string');
    assert.equal(basename(entry.file), entry.file, 'archive path is unsafe');
    assert.match(entry.file, /^(?:[A-Za-z0-9][A-Za-z0-9._-]*\.tgz|SHA256SUMS)$/);
    assert.ok(!names.has(entry.file), `duplicate file: ${entry.file}`);
    names.add(entry.file);
    assert.ok(Number.isSafeInteger(entry.size) && entry.size >= 0, `invalid size: ${entry.file}`);
    assert.match(entry.sha256, DIGEST, `invalid SHA256: ${entry.file}`);
    assert.ok(lstatSync(join(dir, entry.file)).isFile(), `not a regular file: ${entry.file}`);
    const bytes = readFileSync(join(dir, entry.file));
    assert.equal(bytes.length, entry.size, `size mismatch: ${entry.file}`);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), entry.sha256, `SHA256 mismatch: ${entry.file}`);
    if (entry.file.endsWith('.tgz')) {
      assert.ok(entry.name === 'paperclipai' || /^@paperclipai\/[a-z0-9][a-z0-9._-]*$/.test(entry.name), `unexpected package: ${entry.name}`);
      packages.push(entry);
    } else {
      assert.equal(entry.name, undefined, 'SHA256SUMS cannot be a package');
    }
  }
  assert.ok(names.has('SHA256SUMS'), 'missing SHA256SUMS');
  assert.ok(packages.some(entry => entry.name === 'paperclipai'), 'missing paperclipai');
  assert.equal(new Set(packages.map(entry => entry.name)).size, packages.length, 'duplicate package name');
  assert.deepEqual(new Set(readdirSync(dir)), new Set(['manifest.json', ...names]), 'unexpected or missing artifact file');

  const lines = readFileSync(join(dir, 'SHA256SUMS'), 'utf8').trimEnd().split('\n');
  const expected = packages.map(entry => `${entry.sha256}  ${entry.file}`);
  assert.deepEqual(lines.sort(), expected.sort(), 'SHA256SUMS does not match every tarball');
  return { version: manifest.version, packages };
}

export function verifyInstall(dir, packages, version) {
  const lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
  const byName = new Map(packages.map(entry => [entry.name, entry]));
  for (const [name] of byName) assert.ok(lock.packages?.[`node_modules/${name}`], `missing installed ${name}`);
  for (const [path, entry] of Object.entries(lock.packages ?? {})) {
    const match = path.match(/(?:^|\/)node_modules\/(paperclipai|@paperclipai\/[^/]+)$/);
    if (!match) continue;
    const expected = byName.get(match[1]);
    assert.ok(expected, `unpacked Staple dependency: ${path}`);
    assert.equal(entry.version, version, `wrong installed version: ${path}`);
    assert.ok(entry.resolved?.startsWith('file:') && entry.resolved.slice(5).split('/').at(-1) === expected.file, `nonlocal Staple dependency: ${path}`);
    const tarball = readFileSync(resolve(dir, decodeURIComponent(entry.resolved.slice(5))));
    assert.equal(createHash('sha256').update(tarball).digest('hex'), expected.sha256, `installed tarball SHA256 mismatch: ${path}`);
    if (entry.integrity) {
      const hashes = entry.integrity.split(/\s+/);
      assert.ok(hashes.some(hash => {
        const match = hash.match(/^(sha256|sha384|sha512)-([A-Za-z0-9+/=]+)$/);
        return match && createHash(match[1]).update(tarball).digest('base64') === match[2];
      }), `installed tarball integrity mismatch: ${path}`);
    } else {
      console.log(`NOTE npm lockfile has no integrity for ${path}; verified tarball SHA256 matched`);
    }
    const installed = JSON.parse(readFileSync(join(dir, path, 'package.json'), 'utf8'));
    assert.equal(installed.version, version, `wrong package manifest: ${path}`);
  }
}

// GH-36 (Gravity, PR 159): the plan names the real target, from the installer's --user/--home.
export function dryRunPlan(sha, repro, artifactDir, env = process.env) {
  const user = env.STAPLE_INSTALL_USER || 'staple-test';
  const home = env.STAPLE_INSTALL_HOME || '/home/staple-test';
  if (artifactDir) requireArtifactSha(sha);
  const target = sha || '<newest successful Staple package run on main>';
  return [
    artifactDir ? `Use local artifact folder ${artifactDir} for main ${target} (WSL, ${user}; no gh)` : `Select successful main run for ${target} with gh (WSL, ${user})`,
    'Refuse a real pc directory; show its top-level contents for Mack to inspect and convert manually',
    'Validate STAPLE_BACKUP_KEEP (>= 1, default 5) and check free disk space (~2x backup payload) before downloading or stopping',
    artifactDir ? `Refuse symlinks, subfolders and non-regular files; copy the artifact into a separate tarball folder inside ${home}/installs before verification` : `Download its exact staple-package-<sha> artifact into a separate tarball folder inside ${home}/installs`,
    'Verify manifest headSha/stapleSha/main ref, every tarball, SHA256SUMS and file inventory',
    `Install local tarballs in a new ${home}/installs/<version> folder; third-party dependencies may use npm registry`,
    'Check installed Staple packages against verified tarball hashes and lockfile integrity where present; record current pc target',
    'Confirm free disk space (~2x backup payload) before stopping the old service',
    'Stop the old service; create and verify a private archive of .env, config.json, secrets, the configured embedded database, and optional local storage, and write its mode-600 .sha256 sidecar',
    'After backup passes, prune older pre-install archives and their .sha256 sidecars beyond STAPLE_BACKUP_KEEP, repoint the existing pc link and start the new service',
    `Wait up to the configured timeout for ${PORT} status ok and authenticated health version`,
    'Refuse an unauthenticated GET /api/companies (401 or 403); roll back if that admin request is accepted',
    'Read /api/companies with the board login (test) or board key file (live)',
    ...(repro ? [`Run GH-7 acceptance (self mode), then GH-9 reproduction against ${PORT}`] : []),
    'On any post-stop failure, restore old pc target and the pre-install database from the verified archive, start the old service, confirm old version and health, exit non-zero',
    'Retain the old install and write a log beside the new install',
  ];
}

export function parseLoginPassword(contents) {
  const match = contents.match(/^password:[ \t]*([^\r\n]+)[ \t]*$/m);
  assert.ok(match && match[1].trim(), 'test board login file lacks password');
  return match[1].trim();
}

export function readLoginPassword(loginPath) {
  assert.equal(statSync(loginPath).mode & 0o777, 0o600, 'test board login file must have mode 600');
  return parseLoginPassword(readFileSync(loginPath, 'utf8'));
}

// Deliberate and harmless on live too: an unauthenticated GET of the public /api/health on loopback, sending no credentials,
// to tell "server not up yet" apart from "auth failed" before the authenticated checks.
export async function checkHealthUp(fetchImpl = fetch) {
  const health = await fetchImpl(`${BASE}/api/health`, { signal: AbortSignal.timeout(5000) });
  assert.ok(health.ok, `health returned HTTP ${health.status}`);
  assert.equal((await health.json()).status, 'ok', 'health status is not ok');
}

// GH-36: the login file may name its board email with an `email:` line (live's board user is not the test one).
// Without it, the test copy's user is used, as before.
export function parseLoginEmail(contents) {
  const match = String(contents).match(/^email:[ \t]*([^\s@]+@[^\s@]+)[ \t]*$/m);
  return match ? match[1] : 'warwick@staple.test';
}

// GH-36 (Kimbal, PR 159): live never signs in with a password and never falls back to the test user.
// Belt and braces (Kimbal, PR 159): only the :3200 test copy may use a password, so any other port is treated as live and the
// password path is refused there whatever the env says.
export function refuseLivePassword(target = process.env.STAPLE_INSTALL_TARGET, base = BASE) {
  if (target === 'live' || !/:3200$/.test(base)) throw new Error('live board checks need a board key file (--key-file); a password sign-in is refused on live');
}

async function boardCookie(loginPath, fetchImpl, readPassword = readLoginPassword) {
  refuseLivePassword();
  const password = readPassword(loginPath);
  let email = 'warwick@staple.test';
  try { email = parseLoginEmail(readFileSync(loginPath, 'utf8')); } catch { /* a stubbed readPassword in tests: keep the default */ }
  const login = await fetchImpl(`${BASE}/api/auth/sign-in/email`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: BASE },
    body: JSON.stringify({ email, password }),
    signal: AbortSignal.timeout(10000),
  });
  assert.ok(login.ok, `test board login returned HTTP ${login.status}`);
  const cookie = login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
  assert.ok(cookie, 'test board login returned no cookie');
  return cookie;
}

// GH-36: live signs in with a temporary board API key, never a person's password. STAPLE_BOARD_AUTH=key (set by the
// installer's or rollback's --key-file) makes the "login file" a key file: mode 600, one token line or JSON with
// token/key/apiKey. The token is sent as a Bearer header and never printed.
export function parseBoardKey(contents) {
  const text = String(contents).trim();
  let token = text;
  if (text.startsWith('{')) {
    const json = JSON.parse(text);
    token = json.token ?? json.key ?? json.apiKey;
  }
  assert.ok(typeof token === 'string' && /^[A-Za-z0-9._~+/=-]{16,512}$/.test(token), 'board key file holds no usable key');
  return token;
}

export function readBoardKey(keyPath) {
  assert.equal(statSync(keyPath).mode & 0o777, 0o600, 'board key file must have mode 600');
  return parseBoardKey(readFileSync(keyPath, 'utf8'));
}

export async function boardAuthHeaders(loginPath, fetchImpl = fetch, readPassword = readLoginPassword, mode = process.env.STAPLE_BOARD_AUTH) {
  if (mode === 'key') return { authorization: `Bearer ${readBoardKey(loginPath)}` };
  return { cookie: await boardCookie(loginPath, fetchImpl, readPassword) };
}

export async function checkHealthVersion(expected, loginPath, fetchImpl = fetch, readPassword = readLoginPassword, mode = process.env.STAPLE_BOARD_AUTH) {
  await checkHealthUp(fetchImpl);
  const headers = await boardAuthHeaders(loginPath, fetchImpl, readPassword, mode);
  const health = await fetchImpl(`${BASE}/api/health`, { headers, signal: AbortSignal.timeout(5000) });
  assert.ok(health.ok, `authenticated health returned HTTP ${health.status}`);
  const body = await health.json();
  assert.equal(body.status, 'ok', 'authenticated health status is not ok');
  assert.equal(body.version, expected, `running server version mismatch (expected ${expected}, got ${body.version})`);
}

export async function checkNoLoginRefused(fetchImpl = fetch) {
  const board = await fetchImpl(`${BASE}/api/companies`, { signal: AbortSignal.timeout(10000) });
  if (board.status === 401 || board.status === 403) {
    console.log(`PASS unauthenticated GET /api/companies refused with HTTP ${board.status}`);
    return;
  }
  if (board.ok) throw new Error(`unauthenticated GET /api/companies was accepted with HTTP ${board.status}`);
  throw new Error(`unauthenticated GET /api/companies was not refused with HTTP ${board.status}`);
}

export async function smoke(loginPath, fetchImpl = fetch, mode = process.env.STAPLE_BOARD_AUTH) {
  await checkHealthUp(fetchImpl);
  const headers = await boardAuthHeaders(loginPath, fetchImpl, readLoginPassword, mode);
  const board = await fetchImpl(`${BASE}/api/companies`, { headers, signal: AbortSignal.timeout(10000) });
  assert.ok(board.ok, `board read returned HTTP ${board.status}`);
  assert.ok(Array.isArray(await board.json()), 'board read did not return a company list');
  console.log(`PASS health and authenticated board API read on ${PORT}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [command, ...args] = process.argv.slice(2);
  try {
    if (command === 'verify') console.log(JSON.stringify(verifyArtifact(args[0], args[1])));
    else if (command === 'install-check') verifyInstall(args[0], JSON.parse(readFileSync(args[1], 'utf8')).packages, args[2]);
    else if (command === 'plan') console.log(dryRunPlan(args[0] || undefined, args[1] === 'repro', args[2] || undefined).join('\n'));
    else if (command === 'copy-artifact') console.log(JSON.stringify(copyArtifactFolder(args[0], args[1], args[2])));
    else if (command === 'backup-paths') {
      const paths = resolveBackupPaths(args[0], args[1]);
      for (const value of [paths.databaseDir, paths.databaseArchivePath, String(paths.external)]) {
        assert.ok(/[\u0000-\u001f\u007f]/.test(value) === false, 'Unsupported control character in configured database path');
        console.log(value);
      }
    }
    else if (command === 'check-instance-env') checkInstanceEnv(args[0], args[1], args[2]);
    else if (command === 'login-check') { if (process.env.STAPLE_BOARD_AUTH === 'key') readBoardKey(args[0]); else { refuseLivePassword(); readLoginPassword(args[0]); } }
    else if (command === 'health-version') await checkHealthVersion(args[0], args[1]);
    else if (command === 'no-login') await checkNoLoginRefused();
    else if (command === 'smoke') await smoke(args[0]);
    else throw new Error(`unknown command: ${command}`);
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
