// GH-73 review fixes (PR 124): allowlist validator and NOT YET for undeclared fields. Fake values only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run, validateAgents } from './gen3-check.mjs';

const NOW = Date.parse('2026-12-14T12:00:00Z');
const KEY = 'board-key-test-value';
const good = (o = {}) => ({ name: 'Alpha', type: 'collaborator', family: 'claude', checker: 'Beta', boardAgentName: 'AlphaSeat', wakeRoute: 'bridge', ...o });
const beta = { name: 'Beta', type: 'worker', family: 'grok', checker: null, boardAgentName: 'BetaSeat', wakeRoute: 'gateway' };
const seat = (o = {}) => ({ id: 's1', name: 'AlphaSeat', status: 'idle', pausedAt: null,
  adapterConfig: { model: 'model-x', modelReasoningEffort: 'high' }, runtimeConfig: { heartbeat: { wakeOnDemand: true } }, ...o });

function setup(agentsJson, { seats = [], env = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gen3r-'));
  const agentsFile = join(dir, 'agents.json');
  writeFileSync(agentsFile, typeof agentsJson === 'string' ? agentsJson : JSON.stringify(agentsJson));
  const fetchImpl = async () => new Response(JSON.stringify(seats), { status: 200, headers: { 'content-type': 'application/json' } });
  const fullEnv = { STAPLE_URL: 'http://board.invalid', STAPLE_COMPANY_ID: 'co-1', STAPLE_BOARD_KEY: KEY, ...env };
  return { go: (argv = []) => run(argv, { env: fullEnv, fetch: fetchImpl, agentsFile, now: NOW }) };
}
const row = (out, name, id) => (out.stdout.split('\n').find((l) => l.startsWith(`${name} | ${id} `)) || '');

// Secret-shaped inputs are built at runtime so no real-looking secret sits in this file.
const BAD = {
  nsec: 'nsec' + '1' + 'q'.repeat(58),
  npub: 'npub' + '1' + 'q'.repeat(58),
  sk: 'sk' + '-' + 'ant-api03-' + 'x'.repeat(30),
  ghp: 'gh' + 'p_' + 'x'.repeat(36),
  pcp: 'pc' + 'p_live_' + 'x'.repeat(20),
  bearer: 'Bear' + 'er x',
  pem: '-----BEGIN ' + 'PRIVATE KEY-----',
  jwt: 'ey' + 'Jhbgcioijiuzi1nij9' + '.' + 'ey' + 'Jzdwiioixmjm0nta2nzg5ifq' + '.' + 'abcdefghijk',
  base64: 'QUJD'.repeat(12) + '==',
  hex32: 'ab'.repeat(16),
  hostport: 'box.invalid' + ':3200',
  localhost: 'local' + 'host',
  ipv6: ':' + ':1',
  url: 'http' + '://box.invalid/x',
  winenv: '%USER' + 'PROFILE%',
  shellenv: '$' + 'HOME',
  username: 'jsmith',
  email: 'jsmith' + '@' + 'example.invalid',
};

for (const [label, val] of Object.entries(BAD)) {
  test(`allowlist rejects ${label} in every string field and never echoes it`, async () => {
    for (const f of ['name', 'checker', 'boardAgentName', 'type', 'family', 'wakeRoute']) {
      const errs = validateAgents({ agents: [good({ [f]: val }), beta] });
      assert.ok(errs.length > 0, `${f} accepted ${label}`);
      assert.ok(!errs.join('\n').includes(val), `${f} error echoed ${label}`);
    }
    const { go } = setup({ agents: [good({ boardAgentName: val }), beta] });
    const r = await go();
    assert.equal(r.code, 2);
    assert.ok(!(r.stdout + r.stderr).includes(val));
  });
}

test('unknown keys (object and top level) are rejected without echoing the key or value', async () => {
  const k = 'gh' + 'p_' + 'y'.repeat(36);
  const errs = validateAgents({ agents: [{ ...good(), [k]: BAD.sk }, beta], [k + 'top']: 1 });
  assert.ok(errs.some((e) => e === 'agents.json: entry 0 has an unknown key'), errs.join('|'));
  assert.ok(errs.some((e) => /top-level key/.test(e)));
  assert.ok(!errs.join('\n').includes(k) && !errs.join('\n').includes(BAD.sk));
  const { go } = setup(JSON.stringify({ agents: [{ ...good(), [k]: BAD.sk }, beta] }));
  const r = await go();
  assert.equal(r.code, 2);
  assert.ok(!(r.stdout + r.stderr).includes(k) && !(r.stdout + r.stderr).includes(BAD.sk));
});

test('invalid field message names only the known field, never the value', () => {
  const errs = validateAgents({ agents: [good({ boardAgentName: BAD.localhost }), beta] });
  assert.deepEqual(errs, ['agents.json: entry 0 field boardAgentName invalid']);
});

test('allowlist accepts null, the enums, and plain names', () => {
  assert.deepEqual(validateAgents({ agents: [good(), beta, { name: 'Kimbal', type: null, family: null, checker: null, boardAgentName: null, wakeRoute: null }] }), []);
  for (const type of ['collaborator', 'worker', 'skill']) assert.deepEqual(validateAgents({ agents: [good({ type }), beta] }), []);
  for (const wakeRoute of ['bridge', 'gateway', 'cards-only', 'none']) assert.deepEqual(validateAgents({ agents: [good({ wakeRoute }), beta] }), []);
  for (const family of ['claude', 'gpt', 'grok', 'meta', 'antigravity', 'gemini']) assert.deepEqual(validateAgents({ agents: [good({ family }), beta] }), []);
});

test('checker must be a declared agent and match the name pattern', () => {
  assert.ok(validateAgents({ agents: [good({ checker: 'Ghost' }), beta] }).length > 0);
  assert.ok(validateAgents({ agents: [good({ name: 'a' }), beta] }).length > 0);
  assert.ok(validateAgents({ agents: [good({ name: 'Ab'.repeat(11) }), beta] }).length > 0);
});

test('G2: null wakeRoute with wakeOnDemand off (not selfWakeOnly) is NOT YET wakeOnDemand off, not BLOCKED', async () => {
  const { go } = setup({ agents: [good({ wakeRoute: null }), beta] }, { seats: [seat({ runtimeConfig: { heartbeat: { wakeOnDemand: false } } })] });
  const r = await go();
  assert.match(row(r, 'Alpha', 'b'), /^Alpha \| b wake path \| NOT YET: wakeOnDemand off/);
  assert.doesNotMatch(row(r, 'Alpha', 'b'), /BLOCKED/);
});

test('null wakeRoute with a healthy seat is NOT YET wakeRoute not declared', async () => {
  const { go } = setup({ agents: [good({ wakeRoute: null }), beta] }, { seats: [seat()] });
  assert.match(row(await go(), 'Alpha', 'b'), /NOT YET: wakeRoute not declared/);
});

test('null family on a declared agent is NOT YET family not declared; null boardAgentName is NOT YET on a, b and c', async () => {
  const { go } = setup({ agents: [good({ family: null, boardAgentName: null }), beta] }, { seats: [seat()] });
  const r = await go();
  assert.match(row(r, 'Alpha', 'd'), /NOT YET: family not declared/);
  for (const id of ['a', 'b', 'c']) assert.match(row(r, 'Alpha', id), /NOT YET/);
  assert.match(row(r, 'Alpha', 'a'), /boardAgentName not declared/);
  assert.equal(r.code, 1);
});

test('G1: Kimbal-like entry (all null, no seat) gets seat and wake NOT YET, no single type BLOCKED row', async () => {
  const k = { name: 'Kimbal', type: null, family: null, checker: null, boardAgentName: null, wakeRoute: null };
  const { go } = setup({ agents: [good(), beta, k] }, { seats: [seat()] });
  const r = await go();
  assert.match(row(r, 'Kimbal', 'a'), /NOT YET: (no board seat|boardAgentName not declared)/);
  assert.match(row(r, 'Kimbal', 'b'), /NOT YET/);
  assert.doesNotMatch(r.stdout, /type not declared/);
  assert.ok(r.stdout.split('\n').filter((l) => l.startsWith('Kimbal | ')).length > 1);
});

test('BLOCKED stays for missing access: no board key blocks a, b, c even when fields are null', async () => {
  const { go } = setup({ agents: [good({ wakeRoute: null }), beta] }, { env: { STAPLE_BOARD_KEY: undefined } });
  const r = await go();
  assert.equal(r.code, 2);
  for (const id of ['a', 'b', 'c']) assert.match(row(r, 'Alpha', id), /BLOCKED/);
});

test('shipped docs/agents.json: Booboo with wakeOnDemand off is NOT YET, not BLOCKED', async () => {
  const { readFileSync } = await import('node:fs');
  const file = new URL('../docs/agents.json', import.meta.url);
  const data = JSON.parse(readFileSync(file, 'utf8'));
  const { go } = setup(data, { seats: [{ id: 'b', name: 'Booboo', status: 'idle', adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: false } } }] });
  assert.match(row(await go(), 'Booboo', 'b'), /NOT YET: wakeOnDemand off/);
});

test('boardAgentName allows single inner spaces; name and checker stay strict', () => {
  const ok = (o) => validateAgents({ agents: [good(o), beta] });
  assert.deepEqual(ok({ boardAgentName: 'Alpha Seat' }), []);
  for (const v of ['alpha seat', 'Alpha  Seat', 'Alpha Seat ', ' Alpha Seat', 'Alpha Seat2', 'A'.repeat(31), 'Alpha ' + 'b'.repeat(25)]) {
    assert.ok(ok({ boardAgentName: v }).length > 0, `accepted "${v}"`);
  }
  assert.deepEqual(ok({ boardAgentName: 'A'.repeat(30) }), []);
  assert.ok(validateAgents({ agents: [good({ name: 'Alpha Seat' }), beta] }).length > 0);
  assert.ok(validateAgents({ agents: [good({ checker: 'Beta Seat' }), beta] }).length > 0);
});

for (const [label, val] of Object.entries(BAD)) {
  test(`boardAgentName specifically rejects ${label}`, () => {
    const errs = validateAgents({ agents: [good({ boardAgentName: val }), beta] });
    assert.deepEqual(errs, ['agents.json: entry 0 field boardAgentName invalid']);
  });
}
