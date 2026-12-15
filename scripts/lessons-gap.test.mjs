import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { addLessons, citedPrs, findGaps, formatLesson, lessonOf, run } from './lessons-gap.mjs';

// Stubs only: a fake fetch serving fixture PRs. No real GitHub call is made.
const URL0 = 'https://github.com/warwickallan/staple/pull/';
const pr = (number, body, extra = {}) => ({
  number, body, title: `GH-${extra.issue ?? 18}: change ${number}`, head: { ref: `gh-${extra.issue ?? 18}-x` },
  merged_at: extra.merged === false ? null : '2026-12-14T10:00:00Z', html_url: `${URL0}${number}`, state: 'closed',
});
const FILE = `# Lessons

Intro line.

## 13 December 2026

- **Old lesson.** *([PR #40](${URL0}40), GH-6.)*
- **Another.** *(PR #41, Carbon.)*
- **Issue-only citation.** *(GH-44.)*
`;
const PRS = [
  pr(40, 'Lesson: Old lesson.'),
  pr(41, 'Lesson: Another.'),
  pr(44, 'Lesson: Cited only by issue, so still a gap.'),
  pr(4, 'Lesson: Four, not forty-four.'),
  pr(50, 'Decision: routine\nLesson: none'),
  pr(51, 'Lesson: none.'),
  pr(52, 'Lesson: **none**'),
  pr(53, 'Lesson: None new.'),
  pr(54, 'Lesson: n/a'),
  pr(55, 'No lesson line at all'),
  pr(56, 'Lesson:   '),
  pr(57, 'Lesson: Real one. With a second sentence.', { issue: 52 }),
  pr(58, 'Lesson: Not merged, so ignored.', { merged: false }),
  pr(59, '## Lesson\n<!-- note -->\nLesson: Under the heading; keep `code` and **bold** readable.'),
];

function fakeFetch(prs, { status = 200 } = {}) {
  const calls = [];
  const f = async (url) => {
    calls.push(url);
    if (status !== 200) return { ok: false, status, json: async () => ({}) };
    const page = Number(new URL(url).searchParams.get('page') ?? 1);
    return { ok: true, status: 200, json: async () => (page === 1 ? prs : []) };
  };
  f.calls = calls;
  return f;
}

function tmpFile(text = FILE) {
  const dir = mkdtempSync(join(tmpdir(), 'lessons-gap-'));
  const file = join(dir, 'lessons.md');
  writeFileSync(file, text);
  return { dir, file };
}

test('lessonOf: "none" in every form, a missing or empty line, and real lessons', () => {
  for (const body of ['Lesson: none', 'Lesson: none.', 'Lesson: **none**', 'Lesson: None new.', 'Lesson: n/a', 'Lesson: -', 'Lesson:  ', 'no line', '', null]) {
    assert.equal(lessonOf(body), null, String(body));
  }
  assert.equal(lessonOf('Lesson: Real one.'), 'Real one.');
  assert.equal(lessonOf('x\r\n  lesson:   Spaced   out\r\n'), 'Spaced out');
  assert.equal(lessonOf('Lesson: Nonetheless a lesson.'), 'Nonetheless a lesson.', '"none" must be a whole word');
});

test('citedPrs counts pull/N and PR #N only: an issue number (GH-N, bare #N) is not a PR', () => {
  assert.deepEqual([...citedPrs(FILE)].sort((a, b) => a - b), [40, 41]);
  assert.deepEqual([...citedPrs('(PR #4) and #44 and GH-44')], [4]);
  assert.ok(!citedPrs(`[x](${URL0}440)`).has(44), 'no prefix match: pull/440 is not 44');
});

test('findGaps: merged PRs with a real, uncited lesson; #4 vs #44 kept apart; --since respected', () => {
  const gaps = findGaps(PRS, FILE);
  assert.deepEqual(gaps.map((g) => g.number), [4, 44, 57, 59]);
  assert.equal(gaps.find((g) => g.number === 57).issue, 52);
  assert.deepEqual(findGaps(PRS, FILE, { since: 50 }).map((g) => g.number), [57, 59]);
  assert.deepEqual(findGaps(PRS, `${FILE}\n- x *(PR #4)*`).map((g) => g.number), [44, 57, 59]);
});

test('formatLesson matches the file style: bold first sentence, the rest, then the PR link and issue', () => {
  assert.equal(formatLesson({ number: 57, url: `${URL0}57`, issue: 52, lesson: 'Real one. With a second sentence.' }),
    `- **Real one.** With a second sentence. *([PR #57](${URL0}57), GH-52.)*`);
  assert.equal(formatLesson({ number: 9, url: `${URL0}9`, issue: null, lesson: 'No full stop' }),
    `- **No full stop.** *([PR #9](${URL0}9).)*`);
  assert.equal(formatLesson({ number: 9, url: `${URL0}9`, issue: 1, lesson: 'Keep **bold** safe.' }),
    `- **Keep bold safe.** *([PR #9](${URL0}9), GH-1.)*`, 'nested ** would break the bold');
});

test('addLessons puts a dated section above the newest one, newest PR first; nothing to add leaves the file alone', () => {
  const gaps = findGaps(PRS, FILE);
  const out = addLessons(FILE, gaps, '14 December 2026');
  assert.ok(out.startsWith('# Lessons\n\nIntro line.\n\n## 14 December 2026: added by scripts/lessons-gap.mjs\n\n- **Under the heading;'));
  assert.ok(out.indexOf('PR #59') < out.indexOf('PR #57') && out.indexOf('PR #57') < out.indexOf('PR #4]'));
  assert.ok(out.endsWith(FILE.slice(FILE.indexOf('## 13 December'))), 'existing sections untouched');
  assert.equal(addLessons(FILE, [], 'x'), FILE);
  assert.match(addLessons('# Lessons\n', gaps, 'd'), /^# Lessons\n\n## d: added/);
});

test('the command: exit 1 with the list; --write adds them once; a second run exits 0 and changes nothing', async () => {
  const { dir, file } = tmpFile();
  try {
    const r1 = await run(['--file', file], { fetch: fakeFetch(PRS), env: {} });
    assert.equal(r1.code, 1);
    assert.match(r1.stdout, /^lessons: 4 merged PR lesson\(s\) not in docs\/lessons\.md\n {2}#4: Four/);
    assert.match(r1.stdout, /run with --write/);
    assert.equal(readFileSync(file, 'utf8'), FILE, 'read-only without --write');

    const r2 = await run(['--file', file, '--write'], { fetch: fakeFetch(PRS), env: {}, now: new Date('2026-12-14T12:00:00Z') });
    assert.equal(r2.code, 0);
    assert.match(r2.stdout, /\(added now\)/);
    const written = readFileSync(file, 'utf8');
    assert.match(written, /## 14 December 2026: added by scripts\/lessons-gap\.mjs/);
    for (const n of [4, 44, 57, 59]) assert.equal(written.split(`[PR #${n}]`).length - 1, 1, `#${n} once`);

    const r3 = await run(['--file', file, '--write'], { fetch: fakeFetch(PRS), env: {} });
    assert.equal(r3.code, 0);
    assert.equal(r3.stdout, "lessons: every merged PR's lesson is in docs/lessons.md");
    assert.equal(readFileSync(file, 'utf8'), written, 'idempotent');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('--json, --since, bad arguments, and GitHub refusals (token never printed)', async () => {
  const { dir, file } = tmpFile();
  try {
    const j = JSON.parse((await run(['--file', file, '--json', '--since', '50'], { fetch: fakeFetch(PRS), env: {} })).stdout);
    assert.deepEqual(j.gaps.map((g) => g.number), [57, 59]);
    assert.equal(j.wrote, false);
    assert.equal((await run(['--since', 'x', '--file', file], { fetch: fakeFetch(PRS), env: {} })).code, 1);
    assert.equal((await run(['--repo', 'nope', '--file', file], { fetch: fakeFetch(PRS), env: {} })).code, 1);
    assert.equal((await run(['--bogus'], { fetch: fakeFetch(PRS), env: {} })).code, 1);
    const token = `gh${'p'}_${'Z'.repeat(36)}`;
    const f = fakeFetch(PRS, { status: 403 });
    const r = await run(['--file', file], { fetch: f, env: { GITHUB_TOKEN: token } });
    assert.equal(r.code, 2);
    assert.match(r.stderr, /rate limit/);
    assert.ok(!r.stderr.includes(token) && !r.stdout.includes(token));
    assert.equal((await run(['--file', file], { fetch: fakeFetch(PRS, { status: 429 }), env: {} })).code, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('pages through all PRs: stops on a short page', async () => {
  const { dir, file } = tmpFile();
  try {
    const many = Array.from({ length: 100 }, (_, i) => pr(1000 + i, 'Lesson: none'));
    const pages = [many, [pr(2000, 'Lesson: On page two.')]];
    const calls = [];
    const f = async (url) => {
      calls.push(url);
      const page = Number(new URL(url).searchParams.get('page'));
      return { ok: true, status: 200, json: async () => pages[page - 1] ?? [] };
    };
    const r = await run(['--file', file, '--json'], { fetch: f, env: {} });
    assert.deepEqual(JSON.parse(r.stdout).gaps.map((g) => g.number), [2000]);
    assert.equal(calls.length, 2);
    assert.match(calls[0], /state=closed/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
