import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GH_OWNER_RE,
  RESERVED_GITHUB_OWNERS,
  isGithubOwnerRepo,
  safeGithubUrl,
} from '../lib/github-url.mjs';
import { buildBuildView, listBuilds } from '../lib/build-view.mjs';
import { parseGithubIssueUrl, safeExternalUrl } from '../lib/trace-view.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const VALID_ISSUE = 'https://github.com/warwickallan/staple/issues/18';
const VALID_PR = 'https://github.com/warwickallan/staple/pull/128';

function loadPageSafeGithubUrl() {
  const html = readFileSync(join(__dirname, '..', 'public', 'build.html'), 'utf8');
  const m = html.match(/\/\/ BEGIN safeGithubUrl\r?\n([\s\S]*?)\/\/ END safeGithubUrl/);
  assert.ok(m, 'build.html must contain the BEGIN/END safeGithubUrl markers');
  return new Function(`${m[1]}\nreturn safeGithubUrl;`)();
}

function snapForParent(description, stepDescription = '') {
  const parent = { id: 'p', identifier: 'STA-1', title: 'Build', status: 'in_progress', description };
  const step = { id: 's', identifier: 'STA-2', title: 'Step', status: 'in_progress', parentId: 'p', description: stepDescription };
  return { issues: [parent, step], commentsByIssueId: {} };
}

// ---- (1) Positive safe-integer issue & PR IDs (no 0, no leading zeros, no unsafe huge ints) ----

const BAD_ISSUE_NUMBERS = [
  'https://github.com/warwickallan/staple/issues/0',
  'https://github.com/warwickallan/staple/issues/018',
  'https://github.com/warwickallan/staple/issues/00',
  'https://github.com/warwickallan/staple/issues/999999999999999999999',
  'https://github.com/warwickallan/staple/issues/9007199254740992', // MAX_SAFE_INTEGER + 1
];

const BAD_PR_NUMBERS = [
  'https://github.com/warwickallan/staple/pull/0',
  'https://github.com/warwickallan/staple/pull/018',
  'https://github.com/warwickallan/staple/pull/00',
  'https://github.com/warwickallan/staple/pull/999999999999999999999',
  'https://github.com/warwickallan/staple/pull/9007199254740992',
];

test('(1) issue IDs reject 0, leading zeros, and unsafe integers in trace-view and build-view', () => {
  for (const url of BAD_ISSUE_NUMBERS) {
    assert.equal(parseGithubIssueUrl(url), null, `parseGithubIssueUrl should reject ${url}`);
    const snap = snapForParent(`see ${url}`);
    assert.equal(buildBuildView(snap, 'STA-1'), null, `buildBuildView should reject ${url}`);
    assert.deepEqual(listBuilds(snap), [], `listBuilds should reject ${url}`);
  }
  const maxSafe = `https://github.com/warwickallan/staple/issues/${Number.MAX_SAFE_INTEGER}`;
  assert.deepEqual(parseGithubIssueUrl(maxSafe), {
    repo: 'warwickallan/staple',
    issue: Number.MAX_SAFE_INTEGER,
    url: maxSafe,
  });
  assert.equal(buildBuildView(snapForParent(maxSafe), 'STA-1')?.githubIssueUrl, maxSafe);
});

test('(1) PR IDs reject 0, leading zeros, and unsafe integers in build-view evidence', () => {
  for (const url of BAD_PR_NUMBERS) {
    const view = buildBuildView(snapForParent(VALID_ISSUE, `see ${url}`), 'STA-1');
    assert.ok(view);
    assert.ok(!JSON.stringify(view).includes(url), `should not surface bad PR URL ${url}`);
  }
  const maxSafePr = `https://github.com/warwickallan/staple/pull/${Number.MAX_SAFE_INTEGER}`;
  const view = buildBuildView(snapForParent(VALID_ISSUE, `see ${maxSafePr}`), 'STA-1');
  assert.equal(view.steps[0].evidenceUrl, maxSafePr);
});

// ---- (2) /g loop parity on GH_ISSUE_RE and GH_ISSUE_URL_RE ----

const MALFORMED_ISSUE_PREFIXES = [
  'https://github.com/a/../issues/1',
  'https://github.com/warwickallan/staple/issues/0',
  'https://github.com/warwickallan/staple/issues/018',
  'https://github.com/warwickallan/staple/issues/999999999999999999999',
  'https://github.com/login/oauth/issues/1',
  'https://github.com/settings/tokens/issues/5',
  'https://github.com/-bad/repo/issues/1',
  'https://github.com/bad--owner/repo/issues/2',
];

test('(2) malformed issue URL before a valid issue URL is skipped by both build-view and trace-view', () => {
  for (const bad of MALFORMED_ISSUE_PREFIXES) {
    const text = `ignore ${bad} and use ${VALID_ISSUE} instead`;
    const parsed = parseGithubIssueUrl(text);
    assert.deepEqual(parsed, {
      repo: 'warwickallan/staple',
      issue: 18,
      url: VALID_ISSUE,
    }, `parseGithubIssueUrl should skip ${bad} and find valid issue`);

    const snap = snapForParent(text);
    const view = buildBuildView(snap, 'STA-1');
    assert.ok(view, `buildBuildView should skip ${bad} and find valid issue`);
    assert.equal(view.githubIssueUrl, VALID_ISSUE);
    assert.equal(listBuilds(snap)[0]?.githubIssueUrl, VALID_ISSUE);
  }
});

test('(2) malformed PR URL (0, leading zero, unsafe int, reserved owner) before a valid PR URL is skipped', () => {
  for (const bad of [
    ...BAD_PR_NUMBERS,
    'https://github.com/login/oauth/pull/1',
    'https://github.com/settings/tokens/pull/2',
  ]) {
    const view = buildBuildView(snapForParent(VALID_ISSUE, `${bad} then ${VALID_PR}`), 'STA-1');
    assert.equal(view.steps[0].evidenceUrl, VALID_PR, `should skip ${bad} and pick ${VALID_PR}`);
  }
});

// ---- (3) Reject percent-encoded slashes, backslashes, NUL, and control chars in path ----

const ENCODED_CTRL_DENY = [
  'https://github.com/warwickallan/staple/issues/1%2f2',
  'https://github.com/warwickallan/staple/issues/1%2F2',
  'https://github.com/warwickallan/staple/blob/main/a%5cb',
  'https://github.com/warwickallan/staple/blob/main/a%5Cb',
  'https://github.com/warwickallan/staple/issues/1%00',
  'https://github.com/warwickallan/staple/issues/1%0a',
  'https://github.com/warwickallan/staple/issues/1%0A',
  'https://github.com/warwickallan/staple/issues/1%0d',
  'https://github.com/warwickallan/staple/issues/1%0D',
  'https://github.com/warwickallan/staple/issues/1%1f',
  'https://github.com/warwickallan/staple/issues/1%1F',
  'https://github.com/warwickallan/staple/issues/1%7f',
  'https://github.com/warwickallan/staple/issues/1%7F',
  'https://github.com/warwickallan/staple/blob/main/x%09y',
  'https://github.com/warwickallan/staple/blob/main/x%10y',
];

// ---- (4) Refuse reserved top-level non-repo owners and invalid GitHub owner usernames ----

const RESERVED_OWNER_DENY = [
  'https://github.com/login/oauth/authorize',
  'https://github.com/settings/tokens',
  'https://github.com/SETTINGS/tokens',
  'https://github.com/Login/oauth/authorize',
  'https://github.com/sessions/two-factor',
  'https://github.com/session/new',
  'https://github.com/logout/confirm',
  'https://github.com/signup/free',
  'https://github.com/orgs/warwickallan/settings',
  'https://github.com/organizations/new',
  'https://github.com/marketplace/actions',
  'https://github.com/sponsors/warwickallan',
  'https://github.com/explore/email',
  'https://github.com/notifications/subscriptions',
  'https://github.com/pulls/assigned',
  'https://github.com/issues/mentioned',
  'https://github.com/new/import',
  'https://github.com/codespaces/new',
  'https://github.com/copilot/chat',
  'https://github.com/security/advisories',
  'https://github.com/apps/github-actions',
  'https://github.com/users/warwickallan',
  'https://github.com/search/advanced',
  'https://github.com/dashboard/overview',
];

const INVALID_OWNER_SYNTAX_DENY = [
  'https://github.com/-leading/repo/issues/1',
  'https://github.com/trailing-/repo/issues/1',
  'https://github.com/double--hyphen/repo/issues/1',
  `https://github.com/${'a'.repeat(40)}/repo/issues/1`,
];

const HARDENING_ALLOW = [
  VALID_ISSUE,
  VALID_PR,
  'https://github.com/warwickallan/staple/blob/main/my%20file.md',
  'https://github.com/a/b',
  'https://github.com/a-b-c/r.e_p-o/actions/runs/42#step:1',
  `https://github.com/${'a'.repeat(39)}/repo/issues/1`,
  'https://github.com/warwickallan/login/issues/1', // reserved word as repo name is fine
  'https://github.com/warwickallan/settings/pull/2',
];

test('(3)(4) server safeGithubUrl, safeExternalUrl, and inline build.html safeGithubUrl have exact parity', () => {
  const pageFn = loadPageSafeGithubUrl();
  const allDeny = [...ENCODED_CTRL_DENY, ...RESERVED_OWNER_DENY, ...INVALID_OWNER_SYNTAX_DENY];

  for (const url of allDeny) {
    assert.equal(safeGithubUrl(url), null, `safeGithubUrl should reject ${url}`);
    assert.equal(safeExternalUrl(url), null, `safeExternalUrl should reject ${url}`);
    assert.equal(pageFn(url), null, `page safeGithubUrl should reject ${url}`);
  }

  for (const url of HARDENING_ALLOW) {
    const serverOut = safeGithubUrl(url);
    const traceOut = safeExternalUrl(url);
    const pageOut = pageFn(url);
    assert.notEqual(serverOut, null, `safeGithubUrl should allow ${url}`);
    assert.equal(traceOut, serverOut, `safeExternalUrl parity for ${url}`);
    assert.equal(pageOut, serverOut, `page safeGithubUrl parity for ${url}`);
  }
});

test('(4) isGithubOwnerRepo rejects every reserved owner (any case) and bad username syntax', () => {
  for (const owner of RESERVED_GITHUB_OWNERS) {
    assert.equal(isGithubOwnerRepo(owner, 'repo'), false, `should reject reserved owner ${owner}`);
    assert.equal(isGithubOwnerRepo(owner.toUpperCase(), 'repo'), false, `should reject reserved owner ${owner.toUpperCase()}`);
  }
  assert.equal(GH_OWNER_RE.test('warwickallan'), true);
  assert.equal(GH_OWNER_RE.test('a'), true);
  assert.equal(GH_OWNER_RE.test('a-b'), true);
  assert.equal(GH_OWNER_RE.test('-a'), false);
  assert.equal(GH_OWNER_RE.test('a-'), false);
  assert.equal(GH_OWNER_RE.test('a--b'), false);
  assert.equal(GH_OWNER_RE.test('a'.repeat(39)), true);
  assert.equal(GH_OWNER_RE.test('a'.repeat(40)), false);
});
