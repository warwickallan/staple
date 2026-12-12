import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkHealthVersion, checkNoLoginRefused, copyArtifactFolder, dryRunPlan, parseLoginPassword, requireArtifactSha, verifyArtifact, verifyInstall } from './staple-test-install.mjs';

const sha = '0123456789abcdef0123456789abcdef01234567';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'staple-install-test-'));
  const tarball = 'paperclipai-1.0.0.tgz';
  const bytes = Buffer.from('fake tarball');
  const sums = `${digest(bytes)}  ${tarball}\n`;
  writeFileSync(join(dir, tarball), bytes);
  writeFileSync(join(dir, 'SHA256SUMS'), sums);
  const manifest = {
    headSha: sha, stapleSha: sha, ref: 'refs/heads/main', event: 'push', version: '2026.1207.0-staple.g0123456789ab',
    files: [
      { file: tarball, name: 'paperclipai', size: bytes.length, sha256: digest(bytes) },
      { file: 'SHA256SUMS', size: sums.length, sha256: digest(sums) },
    ],
  };
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
  return { dir, manifest, tarball };
}

test('artifact checks main identity, every hash, checksum list, and inventory', () => {
  const { dir, manifest, tarball } = fixture();
  try {
    assert.equal(verifyArtifact(dir, sha).version, manifest.version);
    assert.throws(() => verifyArtifact(dir, 'a'.repeat(40)), /headSha mismatch/);
    manifest.ref = 'refs/pull/36/merge';
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
    assert.throws(() => verifyArtifact(dir, sha), /main/);
    manifest.ref = 'refs/heads/main';
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
    writeFileSync(join(dir, tarball), 'tampered');
    assert.throws(() => verifyArtifact(dir, sha), /mismatch/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a checksum omission or unexpected artifact file fails closed', () => {
  const { dir, manifest, tarball } = fixture();
  try {
    writeFileSync(join(dir, 'SHA256SUMS'), '');
    manifest.files[1] = { file: 'SHA256SUMS', size: 0, sha256: digest('') };
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
    assert.throws(() => verifyArtifact(dir, sha), /SHA256SUMS does not match/);
    writeFileSync(join(dir, 'SHA256SUMS'), `${digest(readFileSync(join(dir, tarball)))}  ${tarball}\n`);
    manifest.files[1] = { file: 'SHA256SUMS', size: readFileSync(join(dir, 'SHA256SUMS')).length, sha256: digest(readFileSync(join(dir, 'SHA256SUMS'))) };
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
    writeFileSync(join(dir, 'extra.tgz'), 'unexpected');
    assert.throws(() => verifyArtifact(dir, sha), /unexpected or missing/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a local artifact folder is copied and the copies are verified', () => {
  const { dir, manifest, tarball } = fixture();
  const destination = mkdtempSync(join(tmpdir(), 'staple-install-copy-'));
  try {
    assert.equal(copyArtifactFolder(dir, destination, sha).version, manifest.version);
    writeFileSync(join(dir, tarball), 'changed after copying');
    assert.equal(verifyArtifact(destination, sha).version, manifest.version);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(destination, { recursive: true, force: true });
  }
});

test('a local artifact folder refuses symlinks', t => {
  const { dir } = fixture();
  const destination = mkdtempSync(join(tmpdir(), 'staple-install-copy-'));
  try {
    try { symlinkSync(join(dir, 'manifest.json'), join(dir, 'linked-manifest')); }
    catch (error) { if (error.code === 'EPERM') { t.skip('symlinks unavailable'); return; } throw error; }
    assert.throws(() => copyArtifactFolder(dir, destination, sha), /symlink or non-regular file/);
    const linkedDir = join(destination, 'linked-dir');
    symlinkSync(dir, linkedDir, 'dir');
    assert.throws(() => copyArtifactFolder(linkedDir, destination, sha), /real directory, not a symlink/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(destination, { recursive: true, force: true });
  }
});

test('a local artifact folder refuses subfolders', () => {
  const { dir } = fixture();
  const destination = mkdtempSync(join(tmpdir(), 'staple-install-copy-'));
  try {
    mkdirSync(join(dir, 'extra'));
    assert.throws(() => copyArtifactFolder(dir, destination, sha), /symlink or non-regular file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(destination, { recursive: true, force: true });
  }
});

test('a local artifact folder requires an explicit full SHA, including for dry-run', () => {
  assert.throws(() => requireArtifactSha(undefined), /full lowercase 40-character/);
  assert.throws(() => dryRunPlan(undefined, false, '/mnt/c/artifacts'), /full lowercase 40-character/);
  assert.match(dryRunPlan(sha, false, '/mnt/c/artifacts').join('\n'), /local artifact folder.*copy.*Verify/s);
});

test('installed Staple packages must resolve to local tarballs', () => {
  const { dir, manifest, tarball } = fixture();
  try {
    mkdirSync(join(dir, 'node_modules', 'paperclipai'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'paperclipai', 'package.json'), JSON.stringify({ version: manifest.version }));
    const lock = { packages: { 'node_modules/paperclipai': { version: manifest.version, resolved: `file:./${tarball}` } } };
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(lock));
    assert.doesNotThrow(() => verifyInstall(dir, [manifest.files[0]], manifest.version));
    lock.packages['node_modules/paperclipai'].resolved = `file:${tarball}`;
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(lock));
    assert.doesNotThrow(() => verifyInstall(dir, [manifest.files[0]], manifest.version));
    const separateTarballs = join(dir, '.download-tarballs');
    const project = join(dir, manifest.version);
    mkdirSync(separateTarballs);
    mkdirSync(join(project, 'node_modules', 'paperclipai'), { recursive: true });
    writeFileSync(join(separateTarballs, tarball), 'fake tarball');
    writeFileSync(join(project, 'node_modules', 'paperclipai', 'package.json'), JSON.stringify({ version: manifest.version }));
    writeFileSync(join(project, 'package-lock.json'), JSON.stringify({ packages: {
      'node_modules/paperclipai': { version: manifest.version, resolved: `file:../.download-tarballs/${tarball}` },
    } }));
    assert.doesNotThrow(() => verifyInstall(project, [manifest.files[0]], manifest.version));
    const installed = lock.packages['node_modules/paperclipai'];
    installed.integrity = `sha512-${createHash('sha512').update(readFileSync(join(dir, tarball))).digest('base64')}`;
    installed.resolved = `file:./${tarball}`;
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(lock));
    assert.doesNotThrow(() => verifyInstall(dir, [manifest.files[0]], manifest.version));
    installed.integrity = 'sha512-AAAAAAAA';
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(lock));
    assert.throws(() => verifyInstall(dir, [manifest.files[0]], manifest.version), /integrity mismatch/);
    delete installed.integrity;
    writeFileSync(join(dir, tarball), 'tampered');
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(lock));
    assert.throws(() => verifyInstall(dir, [manifest.files[0]], manifest.version), /SHA256 mismatch/);
    lock.packages['node_modules/paperclipai'].resolved = 'https://registry.npmjs.org/paperclipai';
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(lock));
    assert.throws(() => verifyInstall(dir, [manifest.files[0]], manifest.version), /nonlocal/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('empty login password cannot consume the next line', () => {
  assert.equal(parseLoginPassword('user: test\npassword: secret\n'), 'secret');
  assert.throws(() => parseLoginPassword('password:\nother: secret\n'), /lacks password/);
  assert.throws(() => parseLoginPassword('password:   \nother: secret\n'), /lacks password/);
});

test('redacted health proves liveness; board session proves the running version', async () => {
  const loginPath = '/home/staple-test/login';
  const readPassword = path => { assert.equal(path, loginPath); return 'test-secret'; };
  const calls = [];
  const response = version => async (url, options = {}) => {
    calls.push({ url, options });
    if (url.endsWith('/api/auth/sign-in/email')) {
      return { ok: true, headers: { getSetCookie: () => ['session=private-value; Path=/'] } };
    }
    if (!options.headers?.cookie) return { ok: true, json: async () => ({ status: 'ok' }) };
    return { ok: true, json: async () => ({ status: 'ok', version }) };
  };
  await assert.doesNotReject(checkHealthVersion('new', loginPath, response('new'), readPassword));
  assert.equal(calls.length, 3);
  assert.equal(calls[0].options.headers, undefined);
  assert.equal(calls[2].options.headers.cookie, 'session=private-value');
  await assert.rejects(checkHealthVersion('new', loginPath, response('old'), readPassword), /version mismatch/);
  await assert.rejects(checkHealthVersion('new', loginPath, async () => ({ ok: true, json: async () => ({ status: 'down' }) }), readPassword), /health status is not ok/);
});

test('an unauthenticated admin read is refused, and an accepted one fails', async () => {
  const calls = [];
  const response = status => async (url, options = {}) => {
    calls.push({ url, options });
    return { ok: status >= 200 && status < 300, status };
  };
  await assert.doesNotReject(checkNoLoginRefused(response(401)));
  await assert.doesNotReject(checkNoLoginRefused(response(403)));
  const probe = calls.at(-1);
  assert.equal(probe.url, 'http://127.0.0.1:3200/api/companies');
  assert.equal(probe.options.method, undefined);
  assert.equal(probe.options.headers, undefined);
  await assert.rejects(checkNoLoginRefused(response(200)), /accepted with HTTP 200/);
  await assert.rejects(checkNoLoginRefused(response(204)), /accepted with HTTP 204/);
  await assert.rejects(checkNoLoginRefused(response(500)), /not refused with HTTP 500/);
});

test('the installer probes no-login after health, while rollback is still armed', () => {
  const script = readFileSync(new URL('./staple-test-install.sh', import.meta.url), 'utf8');
  const health = script.indexOf('wait_health "$version"');
  const probe = script.indexOf('node "$helper" no-login');
  const smoke = script.indexOf('node "$helper" smoke "$STAPLE_TEST_LOGIN"');
  const disarmed = script.lastIndexOf('switch_started=false');
  assert.ok(health >= 0 && probe > health && smoke > probe && disarmed > smoke);
});

test('dry-run plan includes every stage and optional repro without touching files', () => {
  const before = dryRunPlan(sha, false);
  assert.match(before.join('\n'), /Download.*Verify.*Install.*stop-test.*health.*unauthenticated GET \/api\/companies.*restore/s);
  assert.ok(!before.join('\n').includes('GH-7'));
  assert.match(dryRunPlan(undefined, true).join('\n'), /newest successful.*GH-7.*GH-9/s);
});

test('the installer links embedded Postgres libraries before it switches, and still skips other install scripts', () => {
  const script = readFileSync(new URL('./staple-test-install.sh', import.meta.url), 'utf8');
  const install = script.indexOf('npm install --prefix "$new_dir" --ignore-scripts');
  const hydrate = script.indexOf('node scripts/hydrate-symlinks.js');
  const linkCheck = script.indexOf('-xtype l');
  const switchStart = script.indexOf('switch_started=true');
  assert.ok(install >= 0 && hydrate > install && linkCheck > hydrate && switchStart > linkCheck);
  assert.equal((script.match(/npm install /g) || []).length, 1);
  assert.ok(!/npm (rebuild|run)/.test(script));
});
