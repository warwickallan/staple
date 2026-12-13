#!/usr/bin/env node
// Memory checker (GH-71, part of #71). Plain Node: no model calls, no network, never writes.
// It reads one agent's memory folder (MEMORY.md, plus one-fact .md files with frontmatter) and reports
// structural faults, so an agent's memory isn't graded only by the agent itself.
//
//   node scripts/memory-check.mjs <memory folder> [--today YYYY-MM-DD] [--json]
//
// ERROR (exit 1): MEMORY.md missing; a fact file with no frontmatter, unreadable frontmatter, or a missing
//   name, description or type; a broken [[link]] or file link; two facts with the same name.
// WARN (exit 0): a type outside user/feedback/project/reference; near-identical descriptions; a fact file the
//   index never mentions; an index line over 150 characters; a line that reads as live state ("pending",
//   "awaiting", "next step", or today's date, unless the date is provenance in brackets after a name, such as
//   "(Warwick, 13 Dec)"). Live state belongs on the card, not in memory (#71, Pax point 1).
// Fenced and inline code are ignored. Content is reported by file and line only; the checker repairs nothing.
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export const INDEX = 'MEMORY.md';
export const REQUIRED = Object.freeze(['name', 'description', 'type']);
export const TYPES = Object.freeze(['user', 'feedback', 'project', 'reference']);
export const MAX_INDEX_LINE = 150;
export const NEAR_DUPLICATE = 0.85;
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const LIVE_WORDS = /\b(pending|awaiting|next step|next steps)\b/i;

// Frontmatter: '---' first line, 'key: value' lines, '---'. Indented lines continue the previous value.
export function parseFrontmatter(text) {
  const lines = text.split(/\r?\n/);
  if (lines[0].trim() !== '---') return { ok: false, reason: 'no frontmatter' };
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
  if (end < 0) return { ok: false, reason: 'frontmatter is not closed' };
  const fields = {};
  let last = null;
  for (let i = 1; i < end; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const m = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (m) {
      if (Object.hasOwn(fields, m[1])) return { ok: false, reason: `"${m[1]}" appears twice`, line: i + 1 };
      fields[m[1]] = unquote(m[2]); last = m[1];
    } else if (/^\s+\S/.test(line) && last) fields[last] = `${fields[last]} ${line.trim()}`.trim();
    else return { ok: false, reason: `unreadable frontmatter line`, line: i + 1 };
  }
  return { ok: true, fields, bodyStart: end + 1 };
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

export function todayPatterns(today) {
  const [y, mo, d] = today.split('-').map(Number);
  const full = MONTHS[mo - 1], mon = `(?:${full}|${full.slice(0, 3)}${full === 'september' ? '|sept' : ''})`;
  return [new RegExp(`\\b${today}\\b`), new RegExp(`\\b0?${d}\\s+${mon}\\b\\.?(\\s+${y})?`, 'i'), new RegExp(`\\b${mon}\\b\\.?\\s+0?${d}(st|nd|rd|th)?\\b`, 'i')];
}

// A date in brackets after a name is provenance, not live state: "(Warwick, 13 Dec)" (Marley, 13 Dec).
// Only that bracket is dropped before the date check, so a bare date elsewhere on the line is still flagged.
export function withoutProvenance(line, patterns) {
  return line.replace(/\(\s*[A-Z][^(),]{0,40},\s*([^()]{1,40})\)/g, (whole, rest) => (patterns.some(r => r.test(rest)) ? '' : whole));
}

const words = (s) => new Set(String(s).toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean));
export function similarity(a, b) {
  const x = words(a), y = words(b);
  if (!x.size || !y.size) return 0;
  let both = 0; for (const w of x) if (y.has(w)) both++;
  return both / (x.size + y.size - both);
}

function listMarkdown(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.toLowerCase().endsWith('.md')) out.push(p);
    }
  };
  walk(dir);
  return out.sort();
}

export function checkMemory(dir, { today = new Date().toISOString().slice(0, 10) } = {}) {
  const root = resolve(dir);
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`not a folder: ${dir}`);
  const findings = [];
  const add = (level, file, line, rule, message) => findings.push({ level, file: relative(root, file).split(sep).join('/'), line, rule, message });
  const files = listMarkdown(root);
  const indexPath = join(root, INDEX);
  const isIndexFile = (f) => basename(f) === INDEX;   // a nested MEMORY.md is an index too, never a fact
  const facts = files.filter(f => !isIndexFile(f));
  const byStem = new Map(files.map(f => [basename(f, '.md').toLowerCase(), f]));
  const names = new Map();
  const live = todayPatterns(today);

  // Facts: frontmatter, required fields, type, duplicate names.
  const parsed = [];
  for (const f of facts) {
    const fm = parseFrontmatter(readFileSync(f, 'utf8'));
    if (!fm.ok) { add('error', f, fm.line ?? 1, 'frontmatter', fm.reason); continue; }
    const missing = REQUIRED.filter(k => !fm.fields[k]);
    if (missing.length) add('error', f, 1, 'frontmatter', `missing ${missing.join(', ')}`);
    if (fm.fields.type && !TYPES.includes(fm.fields.type.toLowerCase())) add('warn', f, 1, 'type', `type "${fm.fields.type}" is not one of ${TYPES.join(', ')}`);
    if (fm.fields.name) {
      const key = fm.fields.name.trim().toLowerCase();
      if (names.has(key)) add('error', f, 1, 'duplicate', `same name as ${relative(root, names.get(key)).split(sep).join('/')}`);
      else names.set(key, f);
    }
    parsed.push({ file: f, fields: fm.fields });
  }
  for (let i = 0; i < parsed.length; i++) {
    for (let j = i + 1; j < parsed.length; j++) {
      const a = parsed[i].fields.description, b = parsed[j].fields.description;
      if (a && b && similarity(a, b) >= NEAR_DUPLICATE) add('warn', parsed[j].file, 1, 'duplicate', `description nearly the same as ${relative(root, parsed[i].file).split(sep).join('/')}`);
    }
  }

  // Every file: links and live state. The index: line length.
  const indexed = new Set();
  if (!existsSync(indexPath)) add('error', indexPath, 0, 'index', `${INDEX} is missing`);
  for (const f of files) {
    const lines = proseLines(readFileSync(f, 'utf8'));
    const isIndex = isIndexFile(f);
    const bodyStart = isIndex ? 0 : (parseFrontmatter(lines.join('\n')).bodyStart ?? 0);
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
        if (line.length > MAX_INDEX_LINE) add('warn', f, n, 'index-line', `${line.length} characters (over ${MAX_INDEX_LINE})`);
      }
      if (i < bodyStart && !isIndex) return;   // frontmatter: links checked above, no live-state scan
      const dated = withoutProvenance(line, live);
      const why = LIVE_WORDS.exec(line)?.[0] ?? (live.some(r => r.test(dated)) ? `today's date (${today})` : null);
      if (why) add('warn', f, n, 'live-state', `reads as live state ("${why}"): put it on the card`);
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
