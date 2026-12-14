#!/usr/bin/env node
// Lessons gap (GH-18): every merged PR whose `Lesson:` line teaches something must reach docs/lessons.md.
// Reads merged PRs from GitHub, skips "none" and PRs with no Lesson line, and lists each real lesson whose PR the file
// doesn't cite (as `pull/N` or `PR #N`). With --write it adds them verbatim under a dated heading, so nobody has to
// copy lessons by hand (the hand backfills in #109 and #131 missed some). No model, no CI; read-only unless --write.
//
//   node scripts/lessons-gap.mjs [--since N] [--write] [--json] [--repo owner/name] [--file docs/lessons.md]
//
// Exit 0: no gap (or --write closed it). 1: lessons missing, or bad usage. 2: GitHub refused (rate limit or access).
// GitHub: GITHUB_TOKEN if set (never printed), else unauthenticated (60 requests an hour; one call per 100 PRs).
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Fail, client, issueOfPr, paged, traceLine } from './trace.mjs';

const DEFAULT_REPO = 'warwickallan/staple';
const DEFAULT_FILE = fileURLToPath(new URL('../docs/lessons.md', import.meta.url));
const MAX_PR_PAGES = 10;
const USAGE = 'usage: node scripts/lessons-gap.mjs [--since N] [--write] [--json] [--repo owner/name] [--file path]';

// The lesson text from a PR body, or null when there is none ("none", "none new.", "**None**", "n/a", MISSING, empty).
export function lessonOf(body) {
  const line = traceLine(body, 'Lesson');
  if (line === 'MISSING') return null;
  const text = line.replace(/^[ \t]*Lesson[ \t]*:/i, '').trim();
  const bare = text.replace(/[*_`]/g, '').trim().toLowerCase();
  if (!bare || /^(none|n\/a|na|-+|—)(\b|$)/.test(bare)) return null;
  return text.replace(/\s+/g, ' ');
}

// PR numbers the lessons file already cites: [PR #N](…), (PR #N), …/pull/N. A bare "#N" or "GH-N" is an issue, not a PR.
export function citedPrs(markdown) {
  return new Set([...String(markdown).matchAll(/(?:\/pull\/|\bPR #)(\d+)(?!\d)/g)].map((m) => Number(m[1])));
}

// Merged PRs with a real lesson that the file doesn't cite, oldest first.
export function findGaps(prs, markdown, { since = 0 } = {}) {
  const cited = citedPrs(markdown);
  return prs
    .filter((pr) => pr.merged_at && pr.number >= since && !cited.has(pr.number))
    .map((pr) => ({ number: pr.number, url: pr.html_url, issue: issueOfPr(pr), lesson: lessonOf(pr.body) }))
    .filter((g) => g.lesson)
    .sort((a, b) => a.number - b.number);
}

// One line in the file's own style: the first sentence in bold, then the rest, then where it was learned.
export function formatLesson(g) {
  const text = g.lesson.replace(/\*\*/g, '');
  const m = /^(.+?[.!?])(\s+.*)?$/.exec(text);
  const lead = m ? m[1] : text.replace(/[.\s]*$/, '.');
  const rest = m?.[2] ?? '';
  const where = `[PR #${g.number}](${g.url})${g.issue ? `, GH-${g.issue}` : ''}`;
  return `- **${lead}**${rest} *(${where}.)*`;
}

// Insert a dated section above the newest existing section (the file is newest first).
export function addLessons(markdown, gaps, date) {
  if (!gaps.length) return markdown;
  const lines = [...gaps].reverse().map(formatLesson);   // newest PR first, like the rest of the file
  const block = `## ${date}: added by scripts/lessons-gap.mjs\n\n${lines.join('\n')}\n\n`;
  const at = markdown.search(/^## /m);
  return at === -1 ? `${markdown.replace(/\n*$/, '\n\n')}${block}` : `${markdown.slice(0, at)}${block}${markdown.slice(at)}`;
}

const fmtDate = (d) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

export async function run(argv, { fetch: fetchFn = fetch, env = process.env, now = new Date() } = {}) {
  const res = { code: 0, stdout: '', stderr: '' };
  const c = client(fetchFn, env);
  try {
    let v;
    try {
      v = parseArgs({ args: argv, options: {
        since: { type: 'string' }, write: { type: 'boolean' }, json: { type: 'boolean' },
        repo: { type: 'string' }, file: { type: 'string' } } });
    } catch (e) { throw new Fail(`${e.message}\n${USAGE}`); }
    const repo = v.values.repo ?? DEFAULT_REPO;
    if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) throw new Fail(`--repo must be owner/name\n${USAGE}`);
    if (v.values.since !== undefined && !/^\d+$/.test(v.values.since)) throw new Fail(`--since must be a PR number\n${USAGE}`);
    const since = Number(v.values.since ?? 0);
    const file = v.values.file ?? DEFAULT_FILE;
    const markdown = readFileSync(file, 'utf8');

    const prs = await paged(c, `/repos/${repo}/pulls?state=closed&sort=created&direction=desc`, MAX_PR_PAGES);
    const gaps = findGaps(prs, markdown, { since });

    if (v.values.write && gaps.length) {
      writeFileSync(file, addLessons(markdown, gaps, fmtDate(now)));
    }
    const wrote = Boolean(v.values.write && gaps.length);
    if (v.values.json) res.stdout = JSON.stringify({ checked: prs.filter((p) => p.merged_at && p.number >= since).length, gaps, wrote }, null, 2);
    else if (!gaps.length) res.stdout = 'lessons: every merged PR\'s lesson is in docs/lessons.md';
    else {
      res.stdout = [`lessons: ${gaps.length} merged PR lesson(s) not in docs/lessons.md${wrote ? ' (added now)' : ''}`,
        ...gaps.map((g) => `  #${g.number}: ${g.lesson}`),
        ...(wrote ? [] : ['run with --write to add them'])].join('\n');
    }
    res.code = gaps.length && !wrote ? 1 : 0;
  } catch (e) {
    res.code = e instanceof Fail ? e.code : 1;
    res.stderr = c.hide(e instanceof Fail ? e.message : `lessons-gap failed: ${e.message}`);
  }
  return res;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const r = await run(process.argv.slice(2));
  if (r.stdout) console.log(r.stdout);
  if (r.stderr) console.error(r.stderr);
  process.exitCode = r.code;
}
