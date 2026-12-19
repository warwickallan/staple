import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { assertApproved, swapPlugin } from './staple-plugin-install.mjs';
import { assertSameRelease, normalizeBundle, pinnedTool } from './staple-plugin-package.mjs';

const OLD = ['issues.read'], NEW = ['issue.subtree.read', 'issues.read'], caps = { '/old': OLD, '/new': NEW };
function board({ breakNew = false, deadWorker = false, loseSettings = false } = {}) {
  const row = { id: 'p1', pluginKey: 'staple.github-card-sync', status: 'ready', packagePath: '/old', manifestJson: { capabilities: OLD } }, calls = [];
  let worker = true, config = { repo: 'a/b', githubTokenRef: { type: 'secret_ref' } };
  const api = async (method, path, body) => {
    calls.push(`${method} ${path}`);
    if (path === '/plugins') return [structuredClone(row)];
    if (path.includes('/config')) return { configJson: config };
    if (method === 'DELETE') { assert.ok(!path.includes('purge')); row.status = 'uninstalled'; worker = false; return row; }
    if (path === '/plugins/install') {
      assert.equal(row.status, 'uninstalled');
      if (body.packageName === '/new' && breakNew) throw new Error('bad package');
      Object.assign(row, { status: 'ready', packagePath: body.packageName, manifestJson: { capabilities: caps[body.packageName] } });
      worker = !(deadWorker && body.packageName === '/new'); if (loseSettings && body.packageName === '/new') config = null; else config = { repo: 'a/b', githubTokenRef: { type: 'secret_ref' } };
      return row;
    }
    return { ...row, supportsConfigTest: worker };
  };
  return { api, row, calls, running: () => worker };
}
const swap = b => swapPlugin({ api: b.api, companies: ['c1'], from: '/old', to: '/new', want: NEW, log() {}, settle: 5, wait: async () => new Promise(r => setTimeout(r, 2)) });

test('a good package replaces the old one and the upgrade route is never called', async () => {
  const b = board(); assert.equal(await swap(b), true); assert.equal(b.row.packagePath, '/new'); assert.ok(!b.calls.some(c => c.includes('upgrade')));
});
for (const [name, fault] of [['is refused', { breakNew: true }], ['starts no worker', { deadWorker: true }], ['loses the settings', { loseSettings: true }]]) {
  test(`when the new package ${name}, the old one ends up running`, async () => {
    const b = board(fault); assert.equal(await swap(b), false); assert.equal(b.row.packagePath, '/old'); assert.equal(b.row.status, 'ready'); assert.equal(b.running(), true);
  });
}
test('every new permission must be named, and no others', () => {
  assert.deepEqual(assertApproved(OLD, NEW, ['issue.subtree.read']), ['issue.subtree.read']);
  assert.throws(() => assertApproved(OLD, NEW, []), /issue\.subtree\.read/); assert.throws(() => assertApproved(OLD, NEW, ['issue.subtree.read', 'agents.invoke']));
});
test('the package must be built from the release it is named after, with the pinned tool', () => {
  const sha = 'a'.repeat(40); assertSameRelease({ name: '@paperclipai/plugin-sdk', version: '2026.1.1-staple.gaaaaaaaaaaaa' }, sha);
  assert.throws(() => assertSameRelease({ name: '@paperclipai/plugin-sdk', version: '2026.1.1-staple.gbbbbbbbbbbbb' }, sha), /not from/);
  const lock = "importers:\n\n  packages/plugins/github-card-sync:\n    devDependencies:\n      esbuild:\n        specifier: ^1.2.0\n        version: 1.2.3\n\n  packages/plugins/sdk:\n    dependencies: {}\n\npackages:\n\n  esbuild@1.2.3:\n    resolution: {integrity: sha512-abc}\n";
  assert.deepEqual(pinnedTool(lock, 'esbuild'), { version: '1.2.3', integrity: 'sha512-abc' }); assert.throws(() => pinnedTool(lock, 'zod'), /not pinned/);
});

test('normalized bundles and packed archives have the same sha256 regardless of build or release folder', () => {
  const root = mkdtempSync(join(tmpdir(), 'staple-plugin-norm-'));
  try {
    const buildA = join(root, 'tmp-a', 'build');
    const buildB = join(root, 'nested', 'tmp-b', 'build');
    const releaseA = join(root, 'home-live', 'installs', 'rc-4');
    const releaseB = join(root, 'home-test', 'other', 'dir', 'rc-4');
    for (const d of [buildA, buildB, join(releaseA, 'node_modules/@paperclipai/plugin-sdk'), join(releaseB, 'node_modules/@paperclipai/plugin-sdk')]) {
      mkdirSync(d, { recursive: true });
    }
    const fakeBundle = (build, release) => {
      const rel = relative(build, release).replaceAll('\\', '/');
      return [
        `// ${rel}/node_modules/@paperclipai/plugin-sdk/dist/define-plugin.js`,
        'var require_zod = __commonJS({',
        `  "${rel}/node_modules/zod/index.js"(exports) {`,
        '    exports.z = 1;',
        '  }',
        '});',
        '// src/worker.ts',
        'export default require_zod();',
        '//# sourceMappingURL=worker.js.map',
        '',
      ].join('\n');
    };
    const rawA = fakeBundle(buildA, releaseA);
    const rawB = fakeBundle(buildB, releaseB);
    assert.notEqual(rawA, rawB, 'raw esbuild output differs when release folders differ');

    const normA = normalizeBundle(rawA, { build: buildA, release: releaseA, sdkDir: join(releaseA, 'node_modules/@paperclipai/plugin-sdk') });
    const normB = normalizeBundle(rawB, { build: buildB, release: releaseB, sdkDir: join(releaseB, 'node_modules/@paperclipai/plugin-sdk') });
    assert.equal(normA, normB);
    assert.ok(!normA.includes('home-live') && !normA.includes('home-test') && !normA.includes('sourceMappingURL'));
    assert.ok(normA.includes('// node_modules/@paperclipai/plugin-sdk/dist/define-plugin.js'));
    assert.ok(normA.includes('"node_modules/zod/index.js"(exports)'));
    assert.ok(normA.includes('// src/worker.ts'));

    // Also prove packed tarballs from two different folders share the exact same sha256.
    const bundledNpmCli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    const packHash = (stage, workerText) => {
      mkdirSync(join(stage, 'dist'), { recursive: true });
      writeFileSync(join(stage, 'package.json'), JSON.stringify({ name: '@paperclipai/plugin-github-card-sync', version: '0.1.0', files: ['dist'] }, null, 2) + '\n');
      writeFileSync(join(stage, 'dist', 'worker.js'), workerText);
      const tgz = existsSync(bundledNpmCli)
        ? execFileSync(process.execPath, [bundledNpmCli, 'pack', '--ignore-scripts', '--pack-destination', stage], { cwd: stage, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
        : execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['pack', '--ignore-scripts', '--pack-destination', stage], { cwd: stage, encoding: 'utf8', shell: process.platform === 'win32', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      return createHash('sha256').update(readFileSync(join(stage, tgz))).digest('hex');
    };
    assert.equal(packHash(join(root, 'stage-a'), normA), packHash(join(root, 'stage-b'), normB));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('normalizeBundle also normalizes an SDK path resolved outside release/node_modules', () => {
  const build = '/tmp/staple-plugin-1/build';
  const release = '/home/live/installs/rc-4';
  const sdkDir = '/srv/checkout/packages/plugins/sdk';
  const rel = relative(build, sdkDir).replaceAll('\\', '/');
  const raw = `// ${rel}/dist/index.js\nexport const ok = true;\n`;
  const norm = normalizeBundle(raw, { build, release, sdkDir });
  assert.equal(norm, '// node_modules/@paperclipai/plugin-sdk/dist/index.js\nexport const ok = true;\n');
});
