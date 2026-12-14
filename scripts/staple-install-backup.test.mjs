import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { dryRunPlan } from './staple-test-install.mjs';
import { backupAndVerify, maskSecrets, verifyBackup } from './staple-install-backup.mjs';

const SECRET_URL_PASSWORD = 'SUPERSECRETPW-4417';
const SECRET_JWT = 'JWTSECRETVALUE-9931';
const SECRET_KEY = 'MASTERKEYBYTES-5520';
const GOOD_SQL = '-- Paperclip database backup\nBEGIN;\nCREATE TABLE "public"."issues" (id text);\nCREATE TABLE "public"."agents" (id text);\nCOMMIT;\n';
const sha = '0123456789abcdef0123456789abcdef01234567';

function makeInstance() {
  const root = mkdtempSync(join(tmpdir(), 'staple-backup-test-'));
  const instance = join(root, 'instance');
  mkdirSync(join(instance, 'secrets'), { recursive: true });
  writeFileSync(join(instance, '.env'), `# comment\nPAPERCLIP_AGENT_JWT_SECRET=${SECRET_JWT}\nDATABASE_URL=postgres://paperclip:${SECRET_URL_PASSWORD}@127.0.0.1:54329/paperclip\n`);
  writeFileSync(join(instance, 'config.json'), JSON.stringify({ database: { mode: 'embedded-postgres' } }));
  writeFileSync(join(instance, 'secrets', 'master.key'), SECRET_KEY);
  return { root, instance };
}

const goodDumper = (content = GOOD_SQL, name = 'paperclip-test.sql.gz') => async ({ dumpDir }) => {
  const file = join(dumpDir, name);
  writeFileSync(file, name.endsWith('.gz') ? gzipSync(content) : content);
  return file;
};

function quietLog() {
  const lines = [];
  return { lines, log: line => lines.push(String(line)) };
}

test('happy path writes a timestamped backup with a manifest and verifies it', async () => {
  const { root, instance } = makeInstance();
  try {
    const { log, lines } = quietLog();
    const result = await backupAndVerify({ instanceDir: instance, dumper: goodDumper(), now: new Date('2026-12-14T03:04:05Z'), log });
    assert.equal(result.backupDir, join(instance, 'backups', 'pre-install-20261214T030405Z'));
    const manifest = JSON.parse(readFileSync(join(result.backupDir, 'manifest.json'), 'utf8'));
    const names = manifest.files.map(entry => entry.path).sort();
    assert.deepEqual(names, ['db/paperclip-test.sql.gz', 'instance/.env', 'instance/config.json', 'instance/secrets/master.key']);
    for (const entry of manifest.files) {
      const bytes = readFileSync(join(result.backupDir, entry.path));
      assert.equal(entry.size, bytes.length);
      assert.equal(entry.sha256, createHash('sha256').update(bytes).digest('hex'));
    }
    assert.equal(result.verification.level, 'structural');
    assert.equal(result.verification.restore, 'not run');
    assert.match(lines.join('\n'), /verification level: structural/);
    assert.match(lines.join('\n'), /restore into scratch database: NOT RUN/);
    if (process.platform !== 'win32') {
      assert.equal(statSync(result.backupDir).mode & 0o077, 0, 'backup dir must be owner-only');
      assert.equal(statSync(join(result.backupDir, 'instance', '.env')).mode & 0o077, 0, '.env copy must be owner-only');
      assert.equal(statSync(join(result.backupDir, 'instance', 'secrets', 'master.key')).mode & 0o077, 0);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a failing dumper refuses and leaves no manifest', async () => {
  const { root, instance } = makeInstance();
  try {
    await assert.rejects(backupAndVerify({ instanceDir: instance, dumper: async () => { throw new Error('connection refused'); }, now: new Date('2026-12-14T03:04:05Z'), log: () => {} }), /database dump failed.*connection refused/s);
    assert.ok(!existsSync(join(instance, 'backups', 'pre-install-20261214T030405Z', 'manifest.json')));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('an empty dump is refused', async () => {
  const { root, instance } = makeInstance();
  try {
    await assert.rejects(backupAndVerify({ instanceDir: instance, dumper: goodDumper('', 'paperclip-test.sql'), log: () => {} }), /empty/);
    await assert.rejects(backupAndVerify({ instanceDir: instance, now: new Date('2026-12-14T03:04:06Z'), dumper: async ({ dumpDir }) => { const file = join(dumpDir, 'x.sql.gz'); writeFileSync(file, gzipSync('')); return file; }, log: () => {} }), /empty/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('corrupt or structureless dumps are refused', async () => {
  const { root, instance } = makeInstance();
  try {
    let tick = 0;
    const next = () => new Date(Date.UTC(2026, 11, 14, 3, 0, ++tick));
    const corrupt = async ({ dumpDir }) => { const file = join(dumpDir, 'paperclip.sql.gz'); writeFileSync(file, Buffer.from('this is not gzip at all, just text')); return file; };
    await assert.rejects(backupAndVerify({ instanceDir: instance, now: next(), dumper: corrupt, log: () => {} }), /gzip|corrupt/i);
    const truncated = async ({ dumpDir }) => { const file = join(dumpDir, 'paperclip.sql.gz'); writeFileSync(file, gzipSync(GOOD_SQL.repeat(2000)).subarray(0, 40)); return file; };
    await assert.rejects(backupAndVerify({ instanceDir: instance, now: next(), dumper: truncated, log: () => {} }), /gzip|corrupt|truncated|unexpected end/i);
    await assert.rejects(backupAndVerify({ instanceDir: instance, now: next(), dumper: goodDumper('-- Paperclip database backup\nSELECT 1;\n'), log: () => {} }), /CREATE TABLE/);
    await assert.rejects(backupAndVerify({ instanceDir: instance, now: next(), dumper: goodDumper('hello\nCREATE TABLE t (id int);\n'), log: () => {} }), /header/);
    await assert.rejects(backupAndVerify({ instanceDir: instance, now: next(), dumper: goodDumper('not a custom dump at all', 'paperclip.dump'), log: () => {} }), /header|PGDMP|CREATE TABLE/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a pg_dump custom-format file (PGDMP header) and a plain pg_dump SQL file are accepted', async () => {
  const { root, instance } = makeInstance();
  try {
    const custom = await backupAndVerify({ instanceDir: instance, now: new Date('2026-12-14T03:00:01Z'), dumper: goodDumper(`PGDMP\u0001\u000e\u0000${'x'.repeat(64)}`, 'paperclip.dump'), log: () => {} });
    assert.equal(custom.verification.level, 'structural');
    const plain = await backupAndVerify({ instanceDir: instance, now: new Date('2026-12-14T03:00:02Z'), dumper: goodDumper('--\n-- PostgreSQL database dump\n--\nCREATE TABLE public.issues (id text);\n', 'paperclip.sql.gz'), log: () => {} });
    assert.ok(plain.backupDir);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a manifest hash mismatch, a missing file or an extra file is refused on verify', async () => {
  const { root, instance } = makeInstance();
  try {
    const { backupDir } = await backupAndVerify({ instanceDir: instance, dumper: goodDumper(), log: () => {} });
    await verifyBackup(backupDir, { instanceDir: instance });
    const envCopy = join(backupDir, 'instance', '.env');
    const original = readFileSync(envCopy);
    writeFileSync(envCopy, 'TAMPERED=1\n');
    await assert.rejects(verifyBackup(backupDir, { instanceDir: instance }), /mismatch.*instance\/\.env/s);
    writeFileSync(envCopy, original);
    writeFileSync(join(backupDir, 'instance', 'extra.txt'), 'x');
    await assert.rejects(verifyBackup(backupDir, { instanceDir: instance }), /not in the manifest.*extra\.txt/s);
    rmSync(join(backupDir, 'instance', 'extra.txt'));
    rmSync(join(backupDir, 'instance', 'secrets', 'master.key'));
    await assert.rejects(verifyBackup(backupDir, { instanceDir: instance }), /missing.*master\.key/s);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('missing .env, missing config.json, unparsable files and a missing secrets folder are all refused', async () => {
  let tick = 0;
  const now = () => new Date(Date.UTC(2026, 11, 14, 4, 0, ++tick));
  for (const [label, mutate, pattern] of [
    ['.env missing', instance => rmSync(join(instance, '.env')), /\.env.*missing/i],
    ['config.json missing', instance => rmSync(join(instance, 'config.json')), /config\.json.*missing/i],
    ['config.json invalid', instance => writeFileSync(join(instance, 'config.json'), '{not json'), /config\.json.*(parse|JSON)/i],
    ['.env malformed', instance => writeFileSync(join(instance, '.env'), 'this line has no equals sign\n'), /\.env.*line 1/i],
    ['secrets missing', instance => rmSync(join(instance, 'secrets'), { recursive: true }), /secrets.*missing/i],
  ]) {
    const { root, instance } = makeInstance();
    try {
      mutate(instance);
      await assert.rejects(backupAndVerify({ instanceDir: instance, dumper: goodDumper(), now: now(), log: () => {} }), pattern, label);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

test('a secrets file count that differs from the live instance is refused', async () => {
  const { root, instance } = makeInstance();
  try {
    const { backupDir } = await backupAndVerify({ instanceDir: instance, dumper: goodDumper(), log: () => {} });
    writeFileSync(join(instance, 'secrets', 'new.key'), 'added after backup');
    await assert.rejects(verifyBackup(backupDir, { instanceDir: instance }), /secrets.*1 file.*2 file/s);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('an injected scratch-restore check runs when given, and its failure refuses the install', async () => {
  const { root, instance } = makeInstance();
  try {
    const ok = await backupAndVerify({ instanceDir: instance, now: new Date('2026-12-14T05:00:01Z'), dumper: goodDumper(), restoreVerifier: async () => ({ tables: ['issues', 'agents'] }), log: () => {} });
    assert.equal(ok.verification.level, 'restore');
    assert.equal(ok.verification.restore, 'passed');
    await assert.rejects(backupAndVerify({ instanceDir: instance, now: new Date('2026-12-14T05:00:02Z'), dumper: goodDumper(), restoreVerifier: async () => { throw new Error('table issues missing after restore'); }, log: () => {} }), /scratch restore.*issues missing/s);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('secret values never reach the log lines, errors or masked text', async () => {
  const { root, instance } = makeInstance();
  try {
    const { log, lines } = quietLog();
    await backupAndVerify({ instanceDir: instance, dumper: goodDumper(), log });
    await assert.rejects(backupAndVerify({ instanceDir: instance, now: new Date('2026-12-14T06:00:00Z'), dumper: async () => { throw new Error(`could not connect to postgres://paperclip:${SECRET_URL_PASSWORD}@127.0.0.1:54329/paperclip`); }, log }), error => {
      lines.push(error.message);
      return true;
    });
    const all = lines.join('\n');
    for (const secret of [SECRET_URL_PASSWORD, SECRET_JWT, SECRET_KEY]) assert.ok(!all.includes(secret), `leaked ${secret}`);
    assert.ok(all.includes('postgres://paperclip:***@'));
    assert.equal(maskSecrets('DATABASE_URL=postgresql://u:p%40ss@h/db'), 'DATABASE_URL=postgresql://u:***@h/db');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

function fakeUpstreamCli(dir, { fail = false } = {}) {
  const file = join(dir, 'fake-paperclipai.mjs');
  writeFileSync(file, `
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
const args = process.argv.slice(2);
const dir = args[args.indexOf('--dir') + 1];
console.log('Connection source: DATABASE_URL postgres://paperclip:${SECRET_URL_PASSWORD}@127.0.0.1:54329/paperclip');
if (args[0] !== 'db:backup' || !args.includes('--config')) { console.error('bad args ' + args.join(' ')); process.exit(3); }
if (${fail}) { console.error('connect ECONNREFUSED postgres://paperclip:${SECRET_URL_PASSWORD}@127.0.0.1:54329/paperclip'); process.exit(1); }
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, 'paperclip-2026-12-14.sql.gz'), gzipSync(${JSON.stringify(GOOD_SQL)}));
`);
  return file;
}

function runCli(args) {
  return spawnSync(process.execPath, [fileURLToPath(new URL('./staple-install-backup.mjs', import.meta.url)), ...args], { encoding: 'utf8' });
}

test('the command line runs the upstream db:backup CLI, verifies, exits 0 and prints no secrets', () => {
  const { root, instance } = makeInstance();
  try {
    const cli = fakeUpstreamCli(root);
    const run = runCli(['run', '--instance-dir', instance, '--paperclip-cli', cli]);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /PASS pre-install backup/);
    assert.match(run.stdout, /verification level: structural/);
    const all = run.stdout + run.stderr;
    for (const secret of [SECRET_URL_PASSWORD, SECRET_JWT, SECRET_KEY]) assert.ok(!all.includes(secret), `leaked ${secret}`);
    assert.equal(readdirSync(join(instance, 'backups')).length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the command line exits non-zero and masks the connection string when the upstream backup fails', () => {
  const { root, instance } = makeInstance();
  try {
    const cli = fakeUpstreamCli(root, { fail: true });
    const run = runCli(['run', '--instance-dir', instance, '--paperclip-cli', cli]);
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /REFUSING to install/);
    const all = run.stdout + run.stderr;
    for (const secret of [SECRET_URL_PASSWORD, SECRET_JWT, SECRET_KEY]) assert.ok(!all.includes(secret), `leaked ${secret}`);
    assert.ok(all.includes('postgres://paperclip:***@'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the command line refuses a missing instance .env', () => {
  const { root, instance } = makeInstance();
  try {
    rmSync(join(instance, '.env'));
    const run = runCli(['run', '--instance-dir', instance, '--paperclip-cli', fakeUpstreamCli(root)]);
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /\.env/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the installer script takes the backup before it downloads, installs or switches, and no longer trusts --backup-done', () => {
  const script = readFileSync(new URL('./staple-test-install.sh', import.meta.url), 'utf8');
  const backup = script.indexOf('staple-install-backup.mjs');
  assert.ok(backup > 0, 'installer must call the backup helper');
  for (const later of ['gh run list', 'mkdir -- "$download"', 'npm install --prefix', 'switch_started=true']) {
    assert.ok(script.indexOf(later) > backup, `backup must come before: ${later}`);
  }
  assert.ok(!script.includes('backup_done'), 'the trust-me flag must be gone');
  assert.ok(!script.includes('--backup-done'));
  const plan = dryRunPlan(sha, false).join('\n');
  assert.ok(!plan.includes('--backup-done'));
  assert.match(plan, /backup.*\.env.*config\.json.*secrets.*verif.*refuse/is);
});
