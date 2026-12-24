import { and, desc, eq, gte, inArray, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { activityLog, agents, authUsers, issues, type Db } from "@paperclipai/db";
import { issueReadSqlCondition, type AuthorizationActor } from "./authorization.js";

/**
 * GH-418: what really moved on the board, for the phone's "What's happening".
 * Each card appears once, at the moment it reached the state it is in now. The
 * board's own activity says when that was and who did it; nothing is stored here.
 */
export const HAPPENING_DAYS = 7;

const MOVES = {
  in_progress: { status: "started", did: (card: string) => `started ${card}`, now: "has been started" },
  in_review: { status: "being checked", did: (card: string) => `sent ${card} for checking`, now: "is being checked" },
  blocked: { status: "blocked", did: (card: string) => `marked ${card} as stuck`, now: "is stuck" },
  done: { status: "done", did: (card: string) => `finished ${card}`, now: "is finished" },
};
type Moved = keyof typeof MOVES;

export type MovedCard = { id: string; card: string | null; title: string; status: string; at: Date };

/** The title without the issue number in front ("GH-12:", "repo#12:", "GH-12 follow-up:"), which means nothing on a phone. */
export const plainTitle = (title: string) =>
  title.replace(/^\s*(?:[\w.-]*#\d+|[A-Za-z]{2,}-\d+)(?:\s+follow-up)?\s*:\s*(?=\S)/i, "");

export async function cardsThatMoved(
  db: Db,
  companyId: string,
  owner: AuthorizationActor,
  since: Date,
): Promise<MovedCard[]> {
  const cards = await db
    .select({
      id: issues.id,
      card: issues.identifier,
      title: issues.title,
      status: issues.status,
      startedAt: issues.startedAt,
      completedAt: issues.completedAt,
      blockedAt: issues.blockedTransitionAt,
      holder: agents.name,
    })
    .from(issues)
    .leftJoin(agents, eq(agents.id, issues.assigneeAgentId))
    .where(
      and(
        eq(issues.companyId, companyId),
        inArray(issues.status, Object.keys(MOVES)),
        // A change of state always touches the card, so an untouched one can't have moved.
        gte(issues.updatedAt, since),
        eq(issues.visibility, "open"),
        isNull(issues.hiddenAt),
        isNull(issues.conversationAgentId),
        await issueReadSqlCondition(db, owner),
      ),
    );
  if (cards.length === 0) return [];

  // The board writes the new state in one of three ways: a person or agent, the card sync, or the task queue.
  const became = sql<string | null>`case when ${activityLog.action} = 'issue.completed' then 'done'
    else coalesce(${activityLog.details} ->> 'status', ${activityLog.details} -> 'patch' ->> 'status') end`;
  const was = sql`coalesce(${activityLog.details} -> '_previous' ->> 'status', ${activityLog.details} ->> 'previousStatus')`;
  const actor = alias(agents, "actor");
  const moves = await db
    .selectDistinctOn([activityLog.entityId, became], {
      cardId: activityLog.entityId,
      became,
      at: activityLog.createdAt,
      agent: actor.name,
      person: authUsers.name,
    })
    .from(activityLog)
    .leftJoin(actor, eq(actor.id, activityLog.agentId))
    .leftJoin(authUsers, and(eq(activityLog.actorType, "user"), eq(authUsers.id, activityLog.actorId)))
    .where(
      and(
        eq(activityLog.companyId, companyId),
        eq(activityLog.entityType, "issue"),
        inArray(activityLog.entityId, cards.map((card) => card.id)),
        gte(activityLog.createdAt, since),
        inArray(became, Object.keys(MOVES)),
        // Saving a card again in the state it already had isn't a move.
        or(sql`${activityLog.action} in ('issue.completed', 'issue.created')`, sql`${was} <> ${became}`),
      ),
    )
    .orderBy(activityLog.entityId, became, desc(activityLog.createdAt));
  const moveOf = new Map(moves.map((move) => [`${move.cardId} ${move.became}`, move]));

  const moved: MovedCard[] = [];
  for (const card of cards) {
    const words = MOVES[card.status as Moved];
    const move = moveOf.get(`${card.id} ${card.status}`);
    // Some system steps leave no note of the move, but the card keeps its own time.
    const own = { in_progress: card.startedAt, in_review: null, blocked: card.blockedAt, done: card.completedAt };
    const at = move?.at ?? own[card.status as Moved];
    if (!at || at < since) continue;
    const name = card.card ?? "A card";
    const who = move?.agent ?? move?.person;
    const what = who
      ? `${who} ${words.did(name)}`
      : card.holder
        ? `${card.holder}'s card ${name} ${words.now}`
        : `${name} ${words.now}`;
    moved.push({ id: card.id, card: card.card, title: `${what}: ${plainTitle(card.title)}`, status: words.status, at });
  }
  return moved;
}
