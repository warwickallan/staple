// Read-only Antigravity transcript_full.jsonl parser (GH-84 Part 1).
// Reads only token, timing, type, status, and model fields. Never retains or exposes `content`.
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';

const TERMINAL_STATUSES = new Set(['DONE', 'ERROR', 'CANCELLED', 'FAILED']);

/**
 * Parse a single JSONL line into allowlisted metadata fields only.
 * Returns null for blank or malformed lines (e.g. partially written trailing line).
 */
export function parseTranscriptLine(rawLine) {
  const line = typeof rawLine === 'string' ? rawLine.trim() : '';
  if (!line) return null;
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object') return null;

  const createdAtMs = typeof obj.created_at === 'string' ? Date.parse(obj.created_at) : NaN;
  return {
    stepIndex: typeof obj.step_index === 'number' ? obj.step_index : null,
    type: typeof obj.type === 'string' ? obj.type : null,
    status: typeof obj.status === 'string' ? obj.status : null,
    createdAt: typeof obj.created_at === 'string' ? obj.created_at : null,
    createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : null,
    model: typeof obj.model === 'string' ? obj.model : null,
    inputTokens: typeof obj.input_tokens === 'number' && Number.isFinite(obj.input_tokens) ? obj.input_tokens : null,
    cacheReadTokens: typeof obj.cache_read_tokens === 'number' && Number.isFinite(obj.cache_read_tokens) ? obj.cache_read_tokens : null,
    outputTokens: typeof obj.output_tokens === 'number' && Number.isFinite(obj.output_tokens) ? obj.output_tokens : null,
  };
}

/**
 * Pure reducer over an array of raw JSONL lines (or pre-parsed entries).
 * Computes contextTokens = input_tokens + cache_read_tokens, cacheHitRate,
 * latest timestamps, and midTurn safety flag.
 */
export function summarizeTranscriptLines(lines) {
  let validLines = 0;
  let malformedLines = 0;
  let plannerTurns = 0;
  let lastPlanner = null;
  let lastEntry = null;
  let awaitingPlanner = false;

  for (const raw of lines) {
    const entry = typeof raw === 'string' ? parseTranscriptLine(raw) : raw;
    if (!entry) {
      if (typeof raw === 'string' && raw.trim()) malformedLines += 1;
      continue;
    }
    validLines += 1;
    lastEntry = entry;

    if (entry.type === 'USER_INPUT' || entry.type === 'SYSTEM_MESSAGE') {
      awaitingPlanner = true;
    } else if (entry.type === 'PLANNER_RESPONSE') {
      if (entry.inputTokens !== null && entry.cacheReadTokens !== null) {
        plannerTurns += 1;
        lastPlanner = entry;
      }
      if (!entry.status || TERMINAL_STATUSES.has(entry.status)) {
        awaitingPlanner = false;
      } else {
        awaitingPlanner = true;
      }
    }
  }

  const lastStatusActive = Boolean(lastEntry?.status && !TERMINAL_STATUSES.has(lastEntry.status));
  const midTurn = Boolean(lastStatusActive || awaitingPlanner);

  if (!lastPlanner) {
    return {
      transcriptLines: validLines,
      malformedLines,
      plannerTurns,
      contextTokens: null,
      inputTokens: null,
      cacheReadTokens: null,
      outputTokens: null,
      cacheHitRate: null,
      model: null,
      lastTurnAt: lastEntry?.createdAtMs ?? null,
      lastTurnIso: lastEntry?.createdAt ?? null,
      lastRealAt: lastEntry?.createdAtMs ?? null,
      midTurn,
      lastEntryType: lastEntry?.type ?? null,
      lastEntryStatus: lastEntry?.status ?? null,
    };
  }

  const contextTokens = lastPlanner.inputTokens + lastPlanner.cacheReadTokens;
  const cacheHitRate = contextTokens > 0 ? lastPlanner.cacheReadTokens / contextTokens : 0;
  const lastTurnAt = lastEntry?.createdAtMs ?? lastPlanner.createdAtMs;
  const lastTurnIso = lastEntry?.createdAt ?? lastPlanner.createdAt;

  return {
    transcriptLines: validLines,
    malformedLines,
    plannerTurns,
    contextTokens,
    inputTokens: lastPlanner.inputTokens,
    cacheReadTokens: lastPlanner.cacheReadTokens,
    outputTokens: lastPlanner.outputTokens,
    cacheHitRate,
    model: lastPlanner.model,
    lastTurnAt,
    lastTurnIso,
    lastRealAt: lastPlanner.createdAtMs ?? lastTurnAt,
    midTurn,
    lastEntryType: lastEntry?.type ?? null,
    lastEntryStatus: lastEntry?.status ?? null,
  };
}

/**
 * Tail-read a transcript_full.jsonl file read-only.
 * For large logs, reads up to `tailBytes` (default 512 KB) from the end, skipping
 * the potentially truncated first partial line when starting mid-file, and falls
 * back to a full read if no PLANNER_RESPONSE was found in the tail window.
 */
export function readTranscriptMetrics(filePath, { tailBytes = 512 * 1024 } = {}) {
  if (!filePath || !existsSync(filePath)) {
    return { exists: false, path: filePath || null, ...summarizeTranscriptLines([]) };
  }

  const fd = openSync(filePath, 'r');
  try {
    const size = fstatSync(fd).size;
    if (size === 0) {
      return { exists: true, path: filePath, ...summarizeTranscriptLines([]) };
    }

    if (size <= tailBytes) {
      const rawText = readFileSync(filePath, 'utf-8');
      const summary = summarizeTranscriptLines(rawText.split(/\r?\n/));
      return { exists: true, path: filePath, ...summary };
    }

    const offset = size - tailBytes;
    const buf = Buffer.allocUnsafe(tailBytes);
    const bytesRead = readSync(fd, buf, 0, tailBytes, offset);
    const chunk = buf.subarray(0, bytesRead).toString('utf-8');
    const lines = chunk.split(/\r?\n/);
    // Drop leading partial line when starting mid-file.
    if (offset > 0 && lines.length > 0) lines.shift();
    const tailSummary = summarizeTranscriptLines(lines);

    if (tailSummary.contextTokens !== null) {
      return { exists: true, path: filePath, tailWindowBytes: tailBytes, ...tailSummary };
    }

    // Fallback to full read from byte 0 if no PLANNER_RESPONSE appeared within the tail window.
    const fullText = readFileSync(filePath, 'utf-8');
    const fullSummary = summarizeTranscriptLines(fullText.split(/\r?\n/));
    return { exists: true, path: filePath, ...fullSummary };
  } finally {
    closeSync(fd);
  }
}
