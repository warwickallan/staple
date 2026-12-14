// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { issuesApi, type IssueBuzzThreadResponse } from "@/api/issues";
import { BuzzThreadPanel } from "./BuzzThreadPanel";

const CHANNEL_A = "11111111-2222-3333-4444-555555555555";
const CHANNEL_B = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const ROOT_A = "a".repeat(64);
const REPLY_A = "b".repeat(64);
const ROOT_B = "c".repeat(64);

function makeOkResponse(): IssueBuzzThreadResponse {
  const linkA = `buzz://message?channel=${CHANNEL_A}&id=${REPLY_A}&thread=${ROOT_A}`;
  const linkB = `buzz://message?channel=${CHANNEL_B}&id=${ROOT_B}&thread=${ROOT_B}`;
  const recentIso = new Date(Date.now() - 120_000).toISOString();
  return {
    issueId: "issue-1",
    configured: true,
    status: "ok",
    readOnly: true,
    links: [
      { link: linkA, channel: CHANNEL_A, threadRoot: ROOT_A, linkedMessageId: REPLY_A },
      { link: linkB, channel: CHANNEL_B, threadRoot: ROOT_B, linkedMessageId: ROOT_B },
    ],
    threads: [
      {
        link: linkA,
        channel: CHANNEL_A,
        threadRoot: ROOT_A,
        linkedMessageId: REPLY_A,
        status: "ok",
        messages: [
          {
            id: ROOT_A,
            pubkey: "1".repeat(64),
            shortPubkey: "11111111",
            authorName: "Mack",
            isRoot: true,
            replyToId: null,
            createdAt: recentIso,
            createdAtUnix: 1797192000,
            text: "First post in thread A",
          },
          {
            id: REPLY_A,
            pubkey: "2".repeat(64),
            shortPubkey: "22222222",
            authorName: null,
            isRoot: false,
            replyToId: ROOT_A,
            createdAt: recentIso,
            createdAtUnix: 1797192060,
            text: "Reply using short pubkey",
          },
        ],
      },
      {
        link: linkB,
        channel: CHANNEL_B,
        threadRoot: ROOT_B,
        linkedMessageId: ROOT_B,
        status: "ok",
        messages: [
          {
            id: ROOT_B,
            pubkey: "3".repeat(64),
            shortPubkey: "33333333",
            authorName: "Carbon",
            isRoot: true,
            replyToId: null,
            createdAt: recentIso,
            createdAtUnix: 1797192120,
            text: "Thread B message",
          },
        ],
      },
    ],
    message: null,
    fetchedAt: recentIso,
  };
}

describe("BuzzThreadPanel", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
      },
    });
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    queryClient.clear();
    container.remove();
    vi.restoreAllMocks();
  });

  async function flushAsync(cycles = 3) {
    for (let i = 0; i < cycles; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 15));
      flushSync(() => {});
    }
  }

  async function renderPanel(props: { compact?: boolean; hideWhenNoThread?: boolean } = {}) {
    flushSync(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <BuzzThreadPanel issueId="issue-1" {...props} />
        </QueryClientProvider>,
      );
    });
    await flushAsync();
  }

  it("renders live messages read-only with author, short pubkey fallback, and zero compose/reply controls", async () => {
    vi.spyOn(issuesApi, "getBuzzThread").mockResolvedValue(makeOkResponse());

    await renderPanel();

    expect(container.textContent).toContain("Buzz thread");
    expect(container.textContent).toContain("Read-only");
    expect(container.textContent).toContain("Mack");
    expect(container.textContent).toContain("11111111");
    expect(container.textContent).toContain("Root");
    expect(container.textContent).toContain("First post in thread A");
    expect(container.textContent).toContain("22222222");
    expect(container.textContent).toContain("Reply using short pubkey");

    // Strictly read-only: no inputs, textareas, or forms.
    expect(container.querySelectorAll("input, textarea, form")).toHaveLength(0);
    const openLink = container.querySelector<HTMLAnchorElement>('a[href^="buzz://"]');
    expect(openLink?.getAttribute("href")).toContain(ROOT_A);

    // Switch to Thread 2
    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs).toHaveLength(2);
    flushSync(() => tabs[1]!.click());
    expect(container.textContent).toContain("Thread B message");
  });

  it("renders unconfigured state cleanly when identity file is unset", async () => {
    const link = `buzz://message?channel=${CHANNEL_A}&id=${ROOT_A}&thread=${ROOT_A}`;
    vi.spyOn(issuesApi, "getBuzzThread").mockResolvedValue({
      issueId: "issue-1",
      configured: false,
      status: "unconfigured",
      readOnly: true,
      links: [{ link, channel: CHANNEL_A, threadRoot: ROOT_A, linkedMessageId: ROOT_A }],
      threads: [],
      message: "Set STAPLE_BUZZ_IDENTITY_FILE to preview.",
      fetchedAt: "2026-12-13T20:00:00.000Z",
    });

    await renderPanel({ hideWhenNoThread: true });
    expect(container.textContent).toContain("Set STAPLE_BUZZ_IDENTITY_FILE to preview.");
    expect(container.textContent).toContain("Copy link");
  });

  it("hides when hideWhenNoThread is true on no_thread or non-object mock payloads", async () => {
    vi.spyOn(issuesApi, "getBuzzThread").mockResolvedValue({
      issueId: "issue-1",
      configured: true,
      status: "no_thread",
      readOnly: true,
      links: [],
      threads: [],
      message: null,
      fetchedAt: "2026-12-13T20:00:00.000Z",
    });
    await renderPanel({ hideWhenNoThread: true });
    expect(container.innerHTML).toBe("");

    await renderPanel({ hideWhenNoThread: false });
    expect(container.textContent).toContain("No Buzz thread linked to this job yet.");

    vi.spyOn(issuesApi, "getBuzzThread").mockResolvedValue([] as unknown as IssueBuzzThreadResponse);
    queryClient.clear();
    await renderPanel({ hideWhenNoThread: true });
    expect(container.innerHTML).toBe("");
  });

  it("renders error state and retries with fresh=true", async () => {
    const spy = vi
      .spyOn(issuesApi, "getBuzzThread")
      .mockResolvedValueOnce({
        issueId: "issue-1",
        configured: true,
        status: "error",
        readOnly: true,
        links: [{
          link: `buzz://message?channel=${CHANNEL_A}&id=${ROOT_A}&thread=${ROOT_A}`,
          channel: CHANNEL_A,
          threadRoot: ROOT_A,
          linkedMessageId: ROOT_A,
        }],
        threads: [],
        message: "Relay unreachable",
        fetchedAt: "2026-12-13T20:00:00.000Z",
      })
      .mockResolvedValueOnce(makeOkResponse());

    await renderPanel();
    expect(container.textContent).toContain("Relay unreachable");
    const retryBtn = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Retry"),
    );
    expect(retryBtn).toBeDefined();
    flushSync(() => retryBtn!.click());
    await flushAsync();

    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[1]?.[1]?.fresh).toBe(true);
    expect(container.textContent).toContain("First post in thread A");
  });
});
