import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, utimesSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run, validateAgents } from './gen3-check.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const NOW = Date.parse('2026-12-14T12:00:00Z');
const DAY = 86400000;
const SECRET = 'sk-planted-secret-0123456789';
const KEY = 'board-key-test-value';

const decl = (o = {}) => ({ name: 'Alpha', type: 'collaborator', family: 'claude', checker: 'Beta', boardAgentName: 'Alpha Seat', wakeRoute: 'bridge', ...o });
const beta = { name: 'Beta', type: 'worker', family: 'grok', checker: null, boardAgentName: 'Beta Seat', wakeRoute: 'gateway' };
const seat = (o = {}) => ({
  id: 'seat-1', name: 'Alpha Seat', status: 'idle', pausedAt: null,
  adapterConfig: { model: 'model-x', modelReasoningEffort: 'high', env: { TOKEN: SECRET } },
  runtimeConfig: { heartbeat: { wakeOnDemand: true } }, ...o,
});

function setup({ agents, seats = [], local, env = {} }) {
  const dir = mkdtempSync(join(tmpdir(), 'gen3-'));
  const agentsFile = join(dir, 'agents.json');
  writeFileSync(agentsFile, JSON.stringify({ agents }));
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET' });
    return new Response(JSON.stringify(seats), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  let localFile;
  if (local) { localFile = join(dir, 'local.json'); writeFileSync(localFile, JSON.stringify(local)); }
  const fullEnv = { STAPLE_URL: 'http://board.invalid', STAPLE_COMPANY_ID: 'co-1', STAPLE_BOARD_KEY: KEY, ...(localFile ? { STAPLE_AGENTS_LOCAL: localFile } : {}), ...env };
  for (const k of Object.keys(fullEnv)) if (fullEnv[k] === undefined) delete fullEnv[k];
  return { dir, calls, go: (argv = []) => run(argv, { env: fullEnv, fetch: fetchImpl, agentsFile, now: NOW }) };
}
const row = (out, name, id) => (out.stdout.split('\n').find((l) => l.startsWith(`${name} | ${id} `)) || '');

test('G1: declared agent with no seat row is NOT YET; wakeRoute none is NOT YET no wake path', async () => {
  const { go } = setup({ agents: [decl({ name: 'Kim', boardAgentName: 'Kim Seat', wakeRoute: 'none', checker: 'Beta' }), beta], seats: [seat()] });
  const r = await go();
  assert.match(row(r, 'Kim', 'a'), /NOT YET: no board seat/);
  assert.match(row(r, 'Kim', 'b'), /NOT YET: no wake path/);
  assert.equal(r.code, 1);
});

test('G1b: seat missing with a real wake route is still NOT YET', async () => {
  const { go } = setup({ agents: [decl({ boardAgentName: 'Nobody' }), beta], seats: [seat()] });
  const r = await go();
  assert.match(row(r, 'Alpha', 'a'), /NOT YET: no board seat/);
  assert.doesNotMatch(row(r, 'Alpha', 'b'), /PROVEN/);
});

test('G1c: paused seat is NOT YET', async () => {
  const { go } = setup({ agents: [decl(), beta], seats: [seat({ status: 'paused', pausedAt: '2026-12-13T00:00:00Z' })] });
  assert.match(row(await go(), 'Alpha', 'a'), /NOT YET: .*paused/);
});

test('G2: wakeOnDemand false without selfWakeOnly is NOT YET; with selfWakeOnly it is PROVEN', async () => {
  let s = setup({ agents: [decl(), beta], seats: [seat({ runtimeConfig: { heartbeat: { wakeOnDemand: false } } })] });
  let r = await s.go();
  assert.match(row(r, 'Alpha', 'b'), /NOT YET: wakeOnDemand off \(wakes are skipped as heartbeat\.wakeOnDemand\.disabled\)/);
  s = setup({ agents: [decl(), beta], seats: [seat({ runtimeConfig: { heartbeat: { wakeOnDemand: false, selfWakeOnly: true } } })] });
  r = await s.go();
  assert.match(row(r, 'Alpha', 'b'), /PROVEN \(self-wake only\)/);
});

test('G2b: wake path PROVEN when wakeOnDemand is on and a route is declared', async () => {
  const { go } = setup({ agents: [decl(), beta], seats: [seat()] });
  assert.match(row(await go(), 'Alpha', 'b'), /PROVEN/);
});

test('G3: no model or no effort is NOT YET; both present is PROVEN', async () => {
  for (const cfg of [{ modelReasoningEffort: 'high' }, { model: 'm' }, {}]) {
    const { go } = setup({ agents: [decl(), beta], seats: [seat({ adapterConfig: cfg })] });
    assert.match(row(await go(), 'Alpha', 'c'), /NOT YET: model\/effort not recorded/);
  }
  const ok = setup({ agents: [decl(), beta], seats: [seat({ adapterConfig: { model: 'm', reasoningEffort: 'low' } })] });
  assert.match(row(await ok.go(), 'Alpha', 'c'), /PROVEN/);
});

test('G4: same-family checker or no checker is NOT YET; different family is PROVEN', async () => {
  const same = { ...beta, family: 'claude' };
  let s = setup({ agents: [decl(), same], seats: [seat()] });
  assert.match(row(await s.go(), 'Alpha', 'd'), /NOT YET: .*same family/);
  s = setup({ agents: [decl({ checker: null }), beta], seats: [seat()] });
  assert.match(row(await s.go(), 'Alpha', 'd'), /NOT YET: no checker/);
  s = setup({ agents: [decl(), beta], seats: [seat()] });
  assert.match(row(await s.go(), 'Alpha', 'd'), /PROVEN/);
});

function localSetup(ageDays, withMemory = true) {
  const dir = mkdtempSync(join(tmpdir(), 'gen3-loc-'));
  const bank = join(dir, 'bank.md');
  writeFileSync(bank, 'x');
  const t = new Date(NOW - ageDays * DAY);
  utimesSync(bank, t, t);
  const mem = join(dir, 'mem');
  mkdirSync(mem);
  if (withMemory) writeFileSync(join(mem, 'MEMORY.md'), '- index');
  return { dir, entry: { Alpha: { bank, memory: mem } } };
}

test('G5: --local with a fresh bank and a memory index is PROVEN, without printing paths', async () => {
  const l = localSetup(1);
  const { go } = setup({ agents: [decl(), beta], seats: [seat()], local: l.entry });
  const r = await go(['--local']);
  assert.match(row(r, 'Alpha', 'e'), /PROVEN \(bank present, 1d old\)/);
  assert.match(row(r, 'Alpha', 'f'), /PROVEN \(memory index present\)/);
  assert.ok(!r.stdout.includes(l.dir));
});

test('G5: a bank older than 3 days, or a missing memory index, is NOT YET', async () => {
  const old = localSetup(5, false);
  const { go } = setup({ agents: [decl(), beta], seats: [seat()], local: old.entry });
  const r = await go(['--local']);
  assert.match(row(r, 'Alpha', 'e'), /NOT YET: bank 5d old/);
  assert.match(row(r, 'Alpha', 'f'), /NOT YET: memory index missing/);
  assert.ok(!r.stdout.includes(old.dir));
});

test('G5: without --local the local points are BLOCKED, never PROVEN; no entry is BLOCKED', async () => {
  const l = localSetup(1);
  const s = setup({ agents: [decl(), beta], seats: [seat()], local: l.entry });
  let r = await s.go();
  for (const id of ['e', 'f']) { assert.match(row(r, 'Alpha', id), /BLOCKED/); assert.doesNotMatch(row(r, 'Alpha', id), /PROVEN/); }
  const s2 = setup({ agents: [decl(), beta], seats: [seat()], local: { Other: l.entry.Alpha } });
  r = await s2.go(['--local']);
  assert.match(row(r, 'Alpha', 'e'), /BLOCKED/);
  assert.match(row(r, 'Alpha', 'f'), /BLOCKED/);
});

test('judgement points g and h are not machine-checked and do not affect the exit code', async () => {
  const { go } = setup({ agents: [decl(), { ...beta, type: 'skill', checker: 'Alpha' }], seats: [seat()] });
  const r = await go();
  assert.match(row(r, 'Alpha', 'g'), /JUDGEMENT \(not machine-checked\)/);
  assert.match(row(r, 'Alpha', 'h'), /JUDGEMENT \(not machine-checked\)/);
  assert.equal(r.code, 0);
});

test('applicable points per type: skill d,h; worker a-f; collaborator a-h', async () => {
  const ids = (out, name) => out.stdout.split('\n').filter((l) => l.startsWith(`${name} | `)).map((l) => l.split(' | ')[1].split(' ')[0]);
  const { go } = setup({ agents: [decl({ name: 'Sk', type: 'skill', boardAgentName: null, wakeRoute: null }), decl({ name: 'Wk', type: 'worker', boardAgentName: 'Wk Seat' }), decl(), beta], seats: [seat()] });
  const r = await go();
  assert.deepEqual(ids(r, 'Sk'), ['d', 'h']);
  assert.deepEqual(ids(r, 'Wk'), ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.deepEqual(ids(r, 'Alpha'), ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
});

test('G6: no board key is BLOCKED for seat, wake and model, exit 2, with a clear message', async () => {
  const s = setup({ agents: [decl(), beta], seats: [seat()], env: { STAPLE_BOARD_KEY: undefined } });
  const r = await s.go();
  assert.equal(r.code, 2);
  for (const id of ['a', 'b', 'c']) assert.match(row(r, 'Alpha', id), /BLOCKED/);
  assert.match(r.stdout + r.stderr, /STAPLE_BOARD_KEY/);
  assert.equal(s.calls.length, 0);
});

test('G6: planted secrets, the key and local paths never appear in text or JSON output', async () => {
  const l = localSetup(1);
  const { go, calls } = setup({ agents: [decl(), beta], seats: [seat()], local: l.entry });
  for (const argv of [['--local'], ['--local', '--json']]) {
    const r = await go(argv);
    const all = r.stdout + r.stderr;
    assert.ok(!all.includes(SECRET)); assert.ok(!all.includes(KEY)); assert.ok(!all.includes(l.dir)); assert.ok(!all.includes('model-x'));
  }
  assert.ok(calls.every((c) => c.method === 'GET'));
  assert.ok(calls.every((c) => /\/api\/companies\/co-1\/agents$/.test(c.url)));
});

test('--json gives structured output', async () => {
  const { go } = setup({ agents: [decl(), beta], seats: [seat()] });
  const r = await go(['--json']);
  const j = JSON.parse(r.stdout);
  const a = j.agents.find((x) => x.name === 'Alpha');
  assert.equal(a.type, 'collaborator');
  assert.deepEqual(a.points.map((p) => p.id), ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
  assert.equal(a.points[0].status, 'PROVEN');
  assert.equal(a.points[6].status, 'JUDGEMENT');
  assert.equal(j.grade, undefined);
});

test('board refusal (403) is a config/auth error, exit 2, points BLOCKED', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gen3-'));
  const agentsFile = join(dir, 'a.json'); writeFileSync(agentsFile, JSON.stringify({ agents: [decl(), beta] }));
  const r = await run([], { env: { STAPLE_COMPANY_ID: 'c', STAPLE_BOARD_KEY: KEY }, agentsFile, now: NOW, fetch: async () => new Response('{}', { status: 403 }) });
  assert.equal(r.code, 2);
  assert.match(row(r, 'Alpha', 'a'), /BLOCKED/);
});

test('G7: docs/gen3-agent.md is at most 60 lines and docs/README.md links it', () => {
  const doc = readFileSync(join(HERE, '..', 'docs', 'gen3-agent.md'), 'utf8');
  assert.ok(doc.replace(/\n$/, '').split('\n').length <= 60);
  assert.match(readFileSync(join(HERE, '..', 'docs', 'README.md'), 'utf8'), /gen3-agent\.md/);
});

test('G7: docs/agents.json passes the validator (no paths, hostnames, 64-hex, unknown keys)', () => {
  const data = JSON.parse(readFileSync(join(HERE, '..', 'docs', 'agents.json'), 'utf8'));
  assert.deepEqual(validateAgents(data), []);
});

test('G7: the validator rejects a path, a hostname, 64-hex, an unknown key and a bad enum', () => {
  const bad = (o) => validateAgents({ agents: [decl(o)] });
  assert.ok(bad({ boardAgentName: 'C:\\Users\\x' }).length > 0);
  assert.ok(bad({ boardAgentName: '/home/x' }).length > 0);
  assert.ok(bad({ boardAgentName: '~/seat' }).length > 0);
  assert.ok(bad({ boardAgentName: 'box.example.net' }).length > 0);
  assert.ok(bad({ boardAgentName: 'a'.repeat(64).replace(/a/g, 'f') }).length > 0);
  assert.ok(bad({ wakeRoute: 'carrier-pigeon' }).length > 0);
  assert.ok(bad({ type: 'boss' }).length > 0);
  assert.ok(validateAgents({ agents: [{ ...decl(), host: 'x' }] }).length > 0);
  assert.ok(validateAgents({ agents: [decl()], extra: 1 }).length > 0);
  assert.ok(bad({ checker: 'Ghost' }).length > 0);
  assert.deepEqual(validateAgents({ agents: [decl(), beta] }), []);
});

test('a path-valued agents file is rejected at run time with exit 2 and the value is not echoed', async () => {
  const { go } = setup({ agents: [decl({ boardAgentName: '/secret/place' }), beta], seats: [seat()] });
  const r = await go();
  assert.equal(r.code, 2);
  assert.ok(!(r.stdout + r.stderr).includes('/secret/place'));
});
