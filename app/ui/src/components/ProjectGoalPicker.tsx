import { useEffect, useMemo, useRef, useState } from "react";
import type { Agent, Goal, ProjectGoalRef } from "@paperclipai/shared";
import { Check, Plus, Target, X } from "lucide-react";
import { Link } from "@/lib/router";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";

/** Filter out terminated and unapproved seats while keeping an already-assigned legacy seat selectable. */
export function eligibleCompanyAgents(
  agents: readonly Agent[] | undefined,
  currentAgentId?: string | null,
): Agent[] {
  return (agents ?? []).filter(
    (agent) =>
      agent.id === currentAgentId ||
      (agent.status !== "terminated" && agent.status !== "pending_approval"),
  );
}

export function formatAgentOptionLabel(agent: Pick<Agent, "name" | "status">): string {
  if (agent.status === "terminated") return `${agent.name} (terminated)`;
  if (agent.status === "pending_approval") return `${agent.name} (pending approval)`;
  return agent.name;
}

/**
 * Collect `rootGoalId` and every goal whose `parentId` chain leads back to it,
 * terminating safely even if legacy rows form a parent cycle.
 */
export function collectGoalDescendantIds(
  goals: readonly Goal[] | undefined,
  rootGoalId: string,
): Set<string> {
  const excluded = new Set<string>([rootGoalId]);
  if (!goals || goals.length === 0) return excluded;

  const childrenByParent = new Map<string, string[]>();
  for (const goal of goals) {
    if (!goal.parentId) continue;
    const list = childrenByParent.get(goal.parentId);
    if (list) list.push(goal.id);
    else childrenByParent.set(goal.parentId, [goal.id]);
  }

  const queue = [rootGoalId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const childId of childrenByParent.get(current) ?? []) {
      if (excluded.has(childId)) continue;
      excluded.add(childId);
      queue.push(childId);
    }
  }
  return excluded;
}

export interface ProjectGoalPickerProps {
  goals: readonly Goal[];
  selectedGoalIds: readonly string[];
  selectedGoalRefs?: readonly ProjectGoalRef[];
  onChange: (goalIds: string[]) => void;
  disabled?: boolean;
  disablePortal?: boolean;
  linkGoals?: boolean;
  triggerTestId?: string;
  emptyLabel?: string;
  buttonLabel?: string;
  className?: string;
}

export function ProjectGoalPicker({
  goals,
  selectedGoalIds,
  selectedGoalRefs,
  onChange,
  disabled = false,
  disablePortal = false,
  linkGoals = false,
  triggerTestId = "project-goal-picker-trigger",
  emptyLabel = "None",
  buttonLabel = "Add goal",
  className,
}: ProjectGoalPickerProps) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");

  const uniquePropSelectedIds = useMemo(
    () => Array.from(new Set(selectedGoalIds)),
    [selectedGoalIds],
  );
  const propSelectedKey = JSON.stringify(uniquePropSelectedIds);

  const [draftSelectedIds, setDraftSelectedIds] = useState<string[]>(uniquePropSelectedIds);
  const latestSelectedIdsRef = useRef<string[]>(uniquePropSelectedIds);
  const lastPropSelectedKeyRef = useRef<string>(propSelectedKey);

  useEffect(() => {
    if (lastPropSelectedKeyRef.current === propSelectedKey) return;
    lastPropSelectedKeyRef.current = propSelectedKey;
    latestSelectedIdsRef.current = uniquePropSelectedIds;
    setDraftSelectedIds(uniquePropSelectedIds);
  }, [propSelectedKey, uniquePropSelectedIds]);

  const uniqueSelectedIds = draftSelectedIds;
  const selectedSet = useMemo(() => new Set(uniqueSelectedIds), [uniqueSelectedIds]);

  const titleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const ref of selectedGoalRefs ?? []) {
      map.set(ref.id, ref.title);
    }
    for (const goal of goals) {
      map.set(goal.id, goal.title);
    }
    return map;
  }, [goals, selectedGoalRefs]);

  const filteredGoals = useMemo(() => {
    const trimmed = search.trim().toLowerCase();
    if (!trimmed) return goals;
    return goals.filter((goal) => goal.title.toLowerCase().includes(trimmed));
  }, [goals, search]);

  const toggleGoal = (goalId: string) => {
    const current = latestSelectedIdsRef.current;
    const next = current.includes(goalId)
      ? current.filter((id) => id !== goalId)
      : [...current, goalId];
    latestSelectedIdsRef.current = next;
    setDraftSelectedIds(next);
    onChange(next);
  };

  return (
    <div className={cn("space-y-2", className)}>
      {uniqueSelectedIds.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {uniqueSelectedIds.map((goalId) => {
            const title = titleById.get(goalId) ?? goalId.slice(0, 8);
            return (
              <span
                key={goalId}
                className="inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-0.5 text-xs"
              >
                <Target className="h-3 w-3 shrink-0 text-muted-foreground" />
                {linkGoals ? (
                  <Link to={`/goals/${goalId}`} className="truncate hover:underline">
                    {title}
                  </Link>
                ) : (
                  <span className="truncate">{title}</span>
                )}
                {!disabled ? (
                  <button
                    type="button"
                    aria-label={`Remove goal ${title}`}
                    className="ml-0.5 rounded-sm p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                    onClick={() => toggleGoal(goalId)}
                  >
                    <X className="h-3 w-3" />
                  </button>
                ) : null}
              </span>
            );
          })}
        </div>
      ) : disabled ? (
        <span className="text-sm text-muted-foreground">{emptyLabel}</span>
      ) : null}

      {!disabled ? (
        <Popover
          open={open}
          onOpenChange={(next) => {
            setOpen(next);
            if (!next) setSearch("");
          }}
        >
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-testid={triggerTestId}
              className="h-7 gap-1.5 px-2 text-xs"
            >
              <Plus className="h-3 w-3" />
              {buttonLabel}
            </Button>
          </PopoverTrigger>
          <PopoverContent
            className="w-64 p-1.5"
            align="start"
            disablePortal={disablePortal}
          >
            {goals.length > 6 ? (
              <input
                type="search"
                aria-label="Search goals"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search goals..."
                className="mb-1.5 w-full rounded border border-input bg-transparent px-2 py-1 text-xs outline-none focus:border-ring"
              />
            ) : null}
            <div className="max-h-52 space-y-0.5 overflow-y-auto">
              {filteredGoals.length > 0 ? (
                filteredGoals.map((goal) => {
                  const checked = selectedSet.has(goal.id);
                  return (
                    <button
                      key={goal.id}
                      type="button"
                      role="checkbox"
                      aria-checked={checked}
                      className={cn(
                        "flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-accent/50",
                        checked && "bg-accent/60 font-medium",
                      )}
                      onClick={() => toggleGoal(goal.id)}
                    >
                      <span
                        aria-hidden="true"
                        className={cn(
                          "flex size-4 shrink-0 items-center justify-center rounded-sm border",
                          checked
                            ? "border-primary bg-primary text-primary-foreground"
                            : "border-input",
                        )}
                      >
                        {checked ? <Check className="size-3" /> : null}
                      </span>
                      <span className="min-w-0 flex-1 truncate">{goal.title}</span>
                      <span className="shrink-0 text-[10px] uppercase text-muted-foreground">
                        {goal.level}
                      </span>
                    </button>
                  );
                })
              ) : (
                <p className="px-2 py-1.5 text-xs text-muted-foreground">
                  {goals.length === 0 ? "No goals in this organization yet." : "No goals match."}
                </p>
              )}
            </div>
          </PopoverContent>
        </Popover>
      ) : null}
    </div>
  );
}
