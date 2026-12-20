// GH-31: routes for a project's own documents (nested pages, revisions and restore, links to tasks and decisions,
// single-document Markdown export). Reads need project:read; writes by an agent also need project:mutate.
// Another company's project, or a private project the caller can't read, is a 404, the same as a missing one.
import { Router, type Request, type Response } from "express";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import { issueDocumentFormatSchema, issueDocumentKeySchema } from "@paperclipai/shared";
import { validate } from "../middleware/validate.js";
import { accessService, projectService, logActivity } from "../services/index.js";
import { forbidden, notFound } from "../errors.js";
import { authorizationDeniedDetails } from "../services/authorization.js";
import { getAccessibleResource, getActorInfo } from "./authz.js";
import { projectDocumentMarkdown, projectDocumentService, type DocumentActor } from "../services/project-documents.js";

export const upsertProjectDocumentSchema = z.object({
  title: z.string().trim().max(200).nullable().optional(),
  format: issueDocumentFormatSchema,
  body: z.string().max(524288),
  changeSummary: z.string().trim().max(500).nullable().optional(),
  baseRevisionId: z.string().uuid().nullable().optional(),
  parentKey: issueDocumentKeySchema.nullable().optional(),
});

export const addDocumentLinkSchema = z.object({
  targetType: z.enum(["issue", "decision"]),
  targetId: z.string().uuid(),
});

export function projectDocumentRoutes(db: Db) {
  const router = Router();
  const projects = projectService(db);
  const access = accessService(db);
  const docs = projectDocumentService(db);

  async function loadProject(req: Request, res: Response, mode: "read" | "write") {
    const project = await getAccessibleResource(req, res, projects.getById(req.params.id as string), "Project not found");
    if (!project) return null;
    const read = await access.decide({
      actor: req.actor,
      action: "project:read",
      resource: { type: "project", companyId: project.companyId, projectId: project.id },
    });
    if (!read.allowed) {
      res.status(404).json({ error: "Project not found" });
      return null;
    }
    if (mode === "write" && req.actor.type === "agent") {
      const mutate = await access.decide({
        actor: req.actor,
        action: "project:mutate",
        resource: { type: "project", companyId: project.companyId, projectId: project.id },
      });
      if (!mutate.allowed) throw forbidden(mutate.explanation, authorizationDeniedDetails(mutate));
    }
    return project;
  }

  function parseKey(req: Request, res: Response) {
    const parsed = issueDocumentKeySchema.safeParse(req.params.key);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid document key", details: parsed.error.issues });
      return null;
    }
    return parsed.data;
  }

  function documentActor(req: Request): DocumentActor {
    const actor = getActorInfo(req);
    return {
      agentId: actor.agentId,
      userId: actor.actorType === "user" ? actor.actorId : null,
      runId: actor.runId,
    };
  }

  async function log(req: Request, companyId: string, projectId: string, action: string, details: Record<string, unknown>) {
    const actor = getActorInfo(req);
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action,
      entityType: "project",
      entityId: projectId,
      details,
    });
  }

  router.get("/projects/:id/documents", async (req, res) => {
    const project = await loadProject(req, res, "read");
    if (!project) return;
    const q = typeof req.query.q === "string" ? req.query.q.slice(0, 200) : undefined;
    res.json(await docs.list(project.id, { q }));
  });

  router.get("/projects/:id/documents/:key", async (req, res) => {
    const project = await loadProject(req, res, "read");
    if (!project) return;
    const key = parseKey(req, res);
    if (!key) return;
    const doc = await docs.get(project.id, key);
    if (!doc) {
      res.status(404).json({ error: "Document not found" });
      return;
    }
    res.json({ ...doc, links: await docs.listLinks(doc.id) });
  });

  router.get("/projects/:id/documents/:key/export.md", async (req, res) => {
    const project = await loadProject(req, res, "read");
    if (!project) return;
    const key = parseKey(req, res);
    if (!key) return;
    const doc = await docs.get(project.id, key);
    if (!doc) {
      res.status(404).json({ error: "Document not found" });
      return;
    }
    const markdown = projectDocumentMarkdown(doc, await docs.listLinks(doc.id));
    res.type("text/markdown").set("Content-Disposition", `attachment; filename="${doc.key}.md"`).send(markdown);
  });

  router.put("/projects/:id/documents/:key", validate(upsertProjectDocumentSchema), async (req, res) => {
    const project = await loadProject(req, res, "write");
    if (!project) return;
    const key = parseKey(req, res);
    if (!key) return;
    const body = req.body as z.infer<typeof upsertProjectDocumentSchema>;
    const result = await docs.upsert({
      companyId: project.companyId,
      projectId: project.id,
      key,
      title: body.title,
      format: body.format,
      body: body.body,
      changeSummary: body.changeSummary,
      baseRevisionId: body.baseRevisionId,
      parentKey: body.parentKey,
      actor: documentActor(req),
    });
    await log(req, project.companyId, project.id, result.created ? "project.document_created" : "project.document_updated", {
      key: result.document.key,
      documentId: result.document.id,
      title: result.document.title,
      parentKey: result.document.parentKey,
      revisionNumber: result.document.latestRevisionNumber,
    });
    res.status(result.created ? 201 : 200).json(result.document);
  });

  router.delete("/projects/:id/documents/:key", async (req, res) => {
    const project = await loadProject(req, res, "write");
    if (!project) return;
    const key = parseKey(req, res);
    if (!key) return;
    const removed = await docs.remove({ companyId: project.companyId, projectId: project.id, key });
    if (!removed) {
      res.status(404).json({ error: "Document not found" });
      return;
    }
    await log(req, project.companyId, project.id, "project.document_deleted", { key, documentId: removed.id });
    res.json({ ok: true });
  });

  router.get("/projects/:id/documents/:key/revisions", async (req, res) => {
    const project = await loadProject(req, res, "read");
    if (!project) return;
    const key = parseKey(req, res);
    if (!key) return;
    const revisions = await docs.listRevisions(project.id, key);
    if (!revisions) {
      res.status(404).json({ error: "Document not found" });
      return;
    }
    res.json(revisions);
  });

  router.post("/projects/:id/documents/:key/revisions/:revisionId/restore", async (req, res) => {
    const project = await loadProject(req, res, "write");
    if (!project) return;
    const key = parseKey(req, res);
    if (!key) return;
    const revisionId = z.string().uuid().safeParse(req.params.revisionId);
    if (!revisionId.success) throw notFound("Document revision not found");
    const result = await docs.restore({
      companyId: project.companyId,
      projectId: project.id,
      key,
      revisionId: revisionId.data,
      actor: documentActor(req),
    });
    await log(req, project.companyId, project.id, "project.document_restored", {
      key,
      documentId: result.document.id,
      restoredFromRevisionNumber: result.restoredFromRevisionNumber,
      revisionNumber: result.document.latestRevisionNumber,
    });
    res.json(result.document);
  });

  router.post("/projects/:id/documents/:key/links", validate(addDocumentLinkSchema), async (req, res) => {
    const project = await loadProject(req, res, "write");
    if (!project) return;
    const key = parseKey(req, res);
    if (!key) return;
    const doc = await docs.get(project.id, key);
    if (!doc) {
      res.status(404).json({ error: "Document not found" });
      return;
    }
    const body = req.body as z.infer<typeof addDocumentLinkSchema>;
    const link = await docs.addLink({
      companyId: project.companyId,
      documentId: doc.id,
      targetType: body.targetType,
      targetId: body.targetId,
      actor: documentActor(req),
    });
    if (link) {
      await log(req, project.companyId, project.id, "project.document_linked", {
        key, documentId: doc.id, targetType: body.targetType, targetId: body.targetId,
      });
    }
    res.status(link ? 201 : 200).json(await docs.listLinks(doc.id));
  });

  router.delete("/projects/:id/documents/:key/links/:linkId", async (req, res) => {
    const project = await loadProject(req, res, "write");
    if (!project) return;
    const key = parseKey(req, res);
    if (!key) return;
    const doc = await docs.get(project.id, key);
    const linkId = z.string().uuid().safeParse(req.params.linkId);
    const removed = doc && linkId.success ? await docs.removeLink(doc.id, linkId.data) : null;
    if (!removed) {
      res.status(404).json({ error: "Link not found" });
      return;
    }
    await log(req, project.companyId, project.id, "project.document_unlinked", {
      key, documentId: doc!.id, targetType: removed.targetType, targetId: removed.targetId,
    });
    res.json(await docs.listLinks(doc!.id));
  });

  return router;
}
