import { pgTable, uuid, text, timestamp, index, uniqueIndex } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { projects } from "./projects.js";
import { documents } from "./documents.js";

// GH-31: a project's own documents, the docs hub for that project. A page may sit under another page of the same
// project (parentDocumentId); deleting a parent lifts its children to the top level instead of deleting them.
export const projectDocuments = pgTable(
  "project_documents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    documentId: uuid("document_id").notNull().references(() => documents.id, { onDelete: "cascade" }),
    parentDocumentId: uuid("parent_document_id").references(() => documents.id, { onDelete: "set null" }),
    key: text("key").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyProjectKeyUq: uniqueIndex("project_documents_company_project_key_uq").on(table.companyId, table.projectId, table.key),
    documentUq: uniqueIndex("project_documents_document_uq").on(table.documentId),
    projectParentIdx: index("project_documents_project_parent_idx").on(table.projectId, table.parentDocumentId),
  }),
);
