// GH-36 polish (part of #36, after PR 159's checks): only :3200 may use a password; the plan names both login kinds.
// Run: node --test scripts/staple-live-installer-polish.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { dryRunPlan, refuseLivePassword } from './staple-test-install.mjs';

test('the password path is refused on every port except the :3200 test copy, whatever the env', () => {
  assert.doesNotThrow(() => refuseLivePassword(undefined, 'http://127.0.0.1:3200'));
  for (const base of ['http://127.0.0.1:3100', 'http://127.0.0.1:3101', 'http://127.0.0.1:8080', 'http://127.0.0.1:32000']) {
    assert.throws(() => refuseLivePassword(undefined, base), /board key file/, base);
    assert.throws(() => refuseLivePassword('test', base), /board key file/, base);
  }
  assert.throws(() => refuseLivePassword('live', 'http://127.0.0.1:3200'), /board key file/);
});

test('the dry-run plan no longer says the authenticated read uses the test board login', () => {
  const plan = dryRunPlan('a'.repeat(40), false, undefined, { STAPLE_INSTALL_USER: 'paperclip', STAPLE_INSTALL_HOME: '/home/paperclip' }).join('\n');
  assert.doesNotMatch(plan, /test board login/);
  assert.match(plan, /board key file \(live\)/);
});
