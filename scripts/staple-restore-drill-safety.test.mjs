// GH-23 / PR 127 (Gravity review): the drill must refuse archives that could point the scratch server at live data.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { assertRegularFile, checkScratchConfig, checkScratchEnv, excludedPorts } from './staple-restore-drill.mjs';

const home = '/home/staple-test';
const live = `${home}/.paperclip/instances/default`;
const ctx = { liveInstance: live, home };

test('config must be embedded-postgres with no connection string', () => {
  assert.doesNotThrow(() => checkScratchConfig({ database: { mode: 'embedded-postgres' } }));
  assert.doesNotThrow(() => checkScratchConfig({ database: {} }));
  assert.doesNotThrow(() => checkScratchConfig({ database: { mode: 'embedded-postgres', connectionString: '' } }));
  assert.throws(() => checkScratchConfig({ database: { mode: 'postgres' } }), /external PostgreSQL/);
  assert.throws(() => checkScratchConfig({ database: { mode: 'embedded-postgres', connectionString: 'postgres://u:planted@h/db' } }), error => /connection string/.test(error.message) && !error.message.includes('planted'));
  assert.throws(() => checkScratchConfig(null), /invalid/);
});

test('env refuses the override keys by name, never echoing values', () => {
  for (const key of ['DATABASE_URL', 'PAPERCLIP_CONFIG', 'PAPERCLIP_HOME', 'PAPERCLIP_INSTANCE_ID', 'PAPERCLIP_SECRETS_MASTER_KEY_FILE']) {
    assert.throws(() => checkScratchEnv(`${key}=planted-value\n`, ctx), error => error.message.includes(key) && !error.message.includes('planted-value'), key);
    assert.throws(() => checkScratchEnv(`export ${key}="planted-value"\n`, ctx), error => !error.message.includes('planted-value'), `export ${key}`);
    assert.throws(() => checkScratchEnv(`${key}: planted-value\n`, ctx), error => !error.message.includes('planted-value'), `colon ${key}`);
  }
});

test('env refuses any value that references the live instance or live .paperclip, with quotes and comments handled', () => {
  assert.throws(() => checkScratchEnv(`SOME_DIR=${live}/data\n`, ctx), /SOME_DIR/);
  assert.throws(() => checkScratchEnv(`SOME_DIR='${home}/.paperclip/other'\n`, ctx), /SOME_DIR/);
  assert.throws(() => checkScratchEnv('SOME_DIR="~/.paperclip/instances/default"\n', ctx), /SOME_DIR/);
  const err = (() => { try { checkScratchEnv(`SOME_DIR=${live}/secret-bit\n`, ctx); } catch (e) { return e; } })();
  assert.ok(!err.message.includes('secret-bit') && !err.message.includes(live));
});

test('env accepts the normal JWT secret, quotes, comments and blank lines', () => {
  assert.equal(checkScratchEnv('# comment\n\nPAPERCLIP_AGENT_JWT_SECRET="abc def"\nOTHER=\'x\' # trailing\n', ctx), true);
});

test('default Postgres ports are never chosen', () => {
  const set = excludedPorts({ server: { port: 4000 }, database: { embeddedPostgresPort: 4001 } }, 'http://127.0.0.1:4002');
  for (const p of [3200, 3100, 5432, 54329, 4000, 4001, 4002]) assert.ok(set.has(p), String(p));
});

test('assertRegularFile refuses symlinks and non-files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'drill-safety-'));
  try {
    writeFileSync(join(dir, 'real'), 'x');
    mkdirSync(join(dir, 'd'));
    assert.doesNotThrow(() => assertRegularFile(join(dir, 'real'), 'config.json'));
    assert.throws(() => assertRegularFile(join(dir, 'd'), 'config.json'), /regular file/);
    assert.throws(() => assertRegularFile(join(dir, 'missing'), 'config.json'), /config.json/);
    try { symlinkSync(join(dir, 'real'), join(dir, 'link')); } catch { return; } // no symlink right on this host
    assert.throws(() => assertRegularFile(join(dir, 'link'), 'config.json'), /regular file/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('prepare-config will not write through a symlinked config.json', t => {
  const dir = mkdtempSync(join(tmpdir(), 'drill-safety-'));
  try {
    const liveDir = join(dir, 'live'), scratch = join(dir, 'scratch'), target = join(dir, 'victim.json');
    mkdirSync(liveDir); mkdirSync(scratch);
    writeFileSync(join(liveDir, 'config.json'), '{"server":{"port":3200}}');
    writeFileSync(target, '{"server":{"port":3200}}');
    try { symlinkSync(target, join(scratch, 'config.json')); } catch { t.skip('no symlink right on this host'); return; }
    const run = spawnSync(process.execPath, [new URL('./staple-restore-drill.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'), 'prepare-config', dir, liveDir, scratch, 'db', 'http://127.0.0.1:3200'], { encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /regular file/);
    assert.equal(readFileSync(target, 'utf8'), '{"server":{"port":3200}}');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
