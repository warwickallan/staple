# Docs and Wiki: what Staple already has (#31)

Part of warwickallan/staple#31. This qualifies Paperclip's core documents and the LLM Wiki plugin against #31's acceptance, and recommends the smallest extension that closes the gap. The live half runs on the test copy with made-up companies only; its results go in the PR's finish note. Paths are under `app/`.

## Verdict
- **Core documents are the base to build on.** They already have Markdown bodies, numbered revisions with restore, per-revision attribution (agent, user, run), a `baseRevisionId` check that returns 409 on a stale write, company scoping on every route, trigram search and Markdown in the company export.
- **What they lack is a home of their own.** A document exists only attached to one issue (or a case or routine): there is no project or company document, no page hierarchy, no link to a decision, no private document and no single-document export.
- **The LLM Wiki plugin should not be the docs workspace.** It keeps a second copy of knowledge as files on local disk plus its own tables, its revisions keep a hash but not the content (so nothing can be restored), agent writes carry no agent id, and every bootstrap or operation creates its managed agent. Not installed in this trial (Mack: later, after Release 6 is live).

## Core documents against the acceptance
| Acceptance point | Today | Evidence |
|---|---|---|
| Human creates a project document | No: issue, case or routine only | `packages/db/src/schema/documents.ts:6-26` (no project or parent column); routes only under `/issues/:id/documents` and `/cases/:id/documents` |
| Nested page | No | no parent column in any document table |
| Edit and restore | Yes, for issue documents | `server/src/services/documents.ts:686-800` (restore writes a new revision); UI "Restore this revision" in `ui/src/components/IssueDocumentsSection.tsx` |
| Link to a task | Yes, one issue per document | `packages/db/src/schema/issue_documents.ts:23` (unique on document) |
| Link to a decision | No | `packages/db/src/schema/decisions.ts` has no document column |
| Agent finds, reads and updates with attribution | Yes, through the issue | revisions carry `createdByAgentId`, `createdByUserId`, `createdByRunId` (`document_revisions.ts:18-20`) |
| Stale-write protection | Yes for sequential writes; simultaneous writes look unsafe | `services/documents.ts:437-446` returns 409; the read before it takes no row lock, so two writers on the same base revision both reach the insert and hit `document_revisions_document_revision_uq` (`document_revisions.ts:24`), which nothing maps to 409 |
| Fresh agent retrieves the right source | Partly | `/companies/:companyId/search` matches document text but returns the issue as the hit (`services/company-search.ts:855-877`) |
| Another company's or a private document refused | Another company: yes (404 through `getAccessibleResource`, `server/src/routes/authz.ts:338-352`). Private: no | `document_memberships` holds only a per-user star |
| Markdown export with stable links | Whole company only | `services/company-portability.ts:4545` writes `tasks/<slug>/documents/<key>.md` |

## LLM Wiki plugin (`packages/plugins/plugin-llm-wiki`, alpha)
| Point | Today | Evidence |
|---|---|---|
| Where content lives | Markdown files in a folder each company configures, plus its own `plugin_llm_wiki_*` tables | `src/manifest.ts:134-151`, `migrations/001_llm_wiki.sql` |
| Revisions and restore | Hash and summary only, no content, no restore | `migrations/001_llm_wiki.sql:48-59` |
| Agent attribution | None: the write tool ignores the run | `src/wiki/core.ts:4104-4118` |
| Managed agent and routines | Created paused, but on the first bootstrap or operation, not on install | `src/manifest.ts:152-318`, `src/wiki/core.ts:2212-2216, 2336-2337` |
| Auto-apply of ingest patches | On unless set to false | `src/wiki/core.ts:3312-3315` |
| Search | `LIKE` on path and title | `src/wiki/core.ts:4074-4078` |

## Recommended smallest extension
1. **Project documents** (also the docs hub): a `project_documents` link table modelled on `case_documents`, with a nullable parent document for nested pages, and `/projects/:id/documents/:key` routes that reuse `documentService`'s revisions, `baseRevisionId` check and restore. Point Artifacts and search at it as well as `issue_documents`.
2. **Simultaneous writes**: lock the existing row (`for update`) in the update, or map the revision unique violation to 409, with a test that sends two writes at once.
3. **Links and export**: a `document_links` table (document, target type issue or decision, target id) and `GET /documents/:id/export.md`.

Private documents (an access list) are left out: they are a new permission model, so they need their own decision on the map.

## How this relates to Warwick's vault and the Brain
One home for each thing, nothing copied:
- **Staple documents** hold the team's working documents for a company and its projects: specs, runbooks, decisions written up. They are company-scoped and permissioned, and live in Staple's database with its backups.
- **The vault** holds what is private to Warwick and his agents: contracts, memory, skills. It never moves into Staple.
- **The Brain's wiki** is derived knowledge with provenance. If it later reads Staple documents, it records a link to the document and revision it read, and never becomes a second master.
- Buzz links to documents and promotes a note into one on purpose; there is no automatic ingestion.

The LLM Wiki plugin would be a fourth place, which is the main reason not to adopt it.
