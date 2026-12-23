import type { Issue, IssueComment, IssueCommentMetadata, IssueRecoveryAction } from "@paperclipai/shared";
import { isTerminalIssueStatus } from "./liveIssueIds";

type Action = Pick<IssueRecoveryAction, "id" | "status" | "ownerType">;

/**
 * The recovery action a person has to answer, when nothing else on the page says so (GH-379). A run that ended cleanly
 * leaves the interruption "resolved" even while the task is stopped, so who owns the action decides, as it stands now:
 * the owner stored with a notice can be out of date. A failed run has its own card and Retry, so it isn't repeated here.
 */
export function personRecoveryAction<A extends Action>(
  issueStatus: string | null | undefined,
  action: A | null | undefined,
  interruption: Pick<NonNullable<Issue["interruption"]>, "state"> | null | undefined,
): A | null {
  return action?.ownerType === "board" && (action.status === "active" || action.status === "escalated")
    && !isTerminalIssueStatus(issueStatus) && (!interruption || interruption.state === "resolved") ? action : null;
}

export function isNoticeForAction(metadata: IssueCommentMetadata | null | undefined, action: Pick<Action, "id"> | null | undefined): boolean {
  return Boolean(action && metadata?.sections.some(section => section.rows.some(row =>
    row.type === "key_value" && row.label === "Recovery action" && row.value === action.id)));
}

/** A notice about work Paperclip is still handling itself, which the task page leaves out. */
export function isSystemHandledNotice(comment: Pick<IssueComment, "authorType" | "metadata">, personAction: Pick<Action, "id"> | null): boolean {
  return comment.authorType === "system" && comment.metadata?.recoveryResponsibility === "system"
    && !isNoticeForAction(comment.metadata, personAction);
}
