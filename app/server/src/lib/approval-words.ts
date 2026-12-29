/** What a person reads on an approval, in one place, so the phone, the card and the same-words check all agree. */
function humanizeApprovalType(type: string): string {
  switch (type) {
    case "hire_agent":
      return "Approve agent hire";
    case "approve_ceo_strategy":
      return "Approve strategy";
    case "budget_override_required":
      return "Budget override requested";
    case "request_board_approval":
      return "Approval requested";
    default:
      return type.replaceAll("_", " ");
  }
}

export function readTrimmedString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function formatApprovalTitle(type: string, payload: Record<string, unknown>): string {
  return readTrimmedString(payload.title) ?? humanizeApprovalType(type);
}

export function formatApprovalDetail(type: string, payload: Record<string, unknown>): string {
  const summary = readTrimmedString(payload.summary) ?? readTrimmedString(payload.description);
  if (summary) return summary;
  if (payload.kind === "phone_pair") {
    const name = readTrimmedString(payload.deviceName) ?? "Unknown device";
    const fp = readTrimmedString(payload.publicKeyFingerprint) ?? "";
    const decideFp = readTrimmedString(payload.decideKeyFingerprint) ?? "";
    const parts = [name];
    if (fp) parts.push(`Phone key: ${fp}`);
    if (decideFp) parts.push(`Fingerprint key: ${decideFp}`);
    return parts.join(" | ");
  }
  return readTrimmedString(payload.reason) ?? humanizeApprovalType(type);
}

export const PASSED_BACK_NO_REASON = "Passed back, no reason given";

/** Text without the case, spacing and punctuation that would make the same words look new. */
export const plainWords = (text: string) => (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ");

const inOrder = (_key: string, value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
    : value;

/** GH-504: only the server says a question was passed back before, so an agent's own copy of that is dropped. */
export function withoutPassedBack(payload: Record<string, unknown>): Record<string, unknown> {
  const { passedBack: _passedBack, ...rest } = payload;
  return rest;
}

/** Whether two versions of an approval would read the same to the person who passed the first one back. */
export function sameApprovalWords(type: string, a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const shown = (payload: Record<string, unknown>) =>
    type === "request_board_approval"
      ? [formatApprovalTitle(type, payload), formatApprovalDetail(type, payload)].map(plainWords).join("|")
      : plainWords(JSON.stringify(withoutPassedBack(payload), inOrder));
  return shown(a) === shown(b);
}

/** The note left on the card, with the question and the person's reason exactly as given. */
export function passedBackNote(question: string, detail: string | null, reason: string | null): string {
  const quoted = (text: string) => text.split("\n").map((line) => `> ${line}`).join("\n");
  return [
    "**Passed back to the agent who asked.** It isn't a yes or a no, so nothing waiting on it goes ahead.",
    `**The question:**\n${quoted(detail && detail !== question ? `${question}\n\n${detail}` : question)}`,
    reason ? `**The reason:**\n${quoted(reason)}` : PASSED_BACK_NO_REASON,
    "Ask it again in new words, or withdraw it with a reason.",
  ].join("\n\n");
}
