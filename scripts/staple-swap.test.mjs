import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildNext, builtFrom, onlyVersionDiffers, readTar, switchOver, words, answersSignedIn, checkedBefore, checkedAfter } from './staple-swap.mjs';

const OLD = '2026.1.0-staple.g111111111111';
const SHA = `222222222222${'2'.repeat(28)}`;
const list = (...paths) => [`# from 111111111111 to ${SHA}`, ...paths].join('\n');
const SERVER = 'node_modules/@paperclipai/server';

test('a changed server source stands for its built files and nothing else', () => {
  const { built, screens } = builtFrom(list('app/server/src/routes/issues.ts', 'scripts/x.mjs', 'app/server/src/a.test.ts', 'app/staple-tests.txt'), OLD, SHA);
  assert.deepEqual([...built], ['.js', '.js.map', '.d.ts', '.d.ts.map'].map(end => `${SERVER}/dist/routes/issues${end}`));
  assert.equal(screens, false);
});

test('a screen source means the screens are taken from the new build', () => {
  assert.equal(builtFrom(list('app/ui/src/App.tsx'), OLD, SHA).screens, true);
});

test('anything that needs the full installer is refused', () => {
  for (const path of ['app/package.json', 'app/pnpm-lock.yaml', 'app/packages/db/src/migrations/0001.sql', 'app/server/src/migrations/a.ts', 'app/server/package.json']) {
    assert.throws(() => builtFrom(list(path), OLD, SHA), /full installer/, path);
  }
});

test('a source list for other commits, or with no built file, is refused', () => {
  assert.throws(() => builtFrom('app/server/src/a.ts', OLD, SHA), /first line/);
  assert.throws(() => builtFrom(list('app/server/src/a.ts'), '2026.1.0-staple.g999999999999', SHA), /is running/);
  assert.throws(() => builtFrom(list('app/server/src/a.ts'), OLD, '3'.repeat(40)), /different commit/);
  assert.throws(() => builtFrom(list('scripts/x.mjs'), OLD, SHA), /nothing to put on/);
});

test('a package.json may differ by its version number only', () => {
  const old = JSON.stringify({ version: '1.0.0-a', dependencies: { x: '1.0.0-a', y: '^2' } });
  assert.equal(onlyVersionDiffers(old, JSON.stringify({ dependencies: { y: '^2', x: '1.0.0-b' }, version: '1.0.0-b' }), '1.0.0-a', '1.0.0-b'), true);
  assert.equal(onlyVersionDiffers(old, JSON.stringify({ version: '1.0.0-b', dependencies: { x: '1.0.0-b', y: '^3' } }), '1.0.0-a', '1.0.0-b'), false);
});

function tar(name, text, type = '0') {
  const head = Buffer.alloc(512);
  head.write(name, 0); head.write('0000644', 100); head.write(Buffer.byteLength(text).toString(8).padStart(11, '0'), 124); head.write(type, 156);
  const body = Buffer.alloc(Math.ceil(Buffer.byteLength(text) / 512) * 512);
  body.write(text);
  return Buffer.concat([head, body]);
}

test('packages are read in memory, and links or paths that climb out are refused', () => {
  assert.equal(readTar(tar('package/dist/a.js', 'hello')).get('dist/a.js').data.toString(), 'hello');
  assert.throws(() => readTar(tar('package/dist/a.js', '', '2')), /plain file/);
  assert.throws(() => readTar(tar('package/../a.js', 'x')), /unsafe path/);
});

test('the running version is never written to', { skip: process.platform === 'win32' }, () => {
  const root = mkdtempSync(join(tmpdir(), 'swap-'));
  try {
    const old = join(root, 'old');
    mkdirSync(join(old, 'd'), { recursive: true });
    writeFileSync(join(old, 'd', 'a.js'), 'one');
    writeFileSync(join(old, 'd', 'gone.js'), 'gone');
    linkSync(join(old, 'd', 'a.js'), join(root, 'second-name'));
    const next = join(root, 'next');
    buildNext(old, next, { write: [{ path: 'd/a.js', data: Buffer.from('two'), mode: 0o644 }], remove: ['d/gone.js'] });
    assert.equal(readFileSync(join(old, 'd', 'a.js'), 'utf8'), 'one');
    assert.equal(readFileSync(join(next, 'd', 'a.js'), 'utf8'), 'two');
    assert.equal(existsSync(join(old, 'd', 'gone.js')), true);
    assert.equal(existsSync(join(next, 'd', 'gone.js')), false);
    assert.throws(() => buildNext(old, join(root, 'n2'), { write: [{ path: '../x', data: Buffer.from(''), mode: 0o644 }], remove: [] }), /leaves the new folder/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a switch that fails leaves the way back from the one before it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'swap-'));
  try {
    const record = join(root, 'swap-previous.json');
    let running = 'one';
    const go = (target, check) => switchOver({ use: dir => { running = dir; }, start: () => {}, check, record, previous: running, target });
    await go('two', async () => 'ok');
    await assert.rejects(go('three', async () => { throw new Error('no answer'); }), /no answer/);
    const saved = JSON.parse(readFileSync(record, 'utf8'));
    assert.deepEqual([saved.previous, saved.now], ['one', 'two']);   // the caller puts 'two' back, and back then goes to 'one'
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('shipped words are told apart from readme files and libraries', () => {
  assert.equal(words('skills/paperclip/SKILL.md'), true);
  assert.equal(words('dist/onboarding-assets/default/AGENTS.md'), true);
  assert.equal(words('README.md'), false);
  assert.equal(words('node_modules/x/docs.md'), false);
  assert.equal(words('dist/a.js'), false);
});

test('a build with good health whose pages fail is not OK', async () => {
  const fake = answers => async (url, { headers }) => {
    const path = new URL(url).pathname;
    const [status, body] = headers ? answers[path] : [401, {}];
    return { status, ok: status < 300, json: async () => body };
  };
  const good = { '/api/companies': [200, [{ id: 'c' }]], '/api/companies/c/issues': [200, []] };
  assert.match(await answersSignedIn('http://x', {}, fake(good)), /list cards/);
  await assert.rejects(answersSignedIn('http://x', {}, fake({ ...good, '/api/companies/c/issues': [500, {}] })), /card list answered HTTP 500/);
  const seat = { '/api/companies': [403, {}], '/api/agents/me': [200, { companyId: 'c' }], '/api/companies/c/issues': [200, []] };
  assert.match(await answersSignedIn('http://x', {}, fake(seat)), /list cards/);
  await assert.rejects(answersSignedIn('http://x', {}, async () => ({ status: 200, ok: true, json: async () => [] })), /instead of refusing/);
});

test('back goes ahead when the board is down or its card calls fail; swap does not', async () => {
  for (const why of ['fetch failed', 'signed in, the card list answered HTTP 500']) {
    const broken = async () => { throw new Error(why); };
    assert.equal(await checkedBefore('back', broken), why);
    await assert.rejects(checkedBefore('swap', broken), /nothing was switched/);
    await assert.rejects(checkedAfter('swap', broken), new RegExp(why));
    assert.match(await checkedAfter('back', broken), /NOT shown working/);
  }
  assert.equal(await checkedBefore('swap', async () => 'fine'), null);
});

