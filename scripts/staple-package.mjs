import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const app = join(root, 'app');

export function stapleVersion(history, sha) {
  assert.match(sha, /^[a-f0-9]{40}$/);
  const versions = [...history.matchAll(/^.*\bPaperclip v(\d{4}\.\d{1,4}\.\d+)\b.*$/gm)];
  assert.ok(versions.length, 'Cannot find the imported upstream Paperclip version in app history');
  return { upstreamVersion: versions[0][1], version: `${versions[0][1]}-staple.g${sha.slice(0, 12)}` };
}

export function packageFiles(directory) {
  return readdirSync(directory).filter(file => file.endsWith('.tgz')).sort().map(file => {
    const bytes = readFileSync(join(directory, file));
    return { file, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  });
}

export function assertLocalInstall(lock, entries, version) {
  const filesByName = new Map(entries.map(({ name, file }) => [name, file]));
  for (const { name } of entries) {
    assert.ok(lock.packages?.[`node_modules/${name}`], `${name} must be installed`);
  }
  for (const [key, installed] of Object.entries(lock.packages ?? {})) {
    const match = key.match(/(?:^|\/)node_modules\/(paperclipai|@paperclipai\/[^/]+)$/);
    if (!match) continue;
    const name = match[1];
    const file = filesByName.get(name);
    assert.ok(file, `${key} has no packed tarball`);
    assert.equal(installed?.version, version, `${key} installed version`);
    assert.match(installed.resolved ?? '', /^file:/, `${key} must resolve from a tarball`);
    assert.ok(installed.resolved.endsWith(`/${file}`), `${key} must resolve from ${file}`);
  }
}

export function mapPackedFiles(files, packed) {
  const nameByFile = new Map(packed.map(({ name, tarball }) => [basename(tarball), name]));
  assert.equal(nameByFile.size, packed.length, 'Archive names must be unique');
  const archives = files.map(file => ({ ...file, name: nameByFile.get(file.file) }));
  assert.ok(archives.every(file => file.name), 'Unknown archive in output');
  return archives;
}

function run(command, args, cwd = app, env = process.env) {
  try {
    return execFileSync(command, args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 16 * 1024 * 1024 }).trim();
  } catch (error) {
    // The build prints its errors on stdout; show the end of it, or CI hides the real cause.
    const tail = String(error.stdout ?? '').split('\n').slice(-80).join('\n');
    if (tail) process.stderr.write(`--- last lines of ${command} ${args.join(' ')} ---\n${tail}\n`);
    throw new Error(`${command} ${args.join(' ')} failed with status ${error.status}`);
  }
}

function stageSource(entry, stage, version) {
  const { dir, manifest } = entry;
  const source = join(app, dir);
  mkdirSync(stage, { recursive: true });
  for (const file of manifest.files ?? ['dist']) {
    const releaseSkills = file === 'skills' && ['server', 'packages/adapters/claude-local', 'packages/adapters/codex-local'].includes(dir);
    const from = releaseSkills ? join(app, 'skills') : join(source, file);
    if (!existsSync(from)) {
      if (file === 'skills' && !releaseSkills) continue;
      throw new Error(`Missing release payload: ${dir}/${file}`);
    }
    const destination = join(stage, file);
    mkdirSync(dirname(destination), { recursive: true });
    cpSync(from, destination, { recursive: true });
  }
  if (dir === 'cli') cpSync(join(source, 'README.md'), join(stage, 'README.md'));
  writeFileSync(join(stage, 'package.json'), JSON.stringify({ ...manifest, version }, null, 2) + '\n');
}

function checkInstall(output, entries, version) {
  const consumer = mkdtempSync(join(tmpdir(), 'staple-package-consumer-'));
  try {
    writeFileSync(join(consumer, 'package.json'), '{"private":true,"name":"staple-package-check","version":"1.0.0"}\n');
    writeFileSync(join(consumer, '.npmrc'), '@paperclipai:registry=http://127.0.0.1:9/\n');
    run('npm', ['install', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', ...entries.map(entry => join(output, entry.file))], consumer);
    const lock = JSON.parse(readFileSync(join(consumer, 'package-lock.json'), 'utf8'));
    assertLocalInstall(lock, entries, version);
    for (const { name } of entries) {
      const installed = JSON.parse(readFileSync(join(consumer, 'node_modules', name, 'package.json'), 'utf8'));
      assert.equal(installed.version, version, `${name} installed manifest`);
    }
    assert.equal(run(process.execPath, ['node_modules/paperclipai/dist/index.js', '--version'], consumer), version);
    console.log(`Installed ${entries.length} local tarballs; paperclipai --version: ${version}`);
  } finally {
    rmSync(consumer, { recursive: true, force: true });
  }
}

async function main() {
  // Keep the pure checks testable in the sparse worktree; CI checks out app/ in full.
  const { materializePublishManifest } = await import('../app/scripts/prepare-bundled-package.mjs');
  const { packStagedPackages } = await import('../app/scripts/pack-staged-packages.mjs');
  const { publicInstallClosure } = await import('../app/scripts/public-install-closure.mjs');
  const sha = run('git', ['rev-parse', 'HEAD'], root);
  assert.equal(sha, process.env.STAPLE_HEAD_SHA, 'Checkout must match the workflow SHA');
  assert.ok(process.env.STAPLE_EVENT && process.env.STAPLE_REF, 'GitHub event and ref must be set');
  const history = run('git', ['log', '--format=%s', '--', 'app'], root);
  const { upstreamVersion, version } = stapleVersion(history, sha);
  const { packages, needed } = publicInstallClosure(app);
  const entries = [...needed].map((name, index) => {
    const pkg = packages.get(name);
    return { name, index, ...pkg, bundled: (pkg.manifest.bundleDependencies ?? pkg.manifest.bundledDependencies ?? []).length > 0 };
  });
  assert.ok(entries.some(entry => entry.name === 'paperclipai'));
  console.log(`Building ${version} from ${sha} (${entries.length} public packages)`);
  run('pnpm', ['build']);
  run(process.execPath, ['scripts/release-package-map.mjs', 'set-version', version]);
  run('bash', ['scripts/build-npm.sh', '--skip-checks', '--skip-typecheck']);
  run('bash', ['scripts/prepare-server-ui-dist.sh'], app, { ...process.env, PAPERCLIP_RELEASE_REUSE_UI_DIST: '1' });

  const scratch = mkdtempSync(join(tmpdir(), 'staple-package-build-'));
  const output = join(root, 'staple-package');
  assert.ok(!existsSync(output), `${output} already exists`);
  try {
    const packEntries = [];
    for (const entry of entries) {
      const source = join(scratch, `source-${entry.index}`);
      const target = join(scratch, `package-${entry.index}`);
      stageSource({ ...entry, manifest: JSON.parse(readFileSync(join(app, entry.dir, 'package.json'), 'utf8')) }, source, version);
      if (entry.bundled) run(process.execPath, ['scripts/prepare-bundled-package.mjs', source, target]);
      else {
        cpSync(source, target, { recursive: true });
        const manifest = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8'));
        writeFileSync(join(target, 'package.json'), JSON.stringify(materializePublishManifest(manifest), null, 2) + '\n');
      }
      packEntries.push({ name: entry.name, target, destination: join(scratch, `pack-${entry.index}`) });
    }
    const packed = await packStagedPackages(packEntries, { logDir: scratch, concurrency: 4 });
    mkdirSync(output);
    for (const { tarball } of packed) cpSync(tarball, join(output, basename(tarball)));
    const files = packageFiles(output);
    assert.equal(files.length, entries.length, 'Every closure package must have one archive');
    const archives = mapPackedFiles(files, packed);
    writeFileSync(join(output, 'SHA256SUMS'), files.map(({ file, sha256 }) => `${sha256}  ${file}`).join('\n') + '\n');
    const sums = readFileSync(join(output, 'SHA256SUMS'));
    writeFileSync(join(output, 'manifest.json'), JSON.stringify({
      stapleSha: sha, upstreamVersion, version, buildTime: new Date().toISOString(),
      event: process.env.STAPLE_EVENT, ref: process.env.STAPLE_REF, headSha: process.env.STAPLE_HEAD_SHA,
      runUrl: `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`,
      files: [...archives, { file: 'SHA256SUMS', size: sums.length, sha256: createHash('sha256').update(sums).digest('hex') }],
    }, null, 2) + '\n');
    checkInstall(output, archives, version);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}
