import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkMemory, fieldOf, formatReport, linksIn, parseFrontmatter, similarity, todayPatterns, withoutProvenance } from './memory-check.mjs';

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
    'warn alpha.md live-state',        // "Next step"
    'warn beta.md duplicate',          // description nearly the same as alpha's
    'warn beta.md live-state',         // "awaiting" and today's date on one line
    'warn odd-type.md type',           // "gossip"
    'warn stray.md index',             // never mentioned in MEMORY.md
    'warn twin.md live-state',         // "13 Dec"
  ].sort());
  assert.equal(r.errors, 6);
  assert.equal(r.warnings, 7);
});

test('exit code: 1 only on errors, 0 on warnings or a clean pass, 2 on bad usage', () => {
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  const clean = run(fixture('clean'), '--today', TODAY);
  assert.equal(clean.status, 0);
  assert.match(clean.stdout, /^memory-check: PASS {2}4 files, 0 errors, 0 warnings/);
  const faulty = run(fixture('faulty'), '--today', TODAY);
  assert.equal(faulty.status, 1);
  assert.match(faulty.stdout, /^memory-check: FAIL {2}9 files, 6 errors, 7 warnings/);
  const dir = tmp({ 'MEMORY.md': '- [A](a.md): pending item\n', 'a.md': fact('A', 'An example') });
  try {
    const warnOnly = run(dir, '--today', TODAY, '--json');
    assert.equal(warnOnly.status, 0);
    const json = JSON.parse(warnOnly.stdout);
    assert.equal(json.result, 'WARN');
    assert.deepEqual(json.findings.map(f => f.rule), ['live-state']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  assert.equal(run().status, 2);
  assert.equal(run(fixture('clean'), '--today', '13-12-2026').status, 2);
});

test('a missing MEMORY.md is an error, and then no fact is reported as missing from it', () => {
  const dir = tmp({ 'a.md': fact('A', 'An example') });
  try {
    const r = checkMemory(dir, { today: TODAY });
    assert.deepEqual(rules(r), ['error MEMORY.md index']);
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

test("today's date is recognised in ISO and written forms, other dates are not", () => {
  const hit = (s) => todayPatterns(TODAY).some(r => r.test(s));
  for (const s of ['on 2026-12-13', 'on 13 Dec 2026', 'on 13 December', 'on Dec 13th']) assert.ok(hit(s), s);
  for (const s of ['on 2026-12-12', 'on 3 Dec', 'on 13 Nov', 'build 113 decisions', '13 decisions made']) assert.ok(!hit(s), s);
});

// Marley, 13 Dec: a date in brackets after a name is provenance, not live state.
test("a provenance date in brackets after a name isn't live state; other dates on the line still are", () => {
  const live = todayPatterns(TODAY);
  const flagged = (s) => live.some(r => r.test(withoutProvenance(s, live)));
  assert.ok(!flagged('- Owner-only rule (Warwick, 13 Dec): only the owner tells Warwick.'));
  assert.ok(!flagged('Agreed (Marley, 2026-12-13).'));
  assert.ok(!flagged('Seen twice (Mack Smith, 13 December 2026).'));
  assert.ok(flagged('Deploy on 13 Dec (Warwick, 13 Dec).'), 'a bare date elsewhere still counts');
  assert.ok(flagged('Check again (13 Dec).'), 'a date in brackets with no name is not provenance');
  assert.ok(flagged('Check again (today, 13 Dec).'), 'a lower-case word is not a name');
  const dir = tmp({ 'MEMORY.md': '- [A](a.md): a rule (Warwick, 13 Dec)\n', 'a.md': fact('A', 'An example', 'user', 'Agreed (Marley, 13 Dec).') });
  try { assert.equal(checkMemory(dir, { today: TODAY }).result, 'PASS'); } finally { rmSync(dir, { recursive: true, force: true }); }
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

// Marley's pilot, 13 Dec, finding 2: a line that opens with the date and a colon is provenance.
test('a line that opens with a date and a colon is provenance; a date later in the line is not', () => {
  const live = todayPatterns(TODAY);
  const flagged = (s) => live.some(r => r.test(withoutProvenance(s, live)));
  for (const s of ['13 Dec: Warwick set the rule.', '- 13 Dec 2026: done.', '- **2026-12-13:** agreed.', '1. Sun 13 Dec: noted.', '13 December: x']) assert.ok(!flagged(s), s);
  for (const s of ['Deploy on 13 Dec: tonight.', 'Note: deploy 13 Dec.', '- Next run 2026-12-13: book it.']) assert.ok(flagged(s), s);
});

test('near-duplicate descriptions use word overlap, and the report names file and line', () => {
  assert.ok(similarity('The service listens on port 8080', 'the service listens on port 8080.') === 1);
  assert.ok(similarity('Green tea in the afternoon', 'Run the tests before commit') < 0.85);
  const text = formatReport(checkMemory(fixture('faulty'), { today: TODAY }));
  assert.match(text, /^ERROR alpha\.md:6 {2}\[link\] broken \[\[missing-note\]\]$/m);
  assert.match(text, /^WARN {2}stray\.md {2}\[index\] not mentioned in MEMORY\.md$/m);
});