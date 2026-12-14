import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { constants, copyFileSync, lstatSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const SHA = /^[a-f0-9]{40}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]*$/;
const BASE = 'http://127.0.0.1:3200';

export function requireArtifactSha(sha) {
  assert.match(sha ?? '', SHA, 'local artifact requires a full lowercase 40-character main SHA');
  return sha;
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

export function dryRunPlan(sha, repro, artifactDir) {
  if (artifactDir) requireArtifactSha(sha);
  const target = sha || '<newest successful Staple package run on main>';
  return [
    artifactDir ? `Use local artifact folder ${artifactDir} for main ${target} (WSL, staple-test; no gh)` : `Select successful main run for ${target} with gh (WSL, staple-test)`,
    'Refuse a real pc directory; show its top-level contents for Mack to inspect and convert manually',
    'Take a pre-install backup under <instance>/backups/pre-install-<time>/ (database dump via upstream db:backup, .env, config.json, secrets/ owner-only, manifest.json with sha256), verify it, and refuse to install if any step fails',
    artifactDir ? 'Refuse symlinks, subfolders and non-regular files; copy the artifact into a separate tarball folder inside /home/staple-test/installs before verification' : 'Download its exact staple-package-<sha> artifact into a separate tarball folder inside /home/staple-test/installs',
    'Verify manifest headSha/stapleSha/main ref, every tarball, SHA256SUMS and file inventory',
    'Install local tarballs in a new /home/staple-test/installs/<version> folder; third-party dependencies may use npm registry',
    'Check installed Staple packages against verified tarball hashes and lockfile integrity where present; record current pc target',
    'Run stop-test.sh; repoint the existing pc link; run start-test.sh',
    'Wait up to the configured timeout for :3200 status ok and authenticated health version',
    'Refuse an unauthenticated GET /api/companies (401 or 403); roll back if that admin request is accepted',
    'Read /api/companies with the test board login',
    ...(repro ? ['Run GH-7 acceptance (self mode), then GH-9 reproduction against :3200'] : []),
    'On any post-stop failure, restore old pc target, start-test.sh, confirm old version and health, exit non-zero',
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

export async function checkHealthUp(fetchImpl = fetch) {
  const health = await fetchImpl(`${BASE}/api/health`, { signal: AbortSignal.timeout(5000) });
  assert.ok(health.ok, `health returned HTTP ${health.status}`);
  assert.equal((await health.json()).status, 'ok', 'health status is not ok');
}

async function boardCookie(loginPath, fetchImpl, readPassword = readLoginPassword) {
  const password = readPassword(loginPath);
  const login = await fetchImpl(`${BASE}/api/auth/sign-in/email`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: BASE },
    body: JSON.stringify({ email: 'warwick@staple.test', password }),
    signal: AbortSignal.timeout(10000),
  });
  assert.ok(login.ok, `test board login returned HTTP ${login.status}`);
  const cookie = login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
  assert.ok(cookie, 'test board login returned no cookie');
  return cookie;
}

export async function checkHealthVersion(expected, loginPath, fetchImpl = fetch, readPassword = readLoginPassword) {
  await checkHealthUp(fetchImpl);
  const cookie = await boardCookie(loginPath, fetchImpl, readPassword);
  const health = await fetchImpl(`${BASE}/api/health`, { headers: { cookie }, signal: AbortSignal.timeout(5000) });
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

export async function smoke(loginPath) {
  await checkHealthUp();
  const cookie = await boardCookie(loginPath, fetch);
  const board = await fetch(`${BASE}/api/companies`, { headers: { cookie }, signal: AbortSignal.timeout(10000) });
  assert.ok(board.ok, `board read returned HTTP ${board.status}`);
  assert.ok(Array.isArray(await board.json()), 'board read did not return a company list');
  console.log('PASS health and authenticated board API read on :3200');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [command, ...args] = process.argv.slice(2);
  try {
    if (command === 'verify') console.log(JSON.stringify(verifyArtifact(args[0], args[1])));
    else if (command === 'install-check') verifyInstall(args[0], JSON.parse(readFileSync(args[1], 'utf8')).packages, args[2]);
    else if (command === 'plan') console.log(dryRunPlan(args[0] || undefined, args[1] === 'repro', args[2] || undefined).join('\n'));
    else if (command === 'copy-artifact') console.log(JSON.stringify(copyArtifactFolder(args[0], args[1], args[2])));
    else if (command === 'login-check') readLoginPassword(args[0]);
    else if (command === 'health-version') await checkHealthVersion(args[0], args[1]);
    else if (command === 'no-login') await checkNoLoginRefused();
    else if (command === 'smoke') await smoke(args[0]);
    else throw new Error(`unknown command: ${command}`);
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
