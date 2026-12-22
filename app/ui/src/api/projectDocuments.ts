// GH-31: client for a project's own documents (server/src/routes/project-documents.ts).
import { api } from "./client";

export type ProjectDocumentSummary = {
  id: string;
  companyId: string;
  projectId: string;
  key: string;
  parentDocumentId: string | null;
  parentKey: string | null;
  title: string | null;
  format: string;
  latestRevisionId: string | null;
  latestRevisionNumber: number;
  createdByAgentId: string | null;
  createdByUserId: string | null;
  updatedByAgentId: string | null;
  updatedByUserId: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ProjectDocumentLink = {
  id: string;
  documentId: string;
  targetType: "issue" | "decision";
  // Null, with private true, when the reader may not open the linked task or decision.
  targetId: string | null;
  private?: boolean;
  target: { id: string; identifier?: string | null; title?: string | null; status?: string | null } | null;
  createdAt: string;
};

export type ProjectDocument = ProjectDocumentSummary & { body: string; links: ProjectDocumentLink[] };

export type ProjectDocumentRevision = {
  id: string;
  revisionNumber: number;
  title: string | null;
  body: string;
  changeSummary: string | null;
  createdByAgentId: string | null;
  createdByUserId: string | null;
  createdAt: string;
};

export type UpsertProjectDocument = {
  title: string | null;
  format: "markdown";
  body: string;
  baseRevisionId: string | null;
  parentKey?: string | null;
  changeSummary?: string | null;
};

const base = (projectId: string) => `/projects/${encodeURIComponent(projectId)}/documents`;
const one = (projectId: string, key: string) => `${base(projectId)}/${encodeURIComponent(key)}`;

export const projectDocumentsApi = {
  list: (projectId: string, q?: string) =>
    api.get<ProjectDocumentSummary[]>(`${base(projectId)}${q ? `?q=${encodeURIComponent(q)}` : ""}`),
  get: (projectId: string, key: string) => api.get<ProjectDocument>(one(projectId, key)),
  upsert: (projectId: string, key: string, data: UpsertProjectDocument) =>
    api.put<ProjectDocumentSummary & { body: string }>(one(projectId, key), data),
  remove: (projectId: string, key: string) => api.delete<{ ok: true }>(one(projectId, key)),
  revisions: (projectId: string, key: string) => api.get<ProjectDocumentRevision[]>(`${one(projectId, key)}/revisions`),
  restore: (projectId: string, key: string, revisionId: string) =>
    api.post<ProjectDocumentSummary & { body: string }>(
      `${one(projectId, key)}/revisions/${encodeURIComponent(revisionId)}/restore`,
      {},
    ),
  addLink: (projectId: string, key: string, data: { targetType: "issue" | "decision"; targetId: string }) =>
    api.post<ProjectDocumentLink[]>(`${one(projectId, key)}/links`, data),
  removeLink: (projectId: string, key: string, linkId: string) =>
    api.delete<ProjectDocumentLink[]>(`${one(projectId, key)}/links/${encodeURIComponent(linkId)}`),
  exportUrl: (projectId: string, key: string) => `/api${one(projectId, key)}/export.md`,
};
