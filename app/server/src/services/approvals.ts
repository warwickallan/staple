import { notifyToolReviewChange } from "./tool-review-work-notifications.js";
import { writeApprovalChange } from "./approval-work-notifications.js";
import { approvalResolutionRecords, resolvableApprovalStatuses as resolvableStatuses } from "../lib/approval-records.js";
import {
  ASK_A_PERSON_CANNOT_CHANGE,
  isAskAPersonApproval,
  sameApprovalWords,
  withoutPassedBack,
} from "../lib/approval-words.js";
import { notifyHireApproved } from "./hire-hook.js";

import { and, asc, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { approvalComments, approvals, phoneDevices } from "@paperclipai/db";
import { conflict, unprocessable } from "../errors.js";
import { redactCurrentUserText } from "../log-redaction.js";
import { createAgentLifecycle } from "./agent-lifecycle.js";

import { instanceSettingsService } from "./instance-settings.js";

const SAME_WORDS = "This was passed back in the same words. Ask it again in new words, or withdraw it.";

export function approvalRecords(db: Db) {
  const instanceSettings = instanceSettingsService(db);
  const { getExistingApproval, resolveApproval } = approvalResolutionRecords(db);

  function redactApprovalComment<T extends { body: string }>(comment: T, censorUsernameInLogs: boolean): T {
    return {
      ...comment,
      body: redactCurrentUserText(comment.body, { enabled: censorUsernameInLogs }),
    };
  }

  return {
    getExistingApproval, resolveApproval,
    list: (companyId: string, status?: string, readCondition?: SQL<boolean>) => {
      const conditions = [eq(approvals.companyId, companyId)];
      if (status) conditions.push(eq(approvals.status, status));
      if (readCondition) conditions.push(readCondition);
      return db.select().from(approvals).where(and(...conditions));
    },

    getById: (id: string) =>
      db
        .select()
        .from(approvals)
        .where(eq(approvals.id, id))
        .then((rows) => rows[0] ?? null),

    findOpenHireApprovalForAgent: async (companyId: string, agentId: string) => {
      const rows = await db
        .select()
        .from(approvals)
        .where(
          and(
            eq(approvals.companyId, companyId),
            eq(approvals.type, "hire_agent"),
            inArray(approvals.status, resolvableStatuses),
            sql`${approvals.payload} ->> 'agentId' = ${agentId}`,
          ),
        );
      return rows[0] ?? null;
    },

    create: async (companyId: string, data: Omit<typeof approvals.$inferInsert, "companyId">) => {
      const payload = withoutPassedBack(data.payload);
      if (data.requestedByAgentId && data.type === "request_board_approval") {
        const passedBack = await db.select({ id: approvals.id, payload: approvals.payload }).from(approvals)
          .where(and(
            eq(approvals.companyId, companyId),
            eq(approvals.type, data.type),
            eq(approvals.status, "revision_requested"),
            eq(approvals.requestedByAgentId, data.requestedByAgentId),
          ));
        const same = passedBack.find((row) => sameApprovalWords(data.type, row.payload, payload));
        if (same) throw conflict(SAME_WORDS, { code: "passed_back_same_words", approvalId: same.id });
      }
      return writeApprovalChange(db, companyId, tx => tx
        .insert(approvals)
        .values({ ...data, payload, companyId })
        .returning()
        .then((rows) => rows[0]));
    },

    // Cancel an open (pending/revision_requested) approval without a board
    // decision — e.g. when its paired agent is terminated during duplicate
    // cleanup, or when a person withdraws it as out of date (PAP-749). It is
    // never an approval. Idempotent: a no-op (null) on already-resolved approvals.
    cancel: async (id: string, reason?: string | null, options: { cancelledByUserId?: string | null } = {}) => {
      const now = new Date();
      const [existing] = await db.select({ companyId: approvals.companyId }).from(approvals).where(eq(approvals.id, id));
      if (!existing) return null;
      const updated = await writeApprovalChange(db, existing.companyId, async tx => {
        await notifyToolReviewChange(tx, existing.companyId);
        return tx.update(approvals)
        .set({
          status: "cancelled",
          decisionNote: reason ?? null,
          ...(options.cancelledByUserId ? { decidedByUserId: options.cancelledByUserId } : {}),
          decidedAt: now,
          updatedAt: now,
        })
        .where(and(eq(approvals.id, id), inArray(approvals.status, resolvableStatuses)))
        .returning()
        .then((rows) => rows[0] ?? null);
      }, { approvalId: id });
      return updated;
    },

    requestRevision: async (id: string, decidedByUserId: string, decisionNote?: string | null) => {
      const existing = await getExistingApproval(id);
      if (existing.status !== "pending") {
        throw unprocessable("Only pending approvals can request revision");
      }

      const now = new Date();
      const updated = await writeApprovalChange(db, existing.companyId, tx => tx
        .update(approvals)
        .set({
          status: "revision_requested",
          decidedByUserId,
          decisionNote: decisionNote ?? null,
          decidedAt: now,
          updatedAt: now,
        })
        // Someone may have answered it since it was read. A yes or a no is never turned into a pass back.
        .where(and(eq(approvals.id, id), eq(approvals.status, "pending")))
        .returning()
        .then((rows) => rows[0] ?? null), { approvalId: id });
      if (!updated) throw unprocessable("Only pending approvals can request revision");
      return updated;
    },

    /** `byAgent`: the agent who asked is asking again, so it needs new words and shows it was passed back before (GH-504). */
    resubmit: async (id: string, payload?: Record<string, unknown>, options: { byAgent?: boolean } = {}) => {
      const existing = await getExistingApproval(id);
      if (existing.status !== "revision_requested") {
        throw unprocessable("Only revision requested approvals can be resubmitted");
      }
      if (payload) {
        // The phone's own record says which request is its own, whatever that request says by now.
        const [phone] = await db.select({ id: phoneDevices.id }).from(phoneDevices).where(eq(phoneDevices.approvalId, id)).limit(1);
        if (phone || existing.payload.kind === "phone_pair") {
          throw unprocessable("A phone's pairing request can't be changed; pair the phone again");
        }
        if (isAskAPersonApproval(existing)) {
          throw unprocessable(ASK_A_PERSON_CANNOT_CHANGE);
        }
      }

      let next = payload ? withoutPassedBack(payload) : existing.payload;
      if (options.byAgent) {
        if (sameApprovalWords(existing.type, next, existing.payload)) {
          throw conflict(SAME_WORDS, { code: "passed_back_same_words", approvalId: id });
        }
        next = { ...next, passedBack: { at: (existing.decidedAt ?? existing.updatedAt).toISOString(), reason: existing.decisionNote } };
      }

      const now = new Date();
      const updated = await writeApprovalChange(db, existing.companyId, tx => tx
        .update(approvals)
        .set({
          status: "pending",
          payload: next,
          decisionNote: null,
          decidedByUserId: null,
          decidedAt: null,
          updatedAt: now,
        })
        .where(and(eq(approvals.id, id), eq(approvals.status, "revision_requested")))
        .returning()
        .then((rows) => rows[0] ?? null), { approvalId: id });
      if (!updated) throw unprocessable("Only revision requested approvals can be resubmitted");
      return updated;
    },

    listComments: async (approvalId: string) => {
      const existing = await getExistingApproval(approvalId);
      const { censorUsernameInLogs } = await instanceSettings.getGeneral();
      return db
        .select()
        .from(approvalComments)
        .where(
          and(
            eq(approvalComments.approvalId, approvalId),
            eq(approvalComments.companyId, existing.companyId),
          ),
        )
        .orderBy(asc(approvalComments.createdAt))
        .then((comments) => comments.map((comment) => redactApprovalComment(comment, censorUsernameInLogs)));
    },

    addComment: async (
      approvalId: string,
      body: string,
      actor: { agentId?: string; userId?: string },
    ) => {
      const existing = await getExistingApproval(approvalId);
      const currentUserRedactionOptions = {
        enabled: (await instanceSettings.getGeneral()).censorUsernameInLogs,
      };
      const redactedBody = redactCurrentUserText(body, currentUserRedactionOptions);
      return db
        .insert(approvalComments)
        .values({
          companyId: existing.companyId,
          approvalId,
          authorAgentId: actor.agentId ?? null,
          authorUserId: actor.userId ?? null,
          body: redactedBody,
        })
        .returning()
        .then((rows) => redactApprovalComment(rows[0], currentUserRedactionOptions.enabled));
    },
  };
}

export function approvalService(db: Db) {
  const { getExistingApproval, resolveApproval, ...records } = approvalRecords(db);
  async function reconcileApprovedBuiltInAgent(companyId: string, payload: Record<string, unknown>, database: Db) {
    const sourceBuiltInAgentKey = typeof payload.sourceBuiltInAgentKey === "string" ? payload.sourceBuiltInAgentKey : null;
    if (!sourceBuiltInAgentKey) return;
    const { builtInAgentService } = await import("./built-in-agents.js");
    await builtInAgentService(database).ensure(companyId, sourceBuiltInAgentKey);
  }

  async function decideHire(target: string | { approvalId: string }, status: "approved" | "rejected", userId: string, note?: string | null) {
    const lifecycle = createAgentLifecycle(db);
    const result = await (status === "approved" ? lifecycle.approveHire : lifecycle.rejectHire)(target, userId, note);
    if (result?.hireApprovedAgentId && result.approval) {
      await reconcileApprovedBuiltInAgent(result.approval.companyId, result.approval.payload, db);
      void notifyHireApproved(db, { companyId: result.approval.companyId, agentId: result.hireApprovedAgentId,
        source: "approval", sourceId: result.approval.id, approvedAt: result.approval.decidedAt ?? new Date() }).catch(() => {});
    }
    return result;
  }

  async function decide(id: string, status: "approved" | "rejected", userId: string, note?: string | null) {
    const approval = await getExistingApproval(id);
    if (approval.type === "hire_agent") {
      const result = await decideHire({ approvalId: id }, status, userId, note);
      return { approval: result!.approval!, applied: result!.applied };
    }
    return resolveApproval(id, status, userId, note);
  }
  return { ...records,
    approveHire: (agentId: string, userId: string, note?: string | null) => decideHire(agentId, "approved", userId, note),
    rejectHire: (agentId: string, userId: string, note?: string | null) => decideHire(agentId, "rejected", userId, note),
    approve: (id: string, userId: string, note?: string | null) => decide(id, "approved", userId, note),
    reject: (id: string, userId: string, note?: string | null) => decide(id, "rejected", userId, note),
  };
}
