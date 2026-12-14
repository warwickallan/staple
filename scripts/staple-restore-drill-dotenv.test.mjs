// GH-23 / PR 127 (Carbon recheck 2): validate what Paperclip actually sees. The scratch .env is checked
// with the release's own dotenv (parsed keys and values) on top of the strict grammar; either refuses.
// Real dotenv 17.x is optional: set DRILL_TEST_DOTENV to the path of a dotenv package dir (or its main file).
// A faithful stub of dotenv 17's LINE regex covers the same cases when the real one is absent.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as drill from './staple-restore-drill.mjs';

const home = '/home/staple-test';
const live = `${home}/.paperclip/instances/default`;
const scratch = `${home}/restore-drill-abc123`;
const ctx = { liveInstance: live, home, scratch };
const PLANT = 'planted-value-9f3';
const LIVE_STORAGE = '../.paperclip/instances/default/data/storage';

// dotenv 17.x parse(), reproduced: the LINE regex (multiline, so U+2028/U+2029 are line boundaries),
// optional whitespace after "=" before a quote, and quote stripping.
const LINE = /(?:^|^)\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?(?:$|$)/mg;
const stubDotenv = {
  parse(src) {
    const obj = {};
    const lines = src.toString().replace(/\r\n?/mg, '\n');
    LINE.lastIndex = 0;
    let match;
    while ((match = LINE.exec(lines)) != null) {
      let value = (match[2] || '').trim();
      const maybeQuote = value[0];
      value = value.replace(/^(['"`])([\s\S]*)\1$/mg, '$2');
      if (maybeQuote === '"') value = value.replace(/\\n/g, '\n').replace(/\\r/g, '\r');
      obj[match[1]] = value;
    }
    return obj;
  },
};

function realDotenv() {
  const where = process.env.DRILL_TEST_DOTENV;
  if (!where) return null;
  const mod = createRequire(import.meta.url)(where);
  return typeof mod.parse === 'function' ? mod : mod.default;
}

const verdict = (raw, dotenv) => {
  try { drill.validateScratchEnv(raw, ctx, { loadDotenv: () => dotenv }); return { ok: true }; } catch (error) { return { ok: false, message: error.message }; }
};
const refusedWith = (raw, dotenv, pattern = /refusing/) => {
  const v = verdict(raw, dotenv);
  assert.equal(v.ok, false, `expected a refusal for ${JSON.stringify(raw.slice(0, 40))}`);
  assert.match(v.message, pattern);
  assert.ok(!v.message.includes(PLANT) && !v.message.includes('postgres://'), 'refusal must not echo values');
};
const allowed = (raw, dotenv) => { const v = verdict(raw, dotenv); assert.equal(v.ok, true, v.message); };

// The point of (A): what dotenv returns is what is validated, so the strict parser's gaps cannot matter.
// A permissive strict layer is simulated by checking the parsed layer alone through the same public entry.
function parsedLayerOnly(raw, dotenv) {
  return drill.checkParsedEnv(dotenv.parse(Buffer.from(raw)), ctx);
}

for (const [label, getDotenv] of [['stub', () => stubDotenv], ['real dotenv', realDotenv]]) {
  const skip = label === 'real dotenv' && !process.env.DRILL_TEST_DOTENV ? 'DRILL_TEST_DOTENV not set (no dotenv on this machine)' : false;
  test(`${label}: bypass 1, a space before the quote on a storage dir is refused`, { skip }, () => {
    const d = getDotenv();
    const raw = `PAPERCLIP_STORAGE_LOCAL_DIR= "${LIVE_STORAGE}"\n`;
    refusedWith(raw, d);
    assert.throws(() => parsedLayerOnly(raw, d), /outside the scratch|live instance/, 'the parsed layer alone must catch it');
    refusedWith(`PAPERCLIP_DB_BACKUP_DIR= '/tmp/outside-backups'\n`, d);
    refusedWith(`PAPERCLIP_STORAGE_LOCAL_DIR=\t\`${LIVE_STORAGE}\`\n`, d);
  });
  test(`${label}: bypass 2, U+2028 and U+2029 hiding a denied key are refused`, { skip }, () => {
    const d = getDotenv();
    for (const sep of [' ', ' ']) {
      const raw = `# benign${sep}DATABASE_URL=postgres://${PLANT}\n`;
      refusedWith(raw, d, /DATABASE_URL|not understood|line/);
      assert.throws(() => parsedLayerOnly(raw, d), /DATABASE_URL/, 'the parsed layer alone must catch it');
    }
  });
  test(`${label}: a valid .env is allowed`, { skip }, () => {
    const d = getDotenv();
    allowed('PAPERCLIP_AGENT_JWT_SECRET=abc123\nPAPERCLIP_TOOL_ACTION_SIGNING_SECRET=def456\n# comment\n\nPORT=41001\nHOST=127.0.0.1\n', d);
    allowed('PAPERCLIP_STORAGE_LOCAL_DIR=data/storage\nPAPERCLIP_DB_BACKUP_DIR=${scratch}/data/backups\n'.replace('${scratch}', scratch), d);
  });
  test(`${label}: a denied key and a live path are refused on the parsed values`, { skip }, () => {
    const d = getDotenv();
    refusedWith(`DATABASE_URL=postgres://${PLANT}\n`, d, /DATABASE_URL/);
    refusedWith(`SOME_DIR=${live}/data\n`, d, /live instance/);
  });
}

test('the dotenv loader throwing refuses (fail closed) with a fixed message', () => {
  assert.throws(() => drill.validateScratchEnv('PORT=1\n', ctx, { loadDotenv: () => { throw new Error(`boom ${PLANT}`); } }),
    error => /cannot load the release's dotenv to validate \.env/.test(error.message) && !error.message.includes(PLANT));
});
test('a loader that returns something without parse() refuses', () => {
  assert.throws(() => drill.validateScratchEnv('PORT=1\n', ctx, { loadDotenv: () => ({}) }), /cannot load the release's dotenv/);
  assert.throws(() => drill.validateScratchEnv('PORT=1\n', ctx, { loadDotenv: () => null }), /cannot load the release's dotenv/);
});
test('a parse() that throws refuses without echoing its message', () => {
  assert.throws(() => drill.validateScratchEnv('PORT=1\n', ctx, { loadDotenv: () => ({ parse() { throw new Error(PLANT); } }) }),
    error => /refusing/.test(error.message) && !error.message.includes(PLANT));
});
test('the strict grammar still refuses when dotenv would accept (either layer refuses)', () => {
  assert.throws(() => drill.validateScratchEnv('  FOO=1\n', ctx, { loadDotenv: () => ({ parse: () => ({}) }) }), /line 1/);
});
test('no loader supplied refuses (nothing is trusted by default)', () => {
  assert.throws(() => drill.validateScratchEnv('PORT=1\n', ctx, {}), /cannot load the release's dotenv/);
});

// loadReleaseDotenv: resolves from the release's paperclipai package, inside the release only.
function fakeRelease(layout) {
  const dir = mkdtempSync(join(tmpdir(), 'drill-release-'));
  for (const [rel, body] of Object.entries(layout)) {
    const file = join(dir, rel);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, body);
  }
  return dir;
}
const PKG = JSON.stringify({ name: 'paperclipai', version: '0.0.0' });
const DOTENV = (name = 'dotenv') => ({
  [`node_modules/${name}/package.json`]: JSON.stringify({ name, version: '17.4.2', main: 'index.js' }),
  [`node_modules/${name}/index.js`]: 'exports.parse = s => ({ FROM: "release", n: String(s).length });\n',
});

test('loadReleaseDotenv loads dotenv hoisted next to paperclipai', () => {
  const dir = fakeRelease({ 'node_modules/paperclipai/package.json': PKG, ...DOTENV() });
  try { assert.equal(drill.loadReleaseDotenv(dir).parse('x').FROM, 'release'); } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('loadReleaseDotenv loads dotenv nested under paperclipai', () => {
  const dir = fakeRelease({ 'node_modules/paperclipai/package.json': PKG, 'node_modules/paperclipai/node_modules/dotenv/package.json': JSON.stringify({ name: 'dotenv', version: '17.4.2', main: 'index.js' }), 'node_modules/paperclipai/node_modules/dotenv/index.js': 'exports.parse = () => ({ FROM: "nested" });\n' });
  try { assert.equal(drill.loadReleaseDotenv(dir).parse('x').FROM, 'nested'); } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('loadReleaseDotenv falls back to the server package', () => {
  const dir = fakeRelease({
    'node_modules/paperclipai/package.json': PKG,
    'node_modules/@paperclipai/server/package.json': JSON.stringify({ name: '@paperclipai/server', version: '0.0.0' }),
    'node_modules/@paperclipai/server/node_modules/dotenv/package.json': JSON.stringify({ name: 'dotenv', version: '17.4.2', main: 'index.js' }),
    'node_modules/@paperclipai/server/node_modules/dotenv/index.js': 'exports.parse = () => ({ FROM: "server" });\n',
  });
  try { assert.equal(drill.loadReleaseDotenv(dir).parse('x').FROM, 'server'); } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('loadReleaseDotenv fails closed when the release has no dotenv or no paperclipai', () => {
  const none = fakeRelease({ 'node_modules/paperclipai/package.json': PKG });
  const bare = fakeRelease({});
  try {
    assert.throws(() => drill.loadReleaseDotenv(none), /cannot load the release's dotenv/);
    assert.throws(() => drill.loadReleaseDotenv(bare), /cannot load the release's dotenv/);
    assert.throws(() => drill.loadReleaseDotenv(''), /cannot load the release's dotenv/);
    assert.throws(() => drill.loadReleaseDotenv(undefined), /cannot load the release's dotenv/);
  } finally { rmSync(none, { recursive: true, force: true }); rmSync(bare, { recursive: true, force: true }); }
});
test('loadReleaseDotenv rejects a dotenv that resolves outside the release (NODE_PATH or a parent node_modules)', () => {
  const outside = fakeRelease({ ...DOTENV() });
  const dir = fakeRelease({ 'node_modules/paperclipai/package.json': PKG });
  try {
    assert.throws(() => drill.loadReleaseDotenv(dir, { requireFactory: () => Object.assign(() => ({ parse() {} }), { resolve: () => join(outside, 'node_modules/dotenv/index.js') }) }), /cannot load the release's dotenv/);
  } finally { rmSync(outside, { recursive: true, force: true }); rmSync(dir, { recursive: true, force: true }); }
});
test('loadReleaseDotenv refuses a module without parse()', () => {
  const dir = fakeRelease({ 'node_modules/paperclipai/package.json': PKG, 'node_modules/dotenv/package.json': JSON.stringify({ name: 'dotenv', main: 'index.js' }), 'node_modules/dotenv/index.js': 'exports.config = () => {};\n' });
  try { assert.throws(() => drill.loadReleaseDotenv(dir), /cannot load the release's dotenv/); } finally { rmSync(dir, { recursive: true, force: true }); }
});
