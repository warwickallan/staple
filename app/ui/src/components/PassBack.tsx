import { useState, type ComponentProps } from "react";
import { Loader2, Undo2 } from "lucide-react";
import type { AskUserQuestionsInteraction, IssueThreadInteraction } from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { cn } from "@/lib/utils";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";
import { Textarea } from "./ui/textarea";

export const PASS_BACK_LABEL = "Pass back";

/**
 * GH-504: send a question back to the agent who asked, with or without a
 * reason. It is never a yes or a no. One box, used wherever a question shows.
 */
export function PassBackDialog({ open, onOpenChange, title, onPassBack }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title?: string | null;
  /** Resolves once the server has saved it. The box stays open, with the reason in it, if that fails. */
  onPassBack: (reason: string | undefined) => Promise<unknown>;
}) {
  const [reason, setReason] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const change = (next: boolean) => {
    if (sending) return;
    if (!next) { setReason(""); setError(null); }
    onOpenChange(next);
  };
  const send = async () => {
    setSending(true);
    setError(null);
    try {
      await onPassBack(reason.trim() || undefined);
      setReason("");
      onOpenChange(false);
    } catch (err) {
      setError(describeError(err, { action: "pass this back" }).body);
    } finally {
      setSending(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogContent showCloseButton={false} onClick={(event) => event.stopPropagation()} data-pass-back-dialog>
        <DialogHeader>
          <DialogTitle>Pass this back?</DialogTitle>
          <DialogDescription>
            {title ? <><span className="font-medium text-foreground">{title}</span>{" "}</> : null}
            It leaves your list and goes back to the agent who asked. It isn't a yes or a no.
          </DialogDescription>
        </DialogHeader>
        <Textarea
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          placeholder="Why? (optional)"
          aria-label="Reason for passing it back (optional)"
          className="min-h-16 text-sm"
          maxLength={4000}
          disabled={sending}
        />
        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
        <DialogFooter className="sm:justify-between">
          <Button type="button" variant="outline" onClick={() => change(false)} disabled={sending}>Cancel</Button>
          <Button type="button" onClick={() => void send()} disabled={sending}>
            {sending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
            {PASS_BACK_LABEL}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The button and its box together. */
export function PassBackButton({ title, onPassBack, disabled, size = "sm", variant = "outline", className }: {
  title?: string | null;
  onPassBack: (reason: string | undefined) => Promise<unknown>;
  disabled?: boolean;
  size?: ComponentProps<typeof Button>["size"];
  variant?: ComponentProps<typeof Button>["variant"];
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        type="button"
        size={size}
        variant={variant}
        className={className}
        disabled={disabled}
        onClick={(event) => { event.stopPropagation(); setOpen(true); }}
      >
        {PASS_BACK_LABEL}
      </Button>
      <PassBackDialog open={open} onOpenChange={setOpen} title={title} onPassBack={onPassBack} />
    </>
  );
}

/** Saves a pass back. Rejects if it couldn't be saved, so the box stays open. */
export type PassBackInteraction = (interaction: AskUserQuestionsInteraction, reason: string | undefined) => Promise<unknown>;

/** The button for a question box's footer: only on an agent's question that is still waiting. */
export function passBackSlot(interaction: IssueThreadInteraction, onPassBack: PassBackInteraction | undefined) {
  if (!onPassBack || interaction.kind !== "ask_user_questions" || interaction.status !== "pending" || !interaction.createdByAgentId) return undefined;
  return <PassBackButton title={interaction.title} onPassBack={(reason) => onPassBack(interaction, reason)} />;
}

/** What the server recorded when this question was passed back before, if it was. */
export function readPassedBack(value: unknown): { reason: string | null } | null {
  if (!value || typeof value !== "object" || typeof (value as { at?: unknown }).at !== "string") return null;
  const { reason } = value as { reason?: unknown };
  return { reason: typeof reason === "string" && reason.trim() ? reason : null };
}

/** Shown on a question that was passed back and has been asked again in new words. */
export function PassedBackBefore({ value, className }: { value: unknown; className?: string }) {
  const before = readPassedBack(value);
  if (!before) return null;
  return (
    <p className={cn("flex items-start gap-1.5 text-xs leading-5 text-muted-foreground", className)} data-passed-back-before>
      <Undo2 className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 whitespace-pre-wrap break-words">
        {before.reason ? `Passed back before: “${before.reason}”` : "Passed back before, no reason given"}
      </span>
    </p>
  );
}
