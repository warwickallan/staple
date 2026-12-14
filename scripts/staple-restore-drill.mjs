// GH-23: helper for scripts/staple-restore-drill.sh (config rewrite, port picking, API comparison).
// Read-only against any server: GET requests and one board login. Never prints secrets or config values.
import assert from 'node:assert/strict';
import { lstatSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_LIVE_URL = 'http://127.0.0.1:3200';
const ALWAYS_EXCLUDED = [3200, 3100, 5432, 54329];
const FORBIDDEN_ENV_KEYS = ['DATABASE_URL', 'PAPERCLIP_CONFIG', 'PAPERCLIP_HOME', 'PAPERCLIP_INSTANCE_ID', 'PAPERCLIP_SECRETS_MASTER_KEY_FILE'];
const PAGE = 1000;
const MAX_PAGES = 200;

export const expandHome = (value, home) => value.replace(/^~(?=$|\/)/, home);

function normalise(value, home) {
  const expanded = expandHome(value, home);
  return expanded.startsWith('/') ? posix.normalize(expanded) : null;
}

function inside(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

// The archive-relative database path, the way the installer stores it.
export function dbArchivePath(config, liveInstance, home) {
  const raw = config?.database?.embeddedPostgresDataDir;
  if (!raw) return 'db';
  const dir = expandHome(String(raw), home);
  if (!dir.startsWith('/')) throw new Error('Relative embedded database path is ambiguous; refusing');
  const full = posix.normalize(dir);
  const rel = posix.relative(posix.normalize(liveInstance), full);
  if (rel === '' || rel === '..' || rel.startsWith('../')) return 'external-db';
  return rel;
}

function liveRefs(node, liveInstance, home, trail = '$') {
  const found = [];
  if (typeof node === 'string') {
    const expanded = expandHome(node, home);
    if (expanded.includes(liveInstance) || posix.normalize(expanded).includes(liveInstance)) found.push(trail);
  } else if (Array.isArray(node)) node.forEach((v, i) => found.push(...liveRefs(v, liveInstance, home, `${trail}[${i}]`)));
  else if (node && typeof node === 'object') for (const [k, v] of Object.entries(node)) found.push(...liveRefs(v, liveInstance, home, `${trail}.${k}`));
  return found;
}

function repoint(node, { liveInstance, scratch, home }) {
  if (typeof node === 'string') {
    const full = normalise(node, home);
    if (full && inside(liveInstance, full)) return join(scratch, relative(liveInstance, full)).split(sep).join('/');
    return node;
  }
  if (Array.isArray(node)) return node.map(v => repoint(v, { liveInstance, scratch, home }));
  if (node && typeof node === 'object') return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, repoint(v, { liveInstance, scratch, home })]));
  return node;
}

// Archive files are untrusted: never follow a symlink, never accept a non-regular file.
export function assertRegularFile(path, label) {
  let st;
  try { st = lstatSync(path); } catch { throw new Error(`${label} is missing; refusing`); }
  assert.ok(st.isFile() && !st.isSymbolicLink(), `${label} is not a regular file; refusing`);
}

// Mirrors the installer's checks (staple-test-install.mjs resolveBackupPaths / checkInstanceEnv).
export function checkScratchConfig(config) {
  assert.ok(config && typeof config === 'object' && !Array.isArray(config), 'Archive config.json is invalid; refusing');
  assert.ok(!config.database?.mode || config.database.mode === 'embedded-postgres', 'Archive config uses external PostgreSQL; refusing');
  assert.ok(!config.database?.connectionString, 'Archive config has a database connection string; refusing');
  return true;
}

// The scratch .env is loaded by dotenv (app/cli/src/config/env.ts:61, app/server/src/config.ts:40), not by
// node:util.parseEnv. Rather than mimic dotenv's quirks, accept only a strict grammar that both parse
// identically and refuse everything else (fail closed). Errors name a key or a line number, never a value.
const ENV_LINE = /^(?:export )?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;
const PATH_KEY = /_(?:DIR|PATH|FILE|HOME|ROOT)$/;

function parseEnvStrict(raw) {
  const text = raw.replace(/^\uFEFF/, '');
  const entries = [];
  text.split(/\r\n|\r|\n/).forEach((line, index) => {
    if (line === '' || line.startsWith('#')) return;
    const bad = () => new Error(`Archive .env line ${index + 1} not understood; refusing`);
    const m = ENV_LINE.exec(line);
    if (!m) throw bad();
    let rest = m[2];
    let value;
    const quote = rest[0];
    if (quote === '"' || quote === "'" || quote === '`') {
      let end = -1;
      for (let i = 1; i < rest.length; i++) {
        if (rest[i] === '\\' && quote !== "'") { i++; continue; }
        if (rest[i] === quote) { end = i; break; }
      }
      if (end < 0) throw bad();
      value = rest.slice(1, end);
      if (!/^\s*(?:#.*)?$/.test(rest.slice(end + 1))) throw bad();
    } else {
      value = rest.split('#')[0].trim();
    }
    entries.push([m[1], value]);
  });
  return entries;
}

// Names keys only, never values.
export function checkScratchEnv(raw, ctx) {
  return checkEntries(parseEnvStrict(raw), ctx);
}

function checkEntries(entries, { liveInstance, home, scratch }) {
  for (const [key] of entries) if (FORBIDDEN_ENV_KEYS.includes(key)) throw new Error(`Archive .env sets ${key}; refusing`);
  const live = [liveInstance, `${home}/.paperclip`, '~/.paperclip'];
  for (const [key, value] of entries) {
    if (live.some(path => value.includes(path)) || posix.normalize(expandHome(value, home)).includes(liveInstance)) throw new Error(`Archive .env value for ${key} references the live instance; refusing`);
    if (value !== '' && (PATH_KEY.test(key) || /[\\/]/.test(value) || value.startsWith('~') || value.startsWith('.'))) {
      const outside = () => new Error(`Archive .env value for ${key} is a path outside the scratch instance; refusing`);
      if (!scratch) throw outside();
      const expanded = expandHome(value.replace(/\\/g, '/'), home);
      const full = posix.normalize(expanded.startsWith('/') ? expanded : `${scratch}/${expanded}`);
      const rel = posix.relative(posix.normalize(scratch), full);
      if (rel === '..' || rel.startsWith('../') || rel.startsWith('/')) throw outside();
    }
  }
  return true;
}

// What Paperclip actually sees: the release's own dotenv parses the scratch .env, and the denied-key and
// path-containment checks run on its parsed keys and values. The strict grammar above stays as a second layer.
const NO_DOTENV = "cannot load the release's dotenv to validate .env; refusing";

export function checkParsedEnv(parsed, ctx) {
  if (!parsed || typeof parsed !== 'object') throw new Error(NO_DOTENV);
  return checkEntries(Object.entries(parsed).map(([key, value]) => [key, String(value)]), ctx);
}

// Either layer refusing refuses the file. loadDotenv is injectable; nothing is trusted by default (fail closed).
export function validateScratchEnv(raw, ctx, { loadDotenv } = {}) {
  checkScratchEnv(raw, ctx);
  let dotenv;
  try { dotenv = loadDotenv(); } catch { throw new Error(NO_DOTENV); }
  if (!dotenv || typeof dotenv.parse !== 'function') throw new Error(NO_DOTENV);
  let parsed;
  try { parsed = dotenv.parse(Buffer.from(raw)); } catch { throw new Error('dotenv could not parse the archive .env; refusing'); }
  return checkParsedEnv(parsed, ctx);
}

// Load dotenv the way the release does: resolved from its paperclipai package (app/cli/package.json:65 and
// app/server/package.json:103 both depend on dotenv ^17.4.2), falling back to the release's server package.
// The resolved file must lie inside the release dir, so NODE_PATH or a parent node_modules cannot substitute
// another copy.
export function loadReleaseDotenv(releaseDir, { requireFactory = createRequire, realpath = realpathSync } = {}) {
  const fail = () => new Error(NO_DOTENV);
  if (typeof releaseDir !== 'string' || !releaseDir) throw fail();
  const within = file => {
    const rel = relative(realpath(releaseDir), realpath(file));
    return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  };
  const load = req => {
    const file = req.resolve('dotenv');
    if (!within(file)) return null;
    const mod = req(file);
    return typeof mod?.parse === 'function' ? mod : typeof mod?.default?.parse === 'function' ? mod.default : null;
  };
  const tryAnchor = anchor => { try { return load(requireFactory(anchor)); } catch { return null; } };
  const cli = join(releaseDir, 'node_modules', 'paperclipai', 'package.json');
  const found = tryAnchor(cli);
  if (found) return found;
  const anchors = [join(releaseDir, 'node_modules', '@paperclipai', 'server', 'package.json')];
  try { anchors.unshift(requireFactory(cli).resolve('@paperclipai/server/package.json')); } catch { /* not resolvable from the cli package */ }
  for (const anchor of anchors) { const mod = tryAnchor(anchor); if (mod) return mod; }
  throw fail();
}

export function rewriteConfig(config, { liveInstance, scratch, home, dbRel, ports }) {
  const out = repoint(structuredClone(config), { liveInstance, scratch, home });
  const set = (path, value) => {
    let node = out;
    for (const key of path.slice(0, -1)) { if (!node[key] || typeof node[key] !== 'object') node[key] = {}; node = node[key]; }
    node[path.at(-1)] = value;
  };
  // Every path the server would otherwise default into the live instance is made explicit.
  set(['database', 'embeddedPostgresDataDir'], `${scratch}/${dbRel}`);
  set(['database', 'backup', 'dir'], `${scratch}/data/backups`);
  set(['logging', 'logDir'], `${scratch}/logs`);
  set(['storage', 'localDisk', 'baseDir'], `${scratch}/data/storage`);
  set(['secrets', 'localEncrypted', 'keyFilePath'], `${scratch}/secrets/master.key`);
  set(['server', 'port'], ports.port);
  set(['database', 'embeddedPostgresPort'], ports.pgPort);
  const left = liveRefs(out, liveInstance, home);
  if (left.length) throw new Error(`Rewritten config still contains the live instance dir at ${left.join(', ')}; refusing to start`);
  return out;
}

export function excludedPorts(liveConfig, liveUrl = DEFAULT_LIVE_URL) {
  const set = new Set(ALWAYS_EXCLUDED);
  for (const value of [liveConfig?.server?.port, liveConfig?.database?.embeddedPostgresPort, new URL(liveUrl).port]) {
    const n = Number(value);
    if (Number.isInteger(n) && n > 0) set.add(n);
  }
  return set;
}

export function validatePorts({ port, pgPort }, excluded) {
  for (const [name, value] of [['server', port], ['database', pgPort]]) {
    assert.ok(Number.isInteger(value) && value >= 1024 && value <= 65535, `Scratch ${name} port is not a usable number`);
    assert.ok(!excluded.has(value), `Scratch ${name} port ${value} collides with a live or reserved port`);
  }
  assert.notEqual(port, pgPort, 'Scratch server and database ports must differ');
}

async function osFreePort() {
  return new Promise((res, rej) => {
    const s = createServer();
    s.once('error', rej);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); });
  });
}

export async function pickFreePorts(excluded, candidate = osFreePort) {
  const picked = [];
  for (let tries = 0; picked.length < 2 && tries < 100; tries++) {
    const value = await candidate();
    if (excluded.has(value) || picked.includes(value)) continue;
    picked.push(value);
  }
  assert.equal(picked.length, 2, 'Could not find two free scratch ports');
  return { port: picked[0], pgPort: picked[1] };
}

// ---- API comparison

const card = ({ id, identifier, title, status }) => ({ id, identifier, title, status });

// `get(path)` returns parsed JSON. Company names are never kept; ids only.
export async function snapshotApi(get) {
  const companies = await get('/api/companies');
  assert.ok(Array.isArray(companies), 'company list is not an array');
  const out = [];
  for (const company of companies) {
    const all = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const rows = await get(`/api/companies/${encodeURIComponent(company.id)}/issues?limit=${PAGE}&offset=${page * PAGE}`);
      assert.ok(Array.isArray(rows), 'issue list is not an array');
      all.push(...rows);
      if (rows.length < PAGE) break;
    }
    const samples = all.map(card).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).slice(0, 3);
    out.push({ id: company.id, issueCount: all.length, samples });
  }
  out.sort((a, b) => (a.id < b.id ? -1 : 1));
  return { companyCount: out.length, companies: out };
}

export function compareSnapshots(live, scratch) {
  const diffs = [];
  if (live.companyCount !== scratch.companyCount) diffs.push(`company count: live ${live.companyCount}, scratch ${scratch.companyCount}`);
  const byId = new Map(scratch.companies.map(c => [c.id, c]));
  for (const l of live.companies) {
    const s = byId.get(l.id);
    if (!s) { diffs.push(`company ${l.id}: missing in scratch`); continue; }
    if (l.issueCount !== s.issueCount) diffs.push(`company ${l.id}: issue count live ${l.issueCount}, scratch ${s.issueCount}`);
    if (JSON.stringify(l.samples) !== JSON.stringify(s.samples)) diffs.push(`company ${l.id}: sample cards differ`);
    byId.delete(l.id);
  }
  for (const id of byId.keys()) diffs.push(`company ${id}: only in scratch`);
  return diffs;
}

// ---- network (read-only)

function readPassword(loginPath) {
  assert.equal(statSync(loginPath).mode & 0o777, 0o600, 'test board login file must have mode 600');
  const match = readFileSync(loginPath, 'utf8').match(/^password:[ \t]*([^\r\n]+)[ \t]*$/m);
  assert.ok(match && match[1].trim(), 'test board login file lacks password');
  return match[1].trim();
}

async function login(base, loginPath) {
  const res = await fetch(`${base}/api/auth/sign-in/email`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ email: 'warwick@staple.test', password: readPassword(loginPath) }),
    signal: AbortSignal.timeout(10000),
  });
  assert.ok(res.ok, `board login at ${base} returned HTTP ${res.status}`);
  const cookie = res.headers.getSetCookie().map(v => v.split(';')[0]).join('; ');
  assert.ok(cookie, `board login at ${base} returned no cookie`);
  return cookie;
}

async function getter(base, loginPath) {
  const cookie = await login(base, loginPath);
  return async path => {
    const res = await fetch(`${base}${path}`, { headers: { cookie }, signal: AbortSignal.timeout(15000) });
    assert.ok(res.ok, `GET ${path.split('?')[0].replace(/[0-9a-f-]{8,}/g, ':id')} returned HTTP ${res.status}`);
    return res.json();
  };
}

const loopback = url => { const u = new URL(url); assert.ok(['127.0.0.1', 'localhost'].includes(u.hostname), 'URL must be loopback'); return u.origin; };

async function commandHealth(base) {
  const res = await fetch(`${loopback(base)}/api/health`, { signal: AbortSignal.timeout(5000) });
  assert.ok(res.ok, `health returned HTTP ${res.status}`);
  assert.equal((await res.json()).status, 'ok', 'health status is not ok');
}

async function commandUnauth(base) {
  const res = await fetch(`${loopback(base)}/api/companies`, { signal: AbortSignal.timeout(10000) });
  assert.ok(res.status === 401 || res.status === 403, `unauthenticated GET /api/companies returned HTTP ${res.status}, not 401/403`);
  console.log(`unauthenticated GET /api/companies refused with HTTP ${res.status}`);
}

async function commandCompanies(base, loginPath) {
  const list = await (await getter(loopback(base), loginPath))('/api/companies');
  assert.ok(Array.isArray(list) && list.length >= 1, `company count is ${Array.isArray(list) ? list.length : 'not a list'}, need at least 1`);
  console.log(`companies: ${list.length}`);
}

async function commandCompare(scratchBase, liveBase, loginPath) {
  const live = await snapshotApi(await getter(loopback(liveBase), loginPath));
  const scratch = await snapshotApi(await getter(loopback(scratchBase), loginPath));
  const diffs = compareSnapshots(live, scratch);
  console.log(`compared ${live.companyCount} live and ${scratch.companyCount} scratch companies; ${live.companies.reduce((n, c) => n + c.issueCount, 0)} and ${scratch.companies.reduce((n, c) => n + c.issueCount, 0)} issues`);
  for (const d of diffs) console.log(`DIFF ${d}`);
  console.log(`differences: ${diffs.length}`);
}

// prepare-config HOME LIVE_INSTANCE SCRATCH ARCHIVE_DB_REL LIVE_URL [PORTS] --release-dir DIR
async function commandPrepare(rawArgs) {
  const args = [...rawArgs];
  let releaseDir = '';
  const flag = args.indexOf('--release-dir');
  if (flag >= 0) { releaseDir = args[flag + 1] ?? ''; args.splice(flag, 2); }
  const [home, liveInstance, scratch, dbRel, liveUrl, portsArg] = args;
  const liveConfig = JSON.parse(readFileSync(join(liveInstance, 'config.json'), 'utf8'));
  assertRegularFile(join(scratch, 'config.json'), 'Archive config.json');
  assertRegularFile(join(scratch, '.env'), 'Archive .env');
  let archived;
  try { archived = JSON.parse(readFileSync(join(scratch, 'config.json'), 'utf8')); } catch { throw new Error('Archive config.json is not valid JSON; refusing'); }
  checkScratchConfig(archived);
  validateScratchEnv(readFileSync(join(scratch, '.env'), 'utf8'), { liveInstance, home, scratch }, { loadDotenv: () => loadReleaseDotenv(releaseDir) });
  const excluded = excludedPorts(liveConfig, loopback(liveUrl));
  for (const value of [archived?.server?.port, archived?.database?.embeddedPostgresPort]) { const n = Number(value); if (Number.isInteger(n) && n > 0) excluded.add(n); }
  let ports;
  if (portsArg) {
    const [port, pgPort] = portsArg.split(',').map(Number);
    ports = { port, pgPort };
  } else ports = await pickFreePorts(excluded);
  validatePorts(ports, excluded);
  const rewritten = rewriteConfig(archived, { liveInstance, scratch, home, dbRel, ports });
  writeFileSync(join(scratch, 'config.json'), `${JSON.stringify(rewritten, null, 2)}\n`, { mode: 0o600 });
  console.log(`${ports.port} ${ports.pgPort}`);
}

function commandDbRel(home, liveInstance) {
  const config = JSON.parse(readFileSync(0, 'utf8'));
  console.log(dbArchivePath(config, liveInstance, home));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [command, ...args] = process.argv.slice(2);
  try {
    if (command === 'prepare-config') await commandPrepare(args);
    else if (command === 'db-rel') commandDbRel(args[0], args[1]);
    else if (command === 'health') await commandHealth(args[0]);
    else if (command === 'unauth') await commandUnauth(args[0]);
    else if (command === 'companies') await commandCompanies(args[0], args[1]);
    else if (command === 'compare') await commandCompare(args[0], args[1], args[2]);
    else throw new Error(`unknown command: ${command}`);
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
