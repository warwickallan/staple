// GH-36: the installer takes and verifies its own backup before it installs anything.
//
// Database dump: reuses upstream's `paperclipai db:backup` (pg_dump when available, otherwise upstream's own
// JavaScript dumper). Instance files: .env, config.json and secrets/ are copied owner-only. A manifest.json
// records the sha256 and size of every file. Any failure throws; the CLI then exits non-zero and the installer stops.
// Never prints file contents: only paths, sizes and checksums. Connection-string passwords are masked as ***.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, createReadStream, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createGunzip } from 'node:zlib';

const DUMP_HEADER = /^-- (?:Paperclip database backup|PostgreSQL database dump)/;
const ENV_LINE = /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=/;

export function maskSecrets(text) {
  return String(text).replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^:/\s@]*:)[^\s]*@/gi, '$1***@');
}

const timestamp = date => date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const posix = path => path.split(sep).join('/');
const owner = (path, mode) => { try { chmodSync(path, mode); } catch { /* the OS may not support modes (Windows) */ } };

function listFiles(dir, base = dir, found = []) {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) throw new Error(`refusing a symlink in the backup or instance files: ${posix(relative(base, full))}`);
    if (stat.isDirectory()) listFiles(full, base, found);
    else if (stat.isFile()) found.push(posix(relative(base, full)));
    else throw new Error(`refusing a non-regular file: ${posix(relative(base, full))}`);
  }
  return found;
}

function checkEnvText(text) {
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (line.trim() === '' || line.trim().startsWith('#')) continue;
    if (!ENV_LINE.test(line)) throw new Error(`.env does not parse: line ${index + 1} is not KEY=VALUE`);
  }
}

function checkConfigText(text) {
  try { JSON.parse(text); } catch { throw new Error('config.json does not parse: not valid JSON'); }
}

function requireInstanceFiles(instanceDir) {
  for (const name of ['.env', 'config.json']) {
    const file = join(instanceDir, name);
    if (!existsSync(file) || !lstatSync(file).isFile()) throw new Error(`${name} is missing from the instance (${instanceDir}); refusing, a restore would not start without it`);
  }
  const secrets = join(instanceDir, 'secrets');
  if (!existsSync(secrets) || !lstatSync(secrets).isDirectory()) throw new Error(`secrets/ is missing from the instance (${instanceDir}); refusing, the backup could not be shown complete`);
  checkEnvText(readFileSync(join(instanceDir, '.env'), 'utf8'));
  checkConfigText(readFileSync(join(instanceDir, 'config.json'), 'utf8'));
}

export function cliDumper({ cli, configPath, nodeBin = process.execPath }) {
  return ({ dumpDir }) => new Promise((resolvePromise, reject) => {
    const child = spawn(nodeBin, [cli, 'db:backup', '--config', configPath, '--dir', dumpDir, '--json'], { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    let output = '';
    const collect = chunk => { output = (output + chunk).slice(-4000); };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', error => reject(new Error(`could not start ${cli}: ${error.message}`)));
    child.on('close', code => {
      if (code === 0) return resolvePromise();
      reject(new Error(`paperclipai db:backup exited ${code}: ${maskSecrets(output.trim().slice(-600))}`));
    });
  });
}

export async function takeBackup({ instanceDir, dumper, now = new Date(), log = console.log }) {
  assert.equal(typeof dumper, 'function', 'a database dumper is required');
  instanceDir = resolve(instanceDir);
  requireInstanceFiles(instanceDir);
  const backupsRoot = join(instanceDir, 'backups');
  mkdirSync(backupsRoot, { recursive: true, mode: 0o700 });
  const backupDir = join(backupsRoot, `pre-install-${timestamp(now)}`);
  if (existsSync(backupDir)) throw new Error(`backup folder already exists, refusing to reuse it: ${backupDir}`);
  mkdirSync(backupDir, { mode: 0o700 });
  owner(backupDir, 0o700);
  const dumpDir = join(backupDir, 'db');
  mkdirSync(dumpDir, { mode: 0o700 });
  owner(dumpDir, 0o700);
  log(`backup folder: ${backupDir}`);

  try { await dumper({ dumpDir, instanceDir, configPath: join(instanceDir, 'config.json') }); } catch (error) {
    throw new Error(`database dump failed: ${maskSecrets(error?.message ?? error)}`);
  }
  if (listFiles(dumpDir).length === 0) throw new Error('database dump failed: the dumper wrote no file');

  const instanceCopy = join(backupDir, 'instance');
  mkdirSync(join(instanceCopy, 'secrets'), { recursive: true, mode: 0o700 });
  for (const dir of [instanceCopy, join(instanceCopy, 'secrets')]) owner(dir, 0o700);
  const sources = ['.env', 'config.json', ...listFiles(join(instanceDir, 'secrets')).map(file => `secrets/${file}`)];
  for (const file of sources) {
    const target = join(instanceCopy, file);
    mkdirSync(join(target, '..'), { recursive: true, mode: 0o700 });
    copyFileSync(join(instanceDir, file), target);
    owner(target, 0o600);
  }

  const files = listFiles(backupDir).map(path => {
    const bytes = readFileSync(join(backupDir, path));
    return { path, size: bytes.length, sha256: sha256(bytes) };
  });
  const manifest = { version: 1, createdAt: now.toISOString(), files };
  const manifestPath = join(backupDir, 'manifest.json');
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  owner(manifestPath, 0o600);
  for (const file of files) log(`  ${file.path}  ${file.size} bytes  sha256 ${file.sha256}`);
  return { backupDir, manifest };
}

async function scanDump(file) {
  const gz = file.endsWith('.gz');
  const source = gz ? createReadStream(file).pipe(createGunzip()) : createReadStream(file);
  let bytes = 0, head = Buffer.alloc(0), carry = '', firstLine, tables = 0;
  try {
    for await (const chunk of source) {
      bytes += chunk.length;
      if (head.length < 5) head = Buffer.concat([head, chunk]).subarray(0, 5);
      if (head.toString('latin1') === 'PGDMP') continue;
      const lines = (carry + chunk.toString('utf8')).split('\n');
      carry = lines.pop();
      for (const line of lines) {
        if (firstLine === undefined && !['', '--'].includes(line.trim())) firstLine = line;
        if (/^\s*CREATE TABLE\b/i.test(line)) tables++;
      }
    }
  } catch (error) {
    throw new Error(`database dump is not a valid gzip stream (corrupt or truncated): ${error.message}`);
  }
  if (firstLine === undefined && !['', '--'].includes(carry.trim())) firstLine = carry;
  if (/^\s*CREATE TABLE\b/i.test(carry)) tables++;
  return { bytes, custom: head.toString('latin1') === 'PGDMP', firstLine, tables };
}

export async function checkDumpFile(file) {
  if (!existsSync(file) || lstatSync(file).size === 0) throw new Error(`database dump is empty: ${file}`);
  const scan = await scanDump(file);
  if (scan.bytes === 0) throw new Error(`database dump is empty after decompression: ${file}`);
  if (scan.custom) return 'pg_dump custom format (PGDMP header)';
  if (!DUMP_HEADER.test(scan.firstLine ?? '')) throw new Error('database dump header not recognised (expected PGDMP, "-- Paperclip database backup" or "-- PostgreSQL database dump")');
  if (scan.tables === 0) throw new Error('database dump has no CREATE TABLE statements');
  return `SQL dump, ${scan.tables} CREATE TABLE statements`;
}

export async function verifyBackup(backupDir, { instanceDir, restoreVerifier, log = () => {} } = {}) {
  const manifestPath = join(backupDir, 'manifest.json');
  if (!existsSync(manifestPath)) throw new Error('backup has no manifest.json; it is incomplete');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  assert.ok(Array.isArray(manifest.files) && manifest.files.length > 0, 'manifest lists no files');
  const checks = [];

  const listed = new Set();
  for (const entry of manifest.files) {
    listed.add(entry.path);
    const full = join(backupDir, entry.path);
    if (!existsSync(full) || !lstatSync(full).isFile()) throw new Error(`backup file missing: ${entry.path}`);
    const bytes = readFileSync(full);
    if (bytes.length !== entry.size) throw new Error(`size mismatch: ${entry.path} (manifest ${entry.size}, on disk ${bytes.length})`);
    if (sha256(bytes) !== entry.sha256) throw new Error(`SHA256 mismatch: ${entry.path}`);
  }
  for (const path of listFiles(backupDir)) {
    if (path !== 'manifest.json' && !listed.has(path)) throw new Error(`file not in the manifest: ${path}`);
  }
  checks.push(`re-hashed ${manifest.files.length} files against manifest.json`);

  const dumps = manifest.files.filter(entry => entry.path.startsWith('db/'));
  if (dumps.length === 0) throw new Error('manifest lists no database dump');
  for (const dump of dumps) checks.push(`${dump.path}: ${await checkDumpFile(join(backupDir, dump.path))}`);

  for (const name of ['.env', 'config.json']) {
    if (!listed.has(`instance/${name}`)) throw new Error(`${name} is missing from the backup manifest`);
  }
  checkEnvText(readFileSync(join(backupDir, 'instance', '.env'), 'utf8'));
  checkConfigText(readFileSync(join(backupDir, 'instance', 'config.json'), 'utf8'));
  checks.push('.env and config.json copies parse');

  const backedUp = manifest.files.filter(entry => entry.path.startsWith('instance/secrets/')).length;
  if (instanceDir) {
    const live = listFiles(join(instanceDir, 'secrets')).length;
    if (live !== backedUp) throw new Error(`secrets/ has ${backedUp} file(s) in the backup but ${live} file(s) in the instance`);
  }
  checks.push(`secrets/: ${backedUp} file(s)${instanceDir ? ', same count as the instance' : ''}`);

  let restore = 'not run';
  if (restoreVerifier) {
    try { await restoreVerifier({ backupDir, dumpFiles: dumps.map(entry => join(backupDir, entry.path)) }); } catch (error) {
      throw new Error(`scratch restore failed: ${maskSecrets(error?.message ?? error)}`);
    }
    restore = 'passed';
    checks.push('restored the dump into a scratch database; expected tables present');
  }
  const level = restore === 'passed' ? 'restore' : 'structural';
  for (const check of checks) log(`  check: ${check}`);
  return { level, restore, checks };
}

export async function backupAndVerify({ instanceDir, dumper, restoreVerifier, now, log = console.log }) {
  const { backupDir, manifest } = await takeBackup({ instanceDir, dumper, now, log });
  const verification = await verifyBackup(backupDir, { instanceDir: resolve(instanceDir), restoreVerifier, log });
  log(`verification level: ${verification.level}`);
  log(`restore into scratch database: ${verification.restore === 'passed' ? 'passed' : 'NOT RUN (no scratch database configured); the dump was checked structurally, not restored'}`);
  return { backupDir, manifest, verification };
}

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [command, ...args] = process.argv.slice(2);
  try {
    if (command !== 'run') throw new Error('usage: staple-install-backup.mjs run --instance-dir DIR --paperclip-cli PATH/dist/index.js');
    const instanceDir = option(args, '--instance-dir');
    const cli = option(args, '--paperclip-cli');
    if (!instanceDir || !cli) throw new Error('--instance-dir and --paperclip-cli are required');
    const dumper = cliDumper({ cli: resolve(cli), configPath: join(resolve(instanceDir), 'config.json') });
    const { backupDir, verification } = await backupAndVerify({ instanceDir, dumper });
    console.log(`PASS pre-install backup verified (${verification.level}): ${backupDir}`);
  } catch (error) {
    console.error(`REFUSING to install: pre-install backup failed: ${maskSecrets(error.message)}`);
    process.exitCode = 1;
  }
}
