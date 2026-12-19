import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkVault, isValidDate, parseFrontmatter } from './brain-check.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, 'brain-check.mjs');

function makeVault(files) {
  const dir = mkdtempSync(join(tmpdir(), 'brain-check-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

function runCli(...args) {
  return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
}

function rawDoc({ source = 'https://example.com/item', captured = '2026-12-19', kind = 'article', body = 'Raw notes.\n' } = {}) {
  return `---\nsource: ${source}\ncaptured: ${captured}\nkind: ${kind}\n---\n${body}`;
}

function wikiDoc({
  kind = 'concept',
  aliases = '[]',
  sources = '["[[raw/2026-12-19-first]]"]',
  updated = '2026-12-19',
  body = '## Facts\n- Key fact [[raw/2026-12-19-first]]\n',
} = {}) {
  return `---\nkind: ${kind}\naliases: ${aliases}\nsources: ${sources}\nupdated: ${updated}\n---\n${body}`;
}

function reviewDoc({
  action = 'create',
  target = '[[wiki/alpha]]',
  sources = '["[[raw/2026-12-19-first]]"]',
  tier = 'normal',
  body = 'Review details.\n',
} = {}) {
  return `---\naction: ${action}\ntarget: ${target}\nsources: ${sources}\ntier: ${tier}\n---\n${body}`;
}

function snapshotTree(root) {
  const out = {};
  const walk = (d, prefix = '') => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      const abs = join(d, e.name);
      if (e.isDirectory()) walk(abs, rel);
      else out[rel] = readFileSync(abs, 'utf8');
    }
  };
  walk(root);
  return out;
}

test('valid vault passes via API and CLI (exit 0) across all allowed kinds, actions, tiers, and alias links', () => {
  const dir = makeVault({
    'Brain/README.md': 'Ignored top-level Brain doc.\n',
    'Brain/raw/2026-12-19-first.md': rawDoc({ kind: 'video' }),
    'Brain/raw/2026-12-19-second.md': rawDoc({ kind: 'paper' }),
    'Brain/raw/2026-12-19-third.md': rawDoc({ kind: 'post' }),
    'Brain/raw/2026-12-19-fourth.md': rawDoc({ kind: 'note' }),
    'Brain/raw/2026-12-19-fifth.md': rawDoc({ kind: 'article' }),
    'Brain/wiki/alpha.md': wikiDoc({
      kind: 'concept',
      aliases: '[alpha-alias, "Alpha One"]',
      sources: '\n  - "[[raw/2026-12-19-first]]"\n  - raw/2026-12-19-second.md',
      body: [
        'See [[wiki/beta]] and [[wiki/beta-nick#Details|Beta]].',
        '',
        '## Facts',
        '- Supports `inline` code and ends with citation [[raw/2026-12-19-first]]',
        '* Another bullet with display text [[raw/2026-12-19-second|Paper]]',
        '',
        '### Sub-facts',
        '- Nested under Facts still ends with citation [[raw/2026-12-19-first]]',
        '',
        '```md',
        '- Uncited bullet inside fenced code block is ignored',
        '[[wiki/does-not-exist]]',
        '```',
        '',
        '## Notes',
        '- Bullets outside Facts do not need a raw link.',
        '',
      ].join('\n'),
    }),
    'Brain/wiki/beta.md': wikiDoc({
      kind: 'organisation',
      aliases: '[beta-nick]',
      sources: '[2026-12-19-first]',
      body: 'Links back to [[wiki/alpha-alias]] and `[[wiki/ignored-inline]]`.\n',
    }),
    'Brain/review/2026-12-19-add-alpha.md': reviewDoc({ action: 'create', tier: 'small' }),
    'Brain/review/2026-12-19-merge-beta.md': reviewDoc({
      action: 'contradiction',
      tier: 'normal',
      sources: '\n  - "[[raw/2026-12-19-first]]"',
    }),
  });
  try {
    const r = checkVault(dir);
    assert.equal(r.result, 'PASS');
    assert.deepEqual(r.findings, []);
    assert.equal(r.files, 9);

    const cli = runCli(dir);
    assert.equal(cli.status, 0);
    assert.match(cli.stdout, /^brain-check: PASS {2}9 files, 0 errors/);

    const jsonCli = runCli(dir, '--json');
    assert.equal(jsonCli.status, 0);
    assert.equal(JSON.parse(jsonCli.stdout).result, 'PASS');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI usage errors exit 2', () => {
  assert.equal(runCli().status, 2);
  assert.equal(runCli('--bogus').status, 2);
  assert.equal(runCli(join(tmpdir(), 'definitely-missing-brain-vault-xyz')).status, 2);
});

test('filename rules enforce YYYY-MM-DD-<slug>.md for raw/review and <slug>.md for wiki', () => {
  const dir = makeVault({
    'Brain/raw/no-date.md': rawDoc(),
    'Brain/raw/2026-02-30-bad-date.md': rawDoc(),
    'Brain/raw/2026-12-19-Bad_Slug.md': rawDoc(),
    'Brain/raw/sub/2026-12-19-nested.md': rawDoc(),
    'Brain/wiki/BadSlug.md': wikiDoc({ sources: '["[[raw/2026-12-19-valid]]"]' }),
    'Brain/wiki/has_underscore.md': wikiDoc({ sources: '["[[raw/2026-12-19-valid]]"]' }),
    'Brain/wiki/sub/nested.md': wikiDoc({ sources: '["[[raw/2026-12-19-valid]]"]' }),
    'Brain/review/no-date-review.md': reviewDoc(),
    'Brain/review/2026-12-19-UPPER.md': reviewDoc(),
    'Brain/raw/2026-12-19-valid.md': rawDoc(),
  });
  try {
    const cli = runCli(dir);
    assert.equal(cli.status, 1);
    const r = checkVault(dir);
    const filenameErrors = r.findings.filter(f => f.rule === 'filename').map(f => f.file).sort();
    assert.deepEqual(filenameErrors, [
      'Brain/raw/2026-02-30-bad-date.md',
      'Brain/raw/2026-12-19-Bad_Slug.md',
      'Brain/raw/no-date.md',
      'Brain/raw/sub/2026-12-19-nested.md',
      'Brain/review/2026-12-19-UPPER.md',
      'Brain/review/no-date-review.md',
      'Brain/wiki/BadSlug.md',
      'Brain/wiki/has_underscore.md',
      'Brain/wiki/sub/nested.md',
    ]);
    assert.match(cli.stdout, /Brain\/raw\/no-date\.md.*\[filename\]/);
    assert.match(cli.stdout, /Brain\/wiki\/BadSlug\.md.*\[filename\]/);
    assert.match(cli.stdout, /Brain\/review\/no-date-review\.md.*\[filename\]/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('raw front matter rules check source, captured (YYYY-MM-DD), and kind', () => {
  const dir = makeVault({
    'Brain/raw/2026-12-19-no-fm.md': 'No frontmatter at all.\n',
    'Brain/raw/2026-12-19-missing-source.md': rawDoc({ source: '' }),
    'Brain/raw/2026-12-19-bad-date.md': rawDoc({ captured: '2026-13-01' }),
    'Brain/raw/2026-12-19-bad-kind.md': rawDoc({ kind: 'podcast' }),
  });
  try {
    const cli = runCli(dir);
    assert.equal(cli.status, 1);
    const r = checkVault(dir);
    assert.deepEqual(
      r.findings.map(f => `${f.file} ${f.rule}`).sort(),
      [
        'Brain/raw/2026-12-19-bad-date.md raw-frontmatter',
        'Brain/raw/2026-12-19-bad-kind.md raw-frontmatter',
        'Brain/raw/2026-12-19-missing-source.md raw-frontmatter',
        'Brain/raw/2026-12-19-no-fm.md frontmatter',
      ],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('wiki front matter rules check kind, updated, aliases list & uniqueness, and existing raw sources', () => {
  const dir = makeVault({
    'Brain/raw/2026-12-19-first.md': rawDoc(),
    'Brain/wiki/alpha.md': wikiDoc({ kind: 'concept', aliases: '[shared-alias]' }),
    'Brain/wiki/bad-kind.md': wikiDoc({ kind: 'project' }),
    'Brain/wiki/bad-updated.md': wikiDoc({ updated: 'not-a-date' }),
    'Brain/wiki/scalar-aliases.md': wikiDoc({ aliases: 'not-a-list' }),
    'Brain/wiki/slug-clash.md': wikiDoc({ aliases: '[Alpha]' }),
    'Brain/wiki/z-alias-clash.md': wikiDoc({ aliases: '[SHARED-ALIAS]' }),
    'Brain/wiki/empty-sources.md': wikiDoc({ sources: '[]' }),
    'Brain/wiki/missing-source.md': wikiDoc({ sources: '["[[raw/2026-12-19-ghost]]"]' }),
  });
  try {
    const cli = runCli(dir);
    assert.equal(cli.status, 1);
    const r = checkVault(dir);
    assert.deepEqual(
      r.findings.map(f => `${f.file} ${f.rule}`).sort(),
      [
        'Brain/wiki/bad-kind.md wiki-frontmatter',
        'Brain/wiki/bad-updated.md wiki-frontmatter',
        'Brain/wiki/empty-sources.md wiki-sources',
        'Brain/wiki/missing-source.md wiki-sources',
        'Brain/wiki/scalar-aliases.md wiki-aliases',
        'Brain/wiki/slug-clash.md wiki-aliases',
        'Brain/wiki/z-alias-clash.md wiki-aliases',
      ],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('wiki body rules check Facts bullets end with [[raw/<file>]] and [[wiki/<slug>]] links resolve', () => {
  const dir = makeVault({
    'Brain/raw/2026-12-19-first.md': rawDoc(),
    'Brain/wiki/target.md': wikiDoc({ aliases: '[known-alias]' }),
    'Brain/wiki/broken-facts.md': wikiDoc({
      body: [
        '## Facts',
        '- Valid fact [[raw/2026-12-19-first]]',
        '- Missing citation entirely',
        '- Citation in `[[raw/2026-12-19-first]]` backticks only',
        '- Cites missing raw file [[raw/2026-12-19-nope]]',
        '## Other',
        '- Plain bullet outside Facts is fine',
      ].join('\n'),
    }),
    'Brain/wiki/broken-links.md': wikiDoc({
      body: [
        'Good links: [[wiki/target]] and [[wiki/known-alias]].',
        'Broken link: [[wiki/nowhere]].',
      ].join('\n'),
    }),
  });
  try {
    const cli = runCli(dir);
    assert.equal(cli.status, 1);
    const r = checkVault(dir);
    assert.deepEqual(
      r.findings.map(f => `${f.file} ${f.rule}`).sort(),
      [
        'Brain/wiki/broken-facts.md wiki-facts',
        'Brain/wiki/broken-facts.md wiki-facts',
        'Brain/wiki/broken-facts.md wiki-facts',
        'Brain/wiki/broken-links.md wiki-link',
      ],
    );
    assert.match(cli.stdout, /Brain\/wiki\/broken-facts\.md:\d+ {2}\[wiki-facts\]/);
    assert.match(cli.stdout, /Brain\/wiki\/broken-links\.md:\d+ {2}\[wiki-link\]/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('review front matter rules check action, target, sources, and tier', () => {
  const dir = makeVault({
    'Brain/review/2026-12-19-bad-action.md': reviewDoc({ action: 'delete' }),
    'Brain/review/2026-12-19-no-target.md': reviewDoc({ target: '' }),
    'Brain/review/2026-12-19-no-sources.md': reviewDoc({ sources: '[]' }),
    'Brain/review/2026-12-19-bad-tier.md': reviewDoc({ tier: 'huge' }),
  });
  try {
    const cli = runCli(dir);
    assert.equal(cli.status, 1);
    const r = checkVault(dir);
    assert.deepEqual(
      r.findings.map(f => `${f.file} ${f.rule}`).sort(),
      [
        'Brain/review/2026-12-19-bad-action.md review-frontmatter',
        'Brain/review/2026-12-19-bad-tier.md review-frontmatter',
        'Brain/review/2026-12-19-no-sources.md review-frontmatter',
        'Brain/review/2026-12-19-no-target.md review-frontmatter',
      ],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('as a git pre-commit hook, refuses commits editing or deleting a committed Brain/raw/ file while allowing new raw files', () => {
  const dir = makeVault({
    'Brain/raw/2026-12-19-first.md': rawDoc(),
    'Brain/wiki/alpha.md': wikiDoc(),
    'Brain/review/2026-12-19-add.md': reviewDoc(),
  });
  const git = (...args) => spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  try {
    assert.equal(git('init').status, 0);
    assert.equal(git('config', 'user.email', 'test@example.com').status, 0);
    assert.equal(git('config', 'user.name', 'Test User').status, 0);

    // Install pre-commit hook invoking brain-check.mjs
    const hookPath = join(dir, '.git', 'hooks', 'pre-commit');
    const nodePosix = process.execPath.replace(/\\/g, '/');
    const scriptPosix = script.replace(/\\/g, '/');
    writeFileSync(hookPath, `#!/bin/sh\nexec "${nodePosix}" "${scriptPosix}" .\n`, 'utf8');
    chmodSync(hookPath, 0o755);

    // Initial commit of valid vault succeeds
    assert.equal(git('add', '.').status, 0);
    const initial = git('commit', '-m', 'Initial vault');
    assert.equal(initial.status, 0, initial.stderr || initial.stdout);

    // Adding a brand-new raw file succeeds
    writeFileSync(join(dir, 'Brain', 'raw', '2026-12-20-second.md'), rawDoc({ captured: '2026-12-20' }), 'utf8');
    assert.equal(git('add', 'Brain/raw/2026-12-20-second.md').status, 0);
    const addNew = git('commit', '-m', 'Add second raw file');
    assert.equal(addNew.status, 0, addNew.stderr || addNew.stdout);

    // Editing a committed raw file is refused by pre-commit hook
    writeFileSync(join(dir, 'Brain', 'raw', '2026-12-19-first.md'), rawDoc({ body: 'Edited!\n' }), 'utf8');
    assert.equal(git('add', 'Brain/raw/2026-12-19-first.md').status, 0);
    const editCommit = git('commit', '-m', 'Try to edit raw file');
    assert.notEqual(editCommit.status, 0);
    assert.match(editCommit.stdout + editCommit.stderr, /Brain\/raw\/2026-12-19-first\.md.*\[raw-immutable\]/);

    // Restore edited file, then deleting a committed raw file is also refused by pre-commit hook
    execFileSync('git', ['-C', dir, 'reset', '--hard', 'HEAD'], { stdio: 'ignore' });
    assert.equal(git('rm', 'Brain/raw/2026-12-20-second.md').status, 0);
    const deleteCommit = git('commit', '-m', 'Try to delete raw file');
    assert.notEqual(deleteCommit.status, 0);
    assert.match(deleteCommit.stdout + deleteCommit.stderr, /Brain\/raw\/2026-12-20-second\.md.*\[raw-immutable\]/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reads only the given vault and writes nothing', () => {
  const dir = makeVault({
    'Brain/raw/2026-12-19-first.md': rawDoc(),
    'Brain/wiki/alpha.md': wikiDoc(),
  });
  try {
    const before = snapshotTree(dir);
    const res = runCli(dir);
    assert.equal(res.status, 0);
    const after = snapshotTree(dir);
    assert.deepEqual(after, before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('helpers: parseFrontmatter and isValidDate handle edge cases', () => {
  assert.equal(isValidDate('2026-02-28'), true);
  assert.equal(isValidDate('2024-02-29'), true);
  assert.equal(isValidDate('2026-02-29'), false);
  assert.equal(isValidDate('2026-13-01'), false);

  assert.equal(parseFrontmatter('---\na: 1\na: 2\n---\n').ok, false);
  assert.equal(parseFrontmatter('---\na: 1\n').ok, false);
  assert.deepEqual(
    parseFrontmatter('\uFEFF---\ntarget: [[wiki/foo]]\naliases: [a, "b, c"]\n---\nbody').fields,
    { target: '[[wiki/foo]]', aliases: ['a', 'b, c'] },
  );
});
