import { useState } from "react";
import { Link } from "@/lib/router";
import { useQuery } from "@tanstack/react-query";
import type { Goal } from "@paperclipai/shared";
import { GOAL_STATUSES, GOAL_LEVELS } from "@paperclipai/shared";
import { accessApi } from "../api/access";
import { agentsApi } from "../api/agents";
import { goalsApi } from "../api/goals";
import { useCompany } from "../context/CompanyContext";
import { canEditCompanyResources } from "../lib/issuePrivacy";
import { queryKeys } from "../lib/queryKeys";
import { StatusBadge } from "./StatusBadge";
import { formatDate, cn, agentUrl } from "../lib/utils";
import { Separator } from "@/components/ui/separator";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/select";
import {
  collectGoalDescendantIds,
  eligibleCompanyAgents,
  formatAgentOptionLabel,
} from "./ProjectGoalPicker";

interface GoalPropertiesProps {
  goal: Goal;
  onUpdate?: (data: Record<string, unknown>) => void;
}

function PropertyRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-3 py-1.5">
      <span className="text-xs text-muted-foreground shrink-0 w-20 mt-0.5">{label}</span>
      <div className="flex items-center gap-1.5 min-w-0 flex-1 flex-wrap">{children}</div>
    </div>
  );
}

function label(s: string): string {
  return s.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function PickerButton({
  current,
  options,
  onChange,
  children,
}: {
  current: string;
  options: readonly string[];
  onChange: (value: string) => void;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button className="cursor-pointer hover:opacity-80 transition-opacity">
          {children}
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-40 p-1" align="end">
        {options.map((opt) => (
          <Button
            key={opt}
            variant="ghost"
            size="sm"
            className={cn("w-full justify-start text-xs", opt === current && "bg-accent")}
            onClick={() => {
              onChange(opt);
              setOpen(false);
            }}
          >
            {label(opt)}
          </Button>
        ))}
      </PopoverContent>
    </Popover>
  );
}

export function GoalProperties({ goal, onUpdate }: GoalPropertiesProps) {
  const { selectedCompanyId } = useCompany();
  const companyId = goal.companyId || selectedCompanyId || "";

  const { data: boardAccess } = useQuery({
    queryKey: queryKeys.access.currentBoardAccess,
    queryFn: () => accessApi.getCurrentBoardAccess(),
  });
  const canMutate = Boolean(onUpdate) && canEditCompanyResources(goal.companyId, boardAccess);

  const { data: agents } = useQuery({
    queryKey: queryKeys.agents.list(companyId),
    queryFn: () => agentsApi.list(companyId),
    enabled: Boolean(companyId) && Boolean(canMutate || goal.ownerAgentId),
  });

  const { data: userDirectory } = useQuery({
    queryKey: queryKeys.access.companyUserDirectory(companyId),
    queryFn: () => accessApi.listUserDirectory(companyId),
    enabled: Boolean(companyId) && Boolean(canMutate || goal.ownerUserId),
  });

  const { data: allGoals } = useQuery({
    queryKey: queryKeys.goals.list(companyId),
    queryFn: () => goalsApi.list(companyId),
    enabled: Boolean(companyId) && Boolean(canMutate || goal.parentId),
  });

  const ownerUserOptions = (userDirectory?.users ?? []).filter((entry) =>
    Boolean(entry.user?.id ?? entry.principalId),
  );
  const ownerUser = goal.ownerUserId
    ? ownerUserOptions.find((entry) => (entry.user?.id ?? entry.principalId) === goal.ownerUserId) ?? null
    : null;
  const ownerUserLabel = ownerUser
    ? ownerUser.user?.name?.trim() || ownerUser.user?.email?.trim() || ownerUser.principalId
    : null;
  const hasUnlistedOwnerUser = Boolean(goal.ownerUserId && !ownerUser);

  const ownerAgent = goal.ownerAgentId
    ? agents?.find((a) => a.id === goal.ownerAgentId)
    : null;
  const ownerAgentOptions = eligibleCompanyAgents(agents, goal.ownerAgentId);
  const hasUnlistedOwnerAgent = Boolean(
    goal.ownerAgentId && !ownerAgentOptions.some((agent) => agent.id === goal.ownerAgentId),
  );
  const selectedOwnerValue = goal.ownerUserId
    ? `user:${goal.ownerUserId}`
    : goal.ownerAgentId ?? "";

  function handleOwnerChange(value: string) {
    if (value === "") {
      onUpdate?.({ ownerAgentId: null, ownerUserId: null });
      return;
    }
    if (value.startsWith("user:")) {
      const ownerUserId = value.slice("user:".length);
      onUpdate?.({
        ownerUserId,
        ...(goal.ownerAgentId ? { ownerAgentId: null } : {}),
      });
      return;
    }
    const ownerAgentId = value.startsWith("agent:") ? value.slice("agent:".length) : value;
    onUpdate?.({
      ownerAgentId,
      ...(goal.ownerUserId ? { ownerUserId: null } : {}),
    });
  }

  const excludedParentIds = collectGoalDescendantIds(allGoals, goal.id);
  const parentGoalOptions = (allGoals ?? []).filter((g) => !excludedParentIds.has(g.id));

  const parentGoal = goal.parentId
    ? allGoals?.find((g) => g.id === goal.parentId)
    : null;

  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <PropertyRow label="Status">
          {canMutate ? (
            <PickerButton
              current={goal.status}
              options={GOAL_STATUSES}
              onChange={(status) => onUpdate?.({ status })}
            >
              <StatusBadge status={goal.status} />
            </PickerButton>
          ) : (
            <StatusBadge status={goal.status} />
          )}
        </PropertyRow>

        <PropertyRow label="Level">
          {canMutate ? (
            <PickerButton
              current={goal.level}
              options={GOAL_LEVELS}
              onChange={(level) => onUpdate?.({ level })}
            >
              <span className="text-sm capitalize">{goal.level}</span>
            </PickerButton>
          ) : (
            <span className="text-sm capitalize">{goal.level}</span>
          )}
        </PropertyRow>

        <PropertyRow label="Owner">
          {canMutate ? (
            <div className="flex flex-wrap items-center gap-2">
              <NativeSelect
                aria-label="Goal owner"
                data-testid="goal-owner-agent"
                value={selectedOwnerValue}
                onChange={(event) => handleOwnerChange(event.target.value)}
              >
                <option value="">No owner</option>
                {(ownerUserOptions.length > 0 || hasUnlistedOwnerUser) ? (
                  <optgroup label="People">
                    {ownerUserOptions.map((entry) => {
                      const userId = entry.user?.id ?? entry.principalId;
                      return (
                        <option key={`user:${userId}`} value={`user:${userId}`}>
                          {entry.user?.name?.trim() || entry.user?.email?.trim() || userId}
                        </option>
                      );
                    })}
                    {hasUnlistedOwnerUser && goal.ownerUserId ? (
                      <option value={`user:${goal.ownerUserId}`}>
                        Selected user ({goal.ownerUserId.slice(0, 8)})
                      </option>
                    ) : null}
                  </optgroup>
                ) : null}
                {(ownerAgentOptions.length > 0 || hasUnlistedOwnerAgent) ? (
                  <optgroup label="Agents">
                    {ownerAgentOptions.map((agent) => (
                      <option key={agent.id} value={agent.id}>
                        {formatAgentOptionLabel(agent)}
                      </option>
                    ))}
                    {hasUnlistedOwnerAgent && goal.ownerAgentId ? (
                      <option value={goal.ownerAgentId}>
                        Assigned agent ({goal.ownerAgentId.slice(0, 8)})
                      </option>
                    ) : null}
                  </optgroup>
                ) : null}
              </NativeSelect>
              {ownerAgent ? (
                <Link
                  to={agentUrl(ownerAgent)}
                  className="text-xs text-muted-foreground hover:text-foreground hover:underline"
                >
                  Open agent
                </Link>
              ) : null}
            </div>
          ) : ownerAgent ? (
            <Link
              to={agentUrl(ownerAgent)}
              className="text-sm hover:underline"
            >
              {ownerAgent.name}
            </Link>
          ) : goal.ownerAgentId ? (
            <span className="text-sm text-muted-foreground">{goal.ownerAgentId.slice(0, 8)}</span>
          ) : ownerUserLabel ? (
            <span className="text-sm">{ownerUserLabel}</span>
          ) : goal.ownerUserId ? (
            <span className="text-sm text-muted-foreground">
              Selected user ({goal.ownerUserId.slice(0, 8)})
            </span>
          ) : (
            <span className="text-sm text-muted-foreground">None</span>
          )}
        </PropertyRow>

        {(canMutate || goal.parentId) && (
          <PropertyRow label="Parent Goal">
            {canMutate ? (
              <div className="flex flex-wrap items-center gap-2">
                <NativeSelect
                  aria-label="Parent goal"
                  data-testid="goal-parent-goal"
                  value={goal.parentId ?? ""}
                  onChange={(event) =>
                    onUpdate?.({
                      parentId: event.target.value === "" ? null : event.target.value,
                    })
                  }
                >
                  <option value="">No parent goal</option>
                  {parentGoalOptions.map((candidate) => (
                    <option key={candidate.id} value={candidate.id}>
                      {candidate.title}
                    </option>
                  ))}
                  {goal.parentId && !parentGoalOptions.some((candidate) => candidate.id === goal.parentId) ? (
                    <option value={goal.parentId}>
                      {parentGoal?.title ?? `Goal (${goal.parentId.slice(0, 8)})`}
                    </option>
                  ) : null}
                </NativeSelect>
                {goal.parentId ? (
                  <Link
                    to={`/goals/${goal.parentId}`}
                    className="text-xs text-muted-foreground hover:text-foreground hover:underline"
                  >
                    Open parent
                  </Link>
                ) : null}
              </div>
            ) : (
              <Link
                to={`/goals/${goal.parentId}`}
                className="text-sm hover:underline"
              >
                {parentGoal?.title ?? goal.parentId!.slice(0, 8)}
              </Link>
            )}
          </PropertyRow>
        )}
      </div>

      <Separator />

      <div className="space-y-1">
        <PropertyRow label="Created">
          <span className="text-sm">{formatDate(goal.createdAt)}</span>
        </PropertyRow>
        <PropertyRow label="Updated">
          <span className="text-sm">{formatDate(goal.updatedAt)}</span>
        </PropertyRow>
      </div>
    </div>
  );
}
