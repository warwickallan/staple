import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { answersSignedIn, askMayGoLive, buildNext, builtFrom, checkedAfter, checkedBefore, isLive, onlyVersionDiffers, planSwap, readTar, switchOver, words, liveNeeds, startWait } from './staple-swap.mjs';
import { routeOf } from './programme.mjs';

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

// A made-up install and a made-up build of the next commit: each package is { path: [text before, text after] }, null for not there.
function planFor(packages, ...sources) {
  const root = mkdtempSync(join(tmpdir(), 'swap-')), old = join(root, 'old'), build = join(root, 'build'), NEW = '2026.1.0-staple.g222222222222';
  try {
    mkdirSync(build);
    const files = Object.entries(packages).map(([name, all], i) => {
      const parts = [];
      for (const [path, [before, after]] of Object.entries({ 'package.json': [OLD, NEW].map(version => JSON.stringify({ name, version })), ...all })) {
        const target = join(old, 'node_modules', name, path);
        mkdirSync(join(target, '..'), { recursive: true });
        if (before !== null) writeFileSync(target, before);
        if (after !== null) parts.push(tar(`package/${path}`, after));
      }
      const file = `p${i}.tgz`, data = gzipSync(Buffer.concat(parts));
      writeFileSync(join(build, file), data);
      return { name, file, size: data.length, sha256: createHash('sha256').update(data).digest('hex') };
    });
    writeFileSync(join(old, 'package-lock.json'), JSON.stringify({ packages: Object.fromEntries(Object.keys(packages).map(name => [`node_modules/${name}`, {}])) }));
    const sums = Buffer.from(`${files.map(f => `${f.sha256}  ${f.file}`).join('\n')}\n`);
    writeFileSync(join(build, 'SHA256SUMS'), sums);
    writeFileSync(join(build, 'manifest.json'), JSON.stringify({ headSha: SHA, stapleSha: SHA, ref: 'refs/heads/main', event: 'push', version: NEW,
      files: [...files, { file: 'SHA256SUMS', size: sums.length, sha256: createHash('sha256').update(sums).digest('hex') }] }));
    return planSwap(old, build, SHA, list(...sources));
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test('GH-639: a changed test never stops the quick install, and any other program file nobody listed still does', () => {
  const app = { paperclipai: {}, '@paperclipai/server': { 'dist/a.js': ['1', '2'], 'dist/b.test.js': ['1', '2'], 'dist/new.test.js': [null, '2'] } };
  const sources = ['app/server/src/a.ts', 'app/server/src/b.test.ts', 'app/server/src/new.test.ts', 'app/packages/db/src/c.test.ts', 'app/packages/db/src/gone.test.ts'];
  const plan = planFor({ ...app, '@paperclipai/db': { 'dist/c.test.js': ['1', '2'], 'dist/gone.test.js': ['1', null] } }, ...sources);
  assert.deepEqual(plan.write.filter(w => !w.stamp).map(w => w.path), [`${SERVER}/dist/a.js`], 'only the changed program is written');
  assert.deepEqual(plan.remove, []);
  assert.deepEqual(plan.left.map(path => path.split('/').pop()).sort(), ['b.test.js', 'c.test.js', 'gone.test.js', 'new.test.js']);
  for (const file of ['dist/c.js', 'dist/test.js', 'dist/latest.js', 'dist/c.test-helper.js']) assert.throws(() => planFor({ ...app, '@paperclipai/db': { [file]: ['1', '2'] } }, ...sources), /its source is not in the list/, file);
});

test('GH-604: the rule is asked first, about the commit that is running, and only a yes lets it go on', () => {
  const asked = live => { let got; askMayGoLive({ sha: SHA, oldVersion: OLD, live }, (cmd, args, o) => { got = { args: args.slice(1), env: o.env }; return 'yes'; }); return got; };
  assert.deepEqual(asked(false).args, ['may-go-live', SHA, '--live', '111111111111', '--test-copy']);
  assert.deepEqual(asked(true).args, ['may-go-live', SHA, '--live', '111111111111'], 'live is never called a test copy');
  assert.ok(!asked(undefined).args.includes('--test-copy'), 'nor is a copy nobody has checked');
  assert.match(asked(false).env.STAPLE_GH_READ, /gh-read\.mjs$/);
  const no = () => { throw Object.assign(new Error('exit 1'), { stdout: 'REFUSED\n  - PR 5 takes the careful route', stderr: '' }); };
  assert.throws(() => askMayGoLive({ sha: SHA, oldVersion: OLD, live: false }, no), /nothing changed:\nREFUSED\n {2}- PR 5 takes the careful route/);
  assert.throws(() => askMayGoLive({ sha: SHA, oldVersion: '2026.1.0', live: false }, () => 'yes'), /does not say which commit is running/);
  const main = readFileSync(new URL('./staple-swap.mjs', import.meta.url), 'utf8').split('async function main()')[1];
  const at = s => { const i = main.indexOf(s); assert.ok(i > 0, s); return i; };
  assert.ok(at('askMayGoLive(') < Math.min(at('buildNext('), at('run(o.stop)'), at("o['dry-run']")), 'it is asked before anything is built, stopped or switched');
});

// A made-up home whose own settings name a port. Nothing here is a real install.
const homeOn = (root, name, config) => {
  const instance = join(root, name, '.paperclip', 'instances', 'default');
  mkdirSync(instance, { recursive: true });
  if (config !== undefined) writeFileSync(join(instance, 'config.json'), config);
  return join(root, name);
};

test('GH-604: live is known by its port however it is typed, by its home folder, and by the port in its settings', () => {
  const root = mkdtempSync(join(tmpdir(), 'swap-'));
  try {
    const copy = homeOn(root, 'copy', '{"server":{"port":3200}}'), live = homeOn(root, 'live', '{"server":{"port":3100}}');
    assert.equal(isLive({ home: copy, port: '3200' }), false);
    for (const port of ['3100', '03100', 3100]) assert.equal(isLive({ home: copy, port }), true, String(port));
    assert.equal(isLive({ home: live, port: '3200' }), true, "live's own home with the wrong port");
    assert.equal(isLive({ home: '/home/paperclip', port: '3200' }), true);
    assert.equal(isLive({ home: copy, port: '3200' }, copy), true, "live's home is live whatever its settings say");
    for (const [name, config] of [['none'], ['broken', '{'], ['silent', '{}'], ['empty', '{"server":{"port":null}}']]) assert.equal(isLive({ home: homeOn(root, name, config), port: '3200' }), true, `${name}: not known is not a test copy`);
    const script = fileURLToPath(new URL('./staple-swap.mjs', import.meta.url));
    for (const command of ['swap', 'back']) for (const [home, port, said] of [[live, '3200', /this is live/], [copy, '03100', /this is live/], [copy, '3200', /pc/]]) {
      const r = spawnSync(process.execPath, [script, command, '--home', home, '--port', port, '--start', 'never-run', '--stop', 'never-run', '--key-file', 'never-read'], { encoding: 'utf8', env: { ...process.env, HOME: home } });
      assert.equal(r.status, 1);
      assert.match(r.stderr, said, `${command} ${port}`);
      if (port === '3200' && home === copy) assert.doesNotMatch(r.stderr, /this is live/, 'the test copy gets past this check');
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('GH-604: a changed skill that ships is refused by name, and an ordinary page is passed over', () => {
  for (const path of ['app/skills/agentmail/SKILL.md', 'app/server/src/onboarding-assets/ceo/AGENTS.md']) assert.throws(() => builtFrom(list('app/server/src/a.ts', path), OLD, SHA), /words that ship in the build.*full installer/, path);
  assert.ok(builtFrom(list('app/server/src/a.ts', 'app/doc/x.md', 'app/server/src/modules/README.md'), OLD, SHA).built.size);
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

test('the rule calls nothing quick that this install cannot put in, for every file in the app', () => {
  const issue = { number: 9, state: 'open', labels: [{ name: 'type:feature' }, { name: 'risk:normal' }], body: '' };
  const files = execFileSync('git', ['ls-files', 'app'], { cwd: join(fileURLToPath(import.meta.url), '..', '..'), encoding: 'utf8', maxBuffer: 1e8 }).split('\n').filter(Boolean);
  const quick = files.filter(file => routeOf({ files: [file], issue }).route === 'quick');
  for (const file of quick) assert.doesNotThrow(() => builtFrom(list(file), OLD, SHA), file);
  assert.ok(quick.length > 500, `only ${quick.length} files are quick, so this looked at too little`);
  for (const file of ['app/packages/shared/src/index.ts', 'app/cli/src/index.ts', 'app/scripts/x.mjs', 'app/server/src/types/express.d.ts']) {
    assert.match(routeOf({ files: ['app/server/src/a.ts', file], issue }).why.join(), /can't put in by itself/, file);
  }
  assert.throws(() => builtFrom(list('app/server/src/types/express.d.ts'), OLD, SHA), /full installer/);
  assert.equal(routeOf({ files: ['app/ui/src/vite-env.d.ts'], issue }).route, 'quick', 'the screens are built as one');
  // A test's own helper is in no build, so beside ordinary code it stops neither of them.
  const helper = ['app/server/src/a.ts', 'app/server/src/__tests__/helpers/x.ts'];
  assert.equal(routeOf({ files: helper, issue }).route, 'quick');
  assert.ok(builtFrom(list(...helper), OLD, SHA).built.size);
});

test('live needs its own key, token and, to go back, the owner\'s yes; a test copy needs none of it', () => {
  const live = { live: true, home: '/home/paperclip', port: '3100', keyFile: 'k', token: 't' };
  assert.equal(liveNeeds({ command: 'swap', live: false, home: '/x', port: '3200' }), null);
  assert.equal(liveNeeds({ ...live, command: 'swap' }), null);
  assert.throws(() => liveNeeds({ ...live, command: 'swap', port: '3200' }), /not by another/);
  assert.throws(() => liveNeeds({ ...live, command: 'swap', home: '/home/staple-test' }), /not by another/);
  assert.throws(() => liveNeeds({ ...live, command: 'swap', keyFile: undefined }), /--key-file/);
  assert.throws(() => liveNeeds({ ...live, command: 'swap', token: '' }), /GitHub token/);
  assert.throws(() => liveNeeds({ ...live, command: 'back' }), /owner's yes/);
  assert.equal(liveNeeds({ ...live, command: 'back', token: '', ownerYes: ' "put it back", Mack chat, 02:00Z ' }), '"put it back", Mack chat, 02:00Z');
});

test('live gets the 300 seconds the full installer gives it, on the way in and on the way back', () => {
  assert.equal(startWait(true), 300);
  assert.equal(startWait(false), 90);
  const script = readFileSync(new URL('./staple-swap.mjs', import.meta.url), 'utf8');
  assert.equal(script.match(/healthy\(o\.port, versionOf\((?:target|running)\), startWait\(live\)\)/g)?.length, 2);
  assert.equal(script.match(/healthy\(o\.port,/g).length, 2, 'no wait for health goes round startWait');
});

