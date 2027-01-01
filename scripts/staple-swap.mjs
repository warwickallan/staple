#!/usr/bin/env node
// STA-562: put a new build on by writing only the files that differ, next to the running version.
// The new folder is a hard-linked copy of the running one, so it costs almost no disk and the old version is never
// written to. Anything that needs the full installer (packages, dependencies, migrations) is refused before any change.
// Live: only when programme.mjs may-go-live says yes (it refuses until the route is switched on), with a seat key and a
// read-only GitHub token; `back` on live needs the owner's yes for that time (--owner-yes "<words, where, when>").
//   node staple-swap.mjs swap --artifact <dir> --sha <40 hex> --sources <file> --home <dir> --port <n> --start <sh> --stop <sh> [--plugin-dir <dir>] (--key-file <file> | --login-file <file>) [--gh-token-stdin] [--dry-run]
//   node staple-swap.mjs back --home <dir> --port <n> --start <sh> --stop <sh> [--plugin-dir <dir>] (--key-file <file> | --login-file <file>)
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statfsSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { shipsWords } from './programme.mjs';
import { boardAuthHeaders, checkInstanceEnv, resolveBackupPaths, verifyArtifact } from './staple-test-install.mjs';

/** Files in an npm tarball, as a Map of path inside the package to { data, mode }. Anything but plain files is refused. */
export function readTar(buffer) {
  const files = new Map();
  let longName = null;
  for (let at = 0; at + 512 <= buffer.length;) {
    const head = buffer.subarray(at, at + 512);
    if (head.every(byte => byte === 0)) break;
    const text = (from, length) => head.subarray(from, from + length).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(text(124, 12).trim() || '0', 8);
    const type = text(156, 1) || '0';
    const body = buffer.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === 'x') { longName = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString('utf8'))?.[1] ?? null; continue; }
    if (type === 'L') { longName = body.toString('utf8').replace(/\0.*$/s, ''); continue; }
    const prefix = text(345, 155);
    const name = longName ?? (prefix ? `${prefix}/${text(0, 100)}` : text(0, 100));
    longName = null;
    if (type === '5' || type === 'g') continue;
    assert.equal(type, '0', `package holds something that is not a plain file: ${name}`);
    assert.ok(name.startsWith('package/') && !name.split('/').includes('..'), `unsafe path in package: ${name}`);
    files.set(name.slice('package/'.length), { data: body, mode: parseInt(text(100, 8).trim() || '644', 8) });
  }
  return files;
}

const sortKeys = value => (value && typeof value === 'object' && !Array.isArray(value)
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, sortKeys(value[key])])) : value);

/** True when two package.json texts differ only by the release's own version number. */
export function onlyVersionDiffers(oldText, newText, oldVersion, newVersion) {
  const canon = text => JSON.stringify(sortKeys(JSON.parse(text)));
  return canon(oldText).split(oldVersion).join(newVersion) === canon(newText);
}

function walk(dir, prefix = '') {
  const found = [];
  for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.name === 'node_modules') continue;
    if (entry.isDirectory()) found.push(...walk(dir, path));
    else if (entry.isFile()) found.push(path);
  }
  return found;
}

const SERVER = 'node_modules/@paperclipai/server';
const UI = `${SERVER}/ui-dist/`;

/**
 * Which built files the changed source files stand for. The list is `git diff --name-only <running> <new>` under a first
 * line `# from <running commit> to <new commit>`. A source this tool does not know how to place is refused.
 */
export function builtFrom(list, oldVersion, sha) {
  const [head, ...paths] = list.split(/\r?\n/).filter(Boolean);
  const range = /^# from ([0-9a-f]{12,40}) to ([0-9a-f]{40})$/.exec(head ?? '');
  assert.ok(range, 'the source list needs a first line: # from <running commit> to <new commit>');
  assert.ok(oldVersion.endsWith(`.g${range[1].slice(0, 12)}`), `the source list starts at ${range[1].slice(0, 12)}, but ${oldVersion} is running`);
  assert.equal(range[2], sha, 'the source list ends at a different commit');
  const built = new Set();
  let screens = false;
  for (const path of paths) {
    assert.ok(!shipsWords(path), `${path} is words that ship in the build, which this tool does not place: use the full installer`);
    if (!path.startsWith('app/') || /\.(test|spec)\.[cm]?[jt]sx?$|\.md$|^app\/staple-tests\.txt$/.test(path)) continue;
    const server = /^app\/server\/src\/(.+)\.tsx?$/.exec(path);
    if (server && !/(^|\/)(migrations|__tests__)\//.test(path)) {
      for (const end of ['.js', '.js.map', '.d.ts', '.d.ts.map']) built.add(`${SERVER}/dist/${server[1]}${end}`);
    } else if (/^app\/ui\/(src|public)\/|^app\/ui\/index\.html$/.test(path)) screens = true;
    else assert.fail(`${path} cannot be put in file by file: use the full installer`);
  }
  assert.ok(built.size || screens, 'no built file comes from these changes; there is nothing to put on');
  return { built, screens };
}

// Shipped words (skills, agent instructions) are copied by the build as they are, so a difference is a real change.
export const words = path => path.endsWith('.md') && path !== 'README.md' && !path.includes('node_modules/');

/** What would be written and removed to turn `oldDir` into the release in `artifactDir`. Refuses, changing nothing. */
export function planSwap(oldDir, artifactDir, sha, sources) {
  const release = verifyArtifact(artifactDir, sha);
  const version = name => JSON.parse(readFileSync(join(oldDir, 'node_modules', name, 'package.json'), 'utf8')).version;
  const oldVersion = version('paperclipai');
  assert.notEqual(oldVersion, release.version, `${release.version} is already running`);
  const lock = JSON.parse(readFileSync(join(oldDir, 'package-lock.json'), 'utf8'));
  const installed = Object.keys(lock.packages ?? {}).map(path => /^node_modules\/(paperclipai|@paperclipai\/[^/]+)$/.exec(path)?.[1]).filter(Boolean).sort();
  assert.deepEqual(release.packages.map(entry => entry.name).sort(), installed, 'the set of packages changed: use the full installer');
  const { built, screens } = builtFrom(sources, oldVersion, sha);
  const found = new Set();
  const left = [];
  const write = [];
  const remove = [];
  let stampOnly = 0;
  let same = 0;
  for (const { name, file } of release.packages) {
    const root = join('node_modules', name);
    const wanted = readTar(gunzipSync(readFileSync(join(artifactDir, file))));
    for (const [path, { data, mode }] of wanted) {
      const target = join(oldDir, root, path);
      const old = existsSync(target) ? readFileSync(target) : null;
      const relative = `${root}/${path}`;
      if (built.has(relative)) found.add(relative);
      if (old?.equals(data)) { same += 1; continue; }
      assert.ok(!/(^|\/)migrations\//.test(path), `a database migration changed (${relative}): use the full installer`);
      const stamp = old !== null && old.toString('latin1').split(oldVersion).join(release.version) === data.toString('latin1');
      if (path === 'package.json') {
        assert.ok(old !== null && onlyVersionDiffers(old.toString('utf8'), data.toString('utf8'), oldVersion, release.version),
          `${relative} changed more than its version number (dependencies or entry points): use the full installer`);
      }
      const own = stamp || path === 'package.json' || relative === `${SERVER}/dist/build-info.json`;
      if (!own && !built.has(relative) && !(screens && relative.startsWith(UI))) {
        // A program file of ours that differs although its source is not in the list means the list is wrong.
        const ourCode = /^dist\/.*\.[cm]?js$/.test(path) && !path.includes('node_modules/');
        assert.ok(!ourCode, `${relative} differs but its source is not in the list: check the list, or use the full installer`);
        assert.ok(!words(path), `${relative} is shipped and changed, and this tool does not place it: use the full installer`);
        left.push(relative);
        continue;
      }
      if (own) stampOnly += 1;
      write.push({ path: relative, data, mode, stamp: own, added: old === null });
    }
    for (const path of walk(join(oldDir, root))) {
      if (wanted.has(path)) continue;
      if (!built.has(`${root}/${path}`) && !(screens && `${root}/${path}`.startsWith(UI))) { assert.ok(!words(path), `${root}/${path} was removed, and this tool does not place it: use the full installer`); left.push(`${root}/${path}`); continue; }
      assert.ok(!/(^|\/)migrations\//.test(path), `a database migration was removed (${root}/${path}): use the full installer`);
      remove.push(`${root}/${path}`);
    }
  }
  for (const path of built) {
    if (path.endsWith('.js')) assert.ok(found.has(path) || remove.includes(path), `the build holds no ${path} for a changed source: use the full installer`);
  }
  return { oldVersion, version: release.version, write, remove, stampOnly, same, left };
}

const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex');

/** Hard-linked copy of oldDir with the planned files replaced. A replaced file is unlinked first, never written through. */
export function buildNext(oldDir, nextDir, plan, release) {
  execFileSync('cp', ['-al', '--', oldDir, nextDir]);
  const put = (relative, data, mode) => {
    const target = join(nextDir, relative);
    assert.ok(resolve(target).startsWith(resolve(nextDir) + sep), `path leaves the new folder: ${relative}`);
    mkdirSync(dirname(target), { recursive: true });
    rmSync(target, { force: true });
    writeFileSync(target, data, { flag: 'wx', mode: mode & 0o777 });
    chmodSync(target, mode & 0o777);
  };
  for (const { path, data, mode } of plan.write) put(path, data, mode);
  for (const path of plan.remove) unlinkSync(join(nextDir, path));
  if (release) put('verified.json', Buffer.from(`${JSON.stringify(release)}\n`), 0o600);
  for (const { path, data } of plan.write) assert.ok(readFileSync(join(nextDir, path)).equals(data), `write did not stick: ${path}`);
}

function point(link, target) {
  const temporary = `${link}.next`;
  rmSync(temporary, { force: true });
  symlinkSync(target, temporary);
  renameSync(temporary, link);
}

function backupData(home, sha) {
  const instance = join(home, '.paperclip', 'instances', 'default');
  checkInstanceEnv(join(instance, '.env'), join(home, '.paperclip'));
  const { databaseDir } = resolveBackupPaths(join(instance, 'config.json'), instance);
  assert.ok(existsSync(join(databaseDir, 'PG_VERSION')), 'embedded database not found; nothing switched');
  assert.ok(databaseDir.startsWith(instance + sep), 'database folder is outside the instance; use the full installer');
  const members = ['.env', 'config.json', 'secrets', databaseDir.slice(instance.length + 1), 'data/storage'].filter(path => existsSync(join(instance, path)));
  const folder = join(home, 'backups');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  chmodSync(folder, 0o700);   // the archive is private from the moment tar creates it
  const file = join(folder, `staple-swap-${sha}-${new Date().toISOString().replace(/[-:]|\.\d+/g, '')}.tgz`);
  execFileSync('tar', ['-czf', file, '-C', instance, '--', ...members], { stdio: ['ignore', 'ignore', 'pipe'] });
  chmodSync(file, 0o600);
  execFileSync('tar', ['-tzf', file], { stdio: 'ignore', maxBuffer: 1 << 28 });
  writeFileSync(`${file}.sha256`, `${digest(file)}  ${file.split('/').at(-1)}\n`, { mode: 0o600 });
  // Only this tool's own backups, and only beyond the newest five; the full installer's are left alone.
  const stampOf = name => /-(\d{8}T\d{6}Z)\.tgz$/.exec(name)?.[1];
  const mine = readdirSync(folder).filter(name => name.startsWith('staple-swap-') && stampOf(name)).sort((a, b) => stampOf(b).localeCompare(stampOf(a)));
  for (const old of mine.slice(5)) { rmSync(join(folder, old), { force: true }); rmSync(join(folder, `${old}.sha256`), { force: true }); }
  return file;
}

async function healthy(port, version, seconds) {
  const sha = /\.g([0-9a-f]{7,40})$/.exec(version)?.[1];
  const deadline = Date.now() + seconds * 1000;
  let seen = 'no answer';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(3000) });
      const body = await response.json();
      const said = [body.version, body.commit, body.serverInfo?.version, body.serverInfo?.commit].filter(Boolean).map(String);
      seen = `HTTP ${response.status}, status ${body.status}, ${said.join(' ') || 'no version'}`;
      if (response.ok && body.status === 'ok' && said.some(value => value === version || (sha && value.startsWith(sha)))) return seen;
    } catch { /* not up yet */ }
    await new Promise(done => setTimeout(done, 1000));
  }
  throw new Error(`health check did not pass within ${seconds} seconds (last: ${seen})`);
}

/** GH-604: is this live? The one answer every check here uses. Any sign of live is enough: its port, its home folder, or the port in that home's own settings.
 *  Settings that can't be read count as live too, so a mistyped port or folder is refused and never taken for a test copy. */
export function isLive({ home, port }, liveHome = '/home/paperclip') {
  const real = path => { try { return realpathSync(path); } catch { return resolve(path); } };
  if (Number(port) === 3100 || real(home) === real(liveHome)) return true;
  try { const set = Number(JSON.parse(readFileSync(join(home, '.paperclip', 'instances', 'default', 'config.json'), 'utf8')).server.port); return !(set > 0) || set === 3100; } catch { return true; }
}

/** GH-604: ask programme.mjs whether these changes may go on by this route, before anything is touched. Anything but a yes throws. What is running comes from its own
 *  version. Off live it says `--test-copy`, which leaves out only that the route is not switched on yet. Reads GitHub only, through gh-read.mjs, which can't write. */
export function askMayGoLive({ sha, oldVersion, live, token }, call = execFileSync) {
  const here = dirname(fileURLToPath(import.meta.url)), running = /\.g([0-9a-f]{12,40})$/.exec(oldVersion)?.[1];
  assert.ok(running, `${oldVersion} does not say which commit is running; nothing changed`);
  const args = [join(here, 'programme.mjs'), 'may-go-live', sha, '--live', running, ...(live === false ? ['--test-copy'] : [])];
  try {
    return call(process.execPath, args, { cwd: dirname(here), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { STAPLE_GH_READ: `node ${join(here, 'gh-read.mjs')}`, ...process.env, ...(token ? { STAPLE_GH_TOKEN: token } : {}) } });
  } catch (error) {
    throw new Error(`programme.mjs did not say these changes may go on by this route, so nothing changed:\n${[error.stdout, error.stderr].filter(Boolean).join('\n').trim() || error.message}`);
  }
}

/**
 * Good health is not enough: a build can answer health and fail every page. This asks real things, as the full
 * installer does: signed out is refused, and signed in can list cards.
 */
export async function answersSignedIn(base, headers, fetchImpl = fetch) {
  const get = (path, sent) => fetchImpl(`${base}${path}`, { headers: sent, signal: AbortSignal.timeout(10000) });
  const out = await get('/api/companies');
  assert.ok(out.status === 401 || out.status === 403, `signed out, /api/companies answered HTTP ${out.status} instead of refusing`);
  const list = await get('/api/companies', headers);
  let company;
  if (list.status === 403) {   // an agent seat key cannot list companies; it can read itself
    const me = await get('/api/agents/me', headers);
    assert.ok(me.ok, `signed in, /api/agents/me answered HTTP ${me.status}`);
    company = (await me.json()).companyId;
  } else {
    assert.ok(list.ok, `signed in, /api/companies answered HTTP ${list.status}`);
    company = (await list.json())[0]?.id;
  }
  assert.ok(company, 'no company to read cards from');
  const cards = await get(`/api/companies/${company}/issues?limit=1`, headers);
  assert.ok(cards.ok, `signed in, the card list answered HTTP ${cards.status}`);
  assert.ok(Array.isArray(await cards.json()), 'the card list is not a list');
  return 'signed out refused, signed in can list cards';
}

/**
 * Before anything is stopped. A `swap` stops here on a bad key or login. `back` never does: a version that is down or
 * failing is the reason to go back.
 */
export async function checkedBefore(command, signedIn) {
  const unwell = await signedIn().then(() => null, error => error.message);
  assert.ok(command === 'back' || !unwell, `the signed-in check does not pass on the version running now, so nothing was switched: ${unwell}`);
  return unwell;
}

/** After the switch. A failure undoes a `swap`. After `back` it is said, never undone: that would put the broken one on again. */
export async function checkedAfter(command, signedIn) {
  return signedIn().catch(error => {
    if (command !== 'back') throw error;
    return `NOT shown working signed in: ${error.message}`;
  });
}

/**
 * Switch to `target` and remember where `back` goes, but only once the new version has answered: a switch that fails
 * must leave the earlier record as it was, or `back` refuses afterwards.
 */
export async function switchOver({ use, start, check, record, previous, target }) {
  use(target);
  start();
  const seen = await check();
  writeFileSync(record, `${JSON.stringify({ previous, now: target, at: new Date().toISOString() })}\n`, { mode: 0o600 });
  return seen;
}

const run = script => execFileSync(script, [], { stdio: 'ignore' });
const freeBytes = path => { const s = statfsSync(path); return s.bavail * s.bsize; };

/** How long a started version gets to answer. Live's cold start has taken longer than 90 seconds (STA-521); the full installer waits 300. */
export const startWait = live => (live ? 300 : 90);

/**
 * What live needs on top of a test copy. Anything missing throws, before anything is read or touched. Returns the
 * words to print with a `back`, or null.
 */
export function liveNeeds({ command, live, home, port, keyFile, token, ownerYes }, liveHome = '/home/paperclip') {
  if (!live) return null;
  assert.ok(Number(port) === 3100 && resolve(home) === resolve(liveHome), `this is live by one sign and not by another: live is ${liveHome} on port 3100, so check --home and --port`);
  assert.ok(keyFile, 'live is tried signed in with an agent seat key: use --key-file');
  if (command === 'swap') {
    assert.ok(token, 'live needs a short-lived read-only GitHub token for the rule: give it on stdin with --gh-token-stdin');
    return null;
  }
  assert.ok(ownerYes && ownerYes.trim().length >= 10, 'going back on live puts an older version on and needs the owner\'s yes for this time: --owner-yes "<the words, where, when>"');
  return ownerYes.trim();
}

async function main() {
  const { values: o, positionals: [command] } = parseArgs({ allowPositionals: true, options: {
    artifact: { type: 'string' }, sha: { type: 'string' }, sources: { type: 'string' }, home: { type: 'string' }, port: { type: 'string' },
    start: { type: 'string' }, stop: { type: 'string' }, 'key-file': { type: 'string' }, 'login-file': { type: 'string' }, 'plugin-dir': { type: 'string' }, 'dry-run': { type: 'boolean' },
    'gh-token-stdin': { type: 'boolean' }, 'owner-yes': { type: 'string' },
  } });
  assert.ok(command === 'swap' || command === 'back', 'say swap or back');
  for (const name of ['home', 'port', 'start', 'stop']) assert.ok(o[name], `--${name} is needed`);
  assert.equal(resolve(o.home), process.env.HOME, 'run as the owner of --home');
  const live = isLive(o);
  assert.ok(/^\d+$/.test(o.port), '--port is a number');
  // Kept here and handed to the rule alone: the start and stop scripts must not inherit it.
  const token = o['gh-token-stdin'] ? readFileSync(0, 'utf8').split('\n')[0].trim() : process.env.STAPLE_GH_TOKEN;
  delete process.env.STAPLE_GH_TOKEN;
  const yes = liveNeeds({ command, live, home: o.home, port: o.port, keyFile: o['key-file'], token, ownerYes: o['owner-yes'] });
  if (yes) console.log(`going back on live on this yes: ${yes}`);
  assert.ok(Boolean(o['key-file']) !== Boolean(o['login-file']), 'give one of --key-file or --login-file, to try the pages signed in');
  assert.ok(!o['login-file'] || Number(o.port) === 3200, 'a password sign-in is for the test copy on port 3200 only: use --key-file');
  const signedIn = async () => answersSignedIn(`http://127.0.0.1:${o.port}`,
    await boardAuthHeaders(o['key-file'] ?? o['login-file'], fetch, undefined, o['key-file'] ? 'key' : 'login'));
  const began = Date.now();
  const clock = () => `${((Date.now() - began) / 1000).toFixed(1)}s`;
  const installs = join(o.home, 'installs');
  const link = join(o.home, 'pc');
  assert.ok(lstatSync(link).isSymbolicLink(), `${link} must be a link`);
  const running = realpathSync(link);
  assert.ok(running.startsWith(installs + sep), 'the running version must be inside installs');
  const record = join(installs, 'swap-previous.json');
  const versionOf = dir => JSON.parse(readFileSync(join(dir, 'node_modules', 'paperclipai', 'package.json'), 'utf8')).version;
  const pluginLink = o['plugin-dir'] ? join(o['plugin-dir'], 'node_modules', '@paperclipai', 'plugin-sdk') : null;
  const use = dir => {
    point(link, dir);
    if (pluginLink) point(pluginLink, join(dir, 'node_modules', '@paperclipai', 'plugin-sdk'));
  };

  let target;
  let plan = null;
  if (command === 'swap') {
    assert.ok(o.artifact && o.sha && o.sources, '--artifact, --sha and --sources are needed');
    const before = freeBytes(installs);
    plan = planSwap(running, o.artifact, o.sha, readFileSync(o.sources, 'utf8'));
    console.log(askMayGoLive({ sha: o.sha, oldVersion: plan.oldVersion, live, token }));
    const real = plan.write.filter(entry => !entry.stamp);
    console.log(`${clock()} ${plan.oldVersion} -> ${plan.version}: ${real.length} built files to put in, ${plan.stampOnly} version stamps, ${plan.remove.length} removed, ${plan.same} identical`);
    const libraries = new Set(plan.left.map(path => /^.*\/node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(path)?.[1]).filter(name => name && !name.startsWith('@paperclipai/')));
    console.log(`  left as they are: ${plan.left.length} files that differ only because the build was run again${libraries.size ? ` (includes newer copies of ${[...libraries].join(', ')})` : ''}`);
    for (const entry of real.slice(0, 40)) console.log(`  ${entry.added ? '+' : '~'} ${entry.path}`);
    if (real.length > 40) console.log(`  ... and ${real.length - 40} more`);
    for (const path of plan.remove.slice(0, 20)) console.log(`  - ${path}`);
    if (o['dry-run']) return console.log(`${clock()} dry run: nothing changed`);
    const linked = execFileSync('find', [running, '-type', 'l', '-lname', `${running}/*`]).toString().trim();
    assert.equal(linked, '', `links inside the running version point back into it; use the full installer: ${linked.split('\n')[0]}`);
    target = join(installs, `${plan.version}.swap-${new Date().toISOString().replace(/[-:]|\.\d+/g, '')}`);
    assert.ok(!existsSync(target), `${target} already exists; nothing changed`);
    const oldSums = plan.write.filter(entry => !entry.added).map(entry => [entry.path, digest(join(running, entry.path))]);
    buildNext(running, target, plan, verifyArtifact(o.artifact, o.sha));
    for (const [path, sum] of oldSums) assert.equal(digest(join(running, path)), sum, `the running version was written to: ${path}`);
    // du counts a hard-linked file once, so the second figure is what the new folder really adds.
    const extra = execFileSync('du', ['-sk', '--', running, target]).toString().trim().split('\n')[1].split('\t')[0];
    console.log(`${clock()} new version built beside the running one: ${(extra / 1024).toFixed(1)} MB of extra disk (free space moved ${((before - freeBytes(installs)) / 1048576).toFixed(1)} MB)`);
  } else {
    const saved = JSON.parse(readFileSync(record, 'utf8'));
    assert.equal(saved.now, running, 'the running version is not the one the last swap put on; nothing changed');
    target = saved.previous;
    assert.ok(existsSync(target), 'the previous version is gone');
  }

  // Asked of the running version first.
  const unwell = await checkedBefore(command, signedIn);
  if (unwell) console.log(`${clock()} the version running now fails the signed-in check (${unwell}); going back`);

  const down = Date.now();
  // A crashed board can make the stop script fail; that must not stop `back`.
  try { run(o.stop); } catch (error) {
    if (command !== 'back') throw error;
    console.error(`stop failed, going back anyway: ${error.message}`);
  }
  let backup;
  try {
    backup = backupData(o.home, o.sha ?? 'back');
    console.log(`${clock()} stopped and data backed up: ${backup} (${(lstatSync(backup).size / 1048576).toFixed(1)} MB)`);
  } catch (error) {
    run(o.start);
    throw new Error(`data backup failed, so nothing was switched and the old version was started again: ${error.message}`);
  }
  try {
    const seen = await switchOver({ use, record, previous: running, target, start: () => run(o.start), check: async () => `${await healthy(o.port, versionOf(target), startWait(live))}; ${await checkedAfter(command, signedIn)}` });
    console.log(`${clock()} OK: ${versionOf(target)} is running (${seen}); down for ${((Date.now() - down) / 1000).toFixed(1)}s; previous version kept at ${running}`);
  } catch (error) {
    console.error(`${clock()} FAILED: ${error.message}. Going back to ${versionOf(running)}.`);
    // A stop script that fails must not leave the broken version in place.
    try { run(o.stop); } catch (stopError) { console.error(`stop failed, going back anyway: ${stopError.message}`); }
    use(running);
    run(o.start);
    const seen = await healthy(o.port, versionOf(running), startWait(live)).catch(() => null);
    throw new Error(seen ? `the new version did not work; the old one is running again (${seen})`
      : `the new version did not work AND the old one has not answered. A person is needed. Data backup: ${backup}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(`FAILED: ${error.message}`); process.exit(1); });
}

