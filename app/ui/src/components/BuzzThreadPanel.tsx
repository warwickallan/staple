import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  AlertTriangle,
  Check,
  Copy,
  ExternalLink,
  MessageSquare,
  RefreshCw,
} from "lucide-react";
import {
  issuesApi,
  type BuzzThreadMessage,
  type BuzzThreadView,
  type IssueBuzzThreadResponse,
} from "@/api/issues";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { copyTextToClipboard } from "@/lib/clipboard";
import { queryKeys } from "@/lib/queryKeys";
import { timeAgo } from "@/lib/timeAgo";
import { cn } from "@/lib/utils";

const SAFE_BUZZ_URI_PATTERN =
  /^buzz:\/\/message\?channel=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}&id=[0-9a-f]{64}&thread=[0-9a-f]{64}$/i;

function isSafeBuzzUri(value: string): boolean {
  return SAFE_BUZZ_URI_PATTERN.test(value);
}

function normalizeBuzzThreadResponse(raw: unknown): IssueBuzzThreadResponse | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.status !== "string" ||
    !Array.isArray(record.links) ||
    !Array.isArray(record.threads)
  ) {
    return null;
  }
  return record as unknown as IssueBuzzThreadResponse;
}

function shortHex(hex: string): string {
  return hex.length > 10 ? `${hex.slice(0, 8)}...` : hex;
}

function formatMessageTime(iso: string): string {
  const timestamp = Date.parse(iso);
  if (!Number.isFinite(timestamp)) return "";
  return timeAgo(iso);
}

export function useIssueBuzzThread(
  issueId: string,
  options?: { enabled?: boolean },
) {
  const forceFreshRef = useRef(false);
  const canFetch =
    Boolean(issueId) &&
    options?.enabled !== false &&
    typeof issuesApi?.getBuzzThread === "function";

  const query = useQuery({
    queryKey: queryKeys.issues.buzzThread(issueId),
    queryFn: ({ signal }) => {
      const fresh = forceFreshRef.current;
      forceFreshRef.current = false;
      return issuesApi.getBuzzThread(issueId, { signal, fresh });
    },
    enabled: canFetch,
    staleTime: 15_000,
    retry: false,
  });

  const data = useMemo(
    () => normalizeBuzzThreadResponse(query.data),
    [query.data],
  );
  const hasLinks = Boolean(data && data.links.length > 0);

  const refresh = useCallback(() => {
    forceFreshRef.current = true;
    void query.refetch();
  }, [query.refetch]);

  return {
    data,
    hasLinks,
    threadCount: data?.threads.length ?? 0,
    isLoading: query.isLoading,
    isFetching: query.isFetching,
    isError: query.isError,
    error: query.error,
    refresh,
  };
}

function BuzzMessageRow({
  message,
  isHighlighted,
}: {
  message: BuzzThreadMessage;
  isHighlighted: boolean;
}) {
  const displayAuthor = message.authorName ?? message.shortPubkey;
  const relativeTime = formatMessageTime(message.createdAt);

  return (
    <article
      className={cn(
        "rounded-md border px-2.5 py-2 text-xs",
        isHighlighted
          ? "border-primary/40 bg-primary/5"
          : "border-border/70 bg-background/60",
      )}
    >
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-medium text-foreground">{displayAuthor}</span>
        {message.authorName ? (
          <span className="font-mono text-[10px] text-muted-foreground">
            {message.shortPubkey}
          </span>
        ) : null}
        {message.isRoot ? (
          <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">
            Root
          </Badge>
        ) : null}
        {relativeTime ? (
          <time
            dateTime={message.createdAt}
            title={message.createdAt}
            className="ml-auto text-[11px] text-muted-foreground"
          >
            {relativeTime}
          </time>
        ) : null}
      </header>
      <p className="mt-1 whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground">
        {message.text}
      </p>
    </article>
  );
}

function ThreadMetaActions({
  link,
  channel,
  threadRoot,
}: {
  link: string;
  channel: string;
  threadRoot: string;
}) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);

  async function handleCopy() {
    try {
      await copyTextToClipboard(link);
      setCopied(true);
    } catch {
      // Clipboard unavailable in restricted test/browser contexts.
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
      <span className="font-mono" title={`Channel ${channel} · Thread ${threadRoot}`}>
        ch:{channel.slice(0, 8)} · root:{shortHex(threadRoot)}
      </span>
      <div className="ml-auto flex items-center gap-1">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          onClick={handleCopy}
          aria-label="Copy Buzz thread link"
        >
          {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
          <span>{copied ? "Copied" : "Copy link"}</span>
        </Button>
        {isSafeBuzzUri(link) ? (
          <Button type="button" variant="ghost" size="xs" asChild>
            <a href={link}>
              <ExternalLink className="size-3" />
              <span>Open in Buzz</span>
            </a>
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export interface BuzzThreadPanelProps {
  issueId: string;
  compact?: boolean;
  hideWhenNoThread?: boolean;
  className?: string;
}

/**
 * Strictly read-only live preview of Buzz (`buzz://message?...`) threads linked
 * from this job's comments. Thread contents are never persisted into Staple and
 * no reply or send controls are provided.
 */
export function BuzzThreadPanel({
  issueId,
  compact = false,
  hideWhenNoThread = false,
  className,
}: BuzzThreadPanelProps) {
  const {
    data,
    hasLinks,
    isLoading,
    isFetching,
    isError,
    error,
    refresh,
  } = useIssueBuzzThread(issueId);
  const [selectedIndex, setSelectedIndex] = useState(0);

  useEffect(() => {
    setSelectedIndex(0);
  }, [issueId]);

  const threads = data?.threads ?? [];
  const boundedIndex =
    threads.length > 0 ? Math.min(selectedIndex, threads.length - 1) : 0;
  const activeThread: BuzzThreadView | null = threads[boundedIndex] ?? null;

  if (hideWhenNoThread) {
    if (!data || data.status === "no_thread" || !hasLinks) {
      return null;
    }
  }

  const primaryLink = data?.links[boundedIndex] ?? data?.links[0] ?? null;
  const errorMessage =
    data?.status === "error"
      ? data.message ?? "Could not load the live Buzz thread."
      : error instanceof Error
        ? error.message
        : "Could not load the live Buzz thread.";

  return (
    <section
      aria-label="Buzz thread"
      data-testid="buzz-thread-panel"
      className={cn("space-y-2.5", className)}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <MessageSquare className="size-3.5 text-muted-foreground" aria-hidden />
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              Buzz thread
            </h3>
            <Badge variant="outline" className="h-4 px-1.5 text-[10px]">
              Read-only
            </Badge>
          </div>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            Live from Buzz · nothing stored in Staple
          </p>
        </div>

        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          onClick={refresh}
          disabled={isFetching}
          aria-label="Refresh Buzz thread"
          title="Refresh live Buzz thread"
        >
          <RefreshCw
            className={cn("size-3.5", isFetching && "animate-spin")}
            aria-hidden
          />
        </Button>
      </div>

      {isLoading && !data ? (
        <div className="rounded-md border border-border/70 bg-muted/20 px-3 py-2.5 text-xs text-muted-foreground">
          Loading live Buzz thread…
        </div>
      ) : null}

      {isError && !data ? (
        <div className="space-y-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2.5 text-xs">
          <div className="flex items-start gap-2 text-destructive">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            <span>{errorMessage}</span>
          </div>
          <Button type="button" variant="outline" size="xs" onClick={refresh}>
            Retry
          </Button>
        </div>
      ) : null}

      {data && data.status === "no_thread" ? (
        <div className="rounded-md border border-dashed border-border px-3 py-3 text-xs text-muted-foreground">
          No Buzz thread linked to this job yet. Post a comment with a{" "}
          <span className="font-mono">buzz://message?...</span> link to view it
          live here.
        </div>
      ) : null}

      {data && data.status === "unconfigured" ? (
        <div className="space-y-2 rounded-md border border-border bg-muted/20 px-3 py-2.5 text-xs">
          <p className="text-foreground">
            {data.message ??
              "Live Buzz thread preview is not configured on this server."}
          </p>
          {primaryLink ? (
            <ThreadMetaActions
              link={primaryLink.link}
              channel={primaryLink.channel}
              threadRoot={primaryLink.threadRoot}
            />
          ) : null}
        </div>
      ) : null}

      {data && data.status === "error" ? (
        <div className="space-y-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2.5 text-xs">
          <div className="flex items-start gap-2 text-destructive">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            <span>{errorMessage}</span>
          </div>
          {primaryLink ? (
            <ThreadMetaActions
              link={primaryLink.link}
              channel={primaryLink.channel}
              threadRoot={primaryLink.threadRoot}
            />
          ) : null}
          <Button type="button" variant="outline" size="xs" onClick={refresh}>
            Retry
          </Button>
        </div>
      ) : null}

      {data && data.status === "ok" && activeThread ? (
        <div className="space-y-2">
          {threads.length > 1 ? (
            <div
              className="flex flex-wrap gap-1"
              role="tablist"
              aria-label="Linked Buzz threads"
            >
              {threads.map((thread, index) => (
                <Button
                  key={thread.link}
                  type="button"
                  size="xs"
                  role="tab"
                  aria-selected={index === boundedIndex}
                  variant={index === boundedIndex ? "secondary" : "ghost"}
                  onClick={() => setSelectedIndex(index)}
                >
                  Thread {index + 1} ({thread.messages.length})
                </Button>
              ))}
            </div>
          ) : null}

          <ThreadMetaActions
            link={activeThread.link}
            channel={activeThread.channel}
            threadRoot={activeThread.threadRoot}
          />

          {activeThread.messages.length === 0 ? (
            <div className="rounded-md border border-dashed border-border px-3 py-3 text-xs text-muted-foreground">
              No messages found in this Buzz thread on the relay.
            </div>
          ) : (
            <div
              className={cn(
                "space-y-1.5",
                compact && "max-h-72 overflow-y-auto pr-0.5",
              )}
            >
              {activeThread.messages.map((message) => (
                <BuzzMessageRow
                  key={message.id}
                  message={message}
                  isHighlighted={
                    message.id === activeThread.linkedMessageId &&
                    activeThread.linkedMessageId !== activeThread.threadRoot
                  }
                />
              ))}
            </div>
          )}
        </div>
      ) : null}
    </section>
  );
}
