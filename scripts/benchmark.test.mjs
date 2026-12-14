import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  wilson95,
  sizeBucket,
  parseBuiltBy,
  classifyFirstPassCi,
  computeRework,
  findEscapes,
  parseUsageHistory,
  redactSecrets,
  run,
} from './benchmark.mjs';
import { PRICES_GBP_PER_MONTH, WEEKS_PER_MONTH, runSnapshot } from './usage-snapshot.mjs';

const REPO = 'warwickallan/staple';

async function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'staple-bench-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('T1: wilson95 intervals and edge cases (n=0, k=0, k=n, n<10 vs n>=10)', () => {
  const empty = wilson95(0, 0);
  assert.equal(empty.n, 0);
  assert.equal(empty.rate, null);
  assert.equal(empty.low, null);
  assert.equal(empty.high, null);
  assert.equal(empty.tooFew, true);

  const zero = wilson95(0, 10);
  assert.equal(zero.rate, 0);
  assert.equal(zero.low, 0);
  assert.ok(zero.high > 0.25 && zero.high < 0.30, `unexpected upper bound: ${zero.high}`);
  assert.equal(zero.tooFew, false);

  const full = wilson95(10, 10);
  assert.equal(full.rate, 1);
  assert.ok(full.low > 0.70 && full.low < 0.75, `unexpected lower bound: ${full.low}`);
  assert.equal(full.high, 1);
  assert.equal(full.tooFew, false);

  const eightOfTen = wilson95(8, 10);
  assert.equal(eightOfTen.rate, 0.8);
  assert.ok(Math.abs(eightOfTen.low - 0.4902) < 0.002);
  assert.ok(Math.abs(eightOfTen.high - 0.9433) < 0.002);
  assert.equal(eightOfTen.tooFew, false);

  const nine = wilson95(7, 9);
  assert.equal(nine.tooFew, true);
});

test('T2: parseBuiltBy handles 3-part, 4-part, 2-part, parenthetical, and missing/unparseable', () => {
  const p3 = parseBuiltBy('Summary\nBuilt by: Booboo / Claude Code / claude-sonnet-4-6\n');
  assert.equal(p3.agent, 'Booboo');
  assert.equal(p3.harness, 'Claude Code');
  assert.equal(p3.model, 'claude-sonnet-4-6');
  assert.equal(p3.effort, null);

  const p4 = parseBuiltBy('Built by: Hermes / Hermes Agent / claude-opus-5-5 / medium');
  assert.equal(p4.agent, 'Hermes');
  assert.equal(p4.harness, 'Hermes Agent');
  assert.equal(p4.model, 'claude-opus-5-5');
  assert.equal(p4.effort, 'medium');

  const p2 = parseBuiltBy('Built by: Hermes / claude-opus-5-5');
  assert.equal(p2.agent, 'Hermes');
  assert.equal(p2.model, 'claude-opus-5-5');

  const paren = parseBuiltBy('Built by: Codex (GPT-5)');
  assert.equal(paren.agent, 'Codex');
  assert.equal(paren.model, 'GPT-5');

  assert.equal(parseBuiltBy('No built by line here').model, 'unattributed');
  assert.equal(parseBuiltBy('Built by:   ').model, 'unattributed');
  assert.equal(parseBuiltBy('Built by: <agent> / <harness> / <model>').model, 'unattributed');
  assert.equal(parseBuiltBy('Built by: Rook').model, 'unattributed');
});

test('T3: sizeBucket boundaries S (<=50), M (51-300), L (>300)', () => {
  assert.equal(sizeBucket(0, 0), 'S');
  assert.equal(sizeBucket(30, 20), 'S');
  assert.equal(sizeBucket(50, 0), 'S');
  assert.equal(sizeBucket(51, 0), 'M');
  assert.equal(sizeBucket(200, 100), 'M');
  assert.equal(sizeBucket(300, 1), 'L');
  assert.equal(sizeBucket(null, null), 'unknown');
});

test('T4: classifyFirstPassCi distinguishes pass, fail, and n/a (skipped or no tests check)', () => {
  const pass = classifyFirstPassCi([
    { name: 'changes', status: 'completed', conclusion: 'success' },
    { name: 'tests / tests', status: 'completed', conclusion: 'success' },
    { name: 'gate', status: 'completed', conclusion: 'success' },
  ]);
  assert.equal(pass.status, 'PASS');

  const fail = classifyFirstPassCi([
    { name: 'changes', status: 'completed', conclusion: 'success' },
    { name: 'Staple tests', status: 'completed', conclusion: 'failure' },
    { name: 'gate', status: 'completed', conclusion: 'failure' },
  ]);
  assert.equal(fail.status, 'FAIL');

  // Scripts-only PR: gate is green, but tests was skipped -> MUST be n/a, not PASS!
  const skipped = classifyFirstPassCi([
    { name: 'changes', status: 'completed', conclusion: 'success' },
    { name: 'tests / tests', status: 'completed', conclusion: 'skipped' },
    { name: 'gate', status: 'completed', conclusion: 'success' },
  ]);
  assert.equal(skipped.status, 'n/a');

  // Gate only, no tests check at all -> n/a
  const noTests = classifyFirstPassCi([
    { name: 'changes', status: 'completed', conclusion: 'success' },
    { name: 'gate', status: 'completed', conclusion: 'success' },
  ]);
  assert.equal(noTests.status, 'n/a');

  // Empty check runs -> n/a
  assert.equal(classifyFirstPassCi([]).status, 'n/a');
});

test('T5: computeRework counts FAIL verdicts and post-review commits', () => {
  const head = 'bbbb222200000000000000000000000000000000';
  const comments = [
    { id: 1, created_at: '2026-12-10T12:00:00Z', body: 'Looks interesting, checking...' },
    { id: 2, created_at: '2026-12-10T13:00:00Z', body: 'Cross-family check (PR #108 at `aaaa1111…`): **FAIL**\nMissing edge case' },
    { id: 3, created_at: '2026-12-10T15:00:00Z', body: 'Cross-family check (PR #108 re-check at `bbbb2222…`): **PASS**' },
  ];
  const commits = [
    { sha: 'aaaa1111', commit: { committer: { date: '2026-12-10T11:00:00Z' } } },
    { sha: 'cccc3333', commit: { committer: { date: '2026-12-10T13:30:00Z' } } },
    { sha: 'bbbb2222', commit: { committer: { date: '2026-12-10T14:00:00Z' } } },
  ];
  const rw = computeRework(comments, commits, head);
  assert.equal(rw.failVerdicts, 1);
  assert.equal(rw.postReviewCommits, 2);
  assert.equal(rw.firstVerdictAt, '2026-12-10T13:00:00.000Z');
});

test('T6: findEscapes lists revert commits on main and follow-up fix PRs', () => {
  const prs = [
    { number: 110, title: 'GH-19: add feature', body: 'Closes #19', merged_at: '2026-12-10T10:00:00Z' },
    { number: 112, title: 'GH-19: follow-up fix for #110', body: 'Fixes regression from #110', merged_at: '2026-12-11T10:00:00Z' },
  ];
  const mainCommits = [
    { sha: 'deadbeef12345678', commit: { message: 'Revert "GH-19: add feature (#110)"', committer: { date: '2026-12-11T08:00:00Z' } } },
    { sha: '1111222233334444', commit: { message: 'GH-20: normal commit (#115)', committer: { date: '2026-12-11T09:00:00Z' } } },
  ];
  const escapes = findEscapes(prs, mainCommits);
  assert.equal(escapes.length, 2);
  assert.equal(escapes[0].type, 'revert');
  assert.equal(escapes[0].ref, 'deadbeef');
  assert.equal(escapes[0].targetPr, 110);
  assert.equal(escapes[1].type, 'followup-fix');
  assert.equal(escapes[1].ref, '#112');
  assert.equal(escapes[1].targetPr, 110);
});

test('T7: usage-history.jsonl absent shows n/a (pending STA-78); fixture aggregates allowance share & amortised GBP', async () => {
  await withTempDir(async (dir) => {
    const fixturePath = join(dir, 'fixture.json');
    const usagePath = join(dir, 'usage-history.jsonl');
    const missingUsagePath = join(dir, 'does-not-exist.jsonl');

    const fixture = {
      now: '2026-12-14T00:00:00Z',
      repo: REPO,
      prs: [
        // 2 merged + 1 abandoned for claude-opus-5-5 (anthropic £200/mo)
        {
          number: 201, title: 'PR 201', state: 'closed', merged_at: '2026-12-12T10:00:00Z', closed_at: '2026-12-12T10:00:00Z',
          additions: 20, deletions: 10, body: 'Built by: Hermes / Hermes Agent / claude-opus-5-5',
          head: { sha: 'aaa1' }, commits: [], firstCommitCheckRuns: [], comments: [],
        },
        {
          number: 202, title: 'PR 202', state: 'closed', merged_at: '2026-12-13T10:00:00Z', closed_at: '2026-12-13T10:00:00Z',
          additions: 25, deletions: 5, body: 'Built by: Hermes / Hermes Agent / claude-opus-5-5',
          head: { sha: 'aaa2' }, commits: [], firstCommitCheckRuns: [], comments: [],
        },
        {
          number: 203, title: 'PR 203 abandoned', state: 'closed', merged_at: null, closed_at: '2026-12-13T12:00:00Z',
          additions: 15, deletions: 5, body: 'Built by: Hermes / Hermes Agent / claude-opus-5-5',
          head: { sha: 'aaa3' }, commits: [], firstCommitCheckRuns: [], comments: [],
        },
      ],
    };
    writeFileSync(fixturePath, JSON.stringify(fixture));

    // Absent usage-history.jsonl -> n/a (pending STA-78)
    const rMissing = await run(['--fixture', fixturePath, '--usage-history', missingUsagePath], { env: {} });
    assert.equal(rMissing.code, 0);
    assert.match(rMissing.stdout, /n\/a \(pending STA-78\)/);

    // Present usage-history.jsonl: 10% + 10% (merged) + 10% (abandoned) = 30% total / 2 merged = 15%/merged PR
    const lines = [
      JSON.stringify({ timestamp: '2026-12-12T10:00:00Z', pool: 'anthropic', model: 'claude-opus-5-5', pr: 201, percentUsed: 10 }),
      JSON.stringify({ timestamp: '2026-12-13T10:00:00Z', pool: 'anthropic', model: 'claude-opus-5-5', pr: 202, percentUsed: 10 }),
      JSON.stringify({ timestamp: '2026-12-13T12:00:00Z', pool: 'anthropic', model: 'claude-opus-5-5', pr: 203, percentUsed: 10 }),
    ].join('\n');
    writeFileSync(usagePath, lines);

    const rWithUsage = await run(['--fixture', fixturePath, '--usage-history', usagePath, '--json'], { env: {} });
    assert.equal(rWithUsage.code, 0);
    const out = JSON.parse(rWithUsage.stdout);
    assert.equal(out.usage.available, true);
    const cell = out.cells[0];
    assert.equal(cell.allowance.totalPercentUsed, 30);
    assert.equal(cell.allowance.sharePercentPerMergedPr, 15);
    const expectedGbp = Math.round(((PRICES_GBP_PER_MONTH.anthropic / WEEKS_PER_MONTH) * 0.30 / 2) * 100) / 100;
    assert.equal(cell.allowance.gbpPerMergedPr, expectedGbp);

    // Snapshot time-series parsing also computes positive consumption deltas across readings
    const snapJsonl = [
      JSON.stringify({ timestamp: '2026-12-12T00:00:00Z', pools: [{ pool: 'openai', window: 'seven_day', remainingPercent: 90, resetsAt: '2026-12-19T00:00:00Z' }] }),
      JSON.stringify({ timestamp: '2026-12-12T06:00:00Z', pools: [{ pool: 'openai', window: 'seven_day', remainingPercent: 78, resetsAt: '2026-12-19T00:00:00Z' }] }),
    ].join('\n');
    const parsedSnap = parseUsageHistory(snapJsonl);
    assert.equal(parsedSnap.byPool.get('openai').percentUsed, 12);
  });
});

test('T8: optional STAPLE_BOARD_KEY diagnostics and secret redaction', async () => {
  await withTempDir(async (dir) => {
    const fixturePath = join(dir, 'fixture.json');
    writeFileSync(fixturePath, JSON.stringify({
      now: '2026-12-14T00:00:00Z',
      prs: [],
      boardRuns: [
        { status: 'completed', exitCode: 0, usageJson: { inputTokens: 1000, outputTokens: 500 } },
        { status: 'timed_out', exitCode: 124, error: 'timed out after 600s', usageJson: { totalTokens: 2000 } },
        { status: 'failed', exitCode: 1, error: 'carrier error' },
      ],
    }));

    // Absent STAPLE_BOARD_KEY -> n/a
    const rNoKey = await run(['--fixture', fixturePath, '--json'], { env: {} });
    assert.equal(rNoKey.code, 0);
    assert.equal(JSON.parse(rNoKey.stdout).diagnostics.status, 'n/a');

    // Present STAPLE_BOARD_KEY -> diagnostic summary, key never leaked
    const secret = 'board_SECRET_999';
    const rWithKey = await run(['--fixture', fixturePath], { env: { STAPLE_BOARD_KEY: secret } });
    assert.equal(rWithKey.code, 0);
    assert.match(rWithKey.stdout, /Runs: 3 \| Failed: 2 \| Timeouts: 1 \| Tokens: 3500/);
    assert.doesNotMatch(rWithKey.stdout + rWithKey.stderr, /board_SECRET_999/);

    // Direct redaction check for GITHUB_TOKEN, GH_TOKEN, STAPLE_BOARD_KEY
    const scrubbed = redactSecrets('leaked ghp_AAA and gho_BBB and brd_CCC', {
      GITHUB_TOKEN: 'ghp_AAA',
      GH_TOKEN: 'gho_BBB',
      STAPLE_BOARD_KEY: 'brd_CCC',
    });
    assert.equal(scrubbed, 'leaked [REDACTED] and [REDACTED] and [REDACTED]');
  });
});

test('T9: realistic >=10-PR fixture produces valid Markdown and --json with n>=10 vs too few gating', async () => {
  await withTempDir(async (dir) => {
    const fixturePath = join(dir, 'realistic-13-prs.json');
    const prs = [];

    // 10 PRs for claude-opus-5-5, size M (8 merged, 2 abandoned; 8 app/** PASS, 1 FAIL, 1 scripts-only skipped)
    for (let i = 1; i <= 10; i++) {
      const merged = i <= 8;
      const isSkipped = i === 10;
      const isFailCi = i === 9;
      prs.push({
        number: 100 + i,
        title: `GH-${i}: feature ${i}`,
        state: 'closed',
        merged_at: merged ? `2026-12-${String(i).padStart(2, '0')}T12:00:00Z` : null,
        closed_at: `2026-12-${String(i).padStart(2, '0')}T12:00:00Z`,
        additions: 80,
        deletions: 40,
        body: 'Decision: routine\nBuilt by: Hermes / Hermes Agent / claude-opus-5-5 / medium',
        head: { sha: `sha${i}0000` },
        commits: [
          { sha: `sha${i}init`, commit: { committer: { date: `2026-12-${String(i).padStart(2, '0')}T09:00:00Z` } } },
          ...(i === 3 ? [{ sha: `sha${i}fix1`, commit: { committer: { date: `2026-12-${String(i).padStart(2, '0')}T11:30:00Z` } } }] : []),
        ],
        firstCommitCheckRuns: isSkipped
          ? [{ name: 'tests / tests', status: 'completed', conclusion: 'skipped' }, { name: 'gate', status: 'completed', conclusion: 'success' }]
          : [{ name: 'tests / tests', status: 'completed', conclusion: isFailCi ? 'failure' : 'success' }, { name: 'gate', status: 'completed', conclusion: isFailCi ? 'failure' : 'success' }],
        comments: i === 3
          ? [{ id: 50, created_at: '2026-12-03T10:00:00Z', body: 'Cross-family check (PR #103 at `sha3init`): **FAIL**' }]
          : [{ id: 51, created_at: `2026-12-${String(i).padStart(2, '0')}T10:00:00Z`, body: `Cross-family check (PR #${100 + i} at \`sha${i}init\`): **PASS**` }],
      });
    }

    // 2 PRs for gemini-4-neon, size S (n < 10 -> too few)
    for (let i = 1; i <= 2; i++) {
      prs.push({
        number: 120 + i,
        title: `GH-74: small change ${i}`,
        state: 'closed',
        merged_at: `2026-12-1${i}T12:00:00Z`,
        closed_at: `2026-12-1${i}T12:00:00Z`,
        additions: 20,
        deletions: 5,
        body: 'Built by: Gravity / Antigravity / gemini-4-neon / medium',
        head: { sha: `gem${i}0000` },
        commits: [{ sha: `gem${i}init`, commit: { committer: { date: `2026-12-1${i}T10:00:00Z` } } }],
        firstCommitCheckRuns: [{ name: 'tests / tests', status: 'completed', conclusion: 'skipped' }, { name: 'gate', status: 'completed', conclusion: 'success' }],
        comments: [],
      });
    }

    // 1 unattributed PR, size L (never dropped!)
    prs.push({
      number: 130,
      title: 'GH-99: follow-up fix for #101',
      state: 'closed',
      merged_at: '2026-12-13T15:00:00Z',
      closed_at: '2026-12-13T15:00:00Z',
      additions: 350,
      deletions: 20,
      body: 'Fixes regression from #101',
      head: { sha: 'unat0000' },
      commits: [{ sha: 'unat0000', commit: { committer: { date: '2026-12-13T14:00:00Z' } } }],
      firstCommitCheckRuns: [{ name: 'Staple tests', status: 'completed', conclusion: 'success' }],
      comments: [],
    });

    writeFileSync(fixturePath, JSON.stringify({
      now: '2026-12-14T00:00:00Z',
      repo: REPO,
      prs,
      mainCommits: [
        { sha: 'abc12345ffff', commit: { message: 'Revert "GH-2: feature 2 (#102)"', committer: { date: '2026-12-12T18:00:00Z' } } },
      ],
    }));

    const mdRes = await run(['--fixture', fixturePath, '--days', '28'], { env: {} });
    assert.equal(mdRes.code, 0);
    assert.match(mdRes.stdout, /# Staple Agent Benchmark/);
    assert.match(mdRes.stdout, /\| claude-opus-5-5 \| M \| 10 \|/); // n=10 -> NOT too few
    assert.match(mdRes.stdout, /\| gemini-4-neon \| S \| 2 \(too few\) \|/);
    assert.match(mdRes.stdout, /\| unattributed \| L \| 1 \(too few\) \|/);
    assert.match(mdRes.stdout, /Revert `abc12345` \(reverts #102\)/);
    assert.match(mdRes.stdout, /Follow-up fix #130 \(after #101\)/);

    const jsonRes = await run(['--fixture', fixturePath, '--days', '28', '--json'], { env: {} });
    assert.equal(jsonRes.code, 0);
    const data = JSON.parse(jsonRes.stdout);
    assert.equal(data.totalPrs, 13);
    assert.equal(data.cells.length, 3);
    const opusCell = data.cells.find(c => c.model === 'claude-opus-5-5');
    assert.equal(opusCell.tooFew, false);
    assert.equal(opusCell.merged, 8);
    assert.equal(opusCell.abandoned, 2);
    assert.equal(opusCell.firstPassCi.pass, 8);
    assert.equal(opusCell.firstPassCi.fail, 1);
    assert.equal(opusCell.firstPassCi.na, 1);
    assert.equal(opusCell.rework.failVerdicts, 1);
    assert.equal(opusCell.rework.postReviewCommits, 1);
  });
});

test('T10: CLI argument validation exits 2 with usage message', async () => {
  const badDays = await run(['--days', '0'], { env: {} });
  assert.equal(badDays.code, 2);
  assert.match(badDays.stderr, /--days/);

  const badRepo = await run(['--repo', 'not-a-repo'], { env: {} });
  assert.equal(badRepo.code, 2);
  assert.match(badRepo.stderr, /--repo/);

  const badFlag = await run(['--unknown-flag'], { env: {} });
  assert.equal(badFlag.code, 2);
  assert.match(badFlag.stderr, /usage:/i);
});

test('T11: live GitHub fetch uses strictly GET and handles 403/429 with exit 2 without leaking tokens', async () => {
  const calls = [];
  const token = 'ghp_SUPERSECRET_XYZ';
  const routes = {
    [`/repos/${REPO}/pulls`]: [
      { number: 301, state: 'closed', merged_at: '2026-12-13T10:00:00Z', closed_at: '2026-12-13T10:00:00Z', updated_at: '2026-12-13T10:00:00Z' },
    ],
    [`/repos/${REPO}/pulls/301`]: {
      number: 301, title: 'GH-74: live mock', state: 'closed', merged_at: '2026-12-13T10:00:00Z', closed_at: '2026-12-13T10:00:00Z',
      additions: 12, deletions: 3, body: 'Built by: Gravity / Antigravity / gemini-4-neon', head: { sha: 'f1f2f3f4' },
    },
    [`/repos/${REPO}/pulls/301/commits`]: [
      { sha: 'f1f2f3f4', commit: { committer: { date: '2026-12-13T09:00:00Z' } } },
    ],
    [`/repos/${REPO}/commits/f1f2f3f4/check-runs`]: {
      check_runs: [{ name: 'tests', status: 'completed', conclusion: 'success' }],
    },
    [`/repos/${REPO}/issues/301/comments`]: [],
    [`/repos/${REPO}/commits`]: [],
  };

  const mockFetch = async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ method: init.method ?? 'GET', url: String(url), headers: init.headers });
    const val = routes[u.pathname];
    if (val === undefined) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    return new Response(JSON.stringify(val), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const r = await run(['--days', '7', '--json', '--usage-history', 'C:\\nonexistent\\usage-history.jsonl'], {
    fetch: mockFetch,
    env: { GITHUB_TOKEN: token },
    now: new Date('2026-12-14T00:00:00Z'),
  });
  assert.equal(r.code, 0);
  assert.ok(calls.every(c => c.method === 'GET'), 'all HTTP calls must be read-only GET');
  assert.doesNotMatch(r.stdout + r.stderr, /SUPERSECRET/);
  const out = JSON.parse(r.stdout);
  assert.equal(out.totalPrs, 1);
  assert.equal(out.cells[0].model, 'gemini-4-neon');
  assert.equal(out.cells[0].firstPassCi.pass, 1);

  // Rate limit 429 -> exit 2, token redacted
  const rLimit = await run(['--days', '7'], {
    fetch: async () => new Response(JSON.stringify({ message: `rate limited ${token}` }), { status: 429 }),
    env: { GITHUB_TOKEN: token },
  });
  assert.equal(rLimit.code, 2);
  assert.doesNotMatch(rLimit.stdout + rLimit.stderr, /SUPERSECRET/);
});

test('T12: end-to-end usage-snapshot history feeds benchmark Measure 5 across runs, CRLF/corrupt lines, and resets', async () => {
  await withTempDir(async (dir) => {
    const usageDir = join(dir, 'usage');
    const historyPath = join(dir, 'history', 'usage-history.jsonl');
    const fixturePath = join(dir, 'fixture.json');

    mkdirSync(usageDir, { recursive: true });
    mkdirSync(join(dir, 'history'), { recursive: true });

    // Seed pre-existing CRLF line + corrupt line without trailing newline to verify append-only + parser resilience.
    const seed = `${JSON.stringify({ timestamp: '2026-12-11T12:00:00.000Z', pools: [{ pool: 'openai', usedPercent: 5, window: 'seven_day', resetsAt: '2026-12-18T00:00:00.000Z' }] })}\r\n{corrupt-line`;
    writeFileSync(historyPath, seed);

    writeFileSync(fixturePath, JSON.stringify({
      now: '2026-12-14T00:00:00Z',
      repo: REPO,
      prs: [
        {
          number: 401, title: 'PR 401', state: 'closed', merged_at: '2026-12-12T18:00:00Z', closed_at: '2026-12-12T18:00:00Z',
          additions: 20, deletions: 10, body: 'Built by: Carbon / Antigravity / claude-opus-5-5',
          head: { sha: 'ccc1' }, commits: [], firstCommitCheckRuns: [], comments: [],
        },
        {
          number: 402, title: 'PR 402', state: 'closed', merged_at: '2026-12-13T18:00:00Z', closed_at: '2026-12-13T18:00:00Z',
          additions: 30, deletions: 10, body: 'Built by: Rook / Codex / gpt-5.2',
          head: { sha: 'ddd1' }, commits: [], firstCommitCheckRuns: [], comments: [],
        },
      ],
    }));

    const writeSources = (at, anthropicUsed, openaiUsed, anthropicReset = '2026-12-13T00:00:00.000Z') => {
      writeFileSync(join(usageDir, 'anthropic.json'), JSON.stringify({
        pool: 'anthropic',
        source: 'claude-code-rate-limits',
        confidence: 'provider-reported',
        fetchedAt: at,
        windows: [{ kind: 'seven_day', usedPercent: anthropicUsed, remainingPercent: 100 - anthropicUsed, resetsAt: anthropicReset }],
      }));
      writeFileSync(join(usageDir, 'openai.json'), JSON.stringify({
        pool: 'openai',
        source: 'codex-app-server',
        confidence: 'provider-reported',
        fetchedAt: at,
        windows: [{ kind: 'seven_day', usedPercent: openaiUsed, remainingPercent: 100 - openaiUsed, resetsAt: '2026-12-18T00:00:00.000Z' }],
      }));
    };

    const t1 = new Date('2026-12-12T10:00:00.000Z');
    const t2 = new Date('2026-12-12T20:00:00.000Z');
    const t3 = new Date('2026-12-13T10:00:00.000Z');
    const t4 = new Date('2026-12-13T20:00:00.000Z');

    writeSources(t1.toISOString(), 10, 5);
    runSnapshot(['--dir', usageDir, '--usage-history', historyPath], { now: t1, log: () => {} });

    writeSources(t2.toISOString(), 25, 15);
    runSnapshot(['--dir', usageDir, '--usage-history', historyPath], { now: t2, log: () => {} });

    // Anthropic resets at 2026-12-13T00:00Z -> new reset window; delta across reset must be ignored.
    writeSources(t3.toISOString(), 4, 15, '2026-12-20T00:00:00.000Z');
    runSnapshot(['--dir', usageDir, '--usage-history', historyPath], { now: t3, log: () => {} });

    writeSources(t4.toISOString(), 9, 20, '2026-12-20T00:00:00.000Z');
    runSnapshot(['--dir', usageDir, '--usage-history', historyPath], { now: t4, log: () => {} });

    const historyText = readFileSync(historyPath, 'utf8');
    assert.equal(historyText.startsWith(seed), true, 'seed bytes must remain intact');

    const jsonRes = await run(['--fixture', fixturePath, '--usage-history', historyPath, '--json'], { env: {} });
    assert.equal(jsonRes.code, 0, jsonRes.stderr);
    const out = JSON.parse(jsonRes.stdout);
    assert.equal(out.usage.available, true);
    assert.equal(out.usage.status, 'ok');

    const opus = out.usage.byModel.find(m => m.model === 'claude-opus-5-5');
    assert.equal(opus.totalPercentUsed, 20);
    assert.equal(opus.sharePercentPerMergedPr, 20);
    assert.equal(opus.gbpPerMergedPr, Math.round(((PRICES_GBP_PER_MONTH.anthropic / WEEKS_PER_MONTH) * 0.20) * 100) / 100);

    const gpt = out.usage.byModel.find(m => m.model === 'gpt-5.2');
    assert.equal(gpt.totalPercentUsed, 15);
    assert.equal(gpt.sharePercentPerMergedPr, 15);
    assert.equal(gpt.gbpPerMergedPr, Math.round(((PRICES_GBP_PER_MONTH.openai / WEEKS_PER_MONTH) * 0.15) * 100) / 100);

    const mdRes = await run(['--fixture', fixturePath, '--usage-history', historyPath], { env: {} });
    assert.equal(mdRes.code, 0, mdRes.stderr);
    assert.match(mdRes.stdout, /Allowance source: ok/);
    assert.match(mdRes.stdout, /## Allowance Share & Amortised Cost \(by model\)/);
  });
});
