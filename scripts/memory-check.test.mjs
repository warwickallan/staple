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
    'warn alpha.md live-state',        // "Next step"
    'warn beta.md duplicate',          // description nearly the same as alpha's
    'warn beta.md live-state',         // "awaiting" (the date on the same line doesn't count)
    'warn odd-type.md type',           // "gossip"
    'warn stray.md index',             // never mentioned in MEMORY.md
    // twin.md "Seen on 13 Dec" is a bare date: no longer a warning
  ].sort());
  assert.equal(r.errors, 6);
  assert.equal(r.warnings, 6);
});

test('exit code: 1 only on errors, 0 on warnings or a clean pass, 2 on bad usage', () => {
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  const clean = run(fixture('clean'), '--today', TODAY);
  assert.equal(clean.status, 0);
  assert.match(clean.stdout, /^memory-check: PASS {2}4 files, 0 errors, 0 warnings/);
  const faulty = run(fixture('faulty'), '--today', TODAY);
  assert.equal(faulty.status, 1);
  assert.match(faulty.stdout, /^memory-check: FAIL {2}9 files, 6 errors, 6 warnings/);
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

// PR 99 review (nice-to-have) & #71 follow-up: live state is "pending", "awaiting", "waiting on", "next step(s)" and "TODO". Dates never warn.
test('live words ("pending", "awaiting", "waiting on", "next step(s)", "TODO") warn; dates and partial words never do', () => {
  const dated = [
    'Seen on 13 Dec.', 'Deploy on 13 Dec: tonight.', 'Note: deploy 2026-12-13.', 'Check again (13 Dec).',
    '- Owner-only rule (Warwick, 13 Dec): only the owner tells Warwick.', 'On Dec 13th we agreed.', '13 December: x',
  ];
  const live = ['Status: pending.', 'Awaiting review.', 'Waiting on Marley.', 'Next step: ask the owner.',
    'Next steps are on the card.', 'TODO: move this to the card.', 'todo: lowercase still matches.',
    'Deploy on 13 Dec, pending sign-off.'];
  const body = (lines) => lines.join('\n');
  for (const [lines, expected] of [[dated, []], [live, live.map(() => 'warn a.md live-state')]]) {
    const dir = tmp({ 'MEMORY.md': '- [A](a.md): example\n', 'a.md': fact('A', 'An example', 'user', body(lines)) });
    try {
      // With today set to the date in the text, and with no today at all: the result is the same.
      assert.deepEqual(rules(checkMemory(dir, { today: TODAY })), expected);
      assert.deepEqual(rules(checkMemory(dir)), expected);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  for (const s of ['pendingly', 'next stepping stone', 'awaitingly', 'TODOs', 'myTODO', 'pseudocode', 'waiting onward']) {
    const dir = tmp({ 'MEMORY.md': '- [A](a.md): example\n', 'a.md': fact('A', 'An example', 'user', s) });
    try { assert.equal(checkMemory(dir).result, 'PASS', s); } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test('TODO and waiting on do not trigger inside code fences, inline code, or > quoted lines', () => {
  const body = [
    'Inline `TODO` and `waiting on` are ignored.',
    '> TODO: quoted note',
    '  > waiting on someone in an indented quote',
    '>> TODO: nested quote',
    '```',
    'TODO: inside backtick fence',
    'waiting on fence example',
    '```',
    '~~~',
    'TODO: inside tilde fence',
    '~~~',
  ].join('\n');
  const dir = tmp({
    'MEMORY.md': '- [A](a.md): example\n> TODO: quoted in index\n',
    'a.md': fact('A', 'An example', 'user', body),
  });
  try {
    const r = checkMemory(dir, { today: TODAY });
    assert.equal(r.result, 'PASS');
    assert.deepEqual(r.findings, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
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