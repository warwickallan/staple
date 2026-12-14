import {
  readBuzzThreadsForComments,
  type BuzzCommentLike,
  type BuzzReadOptions,
  type BuzzThreadsReadResult,
} from "../services/buzz-thread.js";

export interface IssueBuzzThreadRouteDeps<TComment extends BuzzCommentLike = BuzzCommentLike> {
  listComments: (
    issueId: string,
    opts: { companyId: string; order: "asc" },
  ) => Promise<TComment[]>;
  redactComments: (
    companyId: string,
    issueId: string,
    comments: TComment[],
  ) => Promise<TComment[]>;
  readBuzzThreads?: typeof readBuzzThreadsForComments;
  buzzReadOptions?: BuzzReadOptions;
}

export interface IssueBuzzThreadRouteResponse extends BuzzThreadsReadResult {
  issueId: string;
}

export interface IssueBuzzThreadRouteResponseWriter {
  setHeader(name: string, value: string): unknown;
  removeHeader?(name: string): unknown;
  end?(chunk: string): unknown;
  json?(body: IssueBuzzThreadRouteResponse): unknown;
}

export async function executeIssueBuzzThreadRoute<TComment extends BuzzCommentLike = BuzzCommentLike>(
  issue: { id: string; companyId: string },
  res: IssueBuzzThreadRouteResponseWriter,
  deps: IssueBuzzThreadRouteDeps<TComment>,
): Promise<IssueBuzzThreadRouteResponse> {
  res.setHeader("Cache-Control", "private, no-store");
  const rawComments = await deps.listComments(issue.id, {
    companyId: issue.companyId,
    order: "asc",
  });
  const comments = await deps.redactComments(issue.companyId, issue.id, rawComments);
  const readBuzz = deps.readBuzzThreads ?? readBuzzThreadsForComments;
  const result = await readBuzz(comments, deps.buzzReadOptions);
  const payload: IssueBuzzThreadRouteResponse = {
    issueId: issue.id,
    ...result,
  };
  res.removeHeader?.("ETag");
  if (typeof res.end === "function") {
    // Write JSON directly via res.end() to bypass Express res.json()/res.send()
    // default weak ETag generation and 304 freshness checks on this no-store route.
    const serialized = JSON.stringify(payload);
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Length", String(Buffer.byteLength(serialized, "utf8")));
    res.end(serialized);
  } else {
    res.json?.(payload);
  }
  return payload;
}
