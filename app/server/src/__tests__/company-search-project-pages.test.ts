// GH-293: company-wide search finds a project's own pages, but only through a project the caller may read, only in the
// searched company, and never from an archived project.
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  companies,
  createDb,
  documents,
  projectAccessMembers,
  projectDocuments,
  projects,
} from "@paperclipai/db";
import { companySearchQuerySchema } from "@paperclipai/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { companySearchService } from "../services/company-search.js";
import { projectReadSqlCondition } from "../services/authorization.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

describePostgres("company search: project pages (GH-293)", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof companySearchService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let previousMode: string | undefined;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-search-project-pages-");
    db = createDb(tempDb.connectionString);
    svc = companySearchService(db);
    previousMode = process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
    process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce";
  }, 20_000);

  afterEach(async () => {
    await db.delete(projectDocuments);
    await db.delete(documents);
    await db.delete(projectAccessMembers);
    await db.delete(projects);
    await db.delete(companies);
  });

  afterAll(async () => {
    if (previousMode === undefined) delete process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
    else process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = previousMode;
    await tempDb?.cleanup();
  });

  async function company(name: string) {
    const [row] = await db.insert(companies).values({
      name,
      issuePrefix: `S${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    }).returning();
    return row!;
  }

  async function project(companyId: string, values: Partial<typeof projects.$inferInsert> = {}) {
    const [row] = await db.insert(projects).values({ companyId, name: "Handbook", ...values }).returning();
    return row!;
  }

  async function page(companyId: string, projectId: string, key: string, title: string, body: string) {
    const [doc] = await db.insert(documents).values({ companyId, title, format: "markdown", latestBody: body }).returning();
    await db.insert(projectDocuments).values({ companyId, projectId, documentId: doc!.id, key });
    return doc!;
  }

  const query = (q: string, scope = "all") => companySearchQuerySchema.parse({ q, scope });

  it("finds a project page by title or text in 'all' and 'documents', linking to the page in the Docs tab", async () => {
    const own = await company("Own Co");
    const handbook = await project(own.id, { name: "Ops handbook" });
    const runbook = await page(own.id, handbook.id, "release-runbook", "Release runbook", "Tag, then run the zephyrquill check.");

    for (const scope of ["all", "documents"]) {
      const result = await svc.search(own.id, query("zephyrquill", scope));
      const pages = result.results.filter((r) => r.type === "page");
      expect(pages, scope).toHaveLength(1);
      expect(pages[0]).toMatchObject({
        id: runbook.id,
        title: "Release runbook",
        sourceLabel: "Ops handbook",
        href: expect.stringMatching(new RegExp(`/projects/${handbook.id}/docs\\?page=release-runbook$`)),
      });
      expect(pages[0]!.snippet).toContain("zephyrquill");
      expect(result.countsByType.document, scope).toBe(1);
    }
    // By title too, and not in scopes that are not about documents.
    expect((await svc.search(own.id, query("release runbook"))).results.some((r) => r.type === "page")).toBe(true);
    expect((await svc.search(own.id, query("zephyrquill", "projects"))).results.some((r) => r.type === "page")).toBe(false);
  });

  it("never shows another company's pages", async () => {
    const own = await company("Own Co");
    const other = await company("Other Co");
    await page(own.id, (await project(own.id)).id, "secret-plan", "Secret plan", "nightjar-launch details");

    const theirs = await svc.search(other.id, query("nightjar-launch"));
    expect(theirs.results.filter((r) => r.type === "page")).toEqual([]);
    expect(theirs.countsByType.document).toBe(0);
    expect((await svc.search(own.id, query("nightjar-launch"))).results.filter((r) => r.type === "page")).toHaveLength(1);
  });

  it("hides a private project's pages from someone without access, and shows them to a member", async () => {
    const own = await company("Own Co");
    const open = await project(own.id, { name: "Open handbook" });
    const hidden = await project(own.id, { name: "Board room", visibility: "private" });
    const memberId = `member-${randomUUID()}`;
    const outsiderId = `outsider-${randomUUID()}`;
    await db.insert(projectAccessMembers).values({ companyId: own.id, projectId: hidden.id, subjectType: "user", subjectId: memberId });
    const openPage = await page(own.id, open.id, "notes", "Open notes", "quillfeather agenda");
    const hiddenPage = await page(own.id, hidden.id, "minutes", "Board minutes", "quillfeather salaries");

    const as = async (userId: string) => svc.search(own.id, query("quillfeather"), {
      projectReadCondition: await projectReadSqlCondition(db, { type: "board", userId, source: "session" }),
    });
    const outsider = await as(outsiderId);
    expect(outsider.results.filter((r) => r.type === "page").map((r) => r.id)).toEqual([openPage.id]);
    expect(outsider.countsByType.document).toBe(1);
    const member = await as(memberId);
    expect(new Set(member.results.filter((r) => r.type === "page").map((r) => r.id))).toEqual(new Set([openPage.id, hiddenPage.id]));
    expect(member.countsByType.document).toBe(2);
  });

  it("skips pages of archived projects", async () => {
    const own = await company("Own Co");
    const archived = await project(own.id, { name: "Old handbook", archivedAt: new Date() });
    await page(own.id, archived.id, "old", "Old page", "brambleton retired");
    const result = await svc.search(own.id, query("brambleton"));
    expect(result.results.filter((r) => r.type === "page")).toEqual([]);
  });
});
