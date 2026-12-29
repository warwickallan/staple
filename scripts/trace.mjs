#!/usr/bin/env node
// Read-only trace (GH-18): issue / card / PR -> decision, PRs, trace lines, checker verdicts and CI.
// Queries live state and prints it; it writes no files (docs/README.md: live records are never mirrored).
//
//   node scripts/trace.mjs 44 | '#44' | STA-74 | --pr 108 [--json] [--repo owner/name]
//
// GitHub: GITHUB_TOKEN if set (never printed), else unauthenticated (60 requests an hour).
// STA-n reads the card from the board (STAPLE_URL, else PAPERCLIP_API_URL, else http://127.0.0.1:3100)
// and needs STAPLE_BOARD_KEY. Exit 0 ok, 1 usage/not found, 2 rate-limited or refused by GitHub.
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const DEFAULT_REPO = 'warwickallan/staple';
const DEFAULT_BOARD = 'http://127.0.0.1:3100';
const MAX_PR_PAGES = 5;
const MAX_COMMENT_PAGES = 3;

export class Fail extends Error { constructor(message, code = 1) { super(message); this.code = code; } }

const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// ---- pure parsers -------------------------------------------------------------------------------

export function prMatchesIssue(pr, n) {
  const title = new RegExp(`^\\s*GH-${n}:`, 'i');
  const branch = new RegExp(`^gh-${n}-`, 'i');
  const body = new RegExp(`\\b(part of|closes|fixes)\\s+#${n}(?!\\d)`, 'i');
  return title.test(pr.title ?? '') || branch.test(pr.head?.ref ?? '') || body.test(pr.body ?? '');
}

export function issueOfPr(pr) {
  const t = /^\s*GH-(\d+):/i.exec(pr.title ?? '') ?? /^gh-(\d+)-/i.exec(pr.head?.ref ?? '')
    ?? /\b(?:part of|closes|fixes)\s+#(\d+)(?!\d)/i.exec(pr.body ?? '');
  return t ? Number(t[1]) : null;
}

// A label at the start of a line, plain or bold: "Key:", "**Key:**" or "**Key**:", with or without a bullet. Bold is only how it looks,
// so every label the scripts read goes through here. Gives [the label as written, the rest of its line, all the text below it], else null.
export function labelled(body, key) {
  const text = String(body ?? '').replace(/\r/g, '');
  const m = new RegExp(`^[ \\t*-]*(${key})[ \\t]*(?:\\*+[ \\t]*:|:\\**)(.*)$`, 'im').exec(text);
  return m ? [m[1], m[2].trim().replace(/^\*+$/, ''), text.slice(m.index + m[0].length)] : null;
}

// First line starting with the key (case-insensitive), without its bold or bullet, else MISSING.
export function traceLine(body, key) {
  const l = labelled(body, key);
  return l ? `${l[0]}: ${l[1]}`.trimEnd() : 'MISSING';
}

// First "Decision:" line (or a heading mentioning a decision) in a comment body.
export function decisionLine(body) {
  for (const line of String(body ?? '').replace(/\r/g, '').split('\n')) {
    if (/^[ \t]*decision[ \t]*:/i.test(line) || /^#{1,6}[ \t].*\bdecision\b/i.test(line)) return line.trim();
  }
  return null;
}

// "Cross-family check (...at `sha…`...): **PASS|FAIL**" on the comment's first line.
export function parseVerdict(comment, headSha) {
  const first = String(comment.body ?? '').replace(/\r/g, '').split('\n')[0];
  const m = /^\s*Cross-family check\b(.*?)\*\*(PASS|FAIL)\*\*/i.exec(first);
  if (!m) return null;
  const at = /\bat\s+`([0-9a-f]{4,40})…?`/i.exec(m[1]);
  const sha = at ? at[1].toLowerCase() : null;
  const stale = sha ? !String(headSha ?? '').toLowerCase().startsWith(sha) : null;
  return {
    verdict: m[2].toUpperCase(), sha, recheck: /re-?check/i.test(m[1]), stale,
    date: String(comment.created_at ?? '').slice(0, 10) || null, url: comment.html_url ?? null,
  };
}

export function summariseCi(runs) {
  if (!runs.length) return { status: 'no CI', runs: [] };
  const state = r => {
    if (r.status !== 'completed') return 'PENDING';
    if (r.conclusion === 'success') return 'PASS';
    if (['failure', 'cancelled', 'timed_out'].includes(r.conclusion)) return 'FAIL';
    return 'SKIPPED';
  };
  const list = runs.map(r => ({ name: r.name, status: state(r), conclusion: r.conclusion ?? null, url: r.html_url ?? null }));
  const gate = list.find(r => r.name === 'gate' || /\/ gate$/.test(r.name));
  if (gate) return { status: gate.status, name: gate.name, conclusion: gate.conclusion, url: gate.url, runs: list };
  const status = list.some(r => r.status === 'FAIL') ? 'FAIL' : list.some(r => r.status === 'PENDING') ? 'PENDING' : 'PASS';
  const worst = list.find(r => r.status === 'FAIL') ?? list.find(r => r.status === 'PENDING');
  return { status, name: null, url: worst?.url ?? null, runs: list };
}

// ---- I/O ----------------------------------------------------------------------------------------

export function client(fetchFn, env) {
  const token = env.GITHUB_TOKEN || '';
  const hide = s => (token ? String(s).split(token).join('[REDACTED]') : String(s));
  const key = env.STAPLE_BOARD_KEY || '';
  const hideAll = s => (key ? hide(s).split(key).join('[REDACTED]') : hide(s));
  let calls = 0;
  const headers = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'staple-trace' };
  if (token) headers.Authorization = `Bearer ${token}`;
  return {
    get calls() { return calls; },
    hide: hideAll,
    async gh(path) {
      calls++;
      const res = await fetchFn(`https://api.github.com${path}`, { headers });
      if (res.status === 403 || res.status === 429) {
        throw new Fail(`GitHub refused the request (HTTP ${res.status}): rate limit or access. Unauthenticated callers get 60 requests an hour; set GITHUB_TOKEN or wait.`, 2);
      }
      if (res.status === 404) throw new Fail(`not found on GitHub: ${path}`, 1);
      if (!res.ok) throw new Fail(`GitHub ${path}: HTTP ${res.status}`, 1);
      return res.json();
    },
    async board(base, path) {
      calls++;
      const res = await fetchFn(`${base.replace(/\/+$/, '')}/api${path}`, { headers: { accept: 'application/json', authorization: `Bearer ${key}` } });
      if (res.status === 404) throw new Fail(`card not found on the board: ${path}`, 1);
      if (!res.ok) throw new Fail(`board ${path}: HTTP ${res.status}`, 1);
      return res.json();
    },
  };
}

export async function paged(c, path, maxPages) {
  const out = [];
  for (let page = 1; page <= maxPages; page++) {
    const body = await c.gh(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    const items = Array.isArray(body) ? body : body?.check_runs ?? [];
    out.push(...items);
    if (items.length < 100) break;
  }
  return out;
}

const state = pr => (pr.merged_at ? 'merged' : pr.state === 'open' ? 'open' : 'closed');

async function describePr(c, repo, pr) {
  const head = pr.head?.sha ?? '';
  const comments = await paged(c, `/repos/${repo}/issues/${pr.number}/comments`, MAX_COMMENT_PAGES);
  const checks = await c.gh(`/repos/${repo}/commits/${head}/check-runs?per_page=100`);
  const decisions = [];
  const verdicts = [];
  for (const cm of comments) {
    const v = parseVerdict(cm, head);
    if (v) { verdicts.push(v); continue; }
    const line = decisionLine(cm.body);
    if (line) decisions.push({ line, url: cm.html_url ?? null });
  }
  return {
    number: pr.number, title: pr.title, state: state(pr), url: pr.html_url, branch: pr.head?.ref ?? null, headSha: head,
    trace: { decision: traceLine(pr.body, 'Decision'), lesson: traceLine(pr.body, 'Lesson'), builtBy: traceLine(pr.body, 'Built by') },
    decisions, verdicts, ci: summariseCi(checks.check_runs ?? []),
  };
}

async function resolveCard(c, env, card) {
  if (!env.STAPLE_BOARD_KEY) throw new Fail(`${card}: reading a card needs STAPLE_BOARD_KEY (and STAPLE_URL if the board is not ${DEFAULT_BOARD}). Without a board key, trace the GitHub issue number instead.`);
  const base = env.STAPLE_URL || env.PAPERCLIP_API_URL || DEFAULT_BOARD;
  const issue = await c.board(base, `/issues/${encodeURIComponent(card)}`);
  // Same rule as github-card-sync.mjs: a card belongs to the first issue it links.
  return { id: issue.identifier ?? card, link: issue.description };
}

export async function trace(opts, { fetch: fetchFn = fetch, env = process.env } = {}) {
  const c = client(fetchFn, env);
  const repo = opts.repo;
  let n = opts.issue ?? null;
  let card = null;
  let single = null;
  if (opts.card) {
    const found = await resolveCard(c, env, opts.card);
    const m = new RegExp(`https://github\\.com/${esc(repo)}/issues/(\\d+)(?!\\d)`).exec(String(found.link ?? ''));
    if (!m) throw new Fail(`${found.id} has no GitHub issue link (https://github.com/${repo}/issues/<n>) in its description.`);
    card = found.id;
    n = Number(m[1]);
  }
  if (opts.pr) {
    single = await c.gh(`/repos/${repo}/pulls/${opts.pr}`);
    n = issueOfPr(single);
    if (!n) throw new Fail(`PR #${opts.pr} names no issue (GH-<n> title, gh-<n>- branch, or "Part of #<n>").`);
  }
  const issue = await c.gh(`/repos/${repo}/issues/${n}`);
  const icomments = await paged(c, `/repos/${repo}/issues/${n}/comments`, MAX_COMMENT_PAGES);
  const issueDecisions = icomments.map(cm => ({ line: decisionLine(cm.body), url: cm.html_url ?? null })).filter(d => d.line);
  let prs;
  if (single) prs = [single];
  else prs = (await paged(c, `/repos/${repo}/pulls?state=all`, MAX_PR_PAGES)).filter(p => prMatchesIssue(p, n));
  const described = [];
  for (const pr of prs) described.push(await describePr(c, repo, pr));
  return {
    repo, card,
    issue: { number: n, title: issue.title, url: issue.html_url, state: issue.state, decisions: issueDecisions },
    prs: described, apiCalls: c.calls,
  };
}

// ---- output -------------------------------------------------------------------------------------

export function render(t) {
  const out = [];
  if (t.card) out.push(`Card ${t.card}`);
  out.push(`Issue #${t.issue.number}: ${t.issue.title} [${t.issue.state}]`, `  ${t.issue.url}`);
  if (t.issue.decisions.length) for (const d of t.issue.decisions) out.push(`  ${d.line}`, `    ${d.url}`);
  else out.push('  (no Decision: line on the issue)');
  if (!t.prs.length) out.push('', 'No PRs found for this issue.');
  for (const p of t.prs) {
    out.push('', `PR #${p.number} [${p.state}] ${p.title}`, `  ${p.url}`, `  head ${p.headSha.slice(0, 8)} (${p.branch})`);
    for (const [label, line] of [['Decision', p.trace.decision], ['Lesson', p.trace.lesson], ['Built by', p.trace.builtBy]]) {
      out.push(`  ${line === 'MISSING' ? `${label}: MISSING` : line}`);
    }
    for (const d of p.decisions) out.push(`  Comment decision: ${d.line}`, `    ${d.url}`);
    if (!p.verdicts.length) out.push('  Checks: unchecked');
    for (const v of p.verdicts) {
      const flag = v.stale === null ? 'SHA unknown' : v.stale ? `STALE (head is ${p.headSha.slice(0, 8)})` : 'current';
      out.push(`  Check: ${v.verdict}${v.recheck ? ' (re-check)' : ''} at ${v.sha ?? '?'} ${flag}${v.date ? ` ${v.date}` : ''}`, `    ${v.url}`);
    }
    const ci = p.ci;
    out.push(`  CI: ${ci.status}${ci.name ? ` (${ci.name})` : ''}${ci.url && ci.status !== 'PASS' ? ` ${ci.url}` : ''}`);
    if (!ci.name && ci.runs.length) for (const r of ci.runs) out.push(`    ${r.status} ${r.name}`);
  }
  out.push('', `API calls: ${t.apiCalls}`);
  return out.join('\n');
}

const USAGE = 'usage: node scripts/trace.mjs <issue#> | #<issue> | STA-<n> | --pr <n> [--json] [--repo owner/name]';

export async function run(argv, { fetch: fetchFn = fetch, env = process.env } = {}) {
  const res = { code: 0, stdout: '', stderr: '' };
  const token = env.GITHUB_TOKEN || '';
  try {
    let v;
    try {
      v = parseArgs({ args: argv, allowPositionals: true, options: { pr: { type: 'string' }, json: { type: 'boolean' }, repo: { type: 'string' } } });
    } catch (e) { throw new Fail(`${e.message}\n${USAGE}`); }
    const repo = v.values.repo ?? DEFAULT_REPO;
    if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) throw new Fail(`--repo must be owner/name\n${USAGE}`);
    const opts = { repo };
    const [target] = v.positionals;
    if (v.values.pr) {
      if (!/^\d+$/.test(v.values.pr) || target) throw new Fail(USAGE);
      opts.pr = Number(v.values.pr);
    } else if (/^#?\d+$/.test(target ?? '') && v.positionals.length === 1) opts.issue = Number(target.replace('#', ''));
    else if (/^STA-\d+$/i.test(target ?? '') && v.positionals.length === 1) opts.card = target.toUpperCase();
    else throw new Fail(USAGE);
    const t = await trace(opts, { fetch: fetchFn, env });
    res.stdout = v.values.json ? JSON.stringify(t, null, 2) : render(t);
  } catch (e) {
    res.code = e instanceof Fail ? e.code : 1;
    let msg = e instanceof Fail ? e.message : `trace failed: ${e.message}`;
    for (const s of [token, env.STAPLE_BOARD_KEY]) if (s) msg = msg.split(s).join('[REDACTED]');
    res.stderr = msg;
  }
  return res;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const r = await run(process.argv.slice(2));
  if (r.stdout) console.log(r.stdout);
  if (r.stderr) console.error(r.stderr);
  process.exitCode = r.code;
}
