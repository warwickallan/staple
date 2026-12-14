import type { Goal } from "@paperclipai/shared";
import { Link } from "@/lib/router";
import { StatusBadge } from "./StatusBadge";
import { ChevronRight } from "lucide-react";
import { cn } from "../lib/utils";
import { useState } from "react";

interface GoalTreeProps {
  goals: Goal[];
  goalLink?: (goal: Goal) => string;
  onSelect?: (goal: Goal) => void;
}

interface GoalTreeItem {
  goal: Goal;
  children: GoalTreeItem[];
}

function buildGoalTreeNodes(goals: Goal[]): GoalTreeItem[] {
  const goalIds = new Set(goals.map((g) => g.id));
  const childrenByParent = new Map<string, Goal[]>();
  for (const goal of goals) {
    if (!goal.parentId || !goalIds.has(goal.parentId)) continue;
    const list = childrenByParent.get(goal.parentId);
    if (list) list.push(goal);
    else childrenByParent.set(goal.parentId, [goal]);
  }

  const visited = new Set<string>();
  const buildNode = (goal: Goal): GoalTreeItem => {
    visited.add(goal.id);
    const children: GoalTreeItem[] = [];
    for (const child of childrenByParent.get(goal.id) ?? []) {
      if (visited.has(child.id)) continue;
      children.push(buildNode(child));
    }
    return { goal, children };
  };

  const roots = goals.filter((g) => !g.parentId || !goalIds.has(g.parentId));
  const tree: GoalTreeItem[] = roots.map((goal) => buildNode(goal));
  for (const goal of goals) {
    if (!visited.has(goal.id)) {
      tree.push(buildNode(goal));
    }
  }
  return tree;
}

interface GoalNodeProps {
  node: GoalTreeItem;
  depth: number;
  goalLink?: (goal: Goal) => string;
  onSelect?: (goal: Goal) => void;
}

function GoalNode({ node, depth, goalLink, onSelect }: GoalNodeProps) {
  const { goal, children } = node;
  const [expanded, setExpanded] = useState(true);
  const hasChildren = children.length > 0;
  const link = goalLink?.(goal);

  const inner = (
    <>
      {hasChildren ? (
        <button
          className="p-0.5"
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setExpanded(!expanded);
          }}
          aria-label={`${goal.title} subtree`}
          aria-expanded={expanded}
        >
          <ChevronRight
            className={cn("h-3 w-3 transition-transform", expanded && "rotate-90")}
          />
        </button>
      ) : (
        <span className="w-4" />
      )}
      <span className="text-xs text-muted-foreground capitalize">{goal.level}</span>
      <span className="flex-1 truncate">{goal.title}</span>
      <StatusBadge status={goal.status} />
    </>
  );

  const classes = cn(
    "flex items-center gap-2 px-3 py-1.5 text-sm transition-colors cursor-pointer hover:bg-accent/50",
  );

  return (
    <div>
      {link ? (
        <Link
          to={link}
          className={cn(classes, "no-underline text-inherit")}
          style={{ paddingLeft: `${depth * 16 + 12}px` }}
        >
          {inner}
        </Link>
      ) : (
        <div
          className={classes}
          style={{ paddingLeft: `${depth * 16 + 12}px` }}
          onClick={() => onSelect?.(goal)}
        >
          {inner}
        </div>
      )}
      {hasChildren && expanded && (
        <div>
          {children.map((child) => (
            <GoalNode
              key={child.goal.id}
              node={child}
              depth={depth + 1}
              goalLink={goalLink}
              onSelect={onSelect}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function GoalTree({ goals, goalLink, onSelect }: GoalTreeProps) {
  if (goals.length === 0) {
    return <p className="text-sm text-muted-foreground">No goals.</p>;
  }

  const tree = buildGoalTreeNodes(goals);

  return (
    <div className="border border-border py-1">
      {tree.map((node) => (
        <GoalNode
          key={node.goal.id}
          node={node}
          depth={0}
          goalLink={goalLink}
          onSelect={onSelect}
        />
      ))}
    </div>
  );
}
