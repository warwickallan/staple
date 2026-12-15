import { and, asc, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companyMemberships, goals } from "@paperclipai/db";
import { updateGoalSchema, type UpdateGoal } from "@paperclipai/shared";
import { forbidden, unprocessable } from "../errors.js";
import { assertCompanyAgentReference } from "./agent-assignability.js";

type GoalReader = Pick<Db, "select">;

export type GoalMutationActorType = "board" | "agent" | "plugin" | "system";

export type GoalMutationOptions = {
  actorType?: GoalMutationActorType;
};

async function assertParentCompany(
  db: GoalReader,
  companyId: string,
  parentId: string | null | undefined,
) {
  if (!parentId) return;
  const [parent] = await db.select({ id: goals.id }).from(goals)
    .where(and(eq(goals.id, parentId), eq(goals.companyId, companyId))).for("key share");
  if (!parent) throw unprocessable("Parent goal not found in this company");
}

/**
 * GH-14: reject a parent change that would make a goal its own ancestor, at any depth. Parent changes in one company
 * are serialised by a transaction advisory lock, so two concurrent re-parents (A under B, B under A) can't both pass.
 */
async function assertNoParentCycle(
  tx: Pick<Db, "execute">,
  companyId: string,
  goalId: string,
  parentId: string | null | undefined,
) {
  if (!parentId) return;
  if (parentId === goalId) throw unprocessable("A goal cannot be its own parent");
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`goal-parent:${companyId}`}))`);
  const result = await tx.execute(sql`
    with recursive ancestors(id, parent_id, depth) as (
      select ${goals.id}, ${goals.parentId}, 1 from ${goals}
       where ${goals.id} = ${parentId} and ${goals.companyId} = ${companyId}
      union all
      select g.id, g.parent_id, a.depth + 1 from ${goals} g
        join ancestors a on g.id = a.parent_id
       where g.company_id = ${companyId} and a.depth < 10000
    )
    select 1 as hit from ancestors where id = ${goalId} limit 1`);
  const rows = Array.isArray(result) ? result : ((result as { rows?: unknown[] }).rows ?? []);
  if (rows.length > 0) throw unprocessable("This parent would put the goal inside its own subgoals (a cycle)");
}

async function assertCompanyMemberUserReference(
  db: GoalReader,
  input: {
    companyId: string;
    userId: string | null | undefined;
    currentUserId?: string | null;
  },
) {
  if (!input.userId || input.userId === input.currentUserId) return;
  const membership = await db
    .select({ status: companyMemberships.status })
    .from(companyMemberships)
    .where(
      and(
        eq(companyMemberships.companyId, input.companyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, input.userId),
      ),
    )
    .then((rows) => rows[0] ?? null);
  if (membership?.status !== "active") {
    throw unprocessable("Goal owner user must be an active member of this company");
  }
}

export async function getDefaultCompanyGoal(db: GoalReader, companyId: string) {
  const activeRootGoal = await db
    .select()
    .from(goals)
    .where(
      and(
        eq(goals.companyId, companyId),
        eq(goals.level, "company"),
        eq(goals.status, "active"),
        isNull(goals.parentId),
      ),
    )
    .orderBy(asc(goals.createdAt))
    .then((rows) => rows[0] ?? null);
  if (activeRootGoal) return activeRootGoal;

  const anyRootGoal = await db
    .select()
    .from(goals)
    .where(
      and(
        eq(goals.companyId, companyId),
        eq(goals.level, "company"),
        isNull(goals.parentId),
      ),
    )
    .orderBy(asc(goals.createdAt))
    .then((rows) => rows[0] ?? null);
  if (anyRootGoal) return anyRootGoal;

  return db
    .select()
    .from(goals)
    .where(and(eq(goals.companyId, companyId), eq(goals.level, "company")))
    .orderBy(asc(goals.createdAt))
    .then((rows) => rows[0] ?? null);
}

export function goalService(db: Db) {
  return {
    list: (companyId: string) => db.select().from(goals).where(eq(goals.companyId, companyId)),

    getById: (id: string) =>
      db
        .select()
        .from(goals)
        .where(eq(goals.id, id))
        .then((rows) => rows[0] ?? null),

    getDefaultCompanyGoal: (companyId: string) => getDefaultCompanyGoal(db, companyId),

    create: (
      companyId: string,
      data: Omit<typeof goals.$inferInsert, "companyId">,
      options?: GoalMutationOptions,
    ) =>
      db.transaction(async (tx) => {
        const actorType = options?.actorType ?? "system";
        if ((actorType === "agent" || actorType === "plugin") && data.ownerUserId !== undefined) {
          throw forbidden("Only board users can set or clear a goal's human owner");
        }
        if (data.ownerUserId !== undefined && data.ownerUserId !== null && typeof data.ownerUserId !== "string") {
          throw unprocessable("Goal owner user id must be a string or null");
        }
        const ownerUserId =
          typeof data.ownerUserId === "string"
            ? data.ownerUserId.trim() || null
            : (data.ownerUserId ?? null);
        if (typeof data.ownerUserId === "string" && ownerUserId === null) {
          throw unprocessable("Goal owner user id cannot be empty");
        }
        if (data.ownerAgentId != null && ownerUserId != null) {
          throw unprocessable("Goal can only have one accountable owner");
        }
        const ownerAgentId = ownerUserId !== null ? null : (data.ownerAgentId ?? null);
        await assertParentCompany(tx, companyId, data.parentId);
        await assertCompanyAgentReference(tx, {
          companyId,
          agentId: ownerAgentId,
          label: "Goal owner agent",
        });
        await assertCompanyMemberUserReference(tx, {
          companyId,
          userId: ownerUserId,
        });
        return tx
          .insert(goals)
          .values({
            ...data,
            companyId,
            ownerAgentId,
            ownerUserId,
          })
          .returning()
          .then((rows) => rows[0]);
      }),

    update: (id: string, data: UpdateGoal, options?: GoalMutationOptions) =>
      db.transaction(async (tx) => {
        const actorType = options?.actorType ?? "system";
        const [existing] = await tx
          .select({
            companyId: goals.companyId,
            ownerAgentId: goals.ownerAgentId,
            ownerUserId: goals.ownerUserId,
          })
          .from(goals)
          .where(eq(goals.id, id))
          .for("no key update");
        if (!existing) return null;
        const rawData =
          data !== null && typeof data === "object" && !Array.isArray(data)
            ? (data as Record<string, unknown>)
            : null;
        if (actorType === "agent" || actorType === "plugin") {
          if (rawData && rawData.ownerUserId !== undefined) {
            throw forbidden("Only board users can set or clear a goal's human owner");
          }
          if (
            existing.ownerUserId !== null &&
            rawData &&
            rawData.ownerAgentId !== undefined &&
            rawData.ownerAgentId !== null
          ) {
            throw forbidden("Only board users can replace a goal's human owner");
          }
        }
        const parsed = updateGoalSchema.safeParse(data);
        if (!parsed.success) {
          throw unprocessable("Invalid goal update", parsed.error.issues);
        }
        const requestedCompanyId = rawData?.companyId;
        if (requestedCompanyId !== undefined && requestedCompanyId !== existing.companyId) {
          throw unprocessable("Goal company cannot be changed");
        }
        const patch: UpdateGoal = { ...parsed.data };
        if (patch.ownerUserId !== undefined && patch.ownerUserId !== null) {
          patch.ownerAgentId = null;
        } else if (patch.ownerAgentId !== undefined && patch.ownerAgentId !== null) {
          patch.ownerUserId = null;
        }
        if (patch.parentId === id) {
          throw unprocessable("A goal cannot be its own parent");
        }
        await assertParentCompany(tx, existing.companyId, patch.parentId);
        await assertNoParentCycle(tx, existing.companyId, id, patch.parentId);
        await assertCompanyAgentReference(tx, {
          companyId: existing.companyId,
          agentId: patch.ownerAgentId,
          currentAgentId: existing.ownerAgentId ?? null,
          label: "Goal owner agent",
        });
        await assertCompanyMemberUserReference(tx, {
          companyId: existing.companyId,
          userId: patch.ownerUserId,
          currentUserId: existing.ownerUserId ?? null,
        });
        return tx
          .update(goals)
          .set({ ...patch, updatedAt: new Date() })
          .where(eq(goals.id, id))
          .returning()
          .then((rows) => rows[0] ?? null);
      }),

    remove: (id: string) =>
      db
        .delete(goals)
        .where(eq(goals.id, id))
        .returning()
        .then((rows) => rows[0] ?? null),
  };
}
