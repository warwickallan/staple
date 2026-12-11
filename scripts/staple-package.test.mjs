import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { assertLocalInstall, mapPackedFiles, packageFiles, stapleVersion } from './staple-package.mjs';

const sha = '0123456789abcdef0123456789abcdef01234567';

test('version comes from the latest imported upstream release and the checked-out SHA', () => {
  assert.deepEqual(stapleVersion('Fix Staple\nBring in Paperclip v2026.1207.0 (MIT)\nBring in Paperclip v2026.1202.0', sha), {
    upstreamVersion: '2026.1207.0', version: '2026.1207.0-staple.g0123456789ab',
  });
  assert.throws(() => stapleVersion('Only local changes', sha), /Cannot find/);
  assert.throws(() => stapleVersion('Paperclip v2026.1207.0', 'bad'), /40/);
});

test('archive manifest input contains exact sizes and SHA-256 digests', () => {
  const dir = mkdtempSync(join(tmpdir(), 'staple-package-test-'));
  try {
    writeFileSync(join(dir, 'b.tgz'), 'two');
    writeFileSync(join(dir, 'a.tgz'), 'one');
    writeFileSync(join(dir, 'manifest.json'), '{}');
    assert.deepEqual(packageFiles(dir), ['a', 'b'].map((name, index) => ({
      file: `${name}.tgz`, size: 3,
      sha256: createHash('sha256').update(index === 0 ? 'one' : 'two').digest('hex'),
    })));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('consumer lock must resolve every Staple package from a local tarball', () => {
  const version = '2026.1207.0-staple.g0123456789ab';
  const entries = [{ name: 'paperclipai', file: 'paperclipai.tgz' }, { name: '@paperclipai/server', file: 'server.tgz' }];
  const lock = { packages: {
    'node_modules/paperclipai': { version, resolved: 'file:../paperclipai.tgz' },
    'node_modules/@paperclipai/server': { version, resolved: 'file:../server.tgz' },
  } };
  assert.doesNotThrow(() => assertLocalInstall(lock, entries, version));
  lock.packages['node_modules/@paperclipai/server'].resolved = 'https://registry.npmjs.org/@paperclipai/server';
  assert.throws(() => assertLocalInstall(lock, entries, version), /tarball/);
  lock.packages['node_modules/@paperclipai/server'].resolved = 'file:../server.tgz';
  lock.packages['node_modules/@paperclipai/server'].resolved = 'file:../other.tgz';
  assert.throws(() => assertLocalInstall(lock, entries, version), /server.tgz/);
  lock.packages['node_modules/@paperclipai/server'].resolved = 'file:../server.tgz';
  lock.packages['node_modules/paperclipai'].version = '0.3.1';
  assert.throws(() => assertLocalInstall(lock, entries, version), /installed version/);
  lock.packages['node_modules/paperclipai'].version = version;
  lock.packages['node_modules/other/node_modules/@paperclipai/server'] = { version, resolved: 'https://registry.npmjs.org/@paperclipai/server' };
  assert.throws(() => assertLocalInstall(lock, entries, version), /tarball/);
  lock.packages['node_modules/other/node_modules/@paperclipai/server'].resolved = 'file:../server.tgz';
  lock.packages['node_modules/other/node_modules/paperclipai'] = { version, resolved: 'file:../other.tgz' };
  assert.throws(() => assertLocalInstall(lock, entries, version), /paperclipai.tgz/);
  delete lock.packages['node_modules/other/node_modules/paperclipai'];
  lock.packages['node_modules/other/node_modules/@paperclipai/unknown'] = { version, resolved: 'file:../unknown.tgz' };
  assert.throws(() => assertLocalInstall(lock, entries, version), /no packed tarball/);
});

test('archive metadata follows pack result names when results arrive out of order', () => {
  const files = [{ file: 'paperclipai.tgz', size: 1 }, { file: 'server.tgz', size: 2 }];
  const packed = [
    { name: '@paperclipai/server', tarball: '/tmp/server.tgz' },
    { name: 'paperclipai', tarball: '/tmp/paperclipai.tgz' },
  ];
  assert.deepEqual(mapPackedFiles(files, packed), [
    { ...files[0], name: 'paperclipai' },
    { ...files[1], name: '@paperclipai/server' },
  ]);
});
