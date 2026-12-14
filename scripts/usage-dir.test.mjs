import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkUsageDir, defaultUsageDir, WINDOWS_USAGE_DIR } from './usage-dir.mjs';

const scripts = fileURLToPath(new URL('.', import.meta.url));

test('default: STAPLE_USAGE_DIR, else the shared Windows folder on Windows, else ~/.staple/usage', () => {
  assert.equal(defaultUsageDir({ platform: 'win32', env: {}, home: 'C:\\Users\\w' }), WINDOWS_USAGE_DIR);
  assert.equal(WINDOWS_USAGE_DIR, 'C:\\ClaudeStuff\\Shared\\usage', 'unchanged on the HP');
  assert.equal(defaultUsageDir({ platform: 'linux', env: {}, home: '/home/h' }), join('/home/h', '.staple', 'usage'));
  assert.equal(defaultUsageDir({ platform: 'darwin', env: {}, home: '/Users/h' }), join('/Users/h', '.staple', 'usage'));
  assert.equal(defaultUsageDir({ platform: 'linux', env: { STAPLE_USAGE_DIR: ' /srv/usage ' }, home: '/home/h' }), '/srv/usage');
  assert.equal(defaultUsageDir({ platform: 'win32', env: { STAPLE_USAGE_DIR: 'D:\\u' }, home: 'x' }), 'D:\\u');
  assert.equal(defaultUsageDir({ platform: 'linux', env: { STAPLE_USAGE_DIR: '  ' }, home: '/home/h' }), join('/home/h', '.staple', 'usage'));
});

test('a Windows drive path is refused off Windows and allowed on Windows', () => {
  for (const p of ['C:\\ClaudeStuff\\Shared\\usage', 'c:/x/usage', 'D:\\u']) {
    assert.throws(() => checkUsageDir(p, 'linux'), /Windows path.*STAPLE_USAGE_DIR/);
    assert.equal(checkUsageDir(p, 'win32'), p);
  }
  for (const p of ['/mnt/c/ClaudeStuff/Shared/usage', 'relative/usage', '/home/h/.staple/usage']) {
    assert.equal(checkUsageDir(p, 'linux'), p);
  }
});

test('off Windows, the real commands never create a C:\\... folder in the working directory', { skip: process.platform === 'win32' ? 'Windows paths are valid on Windows' : false }, () => {
  const cwd = mkdtempSync(join(tmpdir(), 'usage-dir-'));
  try {
    const home = join(cwd, 'home');
    const env = { ...process.env, HOME: home, USERPROFILE: home, STAPLE_USAGE_DIR: '' };
    // Explicit Windows --dir: refused with a clear message, nonzero exit, nothing created.
    for (const args of [
      ['usage-snapshot.mjs', '--dir', WINDOWS_USAGE_DIR],
      ['usage-trend.mjs', '--dir', WINDOWS_USAGE_DIR],
      ['usage-readers/read-all.mjs', '--dir', WINDOWS_USAGE_DIR, '--dry-run'],
    ]) {
      const r = spawnSync(process.execPath, [join(scripts, args[0]), ...args.slice(1)], { cwd, env, encoding: 'utf8', timeout: 30000 });
      assert.notEqual(r.status, 0, args[0]);
      assert.match(r.stderr + r.stdout, /Windows path/, args[0]);
    }
    // No --dir: the default is under HOME, not a literal folder here.
    spawnSync(process.execPath, [join(scripts, 'usage-trend.mjs')], { cwd, env, encoding: 'utf8', timeout: 30000 });
    assert.deepEqual(readdirSync(cwd).filter((n) => n !== 'home'), [], 'nothing created in the working directory');
    assert.ok(!existsSync(join(cwd, WINDOWS_USAGE_DIR)));
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
