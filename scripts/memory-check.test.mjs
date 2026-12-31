import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkMemory, fieldOf, formatReport, linksIn, parseFrontmatter, similarity } from './memory-check.mjs';

// Fixtures are made-up memory folders: no real agent memory.
const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name) => join(here, 'fixtures', 'memory-check', name);
const script = join(here, 'memory-check.mjs');
const TODAY = '2026-12-13';
const rules = (r) => r.findings.map(f => `${f.level} ${f.file} ${f.rule}`).sort();

function tmp(files) {
  const dir = mkdtempSync(join(tmpdir(), 'memory-check-'));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}
const fact = (name, description, type = 'user', body = 'Plain text.') => `---\nname: ${name}\ndescription: ${description}\ntype: ${type}\n---\n${body}\n`;

test('a clean folder passes with no findings; code blocks and inline code are ignored', () => {
  const r = checkMemory(fixture('clean'), { today: TODAY });
  assert.equal(r.result, 'PASS');
  assert.deepEqual(r.findings, []);
  assert.equal(r.files, 4);
});

test('the faulty folder reports every planted fault, at the right level', () => {
  const r = checkMemory(fixture('faulty'), { today: TODAY });
  assert.equal(r.result, 'FAIL');
  assert.deepEqual(rules(r), [
    'error MEMORY.md link',            // gone.md
    'error alpha.md link',             // [[missing-note]]
    'error alpha.md link',             // nowhere/file.md
    'error gamma.md duplicate',        // same name as alpha
    'error half.md frontmatter',       // no description
    'error no-front.md frontmatter',   // no frontmatter at all
    'warn MEMORY.md index-line',       // over 150 characters
    'warn beta.md duplicate',          // description nearly the same as alpha's
    'warn odd-type.md type',           // "gossip"
    'warn stray.md index',             // never mentioned in MEMORY.md
    // twin.md "Seen on 13 Dec" is a bare date: no longer a warning
  ].sort());
  assert.equal(r.errors, 6);
  assert.equal(r.warnings, 4);
});

test('exit code: 1 only on errors, 0 on warnings or a clean pass, 2 on bad usage', () => {
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  const clean = run(fixture('clean'), '--today', TODAY);
  assert.equal(clean.status, 0);
  assert.match(clean.stdout, /^memory-check: PASS {2}4 files, 0 errors, 0 warnings/);
  const faulty = run(fixture('faulty'), '--today', TODAY);
  assert.equal(faulty.status, 1);
  assert.match(faulty.stdout, /^memory-check: FAIL {2}9 files, 6 errors, 4 warnings/);
  const dir = tmp({ 'MEMORY.md': '- [A](a.md): example\n', 'a.md': fact('A', 'An example', 'gossip') });
  try {
    const warnOnly = run(dir, '--today', TODAY, '--json');
    assert.equal(warnOnly.status, 0);
    const json = JSON.parse(warnOnly.stdout);
    assert.equal(json.result, 'WARN');
    assert.deepEqual(json.findings.map(f => f.rule), ['type']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  assert.equal(run().status, 2);
  assert.equal(run(fixture('clean'), '--today', '13-12-2026').status, 2);
});

test('a missing MEMORY.md is an error, and then no fact is reported as missing from it', () => {
  const dir = tmp({ 'a.md': fact('A', 'An example') });
  try {
    const r = checkMemory(dir, { today: TODAY });
    assert.deepEqual(rules(r), ['error MEMORY.md no MEMORY.md here']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a nested MEMORY.md is read as an index, not as a fact without frontmatter', () => {
  const dir = tmp({ 'MEMORY.md': '- [A](a.md): example\n- [Sub](sub/MEMORY.md): a nested index\n', 'a.md': fact('A', 'An example') });
  try {
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'sub', 'MEMORY.md'), '- [B](b.md): example\n');
    writeFileSync(join(dir, 'sub', 'b.md'), fact('B', 'Another example about a different thing'));
    assert.equal(checkMemory(dir, { today: TODAY }).result, 'PASS');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('wiki links resolve by file name or by a fact name; URLs and anchors are not file links', () => {
  const dir = tmp({
    'MEMORY.md': '- [[a]] and [[Second fact]] and [[a#part|alias]] and [site](https://example.com) and [top](#top)\n',
    'a.md': fact('A', 'An example'),
    'b.md': fact('Second fact', 'Another example about something else entirely'),
  });
  try { assert.equal(checkMemory(dir, { today: TODAY }).result, 'PASS'); } finally { rmSync(dir, { recursive: true, force: true }); }
  assert.deepEqual(linksIn('see [x](mailto:a@b.c) and ![img](pic.png) and [y](notes/y.md#h)'), [{ kind: 'file', target: 'notes/y.md#h' }]);
});

test('frontmatter: quoted values, continuation lines, unclosed blocks and repeated keys', () => {
  assert.deepEqual(parseFrontmatter('---\nname: "A"\ndescription: one\n  two\ntype: user\n---\nbody').fields, { name: 'A', description: 'one two', type: 'user' });
  assert.equal(parseFrontmatter('---\nname: A\n').reason, 'frontmatter is not closed');
  assert.match(parseFrontmatter('---\nname: A\nname: B\n---\n').reason, /appears twice/);
  assert.equal(parseFrontmatter('no fence').reason, 'no frontmatter');
});

// Marley's pilot, 13 Dec, finding 1 (material): Claude Code memory nests the type under metadata:.
test('type may sit under metadata:, as Claude Code memory writes it; a missing type is still an error', () => {
  const fm = parseFrontmatter('---\nname: A\ndescription: x\nmetadata:\n  type: feedback\n  origin: example\n---\n');
  assert.deepEqual(fm.fields.metadata, { type: 'feedback', origin: 'example' });
  assert.equal(fieldOf(fm.fields, 'type'), 'feedback');
  assert.equal(fieldOf({ type: 'user', metadata: { type: 'feedback' } }, 'type'), 'user', 'top level wins');
  const dir = tmp({
    'MEMORY.md': '- [A](a.md) [B](b.md) [C](c.md)\n',
    'a.md': '---\nname: A\ndescription: First example\nmetadata:\n  type: feedback\n---\nText.\n',
    'b.md': '---\nname: B\ndescription: Second different example\nmetadata:\n  origin: example\n---\nText.\n',
    'c.md': '---\nname: C\ndescription: Third unrelated sample\nmetadata:\n  type: gossip\n---\nText.\n',
  });
  try { assert.deepEqual(rules(checkMemory(dir, { today: TODAY })), ['error b.md frontmatter', 'warn c.md type']); }
  finally { rmSync(dir, { recursive: true, force: true }); }
  assert.match(parseFrontmatter('---\nmetadata:\n  type: a\n  type: b\n---\n').reason, /metadata\.type" appears twice/);
});

// Gravity, PR 99: name and description go through fieldOf, so a nested map never crashes the checker or matches.
test('a name written as a nested map is a missing name, not a crash; a name under metadata: still counts for duplicates', () => {
  const dir = tmp({
    'MEMORY.md': '- [A](a.md) [D](d.md) [E](e.md)\n',
    // name: with nested lines is a map. Before the fix: TypeError (name.trim is not a function).
    'a.md': '---\nname:\n  first: Alpha\ndescription: The first sample fact about apples\ntype: user\n---\nText.\n',
    // the name under metadata: is still the fact's name, so a clash with it is a real duplicate.
    'd.md': '---\ndescription: Notes about deployment windows\ntype: project\nmetadata:\n  name: Shared\n---\nText.\n',
    'e.md': '---\nname: shared\ndescription: Something unrelated about lunch\ntype: user\n---\nText.\n',
  });
  try { assert.deepEqual(rules(checkMemory(dir, { today: TODAY })), ['error a.md frontmatter', 'error e.md duplicate']); }
  finally { rmSync(dir, { recursive: true, force: true }); }
});

test('descriptions written as nested maps are missing, not compared as near-duplicates', () => {
  const dir = tmp({
    'MEMORY.md': '- [B](b.md) [C](c.md)\n',
    // Before the fix: both maps were compared as objects and reported as near-duplicates.
    'b.md': '---\nname: B\ndescription:\n  short: one thing\ntype: user\n---\nText.\n',
    'c.md': '---\nname: C\ndescription:\n  short: something else entirely\ntype: user\n---\nText.\n',
  });
  try { assert.deepEqual(rules(checkMemory(dir, { today: TODAY })), ['error b.md frontmatter', 'error c.md frontmatter']); }
  finally { rmSync(dir, { recursive: true, force: true }); }
});

test('near-duplicate descriptions use word overlap, and the report names file and line', () => {
  assert.ok(similarity('The service listens on port 8080', 'the service listens on port 8080.') === 1);
  assert.ok(similarity('Green tea in the afternoon', 'Run the tests before commit') < 0.85);
  const text = formatReport(checkMemory(fixture('faulty'), { today: TODAY }));
  assert.match(text, /^ERROR alpha\.md:6 {2}\[link\] broken \[\[missing-note\]\]$/m);
  assert.match(text, /^WARN {2}stray\.md {2}\[index\] not mentioned in MEMORY\.md$/m);
});

test('words like "pending" or "next step" are not a finding (the live-state rule is gone)', () => {
  const dir = tmp({ 'MEMORY.md': '- [A](a.md): pending, waiting on the next step\n', 'a.md': fact('A', 'An example', 'user', 'TODO: awaiting review.') });
  try { assert.deepEqual(checkMemory(dir).findings, []); } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('second indexes that MEMORY.md links to are followed; only MEMORY.md has a line limit', () => {
  const long = 'x'.repeat(200);
  const dir = tmp({
    'MEMORY.md': '- [Infra](INDEX-INFRA.md): machines\n- [Build](build/INDEX.md): building\n',
    'INDEX-INFRA.md': `- [A](a.md): ${long}\n- [More](INDEX-MORE.md)\n`,
    'INDEX-MORE.md': '- [B](b.md)\n',
    'INDEX-ORPHAN.md': '- [C](c.md)\n',
    'a.md': fact('A', 'An example'),
    'b.md': fact('B', 'Another example about a different thing'),
    'c.md': fact('C', 'Third sample on some other subject'),
  });
  try {
    mkdirSync(join(dir, 'build'));
    writeFileSync(join(dir, 'build', 'INDEX.md'), '- [D](d.md)\n');
    writeFileSync(join(dir, 'build', 'd.md'), fact('D', 'Fourth note concerning lunch'));
    // An index nothing links to is an ordinary file, so it and the note only it names are still reported.
    assert.deepEqual(rules(checkMemory(dir)), ['error INDEX-ORPHAN.md frontmatter', 'warn INDEX-ORPHAN.md index', 'warn c.md index']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('archive folders are not checked, and a link into one still resolves', () => {
  const dir = tmp({ 'MEMORY.md': '- [A](a.md) [old](archive-fusion/old.md)\n', 'a.md': fact('A', 'An example', 'user', 'See [[old]].') });
  try {
    mkdirSync(join(dir, 'archive-fusion'));
    writeFileSync(join(dir, 'archive-fusion', 'old.md'), 'no frontmatter, [[gone]]\n');
    const r = checkMemory(dir);
    assert.deepEqual(r.findings, []);
    assert.equal(r.files, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
