import type { PaidPlanUsage } from "../api/costs";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { formatDateTime, relativeTime } from "../lib/utils";
import { QuotaBar } from "./QuotaBar";

const OLD_AFTER_MS = 2 * 3_600_000;
const when = (iso: string) => formatDateTime(iso, { includeYear: false });

/** What becomes of the rest of this plan, in one sentence. An old figure, or one from before the last reset, says nothing about what comes next. */
export function planOutlook(plan: PaidPlanUsage, now = Date.now()): string {
  if (plan.remainingPercent === null) return "No figure for this plan yet.";
  if (plan.resetsAt && Date.parse(plan.resetsAt) <= now) return "It was due to reset since this was checked, so more may be left now.";
  if (isOld(plan, now)) return "This figure is too old to say what will be left.";
  if (plan.runsOutAt && Date.parse(plan.runsOutAt) <= now) return "At the last day's pace it has run out by now.";
  if (plan.runsOutAt) return `At the last day's pace it runs out about ${when(plan.runsOutAt)}, before it resets.`;
  if (plan.leftAtResetPercent === null) return "Not enough history yet to say what will be left.";
  const wasted = Math.round(plan.leftAtResetPercent);
  return wasted < 1 ? "At the last day's pace it is all used by the reset." : `At the last day's pace about ${wasted}% goes to waste.`;
}
function isOld(plan: PaidPlanUsage, now: number) {
  return !plan.checkedAt || now - Date.parse(plan.checkedAt) > OLD_AFTER_MS;
}

/** GH-624: what is left of each paid plan, whether or not Staple has recorded any spending on it. */
export function PaidPlansPanel({ plans, failed = false }: { plans: PaidPlanUsage[] | undefined; failed?: boolean }) {
  if (!failed && !plans?.length) return null;
  const now = Date.now();
  return (
    <Card>
      <CardHeader className="px-5 pt-5 pb-2">
        <CardTitle className="text-base">Paid plans</CardTitle>
        <CardDescription>What is left of each plan until it resets, whether or not any spending is recorded for it here.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-5 px-5 pb-5 pt-2">
        {failed ? <p className="text-sm text-muted-foreground">{plans?.length ? "The newest figures couldn't be read. These are the last ones." : "What is left of the plans couldn't be read."}</p> : null}
        <div className="grid gap-5 md:grid-cols-2">
          {plans?.map(plan => (
            <section key={plan.provider} aria-label={plan.name} className="min-w-0 space-y-1.5">
              {plan.remainingPercent === null ? (
                <p className="text-sm font-medium">{plan.name}</p>
              ) : (
                <QuotaBar
                  showLeft
                  label={plan.name}
                  percentUsed={100 - plan.remainingPercent}
                  leftLabel={`${Math.round(plan.remainingPercent)}% left`}
                  rightLabel={plan.resetsAt ? `resets ${when(plan.resetsAt)}` : "reset not known"}
                />
              )}
              <p className="text-sm">{planOutlook(plan, now)}</p>
              {plan.remainingPercent !== null ? (
                <p className="text-xs text-muted-foreground">
                  {isOld(plan, now) ? <span className="font-medium text-destructive">Out of date. </span> : null}
                  {plan.checkedAt ? `Checked ${relativeTime(plan.checkedAt)}.` : "It isn't known when this was checked."}
                  {plan.resetMovedAt && plan.resetMovedFrom ? ` The reset date last moved on ${when(plan.resetMovedAt)}; before that it was ${when(plan.resetMovedFrom)}.` : null}
                </p>
              ) : null}
            </section>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}
