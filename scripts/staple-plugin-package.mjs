// Build the card-sync plugin package for a release, from that release's own source and its own plugin SDK (GH-199).
// The release installer does not carry plugin code, so a changed plugin is packaged here and installed on its own.
// Usage: node scripts/staple-plugin-package.mjs --sha <40-char release SHA> --source <unpacked repo at that SHA> --release <install dir of that release> --out <new dir>
// Writes <out>/<plugin>-g<sha12>.tgz, the unpacked <out>/package, and SHA256SUMS. Same inputs give the same bytes.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const NAME = 'github-card-sync';

/** The exact version and integrity the repo pins for a tool the plugin builds with. */
export function pinnedTool(lock, name) {
  const importer = lock.match(new RegExp(`\\n  packages/plugins/${NAME}:\\n([\\s\\S]*?)(?=\\n  \\S|\\n\\S)`))?.[1] ?? '';
  const version = importer.match(new RegExp(`\\n\\s+'?${name}'?:\\n\\s+specifier: .*\\n\\s+version: (\\d+\\.\\d+\\.\\d+)`))?.[1];
  assert.ok(version, `${name} is not pinned for the plugin`);
  const integrity = lock.match(new RegExp(`\\n  '?${name}@${version.replaceAll('.', '\\.')}'?:\\n\\s+resolution: \\{integrity: (\\S+)\\}`))?.[1];
  assert.ok(integrity, `${name}@${version} has no integrity in the lockfile`);
  return { version, integrity };
}

/** The release's SDK must come from the same commit as the source. */
export function assertSameRelease(sdk, sha) {
  assert.match(sha, /^[a-f0-9]{40}$/, 'SHA must be 40 characters');
  assert.equal(sdk.name, '@paperclipai/plugin-sdk');
  assert.ok(String(sdk.version).endsWith(`-staple.g${sha.slice(0, 12)}`), `Plugin SDK ${sdk.version} is not from ${sha.slice(0, 12)}`);
}

function main(argv) {
  const arg = name => { const i = argv.indexOf(`--${name}`); assert.ok(i >= 0 && argv[i + 1], `--${name} is required`); return argv[i + 1]; };
  const sha = arg('sha'), source = resolve(arg('source')), release = resolve(arg('release')), out = resolve(arg('out'));
  assert.ok(!existsSync(out), `${out} already exists`);
  const sdkDir = join(release, 'node_modules/@paperclipai/plugin-sdk');
  assertSameRelease(JSON.parse(readFileSync(join(sdkDir, 'package.json'), 'utf8')), sha);
  const run = (command, args, cwd) => execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
  const work = mkdtempSync(join(tmpdir(), 'staple-plugin-'));
  try {
    const build = join(work, 'build'), tools = join(work, 'tools');
    cpSync(join(source, 'app/packages/plugins', NAME), build, { recursive: true, filter: path => !/[\\/](node_modules|dist)$/.test(path) });
    mkdirSync(tools);
    const tool = pinnedTool(readFileSync(join(source, 'app/pnpm-lock.yaml'), 'utf8').replaceAll('\r\n', '\n'), 'esbuild');
    writeFileSync(join(tools, 'package.json'), '{"private":true,"name":"staple-plugin-tools","version":"1.0.0"}\n');
    run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--save-exact', `esbuild@${tool.version}`], tools);
    const got = JSON.parse(readFileSync(join(tools, 'package-lock.json'), 'utf8')).packages['node_modules/esbuild'];
    assert.equal(got.integrity, tool.integrity, 'esbuild does not match the integrity pinned in the lockfile');
    mkdirSync(join(build, 'node_modules/@paperclipai'), { recursive: true });
    symlinkSync(sdkDir, join(build, 'node_modules/@paperclipai/plugin-sdk'), 'dir');
    symlinkSync(join(tools, 'node_modules/esbuild'), join(build, 'node_modules/esbuild'), 'dir');
    run(process.execPath, ['esbuild.config.mjs'], build);

    // No dependencies: the SDK is bundled. Source maps hold this machine's folders, so they stay out.
    const stage = join(work, 'package'), manifest = JSON.parse(readFileSync(join(build, 'package.json'), 'utf8'));
    mkdirSync(join(stage, 'dist'), { recursive: true });
    for (const file of ['worker.js', 'manifest.js']) {
      const text = readFileSync(join(build, 'dist', file), 'utf8').replace(/\n\/\/# sourceMappingURL=.*\n?$/, '\n');
      writeFileSync(join(stage, 'dist', file), text);
    }
    cpSync(join(build, 'README.md'), join(stage, 'README.md'));
    const { name, version, type, files, paperclipPlugin, engines } = manifest;
    writeFileSync(join(stage, 'package.json'), JSON.stringify({ name, version, private: true, type, files, paperclipPlugin, engines, stapleRelease: sha }, null, 2) + '\n');
    run('npm', ['pack', '--ignore-scripts', '--pack-destination', work], stage);
    const packed = readdirSync(work).filter(file => file.endsWith('.tgz'));
    assert.equal(packed.length, 1);
    const archive = `${NAME}-g${sha.slice(0, 12)}.tgz`;
    mkdirSync(out, { recursive: true });
    cpSync(join(work, packed[0]), join(out, archive));
    run('tar', ['-C', out, '-xzf', join(out, archive)], out);
    const hash = createHash('sha256').update(readFileSync(join(out, archive))).digest('hex');
    writeFileSync(join(out, 'SHA256SUMS'), `${hash}  ${archive}\n`);
    console.log(`Built ${join(out, archive)}\nsha256 ${hash}\nesbuild ${tool.version}, SDK ${sdkDir}`);
  } finally { rmSync(work, { recursive: true, force: true }); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
