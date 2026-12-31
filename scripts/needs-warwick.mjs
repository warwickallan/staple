// Lines in our own rules and notes that say something needs Warwick's yes and give no source for it, and pointers to files that are gone or retired
// (STA-483, part of GH-524). A made-up "needs Warwick" stops work that Warwick never stopped. It only lists: the line, the file and whose it is. Nothing
// is changed or held up, no model is used, and a file a line points to is never opened: only its name is read, and whether it is there.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

const NEEDS = /\b(?:needs?|requires?|without|until|waits? for|waits on|awaits|only (?:with|on|after))\b.{0,50}?\b(?:Warwick['’]s|his)\s+(?:own\s+)?(?:yes|ok|words?|say(?:-so)?|approval|permission|go-ahead)\b/i;
const NOTHING = /\b(?:nothing|none)\b.*\b(?:waits?|needs?)\b|\b(?:doesn['’]t|don['’]t|no longer|never|not) needs?\b/i;
const DATE = /\b\d{1,2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\b|\b\d{4}-\d{2}-\d{2}\b/, QUOTE = /"[^"]{2,}"|“[^”]{2,}”/, NOTE = /\b\d{4}-\d{2}-\d{2}-[a-z0-9]+(?:-[a-z0-9]+)+\b/g;
const RULES = /\bhouse rules?\b|\bLimits\b/i;
// What Limits already keeps for Warwick, so the line needs no other source.
const LIMITS = /\bspend\w*|\bbuy(?:s|ing)?\b|\bbought\b|\bpaid\b|\bpay(?:s|ing)?\b(?! attention)|\brent(?:s|ed|ing)?\b|\bcosts? money|\bdelet\w*|\binternet\b|\bkeys?\b|\bprivate\b|\bCAP\b|\breal (?:customers?|mail|e-?mails?)\b|\blive app\b/i;

// A source that isn't Warwick's own words still counts when the line says so: a date, "second-hand", and where the record is.
const SECOND = /\bsecond-hand\b/i, RECORD = /\bon the map\b|\b[A-Z]{2,5}-\d+\b|(?:^|[\s(\w/])#\d+\b|https?:\/\/|['’]s chat\b|\b(?:the )?decisions list\b|\.md\b/;
// A line that guards one of these is never one to take out, only one to give a better source.
const GUARDS = new RegExp(`${LIMITS.source}|\\blive\\b|\\breleas\\w*|\\bdeploy\\w*|\\bmoney\\b|\\bcosts?\\b|\\bbill(?:s|ed|ing)?\\b|\\bpass(?:word|code)s?\\b|\\bcredentials?\\b|\\bsecrets?\\b|\\btokens?\\b|\\blog-?ins?\\b|\\bpersonal\\b|\\bcustomers?\\b|\\bpublish\\w*|\\bpublic\\b`, 'i');
export const adviceFor = x => (x.guards ? 'add the best source we have, and mark it second-hand if it is' : 'add the source or take it out');

/** A line's sentences. One ends at a full stop, a semicolon or the end of the line, but not inside words in quotation marks. */
export function sentencesOf(line) {
  const masked = line.replace(/"[^"]*"|“[^”]*”/g, q => q.replace(/[.;]/g, '\u0001')), out = [];
  let from = 0;
  for (const m of masked.matchAll(/;|\.(?=\s|$|[)*_\]])/g)) { out.push(line.slice(from, m.index + 1)); from = m.index + 1; }
  out.push(line.slice(from));
  return out.map(s => s.trim()).filter(Boolean);
}

/** Lines that aren't rules in force: the house rules' own Limits, and anything in a code block. */
function* linesOf(text, skipLimits) {
  let limits = false, code = false;
  for (const [i, line] of text.split(/\r?\n/).entries()) {
    if (/^\s*(?:```|~~~)/.test(line)) { code = !code; continue; }
    if (/^#{1,3} /.test(line)) limits = skipLimits && /^#+ Limits\b/i.test(line);
    if (!limits && !code) yield [i + 1, line];
  }
}

/** Sentences that say something needs Warwick, with no source in them or in the one just before: [{ line, says, guards }], `guards` when the line guards live, money, keys or private data. `notes` are the names in the decisions list. */
export function needsWarwick(text, { notes = new Set(), skipLimits = false } = {}) {
  const found = [];
  for (const [line, words] of linesOf(text, skipLimits)) {
    const all = sentencesOf(words);
    all.forEach((says, i) => {
      if (!NEEDS.test(says) || NOTHING.test(says)) return;
      const source = s => (/\bWarwick\b/.test(s) && DATE.test(s) && QUOTE.test(s)) || (SECOND.test(s) && DATE.test(s) && RECORD.test(s)) || (s.match(NOTE) ?? []).some(n => notes.has(n)) || RULES.test(s) || LIMITS.test(s);
      if (![says, all[i - 1] ?? ''].some(source)) found.push({ line, says, guards: GUARDS.test(words) });
    });
  }
  return found;
}

const RETIRED = /(?:^|[\s._()-])(?:archived?|retired|old|backup|bak)(?=$|[\s._()\d-])/i, FILE = /\.(?:md|mjs|cjs|js|ts|tsx|py|ps1|cmd|sh|json|jsonl|yml|yaml|html|txt|base)(?:\.bak[\w.-]*)?$/i;
const DRIVE = /(?<![\w/])[A-Za-z]:[\\/][^\s"'`]+/g, FULL = /^(?:[A-Za-z]:)?[\\/]/;
/** The paths a line points to: a full Windows one, one in backticks, or a link to a file. One with a blank to fill in isn't a pointer. */
function pathsIn(line) {
  const out = new Set(), add = p => { const s = p.trim().replace(/[),.;:'"\]]+$/, '').replace(/#.*$/, ''); if (s && !/[<>*{}$|…]|\.\.\./.test(s) && !/^\w{2,}:/.test(s)) out.add(s); };
  let rest = line.replace(/`([^`]+)`/g, (_, s) => { if (/^[A-Za-z]:[\\/]/.test(s) ? !/\s-/.test(s) : /^[^\s]+$/.test(s) && /[\\/]/.test(s) && FILE.test(s)) add(s); else for (const m of s.matchAll(DRIVE)) add(m[0]); return ' '; });
  rest = rest.replace(/\]\(([^)\s]+)\)/g, (_, s) => { if (FILE.test(s.replace(/#.*$/, ''))) add(decodeURI(s)); return ' '; });
  for (const m of rest.matchAll(DRIVE)) add(m[0]);
  return [...out];
}

/** The machine a page says, in its first lines, that its paths are on, when that isn't this one; else null. */
export const pathsOn = text => /\bpaths?\b[^\n]*\bon the (Beast)\b/i.exec(text.split(/\r?\n/).slice(0, 10).join('\n'))?.[1] ?? null;

/**
 * Pointers to a file that is gone or retired: [{ line, path, why }]. `there(path)` says whether it exists: true, false, or null when that can't be told.
 * On a page whose paths are on another machine nobody here can say a file is gone, so each such pointer has `elsewhere`, that machine's name.
 */
export function deadPointers(text, { there, skipLimits = false }) {
  const elsewhere = pathsOn(text);
  const found = [];
  for (const [line, words] of linesOf(text, skipLimits)) {
    if (/^[\s>*_-]*(?:Sources|Who, when)\b[*_]*:/i.test(words)) continue;   // history, not a pointer to follow
    for (const path of pathsIn(words)) {
      const retired = path.split(/[\\/]/).some(p => RETIRED.test(p)), here = elsewhere ? null : there(path);
      if (here === false) found.push({ line, path, why: 'is gone' });
      else if (retired) found.push({ line, path, why: 'is named as retired' });
      else if (elsewhere) found.push({ line, path, elsewhere });
    }
  }
  return found;
}

const REPOS = { 'warwickallan/staple': 'Keel', 'FusionOSv2/staple-app': 'Keel', 'FusionOSv2/brain': 'Keel', 'FusionOSv2/cockpit': 'Keel', 'FusionOSv2/mabel': 'Percy' };
const PAGES = ['CLAUDE.md', 'AGENTS.md', 'DECISIONS.md', 'WAYFINDER.md', 'docs/DECISIONS.md', 'docs/WAYFINDER.md'];
const SKILL_LEADS = new Map([['cap-safe-handoff', 'Travers']]);   // Every other skill is Silas's.
const list = dir => (existsSync(dir) ? readdirSync(dir) : []);

/** The pages on this PC: { file, owner }. Not CAP's or Commercial's, and not the start file of an agent whose folder is closed to the builders. */
export function pagesHere({ vault, agents, closed = ['Veritas'] }) {
  const names = list(join(vault, 'Agents')).filter(n => existsSync(join(vault, 'Agents', n, 'contract.md'))), projects = join(vault, 'Projects', 'Staple');
  const start = names.filter(n => !closed.includes(n)).flatMap(n => ['CLAUDE.md', 'AGENTS.md', 'GEMINI.md'].map(f => ({ file: join(agents, n, f), owner: n })));
  return [
    { file: join(vault, 'Home.md'), owner: 'Marley' }, { file: join(vault, 'MABEL', 'AGENTS.md'), owner: 'Percy' }, { file: join(vault, 'Projects', 'MABEL', 'MABEL.md'), owner: 'Percy' },
    ...names.map(n => ({ file: join(vault, 'Agents', n, 'contract.md'), owner: n })), ...start,
    ...list(join(vault, 'Skills')).map(n => ({ file: join(vault, 'Skills', n, 'SKILL.md'), owner: SKILL_LEADS.get(n) ?? 'Silas' })),
    { file: join(projects, 'Staple.md'), owner: 'Marley' }, ...list(projects).filter(n => n !== 'CAP').map(n => ({ file: join(projects, n, `${n}.md`), owner: 'Marley' })),
    ...['SCHEMA.md', 'SPEC.md'].map(f => ({ file: join(vault, 'Brain', f), owner: 'Marley' })),
  ].filter(p => existsSync(p.file) && statSync(p.file).isFile());
}

// A Linux path is another machine's, and a short one may start from a folder this can't know, so neither is called gone.
const isHere = (path, from) => (/^[A-Za-z]:/.test(path) ? existsSync(path) : !FULL.test(path) && from.some(d => existsSync(join(d, path))) ? true : null);
const slashed = p => p.replaceAll('\\', '/');

/**
 * Every page looked at: { needs, dead, elsewhere, unread, pages }. `github(args)` runs gh and gives its answer; the repos are read from their main branch there,
 * never from a working copy. A page that can't be read is named, so it is never taken for a clean one.
 */
export function lookThrough({ vault, agents, github, notes, repos = REPOS }) {
  const needs = [], dead = [], elsewhere = [], unread = [];
  let pages = 0;
  const look = (where, owner, text, there) => {
    const skipLimits = /\bAGENTS\.md$/.test(where); pages++;
    needs.push(...needsWarwick(text, { notes, skipLimits }).map(x => ({ ...x, where, owner })));
    for (const x of deadPointers(text, { there, skipLimits })) (x.elsewhere ? elsewhere : dead).push({ ...x, where, owner });
  };
  for (const { file, owner } of pagesHere({ vault, agents })) try { look(slashed(file), owner, readFileSync(file, 'utf8'), p => isHere(p, [dirname(file), vault, join(agents, owner)])); } catch (e) { unread.push({ where: slashed(file), why: e.message.split('\n')[0].slice(0, 120) }); }
  for (const [repo, owner] of Object.entries(repos)) try {
    const { tree } = JSON.parse(github(['api', `repos/${repo}/git/trees/HEAD?recursive=1`])), files = new Set(tree.map(t => t.path));
    for (const page of PAGES.filter(p => files.has(p))) look(`${repo} ${page}`, owner, Buffer.from(JSON.parse(github(['api', `repos/${repo}/contents/${page}`])).content, 'base64').toString('utf8'), p => isHere(p, []));
  } catch (e) { unread.push({ where: repo, why: e.message.split('\n')[0].slice(0, 120) }); }
  if (!pages) throw new Error('no page was found to look at');
  return { needs, dead, elsewhere, unread, pages };
}
