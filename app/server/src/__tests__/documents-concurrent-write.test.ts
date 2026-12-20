// GH-31: two writers on the same base revision. Before the row lock, both passed the baseRevisionId check and the
// loser hit document_revisions_document_revision_uq, which reached the client as a 500 (6 of 8 tries on the test
// copy). Now the loser must get the same 409 as a sequential stale write, and nothing is lost or duplicated.
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { companies, createDb, documentRevisions, documents, issueDocuments, issues } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { documentService } from "../services/documents.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres concurrent document write tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

const ROUNDS = 10;

describeEmbeddedPostgres("documentService concurrent writes (GH-31)", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof documentService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-documents-concurrent-");
    db = createDb(tempDb.connectionString);
    svc = documentService(db);
  }, 20_000);

  afterEach(async () => {
    await db.delete(documentRevisions);
    await db.delete(issueDocuments);
    await db.delete(documents);
    await db.delete(issues);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function issueWithPage() {
    const companyId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Docs Trial",
      issuePrefix: `D${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      identifier: "DOC-1",
      title: "Runbook",
      status: "todo",
      priority: "medium",
    });
    await svc.upsertIssueDocument({ issueId, key: "runbook", title: "Runbook", format: "markdown", body: "# v1" });
    return issueId;
  }

  it("lets one of two simultaneous writes win and refuses the other with 409, every round", async () => {
    const issueId = await issueWithPage();
    for (let round = 0; round < ROUNDS; round += 1) {
      const current = (await svc.getIssueDocumentByKey(issueId, "runbook"))!;
      const settled = await Promise.allSettled(
        ["a", "b"].map((writer) =>
          svc.upsertIssueDocument({
            issueId,
            key: "runbook",
            title: "Runbook",
            format: "markdown",
            body: `# round ${round} writer ${writer}`,
            baseRevisionId: current.latestRevisionId,
          })),
      );
      const won = settled.filter((s) => s.status === "fulfilled");
      const lost = settled.filter((s): s is PromiseRejectedResult => s.status === "rejected");
      expect(won, `round ${round}`).toHaveLength(1);
      expect(lost, `round ${round}`).toHaveLength(1);
      expect(lost[0].reason).toMatchObject({ status: 409, message: "Document was updated by someone else" });

      const after = (await svc.getIssueDocumentByKey(issueId, "runbook"))!;
      expect(after.latestRevisionNumber).toBe(current.latestRevisionNumber + 1);
      expect(after.body).toBe((won[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof svc.upsertIssueDocument>>>).value.document.body);
    }
    const revisions = await svc.listIssueDocumentRevisions(issueId, "runbook");
    expect(revisions).toHaveLength(1 + ROUNDS);
    expect(new Set(revisions.map((r) => r.revisionNumber)).size).toBe(1 + ROUNDS);
  });

  it("queues simultaneous restores instead of failing, each as its own revision", async () => {
    const issueId = await issueWithPage();
    const first = (await svc.getIssueDocumentByKey(issueId, "runbook"))!;
    await svc.upsertIssueDocument({
      issueId, key: "runbook", title: "Runbook", format: "markdown", body: "# v2", baseRevisionId: first.latestRevisionId,
    });

    const settled = await Promise.allSettled(
      [0, 1, 2].map(() => svc.restoreIssueDocumentRevision({ issueId, key: "runbook", revisionId: first.latestRevisionId! })),
    );
    expect(settled.map((s) => s.status)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
    const after = (await svc.getIssueDocumentByKey(issueId, "runbook"))!;
    expect(after.body).toBe("# v1");
    expect(after.latestRevisionNumber).toBe(5);
  });
});
