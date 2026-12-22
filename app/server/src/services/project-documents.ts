// GH-31: a project's own documents (the project docs hub), with nested pages, links to tasks and decisions, and a
// single-document Markdown export. It reuses the core `documents` and `document_revisions` tables, so revisions,
// attribution and the trigram search indexes are shared with issue documents; only the link to a project is new.
//
// Writes follow the case-document pattern: a transaction-scoped advisory lock on (company, project, key), then the
// document row locked FOR UPDATE, so two writers queue and the second gets the usual 409 instead of a 500.
import { and, asc, desc, eq, ilike, inArray, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { decisions, documentLinks, documentRevisions, documents, issues, projectDocuments } from "@paperclipai/db";
import { badRequest, conflict, notFound, unprocessable } from "../errors.js";

export type DocumentActor = {
  agentId: string | null;
  userId: string | null;
  runId: string | null;
};

export type DocumentLinkTargetType = "issue" | "decision";
export const DOCUMENT_LINK_TARGET_TYPES: readonly DocumentLinkTargetType[] = ["issue", "decision"];

// A linked task or decision, with the fields its own read check needs.
export type DocumentLinkTarget =
  | {
    type: "issue";
    id: string;
    companyId: string;
    projectId: string | null;
    parentId: string | null;
    assigneeAgentId: string | null;
    assigneeUserId: string | null;
    status: string;
  }
  | { type: "decision"; id: string; companyId: string; originAgentId: string };

// GH-330: reading a project does not mean reading everything its pages link to, so every link read and write
// must say who is asking.
export type CanReadLinkTarget = (target: DocumentLinkTarget) => Promise<boolean>;

const linkedIssueFields = {
  id: issues.id,
  companyId: issues.companyId,
  projectId: issues.projectId,
  parentId: issues.parentId,
  assigneeAgentId: issues.assigneeAgentId,
  assigneeUserId: issues.assigneeUserId,
  status: issues.status,
};
const linkedDecisionFields = { id: decisions.id, companyId: decisions.companyId, originAgentId: decisions.originAgentId };

const MAX_DEPTH = 20;

function normalizeKey(raw: string) {
  return raw.trim().toLowerCase();
}

const documentFields = {
  id: documents.id,
  companyId: documents.companyId,
  projectId: projectDocuments.projectId,
  key: projectDocuments.key,
  parentDocumentId: projectDocuments.parentDocumentId,
  title: documents.title,
  format: documents.format,
  latestRevisionId: documents.latestRevisionId,
  latestRevisionNumber: documents.latestRevisionNumber,
  createdByAgentId: documents.createdByAgentId,
  createdByUserId: documents.createdByUserId,
  updatedByAgentId: documents.updatedByAgentId,
  updatedByUserId: documents.updatedByUserId,
  createdAt: documents.createdAt,
  updatedAt: documents.updatedAt,
};

export function projectDocumentService(db: Db) {
  type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

  async function lockKey(tx: Tx, companyId: string, projectId: string, key: string) {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`paperclip:project-document:${companyId}:${projectId}:${key}`}))`,
    );
  }

  async function findByKey(tx: Tx | Db, projectId: string, key: string, forUpdate = false) {
    const query = tx
      .select({ ...documentFields, body: documents.latestBody })
      .from(projectDocuments)
      .innerJoin(documents, eq(projectDocuments.documentId, documents.id))
      .where(and(eq(projectDocuments.projectId, projectId), eq(projectDocuments.key, key)));
    const rows = forUpdate ? await query.for("update", { of: documents }) : await query;
    return rows[0] ?? null;
  }

  async function keyOfDocument(tx: Tx | Db, projectId: string, documentId: string | null) {
    if (!documentId) return null;
    const row = await tx
      .select({ key: projectDocuments.key })
      .from(projectDocuments)
      .where(and(eq(projectDocuments.projectId, projectId), eq(projectDocuments.documentId, documentId)))
      .then((r) => r[0] ?? null);
    return row?.key ?? null;
  }

  // The parent must be another page of the same project, and not this page or one of its descendants.
  async function resolveParent(tx: Tx, projectId: string, parentKey: string, selfDocumentId: string | null) {
    const parent = await findByKey(tx, projectId, normalizeKey(parentKey));
    if (!parent) throw unprocessable("Parent page not found in this project", { parentKey });
    let cursor: string | null = parent.id;
    for (let depth = 0; cursor; depth += 1) {
      if (selfDocumentId && cursor === selfDocumentId) {
        throw unprocessable("A page cannot sit under itself or one of its own subpages", { parentKey });
      }
      if (depth >= MAX_DEPTH) throw unprocessable(`Pages can be nested at most ${MAX_DEPTH} deep`, { parentKey });
      const up: { parentDocumentId: string | null } | null = await tx
        .select({ parentDocumentId: projectDocuments.parentDocumentId })
        .from(projectDocuments)
        .where(eq(projectDocuments.documentId, cursor))
        .then((r) => r[0] ?? null);
      cursor = up?.parentDocumentId ?? null;
    }
    return parent.id;
  }

  async function withParentKey<T extends { projectId: string; parentDocumentId: string | null }>(tx: Tx | Db, row: T) {
    return { ...row, parentKey: await keyOfDocument(tx, row.projectId, row.parentDocumentId) };
  }

  return {
    normalizeKey,

    list: async (projectId: string, options: { q?: string } = {}) => {
      const q = options.q?.trim().replace(/[\\%_]/g, (c) => `\\${c}`);
      const rows = await db
        .select(documentFields)
        .from(projectDocuments)
        .innerJoin(documents, eq(projectDocuments.documentId, documents.id))
        .where(and(
          eq(projectDocuments.projectId, projectId),
          q ? or(ilike(documents.title, `%${q}%`), ilike(documents.latestBody, `%${q}%`)) : undefined,
        ))
        .orderBy(asc(projectDocuments.key));
      const keyById = new Map(
        (await db
          .select({ documentId: projectDocuments.documentId, key: projectDocuments.key })
          .from(projectDocuments)
          .where(eq(projectDocuments.projectId, projectId)))
          .map((r) => [r.documentId, r.key] as const),
      );
      return rows.map((row) => ({ ...row, parentKey: row.parentDocumentId ? keyById.get(row.parentDocumentId) ?? null : null }));
    },

    get: async (projectId: string, rawKey: string) => {
      const row = await findByKey(db, projectId, normalizeKey(rawKey));
      return row ? withParentKey(db, row) : null;
    },

    upsert: async (input: {
      companyId: string;
      projectId: string;
      key: string;
      title?: string | null;
      format: string;
      body: string;
      changeSummary?: string | null;
      baseRevisionId?: string | null;
      parentKey?: string | null; // undefined keeps the current parent; null moves the page to the top level
      actor: DocumentActor;
    }) => {
      const key = normalizeKey(input.key);
      return db.transaction(async (tx) => {
        await lockKey(tx, input.companyId, input.projectId, key);
        const existing = await findByKey(tx, input.projectId, key, true);
        const now = new Date();

        if (!existing) {
          if (input.baseRevisionId) throw conflict("Document was updated by someone else", { key, currentRevisionId: null });
          const parentDocumentId = input.parentKey ? await resolveParent(tx, input.projectId, input.parentKey, null) : null;
          const [document] = await tx.insert(documents).values({
            companyId: input.companyId,
            title: input.title ?? null,
            format: input.format,
            latestBody: input.body,
            latestRevisionId: null,
            latestRevisionNumber: 1,
            createdByAgentId: input.actor.agentId,
            createdByUserId: input.actor.userId,
            updatedByAgentId: input.actor.agentId,
            updatedByUserId: input.actor.userId,
            createdAt: now,
            updatedAt: now,
          }).returning();
          const [revision] = await tx.insert(documentRevisions).values({
            companyId: input.companyId,
            documentId: document.id,
            revisionNumber: 1,
            title: input.title ?? null,
            format: input.format,
            body: input.body,
            changeSummary: input.changeSummary ?? null,
            createdByAgentId: input.actor.agentId,
            createdByUserId: input.actor.userId,
            createdByRunId: input.actor.runId,
            createdAt: now,
          }).returning();
          await tx.update(documents).set({ latestRevisionId: revision.id }).where(eq(documents.id, document.id));
          await tx.insert(projectDocuments).values({
            companyId: input.companyId,
            projectId: input.projectId,
            documentId: document.id,
            parentDocumentId,
            key,
            createdAt: now,
            updatedAt: now,
          });
          return { created: true, document: (await withParentKey(tx, (await findByKey(tx, input.projectId, key))!)) };
        }

        if (!input.baseRevisionId) {
          throw conflict("Document update requires baseRevisionId. GET the current document and send its latestRevisionId.", {
            key, currentRevisionId: existing.latestRevisionId,
          });
        }
        if (input.baseRevisionId !== existing.latestRevisionId) {
          throw conflict("Document was updated by someone else", { key, currentRevisionId: existing.latestRevisionId });
        }
        const parentDocumentId = input.parentKey === undefined
          ? existing.parentDocumentId
          : input.parentKey === null ? null : await resolveParent(tx, input.projectId, input.parentKey, existing.id);

        const [revision] = await tx.insert(documentRevisions).values({
          companyId: input.companyId,
          documentId: existing.id,
          revisionNumber: existing.latestRevisionNumber + 1,
          title: input.title ?? null,
          format: input.format,
          body: input.body,
          changeSummary: input.changeSummary ?? null,
          createdByAgentId: input.actor.agentId,
          createdByUserId: input.actor.userId,
          createdByRunId: input.actor.runId,
          createdAt: now,
        }).returning();
        await tx.update(documents).set({
          title: input.title ?? null,
          format: input.format,
          latestBody: input.body,
          latestRevisionId: revision.id,
          latestRevisionNumber: revision.revisionNumber,
          updatedByAgentId: input.actor.agentId,
          updatedByUserId: input.actor.userId,
          updatedAt: now,
        }).where(eq(documents.id, existing.id));
        await tx.update(projectDocuments).set({ parentDocumentId, updatedAt: now })
          .where(eq(projectDocuments.documentId, existing.id));
        return { created: false, document: (await withParentKey(tx, (await findByKey(tx, input.projectId, key))!)) };
      });
    },

    listRevisions: async (projectId: string, rawKey: string) => {
      const doc = await findByKey(db, projectId, normalizeKey(rawKey));
      if (!doc) return null;
      return db
        .select({
          id: documentRevisions.id,
          revisionNumber: documentRevisions.revisionNumber,
          title: documentRevisions.title,
          format: documentRevisions.format,
          body: documentRevisions.body,
          changeSummary: documentRevisions.changeSummary,
          createdByAgentId: documentRevisions.createdByAgentId,
          createdByUserId: documentRevisions.createdByUserId,
          createdByRunId: documentRevisions.createdByRunId,
          createdAt: documentRevisions.createdAt,
        })
        .from(documentRevisions)
        .where(eq(documentRevisions.documentId, doc.id))
        .orderBy(desc(documentRevisions.revisionNumber));
    },

    restore: async (input: { companyId: string; projectId: string; key: string; revisionId: string; actor: DocumentActor }) => {
      const key = normalizeKey(input.key);
      return db.transaction(async (tx) => {
        await lockKey(tx, input.companyId, input.projectId, key);
        const existing = await findByKey(tx, input.projectId, key, true);
        if (!existing) throw notFound("Document not found");
        const revision = await tx.select().from(documentRevisions)
          .where(and(eq(documentRevisions.id, input.revisionId), eq(documentRevisions.documentId, existing.id)))
          .then((r) => r[0] ?? null);
        if (!revision) throw notFound("Document revision not found");
        if (existing.latestRevisionId === revision.id) {
          throw conflict("Selected revision is already the latest revision", { currentRevisionId: existing.latestRevisionId });
        }
        const now = new Date();
        const [restored] = await tx.insert(documentRevisions).values({
          companyId: input.companyId,
          documentId: existing.id,
          revisionNumber: existing.latestRevisionNumber + 1,
          title: revision.title,
          format: revision.format,
          body: revision.body,
          changeSummary: `Restored revision ${revision.revisionNumber}`,
          createdByAgentId: input.actor.agentId,
          createdByUserId: input.actor.userId,
          createdByRunId: input.actor.runId,
          createdAt: now,
        }).returning();
        await tx.update(documents).set({
          title: revision.title,
          format: revision.format,
          latestBody: revision.body,
          latestRevisionId: restored.id,
          latestRevisionNumber: restored.revisionNumber,
          updatedByAgentId: input.actor.agentId,
          updatedByUserId: input.actor.userId,
          updatedAt: now,
        }).where(eq(documents.id, existing.id));
        await tx.update(projectDocuments).set({ updatedAt: now }).where(eq(projectDocuments.documentId, existing.id));
        return {
          restoredFromRevisionId: revision.id,
          restoredFromRevisionNumber: revision.revisionNumber,
          document: await withParentKey(tx, (await findByKey(tx, input.projectId, key))!),
        };
      });
    },

    // Deleting a page lifts its subpages to the top level (parent_document_id is ON DELETE SET NULL).
    remove: async (input: { companyId: string; projectId: string; key: string }) => {
      const key = normalizeKey(input.key);
      return db.transaction(async (tx) => {
        await lockKey(tx, input.companyId, input.projectId, key);
        const existing = await findByKey(tx, input.projectId, key, true);
        if (!existing) return null;
        await tx.delete(documents).where(eq(documents.id, existing.id));
        return existing;
      });
    },

    // A target the reader may not open keeps its row, so it can still be removed, but gives away no id, number or title.
    listLinks: async (documentId: string, canRead: CanReadLinkTarget) => {
      const links = await db.select().from(documentLinks)
        .where(eq(documentLinks.documentId, documentId))
        .orderBy(asc(documentLinks.createdAt));
      const issueIds = links.filter((l) => l.targetType === "issue").map((l) => l.targetId);
      const decisionIds = links.filter((l) => l.targetType === "decision").map((l) => l.targetId);
      const issueRows = issueIds.length
        ? await db.select({ ...linkedIssueFields, identifier: issues.identifier, title: issues.title }).from(issues).where(inArray(issues.id, issueIds))
        : [];
      const decisionRows = decisionIds.length
        ? await db.select({ ...linkedDecisionFields, title: decisions.title, status: decisions.status }).from(decisions).where(inArray(decisions.id, decisionIds))
        : [];
      const issueById = new Map(issueRows.map((r) => [r.id, r]));
      const decisionById = new Map(decisionRows.map((r) => [r.id, r]));
      return Promise.all(links.map(async (link) => {
        if (link.targetType === "issue") {
          const row = issueById.get(link.targetId);
          if (!row) return { ...link, target: null, private: false };
          if (!(await canRead({ type: "issue", ...row }))) return { ...link, targetId: null, target: null, private: true };
          return { ...link, target: { id: row.id, identifier: row.identifier, title: row.title }, private: false };
        }
        const row = decisionById.get(link.targetId);
        if (!row) return { ...link, target: null, private: false };
        if (!(await canRead({ type: "decision", ...row }))) return { ...link, targetId: null, target: null, private: true };
        return { ...link, target: { id: row.id, title: row.title, status: row.status }, private: false };
      }));
    },

    addLink: async (input: {
      companyId: string;
      documentId: string;
      targetType: string;
      targetId: string;
      actor: DocumentActor;
      canRead: CanReadLinkTarget;
    }) => {
      if (!(DOCUMENT_LINK_TARGET_TYPES as readonly string[]).includes(input.targetType)) {
        throw badRequest("targetType must be issue or decision");
      }
      const target: DocumentLinkTarget | null = input.targetType === "issue"
        ? await db.select(linkedIssueFields).from(issues)
          .where(and(eq(issues.id, input.targetId), eq(issues.companyId, input.companyId)))
          .then((r) => r[0] ? { type: "issue" as const, ...r[0] } : null)
        : await db.select(linkedDecisionFields).from(decisions)
          .where(and(eq(decisions.id, input.targetId), eq(decisions.companyId, input.companyId)))
          .then((r) => r[0] ? { type: "decision" as const, ...r[0] } : null);
      // Another company's task or decision, or one the caller may not read, looks the same as a missing one.
      if (!target || !(await input.canRead(target))) throw notFound(input.targetType === "issue" ? "Issue not found" : "Decision not found");
      const [link] = await db.insert(documentLinks).values({
        companyId: input.companyId,
        documentId: input.documentId,
        targetType: input.targetType,
        targetId: input.targetId,
        createdByAgentId: input.actor.agentId,
        createdByUserId: input.actor.userId,
      }).onConflictDoNothing().returning();
      return link ?? null;
    },

    removeLink: async (documentId: string, linkId: string) => {
      const [removed] = await db.delete(documentLinks)
        .where(and(eq(documentLinks.id, linkId), eq(documentLinks.documentId, documentId)))
        .returning();
      return removed ?? null;
    },
  };
}

// The Markdown export: YAML front matter with stable ids and links, then the body as stored.
export function projectDocumentMarkdown(doc: {
  id: string;
  projectId: string;
  key: string;
  title: string | null;
  parentKey: string | null;
  latestRevisionId: string | null;
  latestRevisionNumber: number;
  updatedAt: Date;
  body: string;
}, links: Array<{ targetType: string; targetId: string | null; private: boolean; target: { identifier?: string | null; title?: string | null } | null }>) {
  const q = (value: string) => JSON.stringify(value);
  const lines = [
    "---",
    `id: ${q(doc.id)}`,
    `project: ${q(doc.projectId)}`,
    `key: ${q(doc.key)}`,
    `title: ${q(doc.title ?? doc.key)}`,
    `parent: ${doc.parentKey ? q(doc.parentKey) : "null"}`,
    `revision: ${doc.latestRevisionNumber}`,
    `revisionId: ${doc.latestRevisionId ? q(doc.latestRevisionId) : "null"}`,
    `updatedAt: ${q(doc.updatedAt.toISOString())}`,
    `source: ${q(`/api/projects/${doc.projectId}/documents/${doc.key}`)}`,
  ];
  if (links.length) {
    lines.push("links:");
    for (const link of links) {
      if (link.private) {
        lines.push(`  - { type: ${q(link.targetType)}, label: ${q(link.targetType === "issue" ? "Private task" : "Private decision")} }`);
        continue;
      }
      const label = link.target?.identifier ?? link.target?.title ?? null;
      lines.push(`  - { type: ${q(link.targetType)}, id: ${q(link.targetId ?? "")}${label ? `, label: ${q(label)}` : ""} }`);
    }
  } else {
    lines.push("links: []");
  }
  lines.push("---", "");
  return `${lines.join("\n")}${doc.body.endsWith("\n") ? doc.body : `${doc.body}\n`}`;
}
