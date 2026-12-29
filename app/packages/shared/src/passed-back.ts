import type { IssueCommentMetadata } from "./types/issue.js";

/**
 * GH-504: marks the note a pass back leaves on the card. It is written in the
 * person's name, but it answers nothing else that is waiting there.
 */
export const PASSED_BACK_NOTE_REASON = "question_passed_back";

export const PASSED_BACK_NOTE_METADATA: IssueCommentMetadata = {
  version: 1,
  authorizationReason: PASSED_BACK_NOTE_REASON,
  // The board refuses a mark with no section. A person's comment never shows it.
  sections: [{ title: "Pass back", rows: [{ type: "key_value", label: "Reason", value: PASSED_BACK_NOTE_REASON }] }],
};

export function isPassedBackNote(comment: { metadata?: unknown }): boolean {
  const metadata = comment.metadata;
  return Boolean(metadata) && typeof metadata === "object"
    && (metadata as { authorizationReason?: unknown }).authorizationReason === PASSED_BACK_NOTE_REASON;
}
