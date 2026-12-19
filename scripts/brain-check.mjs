#!/usr/bin/env node
// Brain vault schema checker (GH-237). Plain Node: no model calls, no network, never writes.
// Reads only the vault directory it is given and reports structural/schema violations.
//
//   node scripts/brain-check.mjs <vault> [--json]
//
// Also works directly as a git pre-commit hook (defaults to the current directory when
// invoked inside a git hook environment with GIT_DIR or GIT_INDEX_FILE set).
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export const RAW_KINDS = Object.freeze(['video', 'article', 'post', 'paper', 'note']);
export const WIKI_KINDS = Object.freeze(['concept', 'person', 'tool', 'method', 'claim', 'organisation', 'event']);
export const REVIEW_ACTIONS = Object.freeze(['create', 'update', 'merge', 'alias', 'contradiction']);
export const REVIEW_TIERS = Object.freeze(['small', 'normal']);

const DATED_FILE_RE = /^(\d{4}-\d{2}-\d{2})-([a-z0-9]+(?:-[a-z0-9]+)*)\.md$/;
const WIKI_FILE_RE = /^([a-z0-9]+(?:-[a-z0-9]+)*)\.md$/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_UPDATED_RE = /^(\d{4}-\d{2}-\d{2})(?:T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/;
const FACTS_HEADING_RE = /^(#{1,6})\s+facts(?:\s+#*)?\s*$/i;
const ANY_HEADING_RE = /^(#{1,6})\s+\S/;
const BULLET_RE = /^\s*[-*+]\s+/;
const END_RAW_LINK_RE = /\[\[raw\/([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]\s*$/;
const WIKI_LINK_RE = /\[\[wiki\/([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g;

export function isValidDate(str) {
  if (typeof str !== 'string') return false;
  const m = ISO_DATE_RE.exec(str.trim());
  if (!m) return false;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

export function isValidUpdated(str) {
  if (typeof str !== 'string') return false;
  const m = ISO_UPDATED_RE.exec(str.trim());
  return Boolean(m && isValidDate(m[1]));
}

function unquote(v) {
  const s = v.trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1);
  }
  return s;
}

function parseInlineList(raw) {
  const inner = raw.slice(1, -1).trim();
  if (!inner) return [];
  const items = [];
  let cur = '';
  let quote = null;
  let bracketDepth = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      cur += ch;
      if (ch === quote && inner[i - 1] !== '\\') quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === '[') {
      bracketDepth++;
      cur += ch;
    } else if (ch === ']') {
      if (bracketDepth > 0) bracketDepth--;
      cur += ch;
    } else if (ch === ',' && bracketDepth === 0) {
      items.push(unquote(cur));
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (quote || bracketDepth !== 0) return null;
  items.push(unquote(cur));
  return items;
}

export function parseFrontmatter(text) {
  const clean = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const lines = clean.split(/\r?\n/);
  if (lines[0].trim() !== '---') return { ok: false, reason: 'no frontmatter', line: 1 };
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
  if (end < 0) return { ok: false, reason: 'frontmatter is not closed', line: 1 };

  const fields = {};
  let currentListKey = null;

  for (let i = 1; i < end; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const listItem = /^\s+-\s*(.*)$/.exec(line) || /^-\s+(.*)$/.exec(line);
    if (listItem && currentListKey) {
      if (!Array.isArray(fields[currentListKey])) fields[currentListKey] = [];
      fields[currentListKey].push(unquote(listItem[1]));
      continue;
    }

    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (kv) {
      const key = kv[1];
      const rawVal = kv[2].trim();
      if (Object.hasOwn(fields, key)) {
        return { ok: false, reason: `"${key}" appears twice`, line: i + 1 };
      }
      if (rawVal === '') {
        fields[key] = null;
        currentListKey = key;
      } else if (rawVal.startsWith('[') && rawVal.endsWith(']') && !(rawVal.startsWith('[[') && rawVal.endsWith(']]'))) {
        const parsed = parseInlineList(rawVal);
        if (parsed === null) return { ok: false, reason: `unreadable list for "${key}"`, line: i + 1 };
        fields[key] = parsed;
        currentListKey = null;
      } else {
        fields[key] = unquote(rawVal);
        currentListKey = null;
      }
      continue;
    }

    return { ok: false, reason: 'unreadable frontmatter line', line: i + 1 };
  }

  return { ok: true, fields, bodyStart: end + 1 };
}

function listFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  const walk = (d) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const full = join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(full);
    }
  };
  walk(dir);
  return out.sort();
}

function normalizeRawRef(ref) {
  if (typeof ref !== 'string') return '';
  let s = ref.trim();
  const wl = /^\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]$/.exec(s);
  if (wl) s = wl[1].trim();
  s = s.replace(/\\/g, '/');
  s = s.replace(/^Brain\/raw\//, '').replace(/^raw\//, '');
  s = s.replace(/\.md$/i, '');
  return s;
}

function toPosixRel(root, absPath) {
  return relative(root, absPath).split(sep).join('/');
}

function runGit(cwd, args) {
  try {
    return {
      ok: true,
      stdout: execFileSync('git', ['-C', cwd, '-c', 'core.quotepath=false', ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    };
  } catch {
    return { ok: false, stdout: '' };
  }
}

function parseNameStatusZ(stdout) {
  const entries = [];
  const parts = stdout.split('\0');
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i];
    const file = parts[i + 1];
    if (!status || !file) continue;
    entries.push({ status, file });
  }
  return entries;
}

function checkRawImmutability(root, addFinding) {
  const inside = runGit(root, ['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.stdout.trim() !== 'true') return;
  const hasHead = runGit(root, ['rev-parse', '--verify', 'HEAD']);
  if (!hasHead.ok) return;

  const violations = new Map();
  const collect = (diffArgs) => {
    const res = runGit(root, diffArgs);
    if (!res.ok || !res.stdout) return;
    for (const { status, file } of parseNameStatusZ(res.stdout)) {
      const code = status[0];
      if (code === 'A') continue;
      if (!violations.has(file)) violations.set(file, code);
    }
  };

  // Check staged changes against HEAD (for pre-commit hook) and working tree against HEAD.
  collect(['diff', '--relative', '--cached', '--name-status', '--no-renames', '-z', '--', 'Brain/raw']);
  collect(['diff', '--relative', 'HEAD', '--name-status', '--no-renames', '-z', '--', 'Brain/raw']);

  for (const [file, code] of [...violations.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const verb = code === 'D' ? 'deleted' : 'modified';
    addFinding(file, 0, 'raw-immutable', `committed raw file was ${verb} (committed files under Brain/raw/ must never be edited or deleted)`);
  }
}

export function checkVault(dir) {
  const root = resolve(dir);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new Error(`not a folder: ${dir}`);
  }

  const findings = [];
  const add = (file, line, rule, message) => {
    findings.push({ file, line, rule, message });
  };

  const rawDir = join(root, 'Brain', 'raw');
  const wikiDir = join(root, 'Brain', 'wiki');
  const reviewDir = join(root, 'Brain', 'review');

  const rawFiles = listFiles(rawDir);
  const wikiFiles = listFiles(wikiDir);
  const reviewFiles = listFiles(reviewDir);
  const totalFiles = rawFiles.length + wikiFiles.length + reviewFiles.length;

  // 1. Check Brain/raw/ filenames & front matter
  const rawStems = new Set();
  for (const abs of rawFiles) {
    const rel = toPosixRel(root, abs);
    const sub = toPosixRel(rawDir, abs);
    const m = DATED_FILE_RE.exec(sub);
    if (!m || !isValidDate(m[1])) {
      add(rel, 0, 'filename', 'raw file must match Brain/raw/YYYY-MM-DD-<slug>.md with a valid date and lowercase slug');
    }
    if (sub.endsWith('.md') && !sub.includes('/')) {
      rawStems.add(sub.slice(0, -3));
    }
    if (!sub.toLowerCase().endsWith('.md')) continue;

    const text = readFileSync(abs, 'utf8');
    const fm = parseFrontmatter(text);
    if (!fm.ok) {
      add(rel, fm.line ?? 1, 'frontmatter', fm.reason);
      continue;
    }
    const { source, captured, kind } = fm.fields;
    if (typeof source !== 'string' || !source.trim()) {
      add(rel, 1, 'raw-frontmatter', 'missing or empty "source"');
    }
    if (typeof captured !== 'string' || !isValidDate(captured)) {
      add(rel, 1, 'raw-frontmatter', `"captured" must be a valid YYYY-MM-DD date (got ${JSON.stringify(captured ?? '')})`);
    }
    if (typeof kind !== 'string' || !RAW_KINDS.includes(kind)) {
      add(rel, 1, 'raw-frontmatter', `"kind" must be one of ${RAW_KINDS.join(', ')} (got ${JSON.stringify(kind ?? '')})`);
    }
  }

  // 2. Check Brain/raw/ immutability via git (if inside a git repo with HEAD)
  checkRawImmutability(root, add);

  // 3. Parse Brain/wiki/ files (pass 1: filenames, frontmatter, collect slugs & aliases)
  const wikiPages = [];
  const slugOwners = new Map(); // lowercase slug -> rel path
  for (const abs of wikiFiles) {
    const rel = toPosixRel(root, abs);
    const sub = toPosixRel(wikiDir, abs);
    const m = WIKI_FILE_RE.exec(sub);
    let slug = null;
    if (!m) {
      add(rel, 0, 'filename', 'wiki file must match Brain/wiki/<slug>.md with a lowercase slug');
    } else {
      slug = m[1];
      slugOwners.set(slug.toLowerCase(), rel);
    }
    if (!sub.toLowerCase().endsWith('.md')) continue;

    const text = readFileSync(abs, 'utf8');
    const fm = parseFrontmatter(text);
    if (!fm.ok) {
      add(rel, fm.line ?? 1, 'frontmatter', fm.reason);
      wikiPages.push({ abs, rel, slug, text, fm: null });
      continue;
    }

    const { kind, aliases, sources, updated } = fm.fields;
    if (typeof kind !== 'string' || !WIKI_KINDS.includes(kind)) {
      add(rel, 1, 'wiki-frontmatter', `"kind" must be one of ${WIKI_KINDS.join(', ')} (got ${JSON.stringify(kind ?? '')})`);
    }
    if (!isValidUpdated(updated)) {
      add(rel, 1, 'wiki-frontmatter', `"updated" must be a valid YYYY-MM-DD date (got ${JSON.stringify(updated ?? '')})`);
    }

    let validAliases = [];
    if (!Array.isArray(aliases)) {
      add(rel, 1, 'wiki-aliases', '"aliases" must be a list');
    } else {
      for (const a of aliases) {
        if (typeof a !== 'string' || !a.trim()) {
          add(rel, 1, 'wiki-aliases', '"aliases" contains an empty entry');
        } else {
          validAliases.push(a.trim());
        }
      }
    }

    if (!Array.isArray(sources) || sources.length === 0) {
      add(rel, 1, 'wiki-sources', '"sources" must be a list with at least one raw file');
    } else {
      for (const s of sources) {
        const stem = normalizeRawRef(s);
        if (!stem || !rawStems.has(stem)) {
          add(rel, 1, 'wiki-sources', `source ${JSON.stringify(s)} does not match an existing file in Brain/raw/`);
        }
      }
    }

    wikiPages.push({ abs, rel, slug, text, fm, aliases: validAliases });
  }

  // 4. Check alias uniqueness across wiki pages and build lookup set for [[wiki/...]] links
  const aliasOwners = new Map(); // lowercase alias -> rel path
  for (const page of wikiPages) {
    if (!page.aliases) continue;
    for (const alias of page.aliases) {
      const key = alias.toLowerCase();
      const slugOwner = slugOwners.get(key);
      if (slugOwner && slugOwner !== page.rel) {
        add(page.rel, 1, 'wiki-aliases', `alias "${alias}" collides with page slug in ${slugOwner}`);
      }
      const prevAliasOwner = aliasOwners.get(key);
      if (prevAliasOwner && prevAliasOwner !== page.rel) {
        add(page.rel, 1, 'wiki-aliases', `alias "${alias}" collides with alias in ${prevAliasOwner}`);
      } else if (!prevAliasOwner) {
        aliasOwners.set(key, page.rel);
      }
    }
  }

  const validWikiTargets = new Set([...slugOwners.keys(), ...aliasOwners.keys()]);

  // 5. Check wiki bodies: Facts bullets and [[wiki/<slug>]] links
  for (const page of wikiPages) {
    const clean = page.text.startsWith('\uFEFF') ? page.text.slice(1) : page.text;
    const lines = clean.split(/\r?\n/);
    const start = page.fm?.ok ? page.fm.bodyStart : 0;
    let fenced = false;
    let factsLevel = null;

    for (let i = start; i < lines.length; i++) {
      const rawLine = lines[i];
      const lineNo = i + 1;
      if (/^\s*(```|~~~)/.test(rawLine)) {
        fenced = !fenced;
        continue;
      }
      if (fenced) continue;

      const heading = ANY_HEADING_RE.exec(rawLine);
      if (heading) {
        const level = heading[1].length;
        const factsMatch = FACTS_HEADING_RE.exec(rawLine);
        if (factsMatch) {
          factsLevel = factsMatch[1].length;
        } else if (factsLevel !== null && level <= factsLevel) {
          factsLevel = null;
        }
        continue;
      }

      const lineNoInlineCode = rawLine.replace(/`[^`]*`/g, '');

      if (factsLevel !== null && BULLET_RE.test(rawLine)) {
        const rawEnd = END_RAW_LINK_RE.exec(lineNoInlineCode);
        if (!rawEnd) {
          add(page.rel, lineNo, 'wiki-facts', 'bullet under Facts heading must end with a [[raw/<file>]] link');
        } else {
          const stem = rawEnd[1].trim().replace(/\.md$/i, '');
          if (!rawStems.has(stem)) {
            add(page.rel, lineNo, 'wiki-facts', `Facts bullet cites [[raw/${rawEnd[1].trim()}]] which does not exist in Brain/raw/`);
          }
        }
      }

      for (const m of lineNoInlineCode.matchAll(WIKI_LINK_RE)) {
        const target = m[1].trim().replace(/\.md$/i, '');
        if (!validWikiTargets.has(target.toLowerCase())) {
          add(page.rel, lineNo, 'wiki-link', `broken link [[wiki/${m[1].trim()}]] (no matching wiki page or alias)`);
        }
      }
    }
  }

  // 6. Check Brain/review/ filenames & front matter
  for (const abs of reviewFiles) {
    const rel = toPosixRel(root, abs);
    const sub = toPosixRel(reviewDir, abs);
    const m = DATED_FILE_RE.exec(sub);
    if (!m || !isValidDate(m[1])) {
      add(rel, 0, 'filename', 'review file must match Brain/review/YYYY-MM-DD-<slug>.md with a valid date and lowercase slug');
    }
    if (!sub.toLowerCase().endsWith('.md')) continue;

    const text = readFileSync(abs, 'utf8');
    const fm = parseFrontmatter(text);
    if (!fm.ok) {
      add(rel, fm.line ?? 1, 'frontmatter', fm.reason);
      continue;
    }

    const { action, target, sources, tier } = fm.fields;
    if (typeof action !== 'string' || !REVIEW_ACTIONS.includes(action)) {
      add(rel, 1, 'review-frontmatter', `"action" must be one of ${REVIEW_ACTIONS.join(', ')} (got ${JSON.stringify(action ?? '')})`);
    }
    if (typeof target !== 'string' || !target.trim()) {
      add(rel, 1, 'review-frontmatter', 'missing or empty "target"');
    }
    if (!Array.isArray(sources) || sources.length === 0 || sources.some(s => typeof s !== 'string' || !s.trim())) {
      add(rel, 1, 'review-frontmatter', '"sources" must be a non-empty list');
    }
    if (typeof tier !== 'string' || !REVIEW_TIERS.includes(tier)) {
      add(rel, 1, 'review-frontmatter', `"tier" must be one of ${REVIEW_TIERS.join(', ')} (got ${JSON.stringify(tier ?? '')})`);
    }
  }

  const errors = findings.length;
  return {
    vault: root,
    files: totalFiles,
    errors,
    result: errors ? 'FAIL' : 'PASS',
    findings,
  };
}

export function formatReport(r) {
  const head = `brain-check: ${r.result}  ${r.files} files, ${r.errors} errors`;
  return [
    head,
    ...r.findings.map(f => `ERROR ${f.file}${f.line ? `:${f.line}` : ''}  [${f.rule}] ${f.message}`),
  ].join('\n');
}

function main(argv) {
  const args = { json: false, dir: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--json') args.json = true;
    else if (argv[i].startsWith('--')) throw new Error(`unknown argument ${argv[i]}`);
    else if (args.dir) throw new Error('give one vault folder');
    else args.dir = argv[i];
  }
  if (!args.dir && (process.env.GIT_DIR || process.env.GIT_INDEX_FILE)) {
    args.dir = process.cwd();
  }
  if (!args.dir) throw new Error('usage: brain-check.mjs <vault> [--json]');
  const r = checkVault(args.dir);
  console.log(args.json ? JSON.stringify(r, null, 2) : formatReport(r));
  return r.errors ? 1 : 0;
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isDirectRun()) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    process.exitCode = 2;
  }
}
