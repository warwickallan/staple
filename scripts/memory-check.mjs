#!/usr/bin/env node
// Memory checker (GH-71, part of #71). Plain Node: no model calls, no network, never writes.
// It reads one agent's memory folder (MEMORY.md, plus one-fact .md files with frontmatter) and reports
// structural faults, so an agent's memory isn't graded only by the agent itself.
//
//   node scripts/memory-check.mjs <memory folder> [--today YYYY-MM-DD] [--json]
//
// An index is any MEMORY.md, plus any INDEX*.md an index links to (second indexes). Folders named archive* are not
// checked, but a link into one still resolves.
//
// ERROR (exit 1): MEMORY.md missing ("no MEMORY.md here"); a fact file with no frontmatter, unreadable frontmatter, or a missing
//   name, description or type; a broken [[link]] or file link; two facts with the same name.
// WARN (exit 0): a type outside user/feedback/project/reference; near-identical descriptions; a fact file the
//   index never mentions; a MEMORY.md line over 150 characters. There is no live-state rule: matching words like
//   "waiting on" was nearly all noise (STA-175, 30 Dec 2026).
//   Dates are never flagged: a bare date is usually provenance, and flagging it was noise (PR 99 review).
//   --today and checkMemory's `today` option are still accepted, so existing callers keep working, but no rule uses them.
// Fenced and inline code are ignored. Content is reported by file and line only; the checker repairs nothing.
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export const INDEX = 'MEMORY.md';
export const REQUIRED = Object.freeze(['name', 'description', 'type']);
export const TYPES = Object.freeze(['user', 'feedback', 'project', 'reference']);
export const MAX_INDEX_LINE = 150;
export const NEAR_DUPLICATE = 0.85;
const ARCHIVE_DIR = /^(memory-)?archive(\b|_)/i;
const SECOND_INDEX = /^INDEX[\w-]*\.md$/i;

// Frontmatter: '---' first line, 'key: value' lines, '---'. Indented lines continue the previous value.
export function parseFrontmatter(text) {
  const lines = text.split(/\r?\n/);
  if (lines[0].trim() !== '---') return { ok: false, reason: 'no frontmatter' };
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
  if (end < 0) return { ok: false, reason: 'frontmatter is not closed' };
  const fields = {};
  let last = null, map = null;   // map: a key with no value whose indented 'key: value' lines nest under it
  for (let i = 1; i < end; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const m = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    const nested = /^\s+([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (m) {
      if (Object.hasOwn(fields, m[1])) return { ok: false, reason: `"${m[1]}" appears twice`, line: i + 1 };
      fields[m[1]] = unquote(m[2]); last = m[1]; map = m[2].trim() ? null : m[1];
    } else if (nested && map) {
      if (typeof fields[map] !== 'object') fields[map] = {};
      if (Object.hasOwn(fields[map], nested[1])) return { ok: false, reason: `"${map}.${nested[1]}" appears twice`, line: i + 1 };
      fields[map][nested[1]] = unquote(nested[2]);
    } else if (/^\s+\S/.test(line) && last && typeof fields[last] === 'string') fields[last] = `${fields[last]} ${line.trim()}`.trim();
    else return { ok: false, reason: `unreadable frontmatter line`, line: i + 1 };
  }
  return { ok: true, fields, bodyStart: end + 1 };
}

// A field at the top level, or nested under metadata: (Claude Code memory writes 'metadata:' then '  type: feedback').
export function fieldOf(fields, key) {
  const top = fields[key];
  if (typeof top === 'string' && top) return top;
  const nested = fields.metadata && typeof fields.metadata === 'object' ? fields.metadata[key] : null;
  return typeof nested === 'string' && nested ? nested : null;
}

const unquote = (v) => { const s = v.trim(); return /^(['"]).*\1$/.test(s) ? s.slice(1, -1) : s; };

// Lines with fenced blocks blanked and inline code removed, numbering kept.
export function proseLines(text) {
  let fenced = false;
  return text.split(/\r?\n/).map((line) => {
    if (/^\s*(```|~~~)/.test(line)) { fenced = !fenced; return ''; }
    return fenced ? '' : line.replace(/`[^`]*`/g, '');
  });
}

export function linksIn(line) {
  const out = [];
  for (const m of line.matchAll(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g)) out.push({ kind: 'wiki', target: m[1].trim() });
  for (const m of line.matchAll(/(?<!!)\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const t = m[1].trim();
    if (/^[a-z][a-z0-9+.-]*:/i.test(t) || t.startsWith('#')) continue;   // URLs, mailto:, in-page anchors
    out.push({ kind: 'file', target: t });
  }
  return out;
}

const words = (s) => new Set(String(s).toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean));
export function similarity(a, b) {
  const x = words(a), y = words(b);
  if (!x.size || !y.size) return 0;
  let both = 0; for (const w of x) if (y.has(w)) both++;
  return both / (x.size + y.size - both);
}

// Every .md file, split into the ones to check and the archived ones (link targets only).
function listMarkdown(dir) {
  const out = [], archived = [];
  const walk = (d, old) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p, old || ARCHIVE_DIR.test(e.name));
      else if (e.isFile() && e.name.toLowerCase().endsWith('.md')) (old ? archived : out).push(p);
    }
  };
  walk(dir, false);
  return { files: out.sort(), archived: archived.sort() };
}

// MEMORY.md files, then every INDEX*.md that one of them (or an index found this way) links to.
function findIndexes(files) {
  const found = new Set(files.filter(f => basename(f) === INDEX));
  const byName = new Map(files.map(f => [basename(f, '.md').toLowerCase(), f]));
  for (const f of found) {   // a Set grows while it is walked, so chains are followed
    for (const line of proseLines(readFileSync(f, 'utf8'))) for (const link of linksIn(line)) {
      let p = link.target.split('#')[0];
      try { p = decodeURIComponent(p); } catch { /* keep as written */ }
      const target = link.kind === 'wiki' ? byName.get(p.replace(/\.md$/i, '').toLowerCase()) : resolve(dirname(f), p);
      if (target && SECOND_INDEX.test(basename(target)) && files.includes(target)) found.add(target);
    }
  }
  return found;
}

export function checkMemory(dir, _options = {}) {   // _options.today is accepted for old callers and unused
  const root = resolve(dir);
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`not a folder: ${dir}`);
  const findings = [];
  const add = (level, file, line, rule, message) => findings.push({ level, file: relative(root, file).split(sep).join('/'), line, rule, message });
  const { files, archived } = listMarkdown(root);
  const indexPath = join(root, INDEX);
  const indexes = findIndexes(files);
  const isIndexFile = (f) => indexes.has(f);   // an index is never a fact
  const facts = files.filter(f => !isIndexFile(f));
  const byStem = new Map([...archived, ...files].map(f => [basename(f, '.md').toLowerCase(), f]));
  const names = new Map();

  // Facts: frontmatter, required fields, type, duplicate names.
  const parsed = [];
  for (const f of facts) {
    const fm = parseFrontmatter(readFileSync(f, 'utf8'));
    if (!fm.ok) { add('error', f, fm.line ?? 1, 'frontmatter', fm.reason); continue; }
    const missing = REQUIRED.filter(k => !fieldOf(fm.fields, k));
    if (missing.length) add('error', f, 1, 'frontmatter', `missing ${missing.join(', ')}`);
    const type = fieldOf(fm.fields, 'type');
    if (type && !TYPES.includes(type.toLowerCase())) add('warn', f, 1, 'type', `type "${type}" is not one of ${TYPES.join(', ')}`);
    // fieldOf, never the raw field: 'name:' or 'description:' with nested lines is a map, not text.
    const name = fieldOf(fm.fields, 'name');
    if (name) {
      const key = name.trim().toLowerCase();
      if (names.has(key)) add('error', f, 1, 'duplicate', `same name as ${relative(root, names.get(key)).split(sep).join('/')}`);
      else names.set(key, f);
    }
    parsed.push({ file: f, description: fieldOf(fm.fields, 'description') });
  }
  for (let i = 0; i < parsed.length; i++) {
    for (let j = i + 1; j < parsed.length; j++) {
      const a = parsed[i].description, b = parsed[j].description;
      if (a && b && similarity(a, b) >= NEAR_DUPLICATE) add('warn', parsed[j].file, 1, 'duplicate', `description nearly the same as ${relative(root, parsed[i].file).split(sep).join('/')}`);
    }
  }

  // Every file: links. MEMORY.md: line length (it is what loads at start-up).
  const indexed = new Set();
  if (!existsSync(indexPath)) add('error', indexPath, 0, 'no MEMORY.md here', 'no MEMORY.md here');
  for (const f of files) {
    const lines = proseLines(readFileSync(f, 'utf8'));
    const isIndex = isIndexFile(f);
    lines.forEach((line, i) => {
      const n = i + 1;
      for (const link of linksIn(line)) {
        let target = null;
        if (link.kind === 'wiki') {
          const key = link.target.replace(/\.md$/i, '').toLowerCase();
          target = byStem.get(key) ?? byStem.get(basename(key)) ?? names.get(link.target.toLowerCase()) ?? null;
        } else {
          let p = link.target.split('#')[0];
          try { p = decodeURIComponent(p); } catch { /* keep as written */ }
          const abs = resolve(dirname(f), p);
          target = existsSync(abs) ? abs : null;
        }
        if (!target) add('error', f, n, 'link', `broken ${link.kind === 'wiki' ? `[[${link.target}]]` : `link ${link.target}`}`);
        else if (isIndex) indexed.add(resolve(target));
      }
      if (isIndex) {
        for (const g of facts) if (line.includes(basename(g))) indexed.add(g);
        if (basename(f) === INDEX && line.length > MAX_INDEX_LINE) add('warn', f, n, 'index-line', `${line.length} characters (over ${MAX_INDEX_LINE})`);
      }
    });
  }
  if (existsSync(indexPath)) for (const g of facts) if (!indexed.has(g)) add('warn', g, 0, 'index', `not mentioned in ${INDEX}`);

  const errors = findings.filter(x => x.level === 'error').length;
  const warnings = findings.length - errors;
  return { folder: root, files: files.length, errors, warnings, result: errors ? 'FAIL' : warnings ? 'WARN' : 'PASS', findings };
}

export function formatReport(r) {
  const head = `memory-check: ${r.result}  ${r.files} files, ${r.errors} errors, ${r.warnings} warnings`;
  return [head, ...r.findings.map(f => `${f.level === 'error' ? 'ERROR' : 'WARN '} ${f.file}${f.line ? `:${f.line}` : ''}  [${f.rule}] ${f.message}`)].join('\n');
}

function main(argv) {
  const args = { json: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--json') args.json = true;
    else if (argv[i] === '--today') { args.today = argv[++i]; if (!/^\d{4}-\d{2}-\d{2}$/.test(args.today ?? '')) throw new Error('--today needs YYYY-MM-DD'); }
    else if (argv[i].startsWith('--')) throw new Error(`unknown argument ${argv[i]}`);
    else if (args.dir) throw new Error('give one memory folder');
    else args.dir = argv[i];
  }
  if (!args.dir) throw new Error('usage: memory-check.mjs <memory folder> [--today YYYY-MM-DD] [--json]');
  const r = checkMemory(args.dir, { today: args.today });
  console.log(args.json ? JSON.stringify(r, null, 2) : formatReport(r));
  return r.errors ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exitCode = 2; }
}
