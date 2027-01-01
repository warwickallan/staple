/** a single rate-limit or usage window returned by a provider quota API */
export interface QuotaWindow {
  /** human label, e.g. "5h", "7d", "Sonnet 7d", "Credits" */
  label: string;
  /** percent of the window already consumed (0-100), null when not reported */
  usedPercent: number | null;
  /** iso timestamp when this window resets, null when not reported */
  resetsAt: string | null;
  /** free-form value label for credit-style windows, e.g. "$4.20 remaining" */
  valueLabel: string | null;
  /** optional supporting text, e.g. reset details or provider-specific notes */
  detail?: string | null;
}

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

/** result for one provider from the quota-windows endpoint */
export interface ProviderQuotaResult {
  /** provider slug, e.g. "anthropic", "openai" */
  provider: string;
  /** Connection, grant and credential revision; never a credential value. */
  accountKey?: string;
  accountLabel?: string;
  capturedAt?: string;
  /** source label when the provider reports where the quota data came from */
  source?: string | null;
  /** true when the fetch succeeded and windows is populated */
  ok: boolean;
  /** machine-readable error family when ok is false */
  errorFamily?: string | null;
  /** error message when ok is false */
  error?: string;
  windows: QuotaWindow[];
}
