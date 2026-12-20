import { pgTable, uuid, text, timestamp, index, uniqueIndex, check } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { companies } from "./companies.js";
import { documents } from "./documents.js";

// GH-31: links from a document to the task or decision it relates to. The target is checked to be in the same
// company when the link is made; a link to a target that is later deleted is shown as missing, not removed.
export const documentLinks = pgTable(
  "document_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    documentId: uuid("document_id").notNull().references(() => documents.id, { onDelete: "cascade" }),
    targetType: text("target_type").notNull(),
    targetId: uuid("target_id").notNull(),
    createdByAgentId: uuid("created_by_agent_id"),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    documentTargetUq: uniqueIndex("document_links_document_target_uq").on(table.documentId, table.targetType, table.targetId),
    companyTargetIdx: index("document_links_company_target_idx").on(table.companyId, table.targetType, table.targetId),
    targetTypeCheck: check("document_links_target_type_check", sql`${table.targetType} in ('issue', 'decision')`),
  }),
);
