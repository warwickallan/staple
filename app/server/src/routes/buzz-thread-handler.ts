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

export async function executeIssueBuzzThreadRoute<TComment extends BuzzCommentLike = BuzzCommentLike>(
  issue: { id: string; companyId: string },
  res: {
    setHeader(name: string, value: string): unknown;
    json(body: IssueBuzzThreadRouteResponse): unknown;
  },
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
  res.json(payload);
  return payload;
}
