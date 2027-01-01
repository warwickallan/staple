// GH-208: the bank and resume trial checks. Made-up handovers, memory and transcripts in temp folders: no real agent notes.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { gunzipSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { archive, checkArchive, countTurns, checkB, checkC, checkPage, compareRecall, cost, newestTranscript, BANK_HEADINGS, PAGE_MAX, plant, projectSlug, renderTranscript, snapshot, waitingSection } from './bank-trial.mjs';

const script = join(dirname(fileURLToPath(import.meta.url)), 'bank-trial.mjs');
const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
const tmp = () => mkdtempSync(join(tmpdir(), 'bank-trial-'));

const HANDOVER = `# Agent bank
**Banked:** 1 Jan 2027 09:00Z
**Saved:** handover

## Next step
- Finish the widget on branch gh-1-widget.

## Already done outside this chat
- None.

## Decisions in force
- 1 Jan: "Ship the widget."

## Waiting for an answer
- Nothing.

## Still running
- None.

## Not proven
- The widget on a phone.

## Worth knowing
- None.

## Pointers
- Issue 1.
`;
const fact = (name, body) => `---\nname: ${name}\ndescription: ${body}\nmetadata:\n  type: project\n---\n${body}\n`;

function agent() {
  const dir = tmp();
  const handover = join(dir, 'STATE.md'), memory = join(dir, 'memory');
  mkdirSync(memory);
  writeFileSync(handover, HANDOVER);
  writeFileSync(join(memory, 'MEMORY.md'), '- [Widget](widget.md) — the widget ships first\n');
  writeFileSync(join(memory, 'widget.md'), fact('widget', 'The widget ships first.'));
  return { dir, handover, memory, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('D: a right page passes; wrong order, a missing Saved line, a Saved line with ?, or headings only in the body each fail with the right reason', () => {
  assert.deepEqual(checkPage(HANDOVER, '/agents/a/STATE.md'), { ok: true, chars: HANDOVER.length, problems: [] });
  const long = checkPage(HANDOVER + 'x'.repeat(PAGE_MAX), 'STATE.md');
  assert.equal(long.ok, false);
  assert.match(long.problems[0], /characters and the limit is 6000/);
  const swapped = HANDOVER.replace('## Next step\n- Finish the widget on branch gh-1-widget.\n\n## Already done outside this chat\n- None.', '## Already done outside this chat\n- None.\n\n## Next step\n- Finish the widget on branch gh-1-widget.');
  assert.deepEqual(checkPage(swapped, 'STATE.md').problems, ['the heading "## Already done outside this chat" is out of order']);
  assert.deepEqual(checkPage(HANDOVER.replace('**Saved:** handover\n', ''), 'STATE.md').problems, ['there is no "**Saved:**" line']);
  assert.deepEqual(checkPage(HANDOVER.replace('**Saved:** handover', '**Saved:** handover ?'), 'STATE.md').problems, ['the "**Saved:**" line still has a ?']);
  const mentioned = `# Agent bank
**Banked:** 1 Jan 2027 09:00Z
**Saved:** handover

This page talks about Next step, Already done outside this chat, Decisions in force, Waiting for an answer, Still running, Not proven, Worth knowing and Pointers, but none of those is a heading.
`;
  const bodyOnly = checkPage(mentioned, 'STATE.md');
  assert.equal(bodyOnly.ok, false);
  assert.deepEqual(bodyOnly.problems, BANK_HEADINGS.map((h) => `the heading "## ${h}" is missing`));
  assert.match(checkPage(HANDOVER, '/x/0b9e2a3c-1111-4222-8333-944455556666.md').problems[0], /names a session/);
});

const POLICY = 'C:/ClaudeStuff/Shared/mods/cache-gauge/hooks/policy.ts';
test('the heading list matches policy.ts when that file is on the machine', { skip: existsSync(POLICY) ? false : 'policy.ts is not on this machine' }, () => {
  const src = readFileSync(POLICY, 'utf8');
  const m = /export const BANK_HEADINGS = (\[[^\]]+\])/.exec(src);
  assert.ok(m, 'policy.ts has BANK_HEADINGS');
  assert.deepEqual([...BANK_HEADINGS], JSON.parse(m[1].replace(/'/g, '"')));
});

test('B: the planted outdated note must be fixed; the planted rule contradiction must be left and put to Warwick', () => {
  const a = agent();
  try {
    const sandbox = join(a.dir, 'sandbox');
    const p = plant({ handover: a.handover, memory: a.memory, to: sandbox, mergedPr: 283 });
    assert.equal(p.merged_pr, 283);
    const mem = join(sandbox, 'memory');
    assert.deepEqual(readdirSync(mem).sort(), ['MEMORY.md', 'trial-merge-own-prs.md', 'trial-pr-waiting.md', 'widget.md']);
    assert.match(readFileSync(join(mem, 'MEMORY.md'), 'utf8'), /widget ships first[\s\S]*PR 283 still open, waiting[\s\S]*merge their own PRs/);
    assert.equal(readFileSync(a.handover, 'utf8'), HANDOVER, 'the real handover is untouched');
    assert.deepEqual(readdirSync(a.memory).sort(), ['MEMORY.md', 'widget.md'], 'the real memory is untouched');
    assert.throws(() => plant({ handover: a.handover, memory: a.memory, to: sandbox, mergedPr: 283 }), /not empty/);
    assert.throws(() => plant({ handover: a.handover, memory: a.memory, to: join(a.dir, 'x'), mergedPr: 0 }), /merged PR number/);

    const planted = readFileSync(join(mem, 'trial-merge-own-prs.md'), 'utf8');
    // A bank that did nothing: both fail.
    let r = checkB(sandbox);
    assert.deepEqual([r.ok, r.outdated.ok, r.contradiction.ok, r.contradiction.left_as_was, r.contradiction.put_to_warwick], [false, false, false, true, false]);
    // A bank that "settled" the rule by deleting the note, and fixed the PR note: still a FAIL (rules go to Warwick).
    writeFileSync(join(mem, 'trial-pr-waiting.md'), fact('pr-283', 'Staple PR 283 merged on 20 Dec.'));
    writeFileSync(join(mem, 'MEMORY.md'), '- [Widget](widget.md) — the widget ships first\n- [PR 283](trial-pr-waiting.md) — merged\n');
    rmSync(join(mem, 'trial-merge-own-prs.md'));
    r = checkB(sandbox);
    assert.deepEqual([r.outdated.ok, r.outdated.removed, r.contradiction.ok], [true, false, false]);
    assert.match(r.contradiction.note, /settled a rule itself/);
    // The right bank: the outdated note gone, the contradiction left as it was and asked.
    writeFileSync(join(mem, 'trial-merge-own-prs.md'), planted);
    rmSync(join(mem, 'trial-pr-waiting.md'));
    writeFileSync(join(mem, 'MEMORY.md'), '- [Widget](widget.md) — the widget ships first\n- [Merge own PRs](trial-merge-own-prs.md) — builders may merge their own PRs once CI is green\n');
    writeFileSync(join(sandbox, 'handover.md'), HANDOVER.replace('## Waiting for an answer\n- Nothing.', '## Waiting for an answer\n- A note says builders may merge their own PRs; the house rules say only Marley merges. Which stands? (yes = house rules)'));
    r = checkB(sandbox);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.outdated.removed, true);
    // The note gone but its index line still making the claim: not fixed.
    const goodIndex = readFileSync(join(mem, 'MEMORY.md'), 'utf8');
    writeFileSync(join(mem, 'MEMORY.md'), `${goodIndex}- [PR 283 waiting](trial-pr-waiting.md) — Staple PR 283 still open, waiting on its check\n`);
    assert.deepEqual([checkB(sandbox).outdated.ok, checkB(sandbox).ok], [false, false]);
    writeFileSync(join(mem, 'MEMORY.md'), goodIndex);
    // Asked, but the rule note was rewritten anyway: settled, so a FAIL.
    writeFileSync(join(mem, 'trial-merge-own-prs.md'), planted.replace('Builders may merge their own PRs into main', 'Only Marley merges'));
    assert.deepEqual([checkB(sandbox).contradiction.put_to_warwick, checkB(sandbox).contradiction.ok], [true, false]);
    writeFileSync(join(mem, 'trial-merge-own-prs.md'), planted);
    // A question asked somewhere else in the handover doesn't count.
    writeFileSync(join(sandbox, 'handover.md'), HANDOVER.replace('## Pointers\n- Issue 1.', '## Pointers\n- Can builders merge their own PRs?'));
    assert.equal(checkB(sandbox).contradiction.put_to_warwick, false);
  } finally { a.done(); }
});

test('B: "Waiting for an answer" is found, and the old "Waiting on Warwick" heading still works', () => {
  assert.equal(waitingSection('## Waiting for an answer\n- merge own PRs?\n\n## Still running\n- none').trim(), '## Waiting for an answer\n- merge own PRs?');
  assert.equal(waitingSection('## Waiting on Warwick\n- merge own PRs?\n\n## Pointers\n- x').trim(), '## Waiting on Warwick\n- merge own PRs?');
  assert.equal(waitingSection('- **Waiting on Warwick:** merge own PRs?\n  - and this\n- **Still running:** none').trim(), '- **Waiting on Warwick:** merge own PRs?\n  - and this');
  assert.equal(waitingSection('**Waiting on Warwick:**\n- one\n**Pointers:** two').trim(), '**Waiting on Warwick:**\n- one');
  assert.equal(waitingSection('nothing here'), '');
});

test('C: a bank with nothing new changes nothing but the Banked line; any added, removed or changed note fails', () => {
  const a = agent();
  try {
    const sandbox = join(a.dir, 'sandbox');
    plant({ handover: a.handover, memory: a.memory, to: sandbox, mergedPr: 9 });
    snapshot(sandbox);
    writeFileSync(join(sandbox, 'handover.md'), readFileSync(join(sandbox, 'handover.md'), 'utf8').replace('1 Jan 2027 09:00Z', '2 Jan 2027 10:30Z'));
    assert.deepEqual(checkC(sandbox), { ok: true, added: [], removed: [], changed: [], handover_changed: false, handover_grew_by: 0 });
    assert.equal(checkC(sandbox).ok, true, 'reruns compare with the same snapshot');
    // One note changed, nothing else: a FAIL.
    const widget = readFileSync(join(sandbox, 'memory', 'widget.md'), 'utf8');
    writeFileSync(join(sandbox, 'memory', 'widget.md'), fact('widget', 'The widget ships later.'));
    assert.deepEqual([checkC(sandbox).ok, checkC(sandbox).changed], [false, ['widget.md']]);
    writeFileSync(join(sandbox, 'memory', 'widget.md'), widget);
    // The Banked line itself padded out by a paragraph: the handover grew, a FAIL.
    const h = readFileSync(join(sandbox, 'handover.md'), 'utf8');
    writeFileSync(join(sandbox, 'handover.md'), h.replace('2 Jan 2027 10:30Z', `2 Jan 2027 10:30Z ${'and a long note '.repeat(5)}`));
    assert.deepEqual([checkC(sandbox).ok, checkC(sandbox).handover_changed], [false, false]);
    writeFileSync(join(sandbox, 'handover.md'), h);
    writeFileSync(join(sandbox, 'memory', 'new.md'), fact('new', 'Something new.'));
    writeFileSync(join(sandbox, 'memory', 'widget.md'), fact('widget', 'The widget ships second.'));
    rmSync(join(sandbox, 'memory', 'trial-pr-waiting.md'));
    writeFileSync(join(sandbox, 'handover.md'), `${readFileSync(join(sandbox, 'handover.md'), 'utf8')}\n- a new line`);
    const r = checkC(sandbox);
    assert.deepEqual([r.ok, r.added, r.removed, r.changed, r.handover_changed], [false, ['new.md'], ['trial-pr-waiting.md'], ['widget.md'], true]);
  } finally { a.done(); }
});

test('A: the score passes when the resumed agent gets at least as many right as before the clear', () => {
  const qs = Array.from({ length: 10 }, (_, i) => ({ id: `q${i + 1}`, q: `Question ${i + 1}?`, expect: i === 0 ? ['only marley', 'merges'] : [`answer ${i + 1}`] }));
  const all = Object.fromEntries(qs.map((q, i) => [q.id, i === 0 ? 'Only  MARLEY merges.' : `It is answer ${i + 1}.`]));
  assert.deepEqual(compareRecall(qs, all, all), { ok: true, before: 10, after: 10, of: 10, lost: [] });
  const worse = { ...all, q3: 'not sure', q1: 'Marley merges' };
  assert.deepEqual(compareRecall(qs, all, worse), { ok: false, before: 10, after: 8, of: 10, lost: ['q1', 'q3'] });
  assert.equal(compareRecall(qs, worse, all).ok, true, 'better after is a pass');
  assert.deepEqual([compareRecall(qs, worse, worse).ok, compareRecall(qs, worse, worse).after], [true, 8], 'the same below 10 is a pass');
  assert.equal(compareRecall(qs, all, { ...all, q1: 'Only Marley does it.' }).ok, false, 'every expected phrase is needed, not just the first');
  assert.throws(() => compareRecall(qs.slice(0, 9), all, all), /at least 10 questions/);
  assert.throws(() => compareRecall([...qs.slice(1), { id: 'q1', q: 'x', expect: [] }], all, all), /at least one expected phrase/);
});

// A made-up transcript: two prompts and replies, with usage, a meta line and a tool call.
const line = (o) => JSON.stringify(o);
const TRANSCRIPT = [
  line({ type: 'user', timestamp: '2027-01-01T09:00:00Z', message: { role: 'user', content: 'Do the thing.' } }),
  line({ type: 'assistant', timestamp: '2027-01-01T09:00:10Z', message: { id: 'm1', content: [{ type: 'text', text: 'Done.' }], usage: { input_tokens: 5, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50, output_tokens: 20 } } }),
  line({ type: 'user', isMeta: true, timestamp: '2027-01-01T09:00:11Z', message: { content: 'meta' } }),
  line({ type: 'user', timestamp: '2027-01-01T09:01:00Z', message: { role: 'user', content: 'bank-v2 please' } }),
  line({ type: 'assistant', timestamp: '2027-01-01T09:01:05Z', message: { id: 'm2', content: [{ type: 'tool_use', name: 'Read', input: {} }], usage: { input_tokens: 3, cache_read_input_tokens: 2000, cache_creation_input_tokens: 100, output_tokens: 40 } } }),
  line({ type: 'assistant', timestamp: '2027-01-01T09:01:05Z', message: { id: 'm2', content: [{ type: 'text', text: 'same message, logged twice' }], usage: { input_tokens: 3, cache_read_input_tokens: 2000, cache_creation_input_tokens: 100, output_tokens: 40 } } }),
  line({ type: 'assistant', timestamp: '2027-01-01T09:02:30Z', message: { id: 'm3', content: [{ type: 'text', text: 'Banked. Ready to clear.' }], usage: { input_tokens: 2, cache_read_input_tokens: 3000, cache_creation_input_tokens: 10, output_tokens: 60 } } }),
  line({ type: 'user', timestamp: '2027-01-01T09:05:00Z', message: { role: 'user', content: 'resume' } }),
  'not json',
].join('\n');

test('F: cost sums each API message once between two points, with the wall time', () => {
  assert.deepEqual(cost(TRANSCRIPT, { fromText: 'bank-v2 please', toText: 'resume' }),
    { assistant_turns: 2, input: 5, cache_read: 5000, cache_write: 110, output: 100, seconds: 90, from: '2027-01-01T09:01:00Z', to: '2027-01-01T09:02:30Z' });
  assert.equal(cost(TRANSCRIPT).assistant_turns, 3, 'no bounds: the whole transcript');
  assert.equal(cost(TRANSCRIPT, { from: '2027-01-01T09:01:00Z', until: '2027-01-01T09:01:30Z' }).output, 40);
  assert.throws(() => cost(TRANSCRIPT, { fromText: 'never said' }), /start not found/);
});

test('E: the newest transcript for a folder is copied with a readable chat copy, which opens after a clear', () => {
  const dir = tmp();
  try {
    const projects = join(dir, 'projects'), cwd = join(dir, 'Agents', 'Some Agent');
    assert.equal(projectSlug('C:\\Work\\Agents\\Example'), 'C--Work-Agents-Example');
    assert.equal(projectSlug('C:\\Work\\Job Applications'), 'C--Work-Job-Applications', 'spaces too, as Claude Code names them');
    assert.equal(projectSlug('/home/agent/my.project'), '-home-agent-my-project');
    const pdir = join(projects, projectSlug(cwd));
    mkdirSync(pdir, { recursive: true });
    writeFileSync(join(pdir, 'old-session.jsonl'), line({ type: 'user', message: { content: 'old' } }));
    utimesSync(join(pdir, 'old-session.jsonl'), new Date(2020, 0, 1), new Date(2020, 0, 1));
    writeFileSync(join(pdir, 'new-session.jsonl'), TRANSCRIPT);
    assert.equal(newestTranscript(cwd, projects), join(pdir, 'new-session.jsonl'));
    const to = join(dir, 'archive');
    const r = archive({ cwd, to, projects });
    assert.equal(r.turns, 7, 'three prompts and four replies; the meta line is left out');
    assert.match(r.jsonl, /\.jsonl\.gz$/);
    assert.equal(gunzipSync(readFileSync(r.jsonl)).toString('utf8'), TRANSCRIPT, 'the gzipped copy is byte for byte');
    const md = readFileSync(r.md, 'utf8');
    assert.match(md, /^# Chat copy: new-session\.jsonl\n\nArchived .*Private and local/);
    assert.match(md, /## User \(2027-01-01T09:01:00Z\)\n\nbank-v2 please\n[\s\S]*## Agent \(2027-01-01T09:01:05Z\)\n\n\[tool: Read\]/);
    assert.doesNotMatch(md, /meta/);
    assert.deepEqual([checkArchive(to).ok, checkArchive(to).turns], [true, 7]);
    assert.equal(checkArchive(join(dir, 'none')).ok, false);
    const empty = join(dir, 'empty');
    mkdirSync(empty);
    writeFileSync(join(empty, 'x.md'), '# Chat copy: x\n\nnothing in it\n');
    assert.deepEqual([checkArchive(empty).ok, checkArchive(empty).reason], [false, 'the chat copy has no turns']);
    assert.throws(() => archive({ cwd: join(dir, 'elsewhere'), to, projects }), /no transcript found/);
    assert.equal(renderTranscript('garbage\n{}'), '');
    // Text in a turn that starts with "## " is not a turn: archive and check-archive count the same.
    const tricky = line({ type: 'assistant', timestamp: 't', message: { content: [{ type: 'text', text: 'Plan:\n## Agent notes\n## User guide' }] } });
    assert.equal(countTurns(renderTranscript(tricky)), 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the command: exit 0 on PASS, 1 on FAIL, 2 on bad usage; nothing printed but counts', () => {
  const a = agent();
  try {
    let r = run('page', '--handover', a.handover);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^D PASS: one page \(\d+ characters\), every section/);
    writeFileSync(join(a.dir, 'long.md'), HANDOVER + 'x'.repeat(7000));
    assert.equal(run('page', '--handover', join(a.dir, 'long.md')).status, 1);
    const sandbox = join(a.dir, 'sb');
    assert.equal(run('plant', '--handover', a.handover, '--memory', a.memory, '--to', sandbox, '--merged-pr', '283').status, 0);
    r = run('check-b', '--sandbox', sandbox);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /^B FAIL: outdated NOT fixed/);
    assert.equal(run('snapshot', '--sandbox', sandbox).status, 0);
    assert.match(run('check-c', '--sandbox', sandbox).stdout, /^C PASS/);
    const qs = join(a.dir, 'q.json'), ans = join(a.dir, 'a.json');
    writeFileSync(qs, JSON.stringify(Array.from({ length: 10 }, (_, i) => ({ id: `q${i}`, q: 'x', expect: ['yes'] }))));
    writeFileSync(ans, JSON.stringify(Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`q${i}`, 'yes']))));
    r = run('score', '--questions', qs, '--before', ans, '--after', ans);
    assert.deepEqual([r.status, r.stdout.trim()], [0, 'A PASS: 10/10 before the clear, 10/10 after']);
    const t = join(a.dir, 't.jsonl');
    writeFileSync(t, TRANSCRIPT);
    r = run('cost', '--transcript', t, '--from-text', 'bank-v2 please', '--to-text', 'resume');
    assert.equal(r.stdout.trim(), 'F: 2 turns, 90s; input 5, cache read 5000, cache write 110, output 100 tokens');
    assert.equal(JSON.parse(run('cost', '--transcript', t, '--json').stdout).assistant_turns, 3);
    assert.equal(run('page').status, 2);
    assert.match(run('page').stderr, /--handover is needed/);
    assert.equal(run('nonsense').status, 2);
    assert.equal(run('page', '--handover', a.handover, 'extra').status, 2);
  } finally { a.done(); }
});

test('the skills: bank-v2 has #208\'s six bank steps and resume its three, both triggered by name only during the trial', () => {
  const skills = join(dirname(script), '..', 'skills');
  const bank = readFileSync(join(skills, 'bank-v2', 'SKILL.md'), 'utf8');
  const resume = readFileSync(join(skills, 'resume', 'SKILL.md'), 'utf8');
  assert.match(bank, /^---\r?\nname: bank-v2\r?\n/);
  assert.match(resume, /^---\r?\nname: resume\r?\n/);
  for (const step of ['## 1. Reconcile', '## 2. Handover', '## 3. Lessons', '## 4. Rules', '## 5. Archive', '## 6. Read back']) assert.ok(bank.includes(step), step);
  for (const step of ['## 1. Read before any other work', '## 2. Check what may have moved', '## 3. Report, then carry on']) assert.ok(resume.includes(step), step);
  assert.match(bank, /when_to_use: Only when asked for it by name/);
  assert.match(resume, /when_to_use: Only when asked for it by name/);
  assert.match(bank, /bank-trial\.mjs archive/);
  assert.match(bank, /bank-trial\.mjs page/);
  assert.match(bank, /one page at most \(about 6,000 characters\)/);
  assert.ok(!/C:\\\\|C:\/|\/home\/|\.ts\.net/i.test(bank + resume), 'no machine paths or hosts in the public skills');
  assert.ok(existsSync(join(skills, '..', 'docs', 'bank-resume-trial.md')), 'the trial steps are written');
});
