// GH-36: the installer helper reads its port from STAPLE_INSTALL_BASE (set by staple-test-install.sh --port).
// Run: node --test scripts/staple-live-installer.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boardAuthHeaders, checkHealthVersion, installBase, parseBoardKey, parseLoginEmail, readBoardKey, refuseLivePassword, smoke } from './staple-test-install.mjs';

const KEY = 'pcp_test_keyfile_0000000000000001';   // synthetic, never a real key

test('live never signs in with a password and never falls back to the test user (Kimbal, PR 159)', async () => {
  assert.throws(() => refuseLivePassword('live'), /board key file/);
  assert.doesNotThrow(() => refuseLivePassword('test', 'http://127.0.0.1:3200'));
  assert.doesNotThrow(() => refuseLivePassword(undefined, 'http://127.0.0.1:3200'));
  // port 3100 is live whatever the env says
  assert.throws(() => refuseLivePassword(undefined, 'http://127.0.0.1:3100'), /board key file/);
  assert.throws(() => refuseLivePassword('test', 'http://127.0.0.1:3100'), /board key file/);
  const viaCli = spawnSync(process.execPath, [new URL('./staple-test-install.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'), 'login-check', '/nonexistent'],
    { env: { ...process.env, STAPLE_INSTALL_BASE: 'http://127.0.0.1:3100', STAPLE_INSTALL_TARGET: '', STAPLE_BOARD_AUTH: '' }, encoding: 'utf8' });
  assert.notEqual(viaCli.status, 0);
  assert.match(viaCli.stderr + viaCli.stdout, /board key file/);
  const before = process.env.STAPLE_INSTALL_TARGET;
  process.env.STAPLE_INSTALL_TARGET = 'live';
  try {
    let signedIn = false;
    const fakeFetch = async (url) => {
      if (String(url).includes('/api/auth/sign-in')) signedIn = true;
      return new Response(JSON.stringify({ status: 'ok', version: 'x' }), { status: 200 });
    };
    await assert.rejects(checkHealthVersion('x', '/nonexistent', fakeFetch, () => 'pw', 'password'), /board key file/);
    await assert.rejects(smoke('/nonexistent', fakeFetch, undefined), /board key file/);
    assert.equal(signedIn, false, 'no password sign-in may be attempted on live');
  } finally {
    if (before === undefined) delete process.env.STAPLE_INSTALL_TARGET; else process.env.STAPLE_INSTALL_TARGET = before;
  }
});

test('board key file: a raw token line or JSON token/key/apiKey; anything else refuses', () => {
  assert.equal(parseBoardKey(`${KEY}\n`), KEY);
  assert.equal(parseBoardKey(JSON.stringify({ token: KEY })), KEY);
  assert.equal(parseBoardKey(JSON.stringify({ key: KEY })), KEY);
  assert.equal(parseBoardKey(JSON.stringify({ apiKey: KEY })), KEY);
  for (const bad of ['', 'short', 'has space in it 1234567890', '{"other":"x"}', `password: ${KEY}`]) {
    assert.throws(() => parseBoardKey(bad), /no usable key|JSON/, bad);
  }
});

test('board key file must be mode 600', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gh36-key-'));
  const f = join(dir, 'key');
  writeFileSync(f, KEY);
  chmodSync(f, 0o644);
  if (process.platform !== 'win32') assert.throws(() => readBoardKey(f), /mode 600/);
  chmodSync(f, 0o600);
  if (process.platform !== 'win32') assert.equal(readBoardKey(f), KEY);
});

test('key mode sends a Bearer header and never signs in with a password; login mode is unchanged', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gh36-key-'));
  const f = join(dir, 'key');
  writeFileSync(f, KEY, { mode: 0o600 });
  if (process.platform === 'win32') return;   // mode checks need POSIX; the WSL run covers it
  assert.deepEqual(await boardAuthHeaders(f, undefined, undefined, 'key'), { authorization: `Bearer ${KEY}` });
  const calls = [];
  const fakeFetch = async (url, init = {}) => {
    calls.push({ url: String(url), auth: init.headers?.authorization ?? null, cookie: init.headers?.cookie ?? null, method: init.method ?? 'GET' });
    if (String(url).endsWith('/api/companies')) return new Response('[]', { status: 200 });
    return new Response(JSON.stringify({ status: 'ok', version: '9.9.9' }), { status: 200 });
  };
  await checkHealthVersion('9.9.9', f, fakeFetch, () => { throw new Error('password must not be read'); }, 'key');
  await smoke(f, fakeFetch, 'key');
  assert.ok(!calls.some(c => c.url.includes('/api/auth/sign-in')), 'key mode must not sign in');
  assert.ok(calls.filter(c => c.url.endsWith('/api/health') && c.auth).every(c => c.auth === `Bearer ${KEY}` && c.cookie === null));
  assert.ok(calls.some(c => c.url.endsWith('/api/companies') && c.auth === `Bearer ${KEY}`));
});

test('STA-521: key mode reads its own seat when the company list answers 403; password mode never does', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sta521-key-'));
  const f = join(dir, 'key');
  writeFileSync(f, KEY, { mode: 0o600 });
  if (process.platform === 'win32') return;   // mode checks need POSIX; the WSL run covers it
  const calls = [];
  const seatFetch = (meStatus = 200, meBody = { id: 'agent-1' }) => async (url, init = {}) => {
    calls.push({ url: String(url), auth: init.headers?.authorization ?? null });
    if (String(url).endsWith('/api/companies')) return new Response('forbidden', { status: init.headers ? 403 : 401 });
    if (String(url).endsWith('/api/agents/me')) return new Response(JSON.stringify(meBody), { status: meStatus });
    return new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
  };
  await smoke(f, seatFetch(), 'key');
  assert.ok(calls.some(c => c.url.endsWith('/api/agents/me') && c.auth === `Bearer ${KEY}`));
  assert.ok(!calls.some(c => c.url.includes('/api/auth/sign-in')));
  await assert.rejects(smoke(f, seatFetch(401, {}), 'key'), /seat read returned HTTP 401/);
  await assert.rejects(smoke(f, seatFetch(200, {}), 'key'), /did not return an agent/);
  const login = join(dir, 'login'), asked = [];
  writeFileSync(login, 'password: made-up\n', { mode: 0o600 });
  const passwordFetch = async (url) => {
    asked.push(String(url));
    if (String(url).includes('/api/auth/sign-in')) return { ok: true, headers: { getSetCookie: () => ['s=1; Path=/'] } };
    if (String(url).endsWith('/api/companies')) return new Response('forbidden', { status: 403 });
    return new Response(JSON.stringify({ status: 'ok' }), { status: 200 });
  };
  await assert.rejects(smoke(login, passwordFetch, 'password'), /board read returned HTTP 403/);
  assert.ok(!asked.some(u => u.endsWith('/api/agents/me')));
});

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

test('the dry-run plan names the target user and home, not staple-test (Gravity, PR 159)', async () => {
  const { dryRunPlan } = await import('./staple-test-install.mjs');
  const live = dryRunPlan('a'.repeat(40), false, '/home/paperclip/art', { STAPLE_INSTALL_USER: 'paperclip', STAPLE_INSTALL_HOME: '/home/paperclip' }).join('\n');
  assert.match(live, /WSL, paperclip; no gh/);
  assert.match(live, /\/home\/paperclip\/installs/);
  assert.doesNotMatch(live, /staple-test/);
  assert.match(live, /pre-install database/);
  assert.match(dryRunPlan('a'.repeat(40), false, undefined, {}).join('\n'), /\/home\/staple-test\/installs/);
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
