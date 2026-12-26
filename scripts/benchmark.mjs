#!/usr/bin/env node
// Read-only agent benchmark (GH-74): passive measurement over real Staple PRs.
// Zero LLM calls, zero file writes, zero mutating HTTP requests.
//
//   node scripts/benchmark.mjs [--days 28] [--json] [--repo owner/name]
//                              [--usage-history <path>] [--fixture <path>] [--token-stdin]
//
// GitHub: GITHUB_TOKEN or GH_TOKEN if set (never printed), else unauthenticated.
// Board diagnostics (optional): queried only when STAPLE_BOARD_KEY is set.
// Exit 0 ok, 1 runtime/API error, 2 invalid CLI arguments or GitHub rate-limit/refusal.

import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { traceLine, parseVerdict, summariseCi } from './trace.mjs';
import {
  DEFAULT_USAGE_DIR,
  DEFAULT_USAGE_HISTORY,
  POOLS,
  PRICES_GBP_PER_MONTH,
  pricesOn,
  WEEKS_PER_MONTH,
} from './usage-snapshot.mjs';

const DEFAULT_REPO = 'warwickallan/staple';
const DEFAULT_DAYS = 28;
const DEFAULT_BOARD = 'http://127.0.0.1:3100';
const MAX_PR_PAGES = 10;
const MAX_COMMENT_PAGES = 3;
const MAX_COMMIT_PAGES = 3;
const MIN_CELL_N = 10;
const Z_95 = 1.959963984540054;
const WEEKLY_KINDS = new Set(['seven_day', 'weekly', 'week']);
const BUCKET_ORDER = Object.freeze(['S', 'M', 'L', 'unknown']);

const USAGE = 'usage: node scripts/benchmark.mjs [--days 28] [--json] [--repo owner/name] [--usage-history <path>] [--fixture <path>] [--token-stdin]';

class Fail extends Error {
  constructor(message, code = 1) {
    super(message);
    this.code = code;
  }
}

// ---- secrets ------------------------------------------------------------------------------------

export function redactSecrets(text, env = process.env) {
  let out = String(text ?? '');
  const secrets = [env?.GITHUB_TOKEN, env?.GH_TOKEN, env?.STAPLE_BOARD_KEY]
    .filter(s => typeof s === 'string' && s.length > 0);
  for (const s of secrets) out = out.split(s).join('[REDACTED]');
  return out;
}

// ---- statistics ---------------------------------------------------------------------------------

export function wilson95(k, n) {
  if (!Number.isFinite(n) || n <= 0) {
    return { k: 0, n: 0, rate: null, low: null, high: null, tooFew: true };
  }
  const clampedK = Math.max(0, Math.min(n, k));
  const p = clampedK / n;
  const z2 = Z_95 * Z_95;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const margin = (Z_95 * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n)) / denom;
  return {
    k: clampedK,
    n,
    rate: p,
    low: clampedK === 0 ? 0 : Math.max(0, center - margin),
    high: clampedK === n ? 1 : Math.min(1, center + margin),
    tooFew: n < MIN_CELL_N,
  };
}

function fmtPct(v) {
  return `${(v * 100).toFixed(1)}%`;
}

export function formatWilson(w) {
  if (!w || w.n === 0 || w.rate === null) return 'n/a';
  const ci = `${fmtPct(w.low)}–${fmtPct(w.high)}`;
  return `${w.k}/${w.n} ${fmtPct(w.rate)} (${ci}${w.tooFew ? ', too few' : ''})`;
}

// ---- pure parsers -------------------------------------------------------------------------------

export function sizeBucket(additions, deletions) {
  if (additions == null && deletions == null) return 'unknown';
  const loc = Math.max(0, Number(additions ?? 0)) + Math.max(0, Number(deletions ?? 0));
  if (!Number.isFinite(loc)) return 'unknown';
  if (loc <= 50) return 'S';
  if (loc <= 300) return 'M';
  return 'L';
}

function isPlaceholder(s) {
  const t = s.trim();
  return !t || /^<.*>$/.test(t) || /^(?:unknown|tbd|n\/a|none|missing)$/i.test(t);
}

export function parseBuiltBy(body) {
  const raw = traceLine(body, 'Built by');
  if (raw === 'MISSING') {
    return { raw, agent: null, harness: null, model: 'unattributed', effort: null };
  }
  const value = raw.replace(/^built\s+by\s*:\s*/i, '').trim();
  if (isPlaceholder(value)) {
    return { raw, agent: null, harness: null, model: 'unattributed', effort: null };
  }

  if (value.includes('/')) {
    const parts = value.split('/').map(p => p.trim()).filter(Boolean);
    if (parts.length >= 3) {
      const model = isPlaceholder(parts[2]) ? 'unattributed' : parts[2];
      return {
        raw,
        agent: isPlaceholder(parts[0]) ? null : parts[0],
        harness: isPlaceholder(parts[1]) ? null : parts[1],
        model,
        effort: parts[3] && !isPlaceholder(parts[3]) ? parts[3] : null,
      };
    }
    if (parts.length === 2) {
      const model = isPlaceholder(parts[1]) ? 'unattributed' : parts[1];
      return {
        raw,
        agent: isPlaceholder(parts[0]) ? null : parts[0],
        harness: null,
        model,
        effort: null,
      };
    }
  }

  const paren = /^([^(]+?)\s*\(([^)]+)\)/.exec(value);
  if (paren) {
    const agent = isPlaceholder(paren[1]) ? null : paren[1].trim();
    const model = isPlaceholder(paren[2]) ? 'unattributed' : paren[2].trim();
    return { raw, agent, harness: null, model, effort: null };
  }

  return { raw, agent: value, harness: null, model: 'unattributed', effort: null };
}

export function inferPool(model) {
  const m = String(model ?? '').toLowerCase();
  if (!m || m === 'unattributed') return null;
  if (/claude|anthropic|sonnet|opus|haiku/.test(m)) return 'anthropic';
  if (/gpt|codex|openai|\bo[134](?:-|$)/.test(m)) return 'openai';
  if (/grok|xai/.test(m)) return 'grok';
  if (/gemini|google/.test(m)) return 'google-gemini';
  if (/muse|llama|meta/.test(m)) return 'meta-muse';
  return null;
}

// One row per model, however its name was written ("Claude Opus.", "Opus", "claude-opus-5-5"). `key` groups the rows;
// `id` keeps the version when the line gave one. A name that fits no model, or a line naming two builders' models, is
// unattributed: counted, never dropped and never guessed.
const UNPLACED = Object.freeze({ key: 'unattributed', id: 'unattributed' });
const TIERS = [
  ['claude', /\b(opus|sonnet|haiku|fable)\b/gi],
  ['gemini', /\b(neon|hydrogen|flash)\b|\bgemini[\s-]*[\d.]*[\s-]*(pro)\b/gi],
  ['gpt', /\b(sol|luna|terra|astra)\b/gi],
];

function modelsNamed(text) {
  const found = new Set();
  for (const [maker, re] of TIERS) for (const m of text.matchAll(re)) found.add(`${maker}-${(m[1] ?? m[2]).toLowerCase()}`);
  if (/\bgrok\b/i.test(text)) found.add('grok');
  // GPT and nothing else names some of its models by number alone.
  const gpt = /\bgpt-?\s?(\d+(?:\.\d+)?)/i.exec(text);
  if (gpt && ![...found].some(k => k.startsWith('gpt-'))) found.add(`gpt-${gpt[1]}`);
  return [...found];
}

export function canonicalModel(name, line = '') {
  const outside = t => String(t ?? '').replace(/\([^)]*\)/g, ' ');
  if (/\bthen\b/i.test(line) && modelsNamed(outside(line)).length > 1) return UNPLACED;
  // Brackets hold asides ("Sonnet (seed additions by Opus)"), so they are read only when nothing outside them names a
  // model. Failing that, the line's first sentence: "Marley (Claude / Opus 5.6 / medium)".
  const first = String(line).split(/[.;](?:\s|$)/)[0];
  const text = [outside(name), String(name ?? ''), first].find(t => modelsNamed(t).length) ?? '';
  const keys = modelsNamed(text);
  if (keys.length !== 1) return UNPLACED;
  const [key] = keys;
  if (/^gpt-\d/.test(key)) return { key, id: key };
  const word = key.split('-').pop();
  const version = (new RegExp(`\\b${word}[\\s-]+(\\d+(?:[.-]\\d+)?)(?!\\d|[.-]\\d)`, 'i').exec(text)
    ?? new RegExp(`(\\d+(?:[.-]\\d+)?)[\\s-]+${word}\\b`, 'i').exec(text))?.[1];
  if (!version) return { key, id: key };
  const [maker, tier] = key.split('-');
  // Written the way each maker writes its own: claude-opus-5-5, gemini-4-neon, gpt-6.2-sol, grok-4.7.
  return { key, id: maker === 'claude' ? `${key}-${version.replace('.', '-')}` : tier ? `${maker}-${version.replace('-', '.')}-${tier}` : `${maker}-${version.replace('-', '.')}` };
}

function isTestsCheckName(name) {
  const n = String(name ?? '').trim();
  return /^tests$/i.test(n) || /(?:^|\/|\s)tests$/i.test(n) || /^staple\s+tests$/i.test(n);
}

// Measure 2: First-pass CI for app/** PRs only.
// Uses summariseCi from scripts/trace.mjs; if tests was skipped or did not run, returns 'n/a'.
export function classifyFirstPassCi(checkRuns) {
  const summary = summariseCi(Array.isArray(checkRuns) ? checkRuns : []);
  if (!summary.runs.length) return { status: 'n/a', reason: 'no CI runs', summary };
  const testRuns = summary.runs.filter(r => isTestsCheckName(r.name));
  if (!testRuns.length) return { status: 'n/a', reason: 'no tests check', summary };
  const executed = testRuns.filter(r => r.status !== 'SKIPPED');
  if (!executed.length) return { status: 'n/a', reason: 'tests skipped', summary };
  if (executed.some(r => r.status === 'FAIL')) return { status: 'FAIL', reason: 'tests failed', summary };
  if (executed.some(r => r.status === 'PENDING')) return { status: 'n/a', reason: 'tests pending', summary };
  return { status: 'PASS', reason: 'tests passed', summary };
}

function commitTimestampMs(c) {
  const raw = c?.commit?.committer?.date ?? c?.commit?.author?.date ?? c?.committer?.date ?? c?.author?.date ?? c?.date ?? null;
  const ms = raw ? Date.parse(raw) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

// Measure 3: Rework = FAIL verdict count + commits pushed after first cross-family check comment.
export function computeRework(comments, commits, headSha) {
  const verdicts = [];
  let firstVerdictMs = null;
  for (const cm of comments ?? []) {
    const v = parseVerdict(cm, headSha);
    if (!v) continue;
    verdicts.push(v);
    const ms = cm.created_at ? Date.parse(cm.created_at) : NaN;
    if (Number.isFinite(ms) && (firstVerdictMs === null || ms < firstVerdictMs)) {
      firstVerdictMs = ms;
    }
  }
  const failVerdicts = verdicts.filter(v => v.verdict === 'FAIL').length;
  let postReviewCommits = 0;
  if (firstVerdictMs !== null) {
    for (const c of commits ?? []) {
      const ms = commitTimestampMs(c);
      if (ms !== null && ms > firstVerdictMs) postReviewCommits++;
    }
  }
  return {
    verdicts,
    failVerdicts,
    firstVerdictAt: firstVerdictMs !== null ? new Date(firstVerdictMs).toISOString() : null,
    postReviewCommits,
  };
}

const MATERIAL_LABEL_RE = /^(?:blocks|material(?:\s+findings?)?|must[- ]fix|blockers?)$/i;
const NICE_TO_HAVE_LABEL_RE = /^(?:nice[- ]to[- ]haves?|non[- ]blocking(?:\s*\(.*\))?|minor(?:\s+findings?)?|nits?|notes?)$/i;
const SECTION_END_LABEL_RE = /^(?:checked\b.*|ran|couldn'?t\s+run|not\s+run|verdict|summary|marley|notes?|nice[- ]to[- ]haves?|non[- ]blocking\b.*|minor\b.*|nits?|suggestion\b.*|ci\b.*|acceptance\b.*|re-?check\b.*)$/i;
const EMPTY_FINDING_RE = /^(?:none|n\/a|0)\b\.?$/i;

// Parse labeled material ("Blocks:", "MATERIAL:", "Must fix:") vs nice-to-have findings in one comment body.
// Ignores fenced code blocks and nested sub-bullets so inline Blocks: details are never double-counted.
export function parseCommentFindings(body) {
  const lines = String(body ?? '').replace(/\r/g, '').split('\n');
  let material = 0;
  let niceToHave = 0;
  let inFence = false;
  let section = null;
  let sawBlank = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^(?:```|~~~)/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    if (!trimmed) {
      sawBlank = true;
      continue;
    }

    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      section = null;
      sawBlank = false;
      continue;
    }

    const heading = /^#{1,6}\s+(.+?)\s*$/.exec(trimmed);
    if (heading) {
      const label = heading[1]
        .replace(/^\*\*|\*\*$|^__|__$/g, '')
        .replace(/\s*\([^)]*\)\s*$/, '')
        .replace(/:\s*$/, '')
        .trim();
      if (MATERIAL_LABEL_RE.test(label)) section = 'material';
      else if (NICE_TO_HAVE_LABEL_RE.test(label)) section = 'niceToHave';
      else section = null;
      sawBlank = false;
      continue;
    }

    const indented = /^[ \t]{2,}/.test(line);
    const labeled = /^(?:(?:[-*+]|\d+[.)])\s+)?(?:\*\*|__)?([A-Za-z][A-Za-z0-9 -]{1,30})(?:\*\*|__)?\s*:\s*(?:\*\*|__)?(.*)$/.exec(trimmed);
    if (labeled && !indented) {
      const label = labeled[1].trim();
      const rest = labeled[2].replace(/^\*\*|\*\*$/g, '').trim();
      if (MATERIAL_LABEL_RE.test(label)) {
        if (rest && !EMPTY_FINDING_RE.test(rest)) {
          material++;
          section = null;
        } else {
          section = 'material';
        }
        sawBlank = false;
        continue;
      }
      if (NICE_TO_HAVE_LABEL_RE.test(label)) {
        if (rest && !EMPTY_FINDING_RE.test(rest)) {
          niceToHave++;
          section = null;
        } else {
          section = 'niceToHave';
        }
        sawBlank = false;
        continue;
      }
      if (section !== null && SECTION_END_LABEL_RE.test(label)) {
        section = null;
        sawBlank = false;
        continue;
      }
    }

    const boldHeader = /^(?:\*\*|__)([A-Za-z][A-Za-z0-9 -]{1,30})(?:\*\*|__)$/.exec(trimmed);
    if (boldHeader && !indented) {
      const label = boldHeader[1].trim();
      if (MATERIAL_LABEL_RE.test(label)) section = 'material';
      else if (NICE_TO_HAVE_LABEL_RE.test(label)) section = 'niceToHave';
      else if (section !== null) section = null;
      sawBlank = false;
      continue;
    }

    if (section !== null) {
      const topItem = /^ ?(?:[-*+]|\d+[.)])\s+(\S.*)$/.exec(line);
      if (topItem) {
        const text = topItem[1].trim();
        if (!EMPTY_FINDING_RE.test(text)) {
          if (section === 'material') material++;
          else if (section === 'niceToHave') niceToHave++;
        }
        sawBlank = false;
        continue;
      }
      if (sawBlank && !indented && !trimmed.startsWith('>')) {
        section = null;
      }
    }
    sawBlank = false;
  }

  return { material, niceToHave };
}

// Measure 3b: Material findings counted from checker verdict comments only (non-verdict comments ignored).
export function countMaterialFindings(comments, headSha = '') {
  let material = 0;
  let niceToHave = 0;
  let verdictComments = 0;
  for (const cm of comments ?? []) {
    const v = parseVerdict(cm, headSha);
    if (!v) continue;
    verdictComments++;
    const f = parseCommentFindings(cm.body);
    material += f.material;
    niceToHave += f.niceToHave;
  }
  return {
    material,
    niceToHave,
    verdictComments,
    checked: verdictComments > 0,
  };
}

// Measure 4: Escapes (list, not a rate): revert commits on main + follow-up fix PRs referencing an earlier merged PR.
export function findEscapes(prs, mainCommits = []) {
  const escapes = [];
  const seen = new Set();

  for (const c of mainCommits ?? []) {
    const msg = String(c?.commit?.message ?? c?.message ?? '').replace(/\r/g, '');
    const firstLine = msg.split('\n')[0].trim();
    if (!/^revert\b/i.test(firstLine)) continue;
    const sha = String(c?.sha ?? '').slice(0, 8) || 'unknown';
    const refPrMatch = /\(#(\d+)\)/.exec(firstLine) ?? /\bPR\s+#(\d+)\b/i.exec(msg);
    const targetPr = refPrMatch ? Number(refPrMatch[1]) : null;
    const key = `revert:${sha}`;
    if (seen.has(key)) continue;
    seen.add(key);
    escapes.push({
      type: 'revert',
      ref: sha,
      message: firstLine,
      targetPr,
      date: (c?.commit?.committer?.date ?? c?.commit?.author?.date ?? c?.date ?? '').slice(0, 10) || null,
    });
  }

  const mergedPrNumbers = new Set(
    (prs ?? []).filter(p => Boolean(p.merged_at)).map(p => p.number),
  );
  const fixSignal = /\b(?:revert(?:s|ed|ing)?|follow[- ]?up|regression|hotfix|fix(?:es|ed|ing)?\s+(?:pr|pull|regression|bug\s+(?:from|in)|for\s+#?\d+))\b/i;

  for (const p of prs ?? []) {
    if (!p.merged_at) continue;
    const title = String(p.title ?? '');
    const body = String(p.body ?? '');
    const combined = `${title}\n${body}`;
    if (!fixSignal.test(combined)) continue;

    const explicitPrRefs = [...combined.matchAll(/\b(?:PR|pull)\s*#(\d+)\b|\bpull\/(\d+)\b|\(#(\d+)\)/gi)]
      .map(m => Number(m[1] ?? m[2] ?? m[3]))
      .filter(n => n !== p.number);

    const hashRefs = [...combined.matchAll(/(?:from|after|to|of|for|in|revert(?:s|ed|ing)?)\s+#(\d+)(?!\d)/gi)]
      .map(m => Number(m[1]))
      .filter(n => n !== p.number && (mergedPrNumbers.has(n) || mergedPrNumbers.size === 0));

    const targets = [...new Set([...explicitPrRefs, ...hashRefs])];
    for (const targetPr of targets) {
      const key = `followup:${p.number}:${targetPr}`;
      if (seen.has(key)) continue;
      seen.add(key);
      escapes.push({
        type: 'followup-fix',
        pr: p.number,
        ref: `#${p.number}`,
        title,
        targetPr,
        date: String(p.merged_at).slice(0, 10) || null,
      });
    }
  }

  return escapes;
}

// ---- Measure 5: usage-history.jsonl -------------------------------------------------------------

function parseEntryMs(obj) {
  const raw = obj?.timestamp ?? obj?.generatedAt ?? obj?.fetchedAt ?? obj?.date ?? null;
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function validPool(pool) {
  return typeof pool === 'string' && POOLS.includes(pool) ? pool : null;
}

export function parseUsageHistory(jsonlText, { sinceMs = null, nowMs = null } = {}) {
  const lines = String(jsonlText ?? '').replace(/^\uFEFF/, '').replace(/\r/g, '').split('\n');
  const records = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;
    const ts = parseEntryMs(obj);
    if (ts !== null && sinceMs !== null && ts < sinceMs) continue;
    if (ts !== null && nowMs !== null && ts > nowMs) continue;
    records.push({ ...obj, _ts: ts });
  }

  const byPr = new Map();
  const byModel = new Map();
  const byPool = new Map();
  const snapshotSeries = new Map();

  const addDelta = (map, key, pool, pct, ts) => {
    if (!key || !Number.isFinite(pct) || pct <= 0) return;
    const prev = map.get(key) ?? { percentUsed: 0, pool: pool ?? null, uses: [] };
    prev.percentUsed += pct;
    prev.uses.push({ ts, pct });
    if (!prev.pool && pool) prev.pool = pool;
    map.set(key, prev);
  };

  for (const r of records) {
    // Shape A: direct delta record ({ pool, model?, pr?, percentUsed | deltaPercent | allowancePercent })
    const directPct = [r.percentUsed, r.deltaPercent, r.allowancePercent]
      .find(v => typeof v === 'number' && Number.isFinite(v));
    if (directPct !== undefined) {
      const pool = validPool(r.pool) ?? inferPool(r.model);
      if (r.pr != null) addDelta(byPr, Number(r.pr), pool, directPct, r._ts);
      if (typeof r.model === 'string' && r.model.trim()) addDelta(byModel, r.model.trim(), pool, directPct, r._ts);
      if (pool) addDelta(byPool, pool, pool, directPct, r._ts);
      continue;
    }

    // Shape B: snapshot entries ({ timestamp, pools: [...] } or { timestamp, pool, remainingPercent })
    const items = Array.isArray(r.pools) ? r.pools : (r.pool ? [r] : []);
    for (const item of items) {
      const pool = validPool(item.pool);
      if (!pool) continue;
      const win = String(item.window ?? item.kind ?? 'seven_day').toLowerCase();
      if (!WEEKLY_KINDS.has(win) && win !== 'five_hour') continue;
      const rem = typeof item.remainingPercent === 'number' && Number.isFinite(item.remainingPercent)
        ? item.remainingPercent
        : (typeof item.usedPercent === 'number' && Number.isFinite(item.usedPercent) ? 100 - item.usedPercent : null);
      if (rem === null) continue;
      const key = `${pool}:${win}`;
      const list = snapshotSeries.get(key) ?? [];
      list.push({ ts: r._ts ?? 0, rem, resetsAt: item.resetsAt ?? null, pool, win });
      snapshotSeries.set(key, list);
    }
  }

  for (const list of snapshotSeries.values()) {
    if (list[0].win === 'five_hour' && [...WEEKLY_KINDS].some(k => snapshotSeries.has(`${list[0].pool}:${k}`))) continue;
    // Prefer weekly windows when a pool has both; compute non-negative consumption deltas.
    list.sort((a, b) => a.ts - b.ts);
    for (let i = 1; i < list.length; i++) {
      const prev = list[i - 1];
      const cur = list[i];
      if (prev.resetsAt && cur.resetsAt && prev.resetsAt !== cur.resetsAt) continue;
      const delta = prev.rem - cur.rem;
      if (delta > 0) addDelta(byPool, cur.pool, cur.pool, delta, cur.ts || null);
    }
  }

  // When each plan's weekly use was first read: work older than that has no cost we know.
  const firstReading = new Map();
  for (const list of snapshotSeries.values()) {
    if (!WEEKLY_KINDS.has(list[0].win)) continue;
    firstReading.set(list[0].pool, Math.min(firstReading.get(list[0].pool) ?? Infinity, list[0].ts));
  }

  return { recordCount: records.length, byPr, byModel, byPool, firstReading };
}

export function loadUsageHistory(filePath, opts) {
  let text;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { available: false, status: 'n/a (pending STA-78)', path: filePath, data: null };
    }
    throw new Fail(`cannot read usage history (${filePath}): ${err.message}`, 1);
  }
  const data = parseUsageHistory(text, opts);
  return { available: true, status: 'ok', path: filePath, data };
}

// What the plan cost a month over the use counted: each use at the price on the day it was read, and one with no day at today's.
function monthlyPrice(entries, pool) {
  if (!pool || !(pool in PRICES_GBP_PER_MONTH)) return null;
  const uses = entries.flatMap(e => e.uses);
  const all = uses.reduce((n, u) => n + u.pct, 0);
  if (!(all > 0)) return PRICES_GBP_PER_MONTH[pool];
  return uses.reduce((n, u) => n + u.pct * (u.ts === null ? PRICES_GBP_PER_MONTH : pricesOn(u.ts))[pool], 0) / all;
}

function computeAmortisedCost(percentUsed, mergedCount, monthly) {
  if (percentUsed === null || percentUsed === undefined || mergedCount <= 0) {
    return { sharePercentPerMergedPr: null, gbpPerMergedPr: null };
  }
  const sharePercentPerMergedPr = Math.round((percentUsed / mergedCount) * 100) / 100;
  if (monthly === null) {
    return { sharePercentPerMergedPr, gbpPerMergedPr: null };
  }
  const weeklyCost = monthly / WEEKS_PER_MONTH;
  const gbpPerMergedPr = Math.round(((weeklyCost * (percentUsed / 100)) / mergedCount) * 100) / 100;
  return { sharePercentPerMergedPr, gbpPerMergedPr };
}

// ---- Measure 6: optional board diagnostics ------------------------------------------------------

export function summariseBoardRuns(runs) {
  const list = Array.isArray(runs) ? runs : [];
  let failedRuns = 0;
  let timeouts = 0;
  let totalTokens = 0;
  let hasTokens = false;

  for (const r of list) {
    const st = String(r?.status ?? '').toLowerCase();
    const err = String(r?.error ?? '').toLowerCase();
    const exitCode = typeof r?.exitCode === 'number' ? r.exitCode : 0;
    const isTimeout = st === 'timed_out' || st === 'timeout' || /timeout|timed out/.test(err);
    const isFail = isTimeout || st === 'failed' || st === 'error' || exitCode !== 0;
    if (isFail) failedRuns++;
    if (isTimeout) timeouts++;

    const u = r?.usageJson ?? r?.usage ?? null;
    if (u && typeof u === 'object') {
      const tok = Number(u.totalTokens ?? u.total_tokens ?? ((u.inputTokens ?? u.input_tokens ?? 0) + (u.outputTokens ?? u.output_tokens ?? 0)));
      if (Number.isFinite(tok) && tok > 0) {
        totalTokens += tok;
        hasTokens = true;
      }
    }
  }

  return {
    status: 'ok',
    totalRuns: list.length,
    failedRuns,
    timeouts,
    totalTokens: hasTokens ? totalTokens : null,
  };
}

// ---- I/O (strictly read-only GET) ---------------------------------------------------------------

function makeClient(fetchFn, env) {
  const token = env.GITHUB_TOKEN || env.GH_TOKEN || '';
  const key = env.STAPLE_BOARD_KEY || '';
  let calls = 0;
  const ghHeaders = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'staple-benchmark',
  };
  if (token) ghHeaders.Authorization = `Bearer ${token}`;

  return {
    get calls() { return calls; },
    async gh(path) {
      calls++;
      const res = await fetchFn(`https://api.github.com${path}`, { method: 'GET', headers: ghHeaders });
      if (res.status === 403 || res.status === 429) {
        throw new Fail(
          `GitHub refused the request (HTTP ${res.status}): rate limit or access. Set GITHUB_TOKEN or wait.`,
          2,
        );
      }
      if (res.status === 404) throw new Fail(`not found on GitHub: ${path}`, 1);
      if (!res.ok) throw new Fail(`GitHub ${path}: HTTP ${res.status}`, 1);
      return res.json();
    },
    async board(base, path) {
      calls++;
      const res = await fetchFn(`${base.replace(/\/+$/, '')}/api${path}`, {
        method: 'GET',
        headers: { accept: 'application/json', authorization: `Bearer ${key}` },
      });
      if (!res.ok) throw new Fail(`board ${path}: HTTP ${res.status}`, 1);
      return res.json();
    },
  };
}

async function pagedGh(c, path, maxPages) {
  const out = [];
  for (let page = 1; page <= maxPages; page++) {
    const sep = path.includes('?') ? '&' : '?';
    const body = await c.gh(`${path}${sep}per_page=100&page=${page}`);
    const items = Array.isArray(body) ? body : body?.check_runs ?? [];
    out.push(...items);
    if (items.length < 100) break;
  }
  return out;
}

async function fetchLiveData(c, repo, sinceMs, nowMs) {
  const prsInWindow = [];
  for (let page = 1; page <= MAX_PR_PAGES; page++) {
    const batch = await c.gh(`/repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`);
    if (!Array.isArray(batch) || !batch.length) break;
    let oldestUpdated = Infinity;
    for (const pr of batch) {
      const updatedMs = Date.parse(pr.updated_at ?? '');
      if (Number.isFinite(updatedMs) && updatedMs < oldestUpdated) oldestUpdated = updatedMs;
      const closedMs = Date.parse(pr.merged_at ?? pr.closed_at ?? '');
      if (!Number.isFinite(closedMs)) continue;
      if (closedMs >= sinceMs && closedMs <= nowMs) prsInWindow.push(pr);
    }
    if (batch.length < 100 || oldestUpdated < sinceMs) break;
  }

  const detailedPrs = [];
  for (const pr of prsInWindow) {
    const detail = await c.gh(`/repos/${repo}/pulls/${pr.number}`);
    const commits = await pagedGh(c, `/repos/${repo}/pulls/${pr.number}/commits`, MAX_COMMIT_PAGES);
    const firstSha = commits[0]?.sha ?? detail.head?.sha ?? null;
    const checks = firstSha
      ? await c.gh(`/repos/${repo}/commits/${firstSha}/check-runs?per_page=100`)
      : { check_runs: [] };
    const comments = await pagedGh(c, `/repos/${repo}/issues/${pr.number}/comments`, MAX_COMMENT_PAGES);
    detailedPrs.push({
      ...detail,
      commits,
      firstCommitCheckRuns: checks.check_runs ?? [],
      comments,
    });
  }

  const sinceIso = new Date(sinceMs).toISOString();
  const mainCommits = await pagedGh(c, `/repos/${repo}/commits?sha=main&since=${encodeURIComponent(sinceIso)}`, MAX_COMMIT_PAGES);
  return { prs: detailedPrs, mainCommits };
}

async function fetchBoardDiagnostics(c, env) {
  if (!env?.STAPLE_BOARD_KEY) return { status: 'n/a' };
  const base = env.STAPLE_URL || env.PAPERCLIP_API_URL || DEFAULT_BOARD;
  try {
    const data = await c.board(base, '/heartbeat-runs');
    const runs = Array.isArray(data) ? data : data?.runs ?? data?.items ?? [];
    return summariseBoardRuns(runs);
  } catch (err) {
    return { status: 'n/a', note: redactSecrets(err.message, env) };
  }
}

// ---- aggregation --------------------------------------------------------------------------------

export function aggregatePrs(prs, { mainCommits = [], usage = null, diagnostics = { status: 'n/a' }, repo = DEFAULT_REPO, days = DEFAULT_DAYS, sinceIso = null, nowIso = null, apiCalls = 0, onlyThisRepo = false } = {}) {
  const closedPrs = (prs ?? []).filter(p => Boolean(p.merged_at) || p.state === 'closed');
  const prRecords = closedPrs.map(pr => {
    const builtBy = parseBuiltBy(pr.body);
    const bucket = sizeBucket(pr.additions, pr.deletions);
    const merged = Boolean(pr.merged_at);
    const firstPassCi = classifyFirstPassCi(pr.firstCommitCheckRuns ?? pr.check_runs ?? []);
    const rework = computeRework(pr.comments ?? [], pr.commits ?? [], pr.head?.sha ?? '');
    const findings = countMaterialFindings(pr.comments ?? [], pr.head?.sha ?? '');
    const model = canonicalModel(builtBy.model, builtBy.raw);
    return {
      number: pr.number,
      title: pr.title ?? '',
      merged,
      mergedAt: pr.merged_at ?? null,
      closedAt: pr.closed_at ?? null,
      additions: pr.additions ?? null,
      deletions: pr.deletions ?? null,
      sizeBucket: bucket,
      builtBy,
      model: model.key,
      modelId: model.id,
      pool: inferPool(builtBy.model) ?? (model.key === 'unattributed' ? null : inferPool(model.key)),
      firstPassCi: firstPassCi.status,
      firstPassCiReason: firstPassCi.reason,
      failVerdicts: rework.failVerdicts,
      postReviewCommits: rework.postReviewCommits,
      verdictCount: rework.verdicts.length,
      materialFindings: findings.material,
      niceToHaveFindings: findings.niceToHave,
      checked: findings.checked,
    };
  });

  // A row is called by its version only when every PR in it named that same version ("claude-opus-5-5"). Otherwise it is
  // the model alone ("claude-opus"), with the versions that were written listed beside it.
  const idsByKey = new Map();
  for (const p of prRecords) idsByKey.set(p.model, (idsByKey.get(p.model) ?? new Set()).add(p.modelId));
  const models = [];
  for (const [key, ids] of idsByKey) {
    const label = ids.size === 1 ? [...ids][0] : key;
    if (ids.size > 1) models.push({ model: label, versions: [...ids].filter(id => id !== key).sort(), someUnversioned: ids.has(key) });
    for (const p of prRecords) if (p.model === key) p.label = label;
  }
  for (const p of prRecords) { p.modelKey = p.model; p.model = p.label; delete p.label; }

  const cellMap = new Map();
  for (const r of prRecords) {
    const key = `${r.model}\0${r.sizeBucket}`;
    let cell = cellMap.get(key);
    if (!cell) {
      cell = {
        model: r.model,
        pool: r.pool,
        sizeBucket: r.sizeBucket,
        prNumbers: [],
        merged: 0,
        abandoned: 0,
        ciPass: 0,
        ciFail: 0,
        ciNa: 0,
        failVerdicts: 0,
        postReviewCommits: 0,
        reworkPrs: 0,
        materialFindings: 0,
        niceToHaveFindings: 0,
        prsWithMaterialFindings: 0,
        checkedPrs: 0,
      };
      cellMap.set(key, cell);
    }
    cell.prNumbers.push(r.number);
    if (r.merged) cell.merged++;
    else cell.abandoned++;
    if (r.firstPassCi === 'PASS') cell.ciPass++;
    else if (r.firstPassCi === 'FAIL') cell.ciFail++;
    else cell.ciNa++;
    cell.failVerdicts += r.failVerdicts;
    cell.postReviewCommits += r.postReviewCommits;
    if (r.failVerdicts > 0 || r.postReviewCommits > 0) cell.reworkPrs++;
    if (r.checked) {
      cell.checkedPrs++;
      cell.materialFindings += r.materialFindings;
      cell.niceToHaveFindings += r.niceToHaveFindings;
      if (r.materialFindings > 0) cell.prsWithMaterialFindings++;
    }
  }

  const usageAvailable = Boolean(usage?.available && usage?.data);
  const usageData = usageAvailable ? usage.data : null;

  const cells = [...cellMap.values()].map(c => {
    const total = c.merged + c.abandoned;
    const ciTotal = c.ciPass + c.ciFail;
    let cellAllowance = { status: usage?.status ?? 'n/a (pending STA-78)', sharePercentPerMergedPr: null, gbpPerMergedPr: null };

    if (usageData && usageData.byPr.size > 0) {
      let pctSum = 0;
      const uses = [];
      let matchedAny = false;
      let pool = c.pool;
      for (const n of c.prNumbers) {
        const entry = usageData.byPr.get(n);
        if (entry) {
          pctSum += entry.percentUsed;
          uses.push(entry);
          matchedAny = true;
          if (!pool && entry.pool) pool = entry.pool;
        }
      }
      if (matchedAny) {
        const cost = computeAmortisedCost(pctSum, c.merged, monthlyPrice(uses, pool));
        cellAllowance = { status: 'ok', totalPercentUsed: Math.round(pctSum * 100) / 100, ...cost };
      } else {
        cellAllowance = { status: 'n/a', sharePercentPerMergedPr: null, gbpPerMergedPr: null };
      }
    }

    return {
      model: c.model,
      pool: c.pool,
      sizeBucket: c.sizeBucket,
      n: total,
      tooFew: total < MIN_CELL_N,
      merged: c.merged,
      abandoned: c.abandoned,
      mergeRate: wilson95(c.merged, total),
      firstPassCi: {
        pass: c.ciPass,
        fail: c.ciFail,
        na: c.ciNa,
        rate: wilson95(c.ciPass, ciTotal),
      },
      rework: {
        failVerdicts: c.failVerdicts,
        postReviewCommits: c.postReviewCommits,
        reworkPrs: c.reworkPrs,
      },
      materialFindings: {
        total: c.materialFindings,
        niceToHave: c.niceToHaveFindings,
        prsWithFindings: c.prsWithMaterialFindings,
        checkedPrs: c.checkedPrs,
        rate: wilson95(c.prsWithMaterialFindings, c.checkedPrs),
      },
      allowance: cellAllowance,
    };
  });

  cells.sort((a, b) => {
    if (a.model !== b.model) {
      if (a.model === 'unattributed') return 1;
      if (b.model === 'unattributed') return -1;
      return a.model.localeCompare(b.model);
    }
    return BUCKET_ORDER.indexOf(a.sizeBucket) - BUCKET_ORDER.indexOf(b.sizeBucket);
  });

  // What each plan's use cost, shared once over every PR that plan built (abandoned ones too), so the rows of one plan
  // never add up to more than that plan. A cost that can't be worked out honestly is null, with the reason in `plans`.
  const modelAllowance = [];
  const plans = [];
  if (usageData) {
    const rows = new Map();
    for (const p of prRecords) {
      const key = `${p.model}\0${p.pool ?? ''}`;
      const row = rows.get(key) ?? { model: p.model, modelKey: p.modelKey, pool: p.pool, merged: 0, abandoned: 0, prNumbers: [] };
      if (p.merged) row.merged++;
      else row.abandoned++;
      row.prNumbers.push(p.number);
      rows.set(key, row);
    }
    const noPlan = prRecords.filter(p => !p.pool).length;
    const direct = usageData.byPr.size > 0 || usageData.byModel.size > 0;
    const windowMax = (days / 7) * 100; // a plan can't be used more than fully, every week of the window
    for (const pool of new Set([...rows.values()].map(row => row.pool).filter(Boolean))) {
      const built = prRecords.filter(p => p.pool === pool);
      const firstReading = usageData.firstReading?.get(pool);
      const why = direct ? null
        : !usageData.byPool.has(pool) ? 'no use was recorded for this plan'
          : onlyThisRepo ? 'this plan also paid for work outside this repo, which isn\'t counted here'
            : noPlan ? `${noPlan} PR${noPlan === 1 ? ' doesn\'t' : 's don\'t'} say which plan built ${noPlan === 1 ? 'it' : 'them'}`
              : !(firstReading <= Math.min(...built.map(p => Date.parse(p.mergedAt ?? p.closedAt ?? '')))) ? 'some of its PRs are older than the first reading of its use'
                : null;
      plans.push({ pool, prs: built.length, why });
    }
    for (const row of rows.values()) {
      let pct = null;
      let uses = [];
      let pool = row.pool;
      const total = row.merged + row.abandoned;
      if (usageData.byPr.size > 0) {
        const hits = row.prNumbers.map(n => usageData.byPr.get(n)).filter(Boolean);
        uses = hits;
        if (hits.length) {
          pct = hits.reduce((sum, e) => sum + e.percentUsed, 0);
          pool ??= hits.find(e => e.pool)?.pool ?? null;
        }
      } else if (usageData.byModel.size > 0) {
        if (row.modelKey !== 'unattributed') {
          const hits = [...usageData.byModel].filter(([name]) => canonicalModel(name).key === row.modelKey).map(([, e]) => e);
          uses = hits;
          if (hits.length) pct = hits.reduce((sum, e) => sum + e.percentUsed, 0);
        }
      } else if (pool && plans.find(p => p.pool === pool)?.why === null) {
        uses = [usageData.byPool.get(pool)];
        pct = Math.min(usageData.byPool.get(pool).percentUsed, windowMax) * (total / plans.find(p => p.pool === pool).prs);
      }
      modelAllowance.push({
        model: row.model,
        pool,
        merged: row.merged,
        abandoned: row.abandoned,
        totalPercentUsed: pct === null ? null : Math.round(pct * 100) / 100,
        ...computeAmortisedCost(pct, row.merged, monthlyPrice(uses, pool)),
      });
    }
  }

  const escapes = findEscapes(closedPrs, mainCommits);

  return {
    repo,
    days,
    since: sinceIso,
    generatedAt: nowIso,
    totalPrs: prRecords.length,
    models,
    cells,
    escapes,
    usage: {
      status: usage?.status ?? 'n/a (pending STA-78)',
      available: usageAvailable,
      byModel: modelAllowance,
      plans,
    },
    diagnostics,
    apiCalls,
  };
}

// ---- rendering ----------------------------------------------------------------------------------

const CANT_TELL = 'can\'t tell yet';

function fmtAllowanceCell(a, usageStatus) {
  if (!a || a.sharePercentPerMergedPr === null) return usageStatus === 'ok' ? CANT_TELL : usageStatus;
  const gbp = a.gbpPerMergedPr === null ? 'n/a' : `£${a.gbpPerMergedPr.toFixed(2)}`;
  return `${a.sharePercentPerMergedPr.toFixed(2)}% (${gbp}/PR)`;
}

export function renderMarkdown(report) {
  const out = [];
  out.push(`# Staple Agent Benchmark (${report.repo}, last ${report.days} days)`);
  out.push('');
  out.push(`PRs analysed: ${report.totalPrs} closed/merged | Allowance source: ${report.usage.status} | Board diagnostics: ${report.diagnostics.status}`);
  out.push('');

  if (!report.cells.length) {
    out.push('_No closed or merged PRs in this window._');
  } else {
    out.push('| Model | Size | n | Merged (Wilson 95%) | First-pass CI (`app/**`) | Rework (FAIL / post-rev commits) | Material findings | Allowance / merged PR |');
    out.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const c of report.cells) {
      const nLabel = c.tooFew ? `${c.n} (too few)` : `${c.n}`;
      const mergedStr = formatWilson(c.mergeRate);
      const ciStr = c.firstPassCi.rate.n === 0
        ? `n/a (${c.firstPassCi.na} skipped/no-tests)`
        : `${formatWilson(c.firstPassCi.rate)}${c.firstPassCi.na ? `; ${c.firstPassCi.na} n/a` : ''}`;
      const reworkStr = `${c.rework.failVerdicts} FAIL / ${c.rework.postReviewCommits} commits`;
      const mf = c.materialFindings;
      const mfStr = !mf || mf.checkedPrs === 0
        ? 'n/a (0 checked)'
        : `${mf.total} (${formatWilson(mf.rate)} PRs)`;
      const allowStr = fmtAllowanceCell(c.allowance, report.usage.status);
      out.push(`| ${c.model} | ${c.sizeBucket} | ${nLabel} | ${mergedStr} | ${ciStr} | ${reworkStr} | ${mfStr} | ${allowStr} |`);
    }
  }

  if (report.cells.some(c => c.model === 'unattributed')) {
    out.push('', '`unattributed`: the PR doesn\'t say which model built it, or names none we can place. Counted, not dropped.');
  }
  for (const m of report.models) out.push('', `\`${m.model}\` is every PR built by that model. Versions named: ${m.versions.join(', ')}${m.someUnversioned ? '; the rest gave none' : ''}.`);

  if (report.usage.available && report.usage.byModel.length) {
    out.push('');
    out.push('## Allowance Share & Amortised Cost (by model)');
    out.push('');
    const unknown = report.usage.plans.filter(p => p.why);
    for (const p of unknown) out.push(`- ${p.pool}: ${CANT_TELL}, because ${p.why}.`);
  }
  if (report.usage.available && report.usage.byModel.some(m => m.totalPercentUsed !== null)) {
    if (report.usage.plans.some(p => p.why)) out.push('');
    out.push('A plan\'s cost is shared once over every PR it built, so its rows never add up to more than the plan.', '');
    out.push('| Model | Pool | Merged | Abandoned | Window % used | % / merged PR | Amortised £ / merged PR |');
    out.push('| --- | --- | --- | --- | --- | --- | --- |');
    for (const m of report.usage.byModel) {
      const share = m.sharePercentPerMergedPr === null ? CANT_TELL : `${m.sharePercentPerMergedPr.toFixed(2)}%`;
      const gbp = m.gbpPerMergedPr === null ? CANT_TELL : `£${m.gbpPerMergedPr.toFixed(2)}`;
      out.push(`| ${m.model} | ${m.pool ?? 'unknown'} | ${m.merged} | ${m.abandoned} | ${m.totalPercentUsed === null ? CANT_TELL : `${m.totalPercentUsed.toFixed(2)}%`} | ${share} | ${gbp} |`);
    }
  }

  out.push('');
  out.push('## Escapes (list, not a rate)');
  if (!report.escapes.length) {
    out.push('- None in window.');
  } else {
    for (const e of report.escapes) {
      if (e.type === 'revert') {
        const target = e.targetPr ? ` (reverts #${e.targetPr})` : '';
        out.push(`- Revert \`${e.ref}\`${target}: ${e.message}`);
      } else {
        out.push(`- Follow-up fix ${e.ref} (after #${e.targetPr}): ${e.title}`);
      }
    }
  }

  out.push('');
  out.push('## Diagnostics (harness / board)');
  if (report.diagnostics.status !== 'ok') {
    const note = report.diagnostics.note ? ` (${report.diagnostics.note})` : '';
    out.push(`- ${report.diagnostics.status}${note}`);
  } else {
    const d = report.diagnostics;
    const tok = d.totalTokens === null ? 'n/a' : String(d.totalTokens);
    out.push(`- Runs: ${d.totalRuns} | Failed: ${d.failedRuns} | Timeouts: ${d.timeouts} | Tokens: ${tok}`);
  }

  return out.join('\n');
}

// ---- orchestration & CLI ------------------------------------------------------------------------

export async function benchmark(opts, { fetch: fetchFn = fetch, env = process.env, now = new Date() } = {}) {
  const days = opts.days ?? DEFAULT_DAYS;
  const repo = opts.repo ?? DEFAULT_REPO;
  const usageHistoryPath = opts.usageHistory ?? DEFAULT_USAGE_HISTORY;

  let effectiveNow = now;
  let prs = [];
  let mainCommits = [];
  let diagnostics = { status: 'n/a' };
  let apiCalls = 0;
  let usage = null;

  if (opts.fixture) {
    let raw;
    try {
      raw = JSON.parse(readFileSync(opts.fixture, 'utf8').replace(/^\uFEFF/, ''));
    } catch (err) {
      throw new Fail(`cannot load fixture (${opts.fixture}): ${err.message}`, 1);
    }
    if (raw.now) {
      const parsed = new Date(raw.now);
      if (!Number.isNaN(parsed.getTime())) effectiveNow = parsed;
    }
    const sinceMs = effectiveNow.getTime() - days * 86400 * 1000;
    const nowMs = effectiveNow.getTime();
    prs = (raw.prs ?? []).filter(p => {
      const closedMs = Date.parse(p.merged_at ?? p.closed_at ?? '');
      if (!Number.isFinite(closedMs)) return true;
      return closedMs >= sinceMs && closedMs <= nowMs;
    });
    mainCommits = raw.mainCommits ?? [];
    if (opts.usageHistory) {
      usage = loadUsageHistory(opts.usageHistory, { sinceMs, nowMs });
    } else if (Array.isArray(raw.usageHistory)) {
      const text = raw.usageHistory.map(r => JSON.stringify(r)).join('\n');
      usage = { available: true, status: 'ok', path: 'fixture', data: parseUsageHistory(text, { sinceMs, nowMs }) };
    } else {
      usage = { available: false, status: 'n/a (pending STA-78)', path: usageHistoryPath, data: null };
    }
    if (Array.isArray(raw.boardRuns) && env?.STAPLE_BOARD_KEY) {
      diagnostics = summariseBoardRuns(raw.boardRuns);
    } else if (env?.STAPLE_BOARD_KEY && raw.fetchBoard) {
      const c = makeClient(fetchFn, env);
      diagnostics = await fetchBoardDiagnostics(c, env);
      apiCalls += c.calls;
    }
    return aggregatePrs(prs, {
      mainCommits,
      usage,
      diagnostics,
      repo: opts.repo ?? raw.repo ?? DEFAULT_REPO,
      days,
      sinceIso: new Date(sinceMs).toISOString(),
      nowIso: effectiveNow.toISOString(),
      apiCalls,
    });
  }

  const sinceMs = effectiveNow.getTime() - days * 86400 * 1000;
  const nowMs = effectiveNow.getTime();
  const c = makeClient(fetchFn, env);
  const live = await fetchLiveData(c, repo, sinceMs, nowMs);
  prs = live.prs;
  mainCommits = live.mainCommits;
  usage = loadUsageHistory(usageHistoryPath, { sinceMs, nowMs });
  diagnostics = await fetchBoardDiagnostics(c, env);
  apiCalls = c.calls;

  return aggregatePrs(prs, {
    mainCommits,
    usage,
    diagnostics,
    repo,
    days,
    sinceIso: new Date(sinceMs).toISOString(),
    nowIso: effectiveNow.toISOString(),
    apiCalls,
    onlyThisRepo: true, // a live run reads one repo; the plans pay for others, and for chats, too
  });
}

export async function run(argv, { fetch: fetchFn = fetch, env = process.env, now = new Date(), readStdin = () => readFileSync(0, 'utf8') } = {}) {
  const res = { code: 0, stdout: '', stderr: '' };
  let effectiveEnv = env;
  try {
    let parsed;
    try {
      parsed = parseArgs({
        args: argv,
        allowPositionals: true,
        options: {
          days: { type: 'string' },
          json: { type: 'boolean' },
          repo: { type: 'string' },
          'usage-history': { type: 'string' },
          fixture: { type: 'string' },
          'token-stdin': { type: 'boolean' },
        },
      });
    } catch (err) {
      throw new Fail(`${err.message}\n${USAGE}`, 2);
    }

    if (parsed.positionals.length > 0) {
      throw new Fail(`unexpected positional argument: ${parsed.positionals[0]}\n${USAGE}`, 2);
    }

    if (parsed.values['token-stdin']) {
      const stdinToken = String(readStdin() ?? '').trim();
      if (!stdinToken) throw new Fail(`--token-stdin requested, but stdin was empty\n${USAGE}`, 2);
      effectiveEnv = { ...env, GITHUB_TOKEN: stdinToken };
    }

    let days = DEFAULT_DAYS;
    if (parsed.values.days !== undefined) {
      if (!/^\d+$/.test(parsed.values.days) || Number(parsed.values.days) <= 0) {
        throw new Fail(`--days must be a positive integer\n${USAGE}`, 2);
      }
      days = Number(parsed.values.days);
    }

    const repo = parsed.values.repo ?? DEFAULT_REPO;
    if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) {
      throw new Fail(`--repo must be owner/name\n${USAGE}`, 2);
    }

    const report = await benchmark(
      {
        days,
        repo,
        usageHistory: parsed.values['usage-history'],
        fixture: parsed.values.fixture,
      },
      { fetch: fetchFn, env: effectiveEnv, now },
    );

    const output = parsed.values.json ? JSON.stringify(report, null, 2) : renderMarkdown(report);
    res.stdout = redactSecrets(output, effectiveEnv);
  } catch (err) {
    res.code = err instanceof Fail ? err.code : 1;
    const rawMsg = err instanceof Fail ? err.message : `benchmark failed: ${err.message}`;
    res.stderr = redactSecrets(rawMsg, effectiveEnv);
  }
  return res;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const r = await run(process.argv.slice(2));
  if (r.stdout) console.log(r.stdout);
  if (r.stderr) console.error(r.stderr);
  process.exitCode = r.code;
}
