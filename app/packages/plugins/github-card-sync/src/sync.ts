import { PLUGIN_RPC_ERROR_CODES, type PluginContext } from "@paperclipai/plugin-sdk";

type Card = Awaited<ReturnType<PluginContext["issues"]["list"]>>[number];
type GitHubIssue = {
  number: number;
  title: string;
  state: "open" | "closed";
  state_reason?: string | null;
  labels?: Array<string | { name: string }>;
  pull_request?: unknown;
};
type Config = {
  repo: string;
  label: string;
  company: string;
  interval: number;
  dryRun: boolean;
  githubTokenRef?: Parameters<PluginContext["secrets"]["resolve"]>[0];
};
export type Action =
  | { type: "duplicate"; number: number; cards: string[] }
  | { type: "unlabelled" | "reopened"; number: number; card: string }
  | { type: "assigned-skip" | "live-run-skip"; number: number; card: string; desired: "done" | "cancelled" }
  | { type: "create"; number: number; title: string; description: string; status: "backlog" | "done" | "cancelled" }
  | { type: "update"; number: number; card: string; status: "done" | "cancelled" };

export function parseConfig(raw: Record<string, unknown>): Config {
  const repo = raw.repo;
  const label = raw.label;
  const company = raw.company;
  const interval = raw.interval ?? 15;
  const dryRun = raw.dryRun ?? true;
  if (typeof repo !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error("repo must be owner/name");
  if (typeof label !== "string" || !label.trim()) throw new Error("label is required");
  if (typeof company !== "string" || !company.trim()) throw new Error("company is required");
  if (typeof interval !== "number" || !Number.isInteger(interval) || interval < 1 || interval > 1440) throw new Error("interval must be 1–1440 minutes");
  if (typeof dryRun !== "boolean") throw new Error("dryRun must be boolean");
  const githubTokenRef = typeof raw.githubTokenRef === "string" && !raw.githubTokenRef.trim()
    ? undefined
    : raw.githubTokenRef;
  if (githubTokenRef != null && (typeof githubTokenRef !== "object" || (githubTokenRef as { type?: unknown }).type !== "secret_ref")) {
    throw new Error("githubTokenRef must be a secret reference");
  }
  return { repo, label, company, interval, dryRun, ...(githubTokenRef ? { githubTokenRef: githubTokenRef as Config["githubTokenRef"] } : {}) };
}

function firstIssueNumber(description: string | null, repo: string): number | null {
  const escaped = repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`https://github\\.com/${escaped}/issues/(\\d+)(?!\\d)`).exec(description ?? "");
  return match ? Number(match[1]) : null;
}

export function plan(issues: GitHubIssue[], cards: Card[], config: Config): Action[] {
  const byNumber = new Map<number, Card[]>();
  const cancelled = new Set<number>();
  for (const card of cards) {
    // Only live parent cards match an issue; sub-cards and cancelled history are ignored.
    if (card.parentId) continue;
    const number = firstIssueNumber(card.description, config.repo);
    if (card.status === "cancelled") { if (number !== null) cancelled.add(number); continue; }
    if (number !== null) byNumber.set(number, [...(byNumber.get(number) ?? []), card]);
  }
  const actions: Action[] = [];
  const seenNumbers = new Set<number>();
  for (const issue of issues) {
    if (seenNumbers.has(issue.number)) continue;
    seenNumbers.add(issue.number);
    if (issue.pull_request) continue;
    const group = byNumber.get(issue.number) ?? [];
    if (group.length > 1) { actions.push({ type: "duplicate", number: issue.number, cards: group.map(card => card.id) }); continue; }
    const labelled = issue.labels?.some(label => (typeof label === "string" ? label : label.name) === config.label) ?? false;
    if (!labelled) { if (group.length) actions.push({ type: "unlabelled", number: issue.number, card: group[0]!.id }); continue; }
    const desired = issue.state === "closed" ? (issue.state_reason === "not_planned" ? "cancelled" : "done") : null;
    if (!group.length) {
      // A cancelled parent only stops a closed issue getting a fresh terminal card every run.
      if (desired && cancelled.has(issue.number)) continue;
      actions.push({ type: "create", number: issue.number, title: `GH-${issue.number}: ${issue.title}`, description: `https://github.com/${config.repo}/issues/${issue.number}\n`, status: desired ?? "backlog" });
      continue;
    }
    const card = group[0]!;
    if (issue.state === "open" && card.status === "done") { actions.push({ type: "reopened", number: issue.number, card: card.id }); continue; }
    if (!desired || card.status === "done" || card.status === "cancelled") continue;
    // A person's card is theirs to close; an agent's card is finished here (sync() waits out a live run).
    if (card.assigneeUserId) actions.push({ type: "assigned-skip", number: issue.number, card: card.id, desired });
    else actions.push({ type: "update", number: issue.number, card: card.id, status: desired });
  }
  return actions;
}

// GH-225. GitHub refuses with 403 or 429 when a request limit is used up. A refusal counts as a limit only when GitHub says
// so: a retry-after header, or x-ratelimit-remaining 0. Any other 403 is still an error. Returns when to try again, or null.
export function rateLimitRetryAt(response: Pick<Response, "status" | "headers">, nowMs: number): number | null {
  if (response.status !== 403 && response.status !== 429) return null;
  const retryAfter = response.headers.get("retry-after")?.trim();
  if (retryAfter && /^\d+$/.test(retryAfter)) return nowMs + Number(retryAfter) * 1000;
  if (response.headers.get("x-ratelimit-remaining")?.trim() === "0") {
    const reset = Number(response.headers.get("x-ratelimit-reset"));
    // GitHub's reset is in seconds. Without one, wait a minute, as GitHub's guidance says.
    return Number.isFinite(reset) && reset > 0 ? Math.max(nowMs, reset * 1000) : nowMs + 60_000;
  }
  return null;
}

// A reset this close is waited for in the same pass; a later one is waited for across passes, so a job never sleeps long.
export const MAX_INLINE_WAIT_MS = 60_000;
const RESET_MARGIN_MS = 1_000;
export type SyncDeps = { now: () => number; sleep: (ms: number) => Promise<void>; waits: Map<string, number> };
const defaultDeps: SyncDeps = { now: () => Date.now(), sleep: ms => new Promise(resolve => setTimeout(resolve, ms)), waits: new Map() };

export async function sync(ctx: PluginContext, config: Config, deps: SyncDeps = defaultDeps): Promise<Action[]> {
  const { now, sleep, waits } = deps;
  // A limit seen on an earlier pass: no GitHub call until it resets.
  const waitUntil = waits.get(config.company);
  if (waitUntil !== undefined && now() < waitUntil) {
    ctx.logger.info("github-card-sync", { action: { type: "rate-limit-wait", until: new Date(waitUntil).toISOString() } });
    return [];
  }
  const headers: Record<string, string> = { "User-Agent": "staple-github-card-sync", Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
  if (config.githubTokenRef) headers.Authorization = `Bearer ${await ctx.secrets.resolve(config.githubTokenRef, { companyId: config.company, configPath: "githubTokenRef" })}`;
  const issuesByNumber = new Map<number, GitHubIssue>();
  for (let page = 1; ; page++) {
    const url = `https://api.github.com/repos/${config.repo}/issues?state=all&per_page=100&page=${page}`;
    let response = await ctx.http.fetch(url, { headers });
    let retryAt = rateLimitRetryAt(response, now());
    if (retryAt !== null && retryAt - now() <= MAX_INLINE_WAIT_MS) {
      const ms = Math.max(0, retryAt - now()) + RESET_MARGIN_MS;
      ctx.logger.warn("github-card-sync", { action: { type: "rate-limited", status: response.status, waitMs: ms, retry: "now" } });
      await sleep(ms);
      response = await ctx.http.fetch(url, { headers });
      retryAt = rateLimitRetryAt(response, now());
    }
    if (retryAt !== null) {
      // Not a failure: nothing is changed on this pass, and the first pass after the reset tries again.
      waits.set(config.company, retryAt + RESET_MARGIN_MS);
      ctx.logger.warn("github-card-sync", { action: { type: "rate-limited", status: response.status, retry: new Date(retryAt + RESET_MARGIN_MS).toISOString() } });
      return [];
    }
    if (!response.ok) throw new Error(`GitHub issues request failed: HTTP ${response.status}`);
    const body: unknown = await response.json();
    if (!Array.isArray(body)) throw new Error("Unexpected GitHub issues response");
    for (const issue of body as GitHubIssue[]) {
      if (!issuesByNumber.has(issue.number)) issuesByNumber.set(issue.number, issue);
    }
    if (body.length < 100) break;
  }
  waits.delete(config.company);
  const cards: Card[] = [];
  for (let offset = 0; ; offset += 100) {
    const page = await ctx.issues.list({ companyId: config.company, limit: 100, offset });
    cards.push(...page);
    if (page.length < 100) break;
  }
  const actions = plan([...issuesByNumber.values()], cards, config);
  for (const action of actions) ctx.logger.info("github-card-sync", { action });
  if (config.dryRun) return actions;
  for (const action of actions) {
    if (action.type === "create") {
      await ctx.issues.create({ companyId: config.company, title: action.title, description: action.description, status: action.status, assigneeUserId: null });
    } else if (action.type === "update") {
      // A cheap first look, so a busy card costs no refused update; never change a person's card or a terminal card.
      const card = await ctx.issues.get(action.card, config.company);
      if (!card || card.assigneeUserId || card.status === "done" || card.status === "cancelled") {
        ctx.logger.warn("github-card-sync update skipped after card changed", { card: action.card, number: action.number });
        continue;
      }
      if (card.assigneeAgentId) {
        // Leave the card to its agent's live run; a later pass finishes it.
        const { activeRuns } = await ctx.issues.getSubtree(card.id, config.company, { includeActiveRuns: true });
        if ((activeRuns?.[card.id] ?? []).some(run => run.agentId === card.assigneeAgentId)) {
          ctx.logger.info("github-card-sync", { action: { type: "live-run-skip", number: action.number, card: card.id, desired: action.status } });
          continue;
        }
      }
      try {
        // The host repeats the checks above in one locked step with the close (GH-206).
        await ctx.issues.update(card.id, { status: action.status }, config.company, undefined, { onlyIfIdle: true });
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code !== PLUGIN_RPC_ERROR_CODES.ISSUE_NOT_IDLE) throw error;
        ctx.logger.warn("github-card-sync close refused; a later pass tries again", { card: card.id, number: action.number, reason: (error as Error).message });
      }
    }
  }
  return actions;
}
