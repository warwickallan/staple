// GH-36: the installer helper reads its port from STAPLE_INSTALL_BASE (set by staple-test-install.sh --port).
// Run: node --test scripts/staple-live-installer.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { installBase, parseLoginEmail } from './staple-test-install.mjs';

test('login email: an email: line in the login file is used; without one it is the test user, as before', () => {
  assert.equal(parseLoginEmail('password: x\n'), 'warwick@staple.test');
  assert.equal(parseLoginEmail('email: owner@example.com\npassword: x\n'), 'owner@example.com');
  assert.equal(parseLoginEmail('password: x\r\nemail:\towner@example.com \r\n'), 'owner@example.com');
  assert.equal(parseLoginEmail('email: not-an-email\npassword: x\n'), 'warwick@staple.test');
  assert.equal(parseLoginEmail('# email: a@b.c\npassword: x\n'), 'warwick@staple.test');
});

const helper = new URL('./staple-test-install.mjs', import.meta.url);

test('installBase: default is the :3200 test copy; a loopback port is accepted', () => {
  assert.equal(installBase(undefined), 'http://127.0.0.1:3200');
  assert.equal(installBase(''), 'http://127.0.0.1:3200');
  assert.equal(installBase('http://127.0.0.1:3100'), 'http://127.0.0.1:3100');
});

test('installBase refuses anything but http://127.0.0.1:<port 1024-65535>', () => {
  for (const bad of ['http://localhost:3100', 'https://127.0.0.1:3100', 'http://127.0.0.1:3100/', 'http://10.0.0.1:3100',
    'http://127.0.0.1:80', 'http://127.0.0.1:70000', 'http://u:p@127.0.0.1:3100', 'http://127.0.0.1:3100?x=1']) {
    assert.throws(() => installBase(bad), /STAPLE_INSTALL_BASE/, bad);
  }
});

test('the dry-run plan names the configured port, and :3200 by default', () => {
  const plan = (env) => spawnSync(process.execPath, [helper.pathname.replace(/^\/([A-Za-z]:)/, '$1'), 'plan', '', 'no-repro', ''],
    { env: { ...process.env, ...env }, encoding: 'utf8' });
  const live = plan({ STAPLE_INSTALL_BASE: 'http://127.0.0.1:3100' });
  assert.equal(live.status, 0, live.stderr);
  assert.match(live.stdout, /Wait up to the configured timeout for :3100 status ok/);
  assert.doesNotMatch(live.stdout, /:3200/);
  const def = plan({ STAPLE_INSTALL_BASE: '' });
  assert.match(def.stdout, /for :3200 status ok/);
  const bad = plan({ STAPLE_INSTALL_BASE: 'http://example.com:3100' });
  assert.notEqual(bad.status, 0);
});
