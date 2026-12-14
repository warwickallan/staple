import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { compareSnapshots, dbArchivePath, excludedPorts, pickFreePorts, rewriteConfig, snapshotApi, validatePorts } from './staple-restore-drill.mjs';

const home = '/home/staple-test';
const live = `${home}/.paperclip/instances/default`;
const scratch = `${home}/restore-drill-AbC123`;
const liveConfig = () => ({
  database: { mode: 'embedded-postgres', embeddedPostgresDataDir: `${live}/db`, embeddedPostgresPort: 54329, backup: { dir: '~/.paperclip/instances/default/data/backups' } },
  logging: { mode: 'file', logDir: `${live}/logs` },
  server: { host: '127.0.0.1', port: 3200 },
  storage: { provider: 'local_disk', localDisk: { baseDir: `${live}/data/storage` } },
  secrets: { provider: 'local_encrypted', localEncrypted: { keyFilePath: `${live}/secrets/master.key` } },
  extra: { list: [`${live}/data/x`, 'plain text', 42] },
});
const opts = (over = {}) => ({ liveInstance: live, scratch, home, dbRel: 'db', ports: { port: 41001, pgPort: 41002 }, ...over });

test('rewrite re-points every live path into scratch and sets the free ports', () => {
  const out = rewriteConfig(liveConfig(), opts());
  assert.equal(out.database.embeddedPostgresDataDir, `${scratch}/db`);
  assert.equal(out.database.backup.dir, `${scratch}/data/backups`);
  assert.equal(out.logging.logDir, `${scratch}/logs`);
  assert.equal(out.storage.localDisk.baseDir, `${scratch}/data/storage`);
  assert.equal(out.secrets.localEncrypted.keyFilePath, `${scratch}/secrets/master.key`);
  assert.equal(out.extra.list[0], `${scratch}/data/x`);
  assert.equal(out.extra.list[1], 'plain text');
  assert.equal(out.extra.list[2], 42);
  assert.equal(out.server.port, 41001);
  assert.equal(out.database.embeddedPostgresPort, 41002);
  assert.ok(!JSON.stringify(out).includes(live));
});

test('rewrite does not mutate its input and sets default-less paths explicitly', () => {
  const input = { server: { port: 3200 } };
  const out = rewriteConfig(input, opts());
  assert.deepEqual(input, { server: { port: 3200 } });
  assert.equal(out.database.embeddedPostgresDataDir, `${scratch}/db`);
  assert.equal(out.logging.logDir, `${scratch}/logs`);
  assert.equal(out.storage.localDisk.baseDir, `${scratch}/data/storage`);
  assert.equal(out.secrets.localEncrypted.keyFilePath, `${scratch}/secrets/master.key`);
});

test('rewrite normalises dot-dot spellings of the live dir and expands ~', () => {
  const cfg = liveConfig();
  cfg.extra.list.push(`${home}/.paperclip/instances/other/../default/data/y`, '~/.paperclip/instances/default/z');
  const out = rewriteConfig(cfg, opts());
  assert.equal(out.extra.list[3], `${scratch}/data/y`);
  assert.equal(out.extra.list[4], `${scratch}/z`);
});

test('rewrite refuses a live path embedded in other text', () => {
  const cfg = liveConfig();
  cfg.extra.note = `see file://${live}/db for more`;
  assert.throws(() => rewriteConfig(cfg, opts()), /still (refers to|contains) the live instance/);
});

test('rewrite refuses an external database path and sends it to scratch external-db', () => {
  const cfg = liveConfig();
  cfg.database.embeddedPostgresDataDir = '/srv/pgdata';
  const out = rewriteConfig(cfg, opts({ dbRel: 'external-db' }));
  assert.equal(out.database.embeddedPostgresDataDir, `${scratch}/external-db`);
});

test('dbArchivePath mirrors the installer: relative path inside the instance, default db, or external-db', () => {
  assert.equal(dbArchivePath({ database: { embeddedPostgresDataDir: `${live}/db` } }, live, home), 'db');
  assert.equal(dbArchivePath({ database: { embeddedPostgresDataDir: '~/.paperclip/instances/default/pgdata' } }, live, home), 'pgdata');
  assert.equal(dbArchivePath({}, live, home), 'db');
  assert.equal(dbArchivePath({ database: { embeddedPostgresDataDir: '/srv/pgdata' } }, live, home), 'external-db');
  assert.throws(() => dbArchivePath({ database: { embeddedPostgresDataDir: 'rel/db' } }, live, home), /Relative/);
});

test('validatePorts refuses 3200, 3100, live ports, duplicates and bad numbers', () => {
  const ex = excludedPorts(liveConfig(), 'http://127.0.0.1:3200');
  assert.ok([3200, 3100, 54329].every(p => ex.has(p)));
  assert.doesNotThrow(() => validatePorts({ port: 41001, pgPort: 41002 }, ex));
  for (const bad of [{ port: 3200, pgPort: 41002 }, { port: 3100, pgPort: 41002 }, { port: 41001, pgPort: 54329 }, { port: 41001, pgPort: 41001 }, { port: 0, pgPort: 41002 }, { port: 41001, pgPort: 70000 }, { port: 'x', pgPort: 41002 }]) {
    assert.throws(() => validatePorts(bad, ex), /port/i, JSON.stringify(bad));
  }
});

test('pickFreePorts returns two distinct free ports outside the exclusion set', async () => {
  const ex = new Set([3200, 3100, 54329]);
  const { port, pgPort } = await pickFreePorts(ex);
  assert.notEqual(port, pgPort);
  assert.ok(!ex.has(port) && !ex.has(pgPort));
  for (const p of [port, pgPort]) {
    await new Promise((res, rej) => { const s = createServer(); s.once('error', rej); s.listen(p, '127.0.0.1', () => s.close(res)); });
  }
});

test('pickFreePorts skips an excluded candidate', async () => {
  const seq = [3200, 3100, 54329, 50001, 50001, 50002];
  const { port, pgPort } = await pickFreePorts(new Set([3200, 3100, 54329]), async () => seq.shift());
  assert.deepEqual([port, pgPort], [50001, 50002]);
});

const card = (n, status = 'todo') => ({ id: `id-${n}`, identifier: `STA-${n}`, title: `Card ${n}`, status, extra: 'ignored' });
function fakeApi(data) {
  return async path => {
    const company = path.match(/^\/api\/companies\/([^/]+)\/issues\?limit=(\d+)&offset=(\d+)$/);
    if (path === '/api/companies') return data.map(c => ({ id: c.id, name: c.name }));
    assert.ok(company, `unexpected path ${path}`);
    const all = data.find(c => c.id === company[1]).issues;
    return all.slice(Number(company[3]), Number(company[3]) + Number(company[2]));
  };
}

test('snapshotApi counts every issue across pages and keeps 3 sorted sample cards', async () => {
  const issues = Array.from({ length: 2300 }, (_, i) => card(2300 - i));
  const snap = await snapshotApi(fakeApi([{ id: 'c1', name: 'One', issues }]));
  assert.equal(snap.companyCount, 1);
  assert.equal(snap.companies[0].issueCount, 2300);
  assert.deepEqual(snap.companies[0].samples.map(s => s.id), ['id-1', 'id-10', 'id-100']);
  assert.deepEqual(Object.keys(snap.companies[0].samples[0]).sort(), ['id', 'identifier', 'status', 'title']);
});

test('compareSnapshots reports company, count and sample differences, none when equal', async () => {
  const mk = async (n, st) => snapshotApi(fakeApi([{ id: 'c1', name: 'One', issues: Array.from({ length: n }, (_, i) => card(i, i === 0 ? st : 'todo')) }]));
  const a = await mk(5, 'todo');
  assert.deepEqual(compareSnapshots(a, await mk(5, 'todo')), []);
  assert.match(compareSnapshots(a, await mk(4, 'todo')).join('\n'), /issue count.*5.*4/);
  assert.match(compareSnapshots(a, await mk(5, 'done')).join('\n'), /sample/);
  const b = await snapshotApi(fakeApi([{ id: 'c1', name: 'One', issues: [] }, { id: 'c2', name: 'Two', issues: [] }]));
  assert.match(compareSnapshots(a, b).join('\n'), /company count.*1.*2/);
});

test('comparison output never carries company names beyond ids', async () => {
  const snap = await snapshotApi(fakeApi([{ id: 'c1', name: 'SECRET-NAME', issues: [card(1)] }]));
  assert.ok(!JSON.stringify(snap).includes('SECRET-NAME'));
});
