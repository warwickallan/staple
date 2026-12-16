import assert from 'node:assert/strict';
import test from 'node:test';
import { assertApproved, swapPlugin } from './staple-plugin-install.mjs';
import { assertSameRelease, pinnedTool } from './staple-plugin-package.mjs';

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
