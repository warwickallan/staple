import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** What is left of one paid plan, from the figures saved on the server's own machine. */
export interface PaidPlanUsage {
  /** provider slug, e.g. "anthropic" */
  provider: string;
  /** the plan's name for people, e.g. "Claude" */
  name: string;
  /** percent still to use before the reset (0-100), null when there is no figure */
  remainingPercent: number | null;
  /** iso timestamp when the plan resets */
  resetsAt: string | null;
  /** iso timestamp when the figure was read from the provider */
  checkedAt: string | null;
  /** iso timestamp when the plan runs out at the last day's pace, null when it lasts until the reset or that is not known */
  runsOutAt: string | null;
  /** percent that will be left over at the reset at the last day's pace, null when it runs out first or that is not known */
  leftAtResetPercent: number | null;
  /** iso timestamps: when the reset date last moved before it was due, and the date it had until then */
  resetMovedAt: string | null;
  resetMovedFrom: string | null;
}

/** The plans shown, in order: the provider's slug here, its name, and its name in the figures. */
const PLANS = [
  ["anthropic", "Claude", "anthropic"],
  ["openai", "OpenAI", "openai"],
  ["google", "Gemini", "google-gemini"],
  ["xai", "Grok", "grok"],
] as const;
const HOUR = 3_600_000;
/** Readers report the same reset a few seconds apart, so a smaller change is not a move. */
const SAME_RESET_MS = 10 * 60_000;

type Row = Record<string, unknown>;
const isRow = (value: unknown): value is Row => typeof value === "object" && value !== null;
const rows = (value: unknown): Row[] => (Array.isArray(value) ? value.filter(isRow) : []);
const percent = (value: unknown) => (typeof value === "number" && value >= 0 && value <= 100 ? value : null);
const instant = (value: unknown) => {
  const ms = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
};
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

async function readText(path: string) {
  try { return await readFile(path, "utf8"); } catch { return ""; }
}
/** One damaged line, or a file caught half written, never costs the rest. */
function parse(text: string): Row {
  try { const value: unknown = JSON.parse(text); return isRow(value) ? value : {}; } catch { return {}; }
}

/** The last time each plan's reset date changed before it was due. A reset that came on its day is not a move. */
function resetMoves(history: string) {
  const readings = history.split("\n").filter(line => line.trim()).map(parse)
    .flatMap(row => { const at = instant(row.timestamp); return at === null ? [] : [{ at, pools: rows(row.pools) }]; })
    .sort((a, b) => a.at - b.at);
  const known = new Map<unknown, number>(), moves = new Map<unknown, { at: number; from: number }>();
  for (const { at, pools } of readings) for (const pool of pools) {
    const reset = instant(pool.resetsAt), was = known.get(pool.pool);
    if (reset === null) continue;
    if (was !== undefined && was > at && Math.abs(reset - was) > SAME_RESET_MS) moves.set(pool.pool, { at, from: was });
    known.set(pool.pool, reset);
  }
  return moves;
}

/** GH-624: what is left of each paid plan, from the figures our own readers save about every half hour. It only reads those two files:
 *  no provider is asked and no credential is used. With no folder set there is nothing to show, so the list is empty. */
export async function readPaidPlans(dir = process.env.STAPLE_USAGE_DIR?.trim()): Promise<PaidPlanUsage[]> {
  if (!dir) return [];
  const [snapshot, history] = await Promise.all([readText(join(dir, "snapshot.json")), readText(join(dir, "usage-history.jsonl"))]);
  const saved = parse(snapshot), pools = rows(saved.pools), trends = rows(saved.trend), moves = resetMoves(history);
  return PLANS.map(([provider, name, pool]) => {
    const now = pools.find(row => row.pool === pool), trend = trends.find(row => row.pool === pool && row.status === "ok"), move = moves.get(pool);
    const remainingPercent = percent(now?.remainingPercent), sampleAt = instant(trend?.sampleAt);
    const runsOutIn = typeof trend?.runsOutInHours === "number" && trend.runsOutInHours >= 0 ? trend.runsOutInHours : null;
    const runsOutAt = remainingPercent !== null && sampleAt !== null && runsOutIn !== null ? iso(sampleAt + runsOutIn * HOUR) : null;
    return {
      provider, name, remainingPercent,
      resetsAt: iso(instant(now?.resetsAt)),
      checkedAt: iso(instant(now?.fetchedAt)),
      runsOutAt,
      leftAtResetPercent: remainingPercent === null || runsOutAt ? null : percent(trend?.projectedRemainingAtReset),
      resetMovedAt: iso(move?.at ?? null),
      resetMovedFrom: iso(move?.from ?? null),
    };
  });
}
