// GH-31: the project's Docs tab: a tree of pages and subpages, an editor with stale-write protection, version history
// with restore, links to tasks and decisions, and a Markdown export of each page.
import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MarkdownEditor } from "./MarkdownEditor";
import {
  projectDocumentsApi,
  type ProjectDocumentSummary,
} from "../api/projectDocuments";
import { ApiError } from "../api/client";

const KEY_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

export const projectDocumentKeys = {
  list: (projectId: string, q: string) => ["project-documents", projectId, "list", q] as const,
  one: (projectId: string, key: string) => ["project-documents", projectId, "doc", key] as const,
  revisions: (projectId: string, key: string) => ["project-documents", projectId, "revisions", key] as const,
  all: (projectId: string) => ["project-documents", projectId] as const,
};

type TreeRow = { doc: ProjectDocumentSummary; depth: number };

// Orders pages as a tree: each page followed by its subpages; a page whose parent is missing shows at the top level.
export function buildProjectDocumentTree(docs: ProjectDocumentSummary[]): TreeRow[] {
  const byParent = new Map<string | null, ProjectDocumentSummary[]>();
  const keys = new Set(docs.map((d) => d.key));
  for (const doc of docs) {
    const parent = doc.parentKey && keys.has(doc.parentKey) ? doc.parentKey : null;
    byParent.set(parent, [...(byParent.get(parent) ?? []), doc]);
  }
  const rows: TreeRow[] = [];
  const seen = new Set<string>();
  const walk = (parent: string | null, depth: number) => {
    for (const doc of (byParent.get(parent) ?? []).sort((a, b) => (a.title ?? a.key).localeCompare(b.title ?? b.key))) {
      if (seen.has(doc.key)) continue;
      seen.add(doc.key);
      rows.push({ doc, depth });
      walk(doc.key, depth + 1);
    }
  };
  walk(null, 0);
  return rows;
}

function errorText(error: unknown) {
  if (error instanceof ApiError) return error.message;
  return error instanceof Error ? error.message : "Something went wrong";
}

export function ProjectDocuments({ projectId }: { projectId: string }) {
  const queryClient = useQueryClient();
  const [query, setQuery] = useState("");
  // GH-293: a search result links to /projects/:id/docs?page=<key>, which opens that page.
  const [selectedKey, setSelectedKey] = useState<string | null>(() => {
    if (typeof window === "undefined") return null;
    const page = new URLSearchParams(window.location.search).get("page");
    return page && KEY_PATTERN.test(page) ? page : null;
  });
  const [newKey, setNewKey] = useState("");
  const [newTitle, setNewTitle] = useState("");
  const [newParent, setNewParent] = useState("");

  const list = useQuery({
    queryKey: projectDocumentKeys.list(projectId, query),
    queryFn: () => projectDocumentsApi.list(projectId, query || undefined),
  });
  const tree = useMemo(() => buildProjectDocumentTree(list.data ?? []), [list.data]);
  const invalidate = () => queryClient.invalidateQueries({ queryKey: projectDocumentKeys.all(projectId) });

  const create = useMutation({
    mutationFn: () => projectDocumentsApi.upsert(projectId, newKey, {
      title: newTitle.trim() || null,
      format: "markdown",
      body: `# ${newTitle.trim() || newKey}\n`,
      baseRevisionId: null,
      parentKey: newParent || null,
    }),
    onSuccess: (doc) => {
      setSelectedKey(doc.key);
      setNewKey("");
      setNewTitle("");
      setNewParent("");
      void invalidate();
    },
  });

  return (
    <div className="grid gap-6 md:grid-cols-[18rem_1fr]" data-testid="project-documents">
      <aside className="space-y-4">
        <Input
          aria-label="Search pages"
          placeholder="Search pages"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <nav aria-label="Project pages">
          {list.isLoading ? <p className="text-sm text-muted-foreground">Loading pages…</p> : null}
          {list.data && tree.length === 0 ? (
            <p className="text-sm text-muted-foreground">{query ? "No page matches." : "No pages yet."}</p>
          ) : null}
          <ul className="space-y-0.5">
            {tree.map(({ doc, depth }) => (
              <li key={doc.id}>
                <button
                  type="button"
                  className={`w-full truncate rounded px-2 py-1 text-left text-sm hover:bg-accent ${selectedKey === doc.key ? "bg-accent font-medium" : ""}`}
                  style={{ paddingLeft: `${0.5 + depth * 1}rem` }}
                  aria-current={selectedKey === doc.key ? "page" : undefined}
                  onClick={() => setSelectedKey(doc.key)}
                >
                  {doc.title ?? doc.key}
                </button>
              </li>
            ))}
          </ul>
        </nav>
        <form
          className="space-y-2 border-t pt-4"
          aria-label="New page"
          onSubmit={(event) => {
            event.preventDefault();
            create.mutate();
          }}
        >
          <p className="text-sm font-medium">New page</p>
          <Input aria-label="Page title" placeholder="Title" value={newTitle} onChange={(e) => {
            setNewTitle(e.target.value);
            if (!newKey || newKey === slug(newTitle)) setNewKey(slug(e.target.value));
          }} />
          <Input aria-label="Page key" placeholder="key (a-z, 0-9, - or _)" value={newKey} onChange={(e) => setNewKey(e.target.value.toLowerCase())} />
          <select
            aria-label="Parent page"
            className="w-full rounded-md border bg-background px-2 py-1.5 text-sm"
            value={newParent}
            onChange={(e) => setNewParent(e.target.value)}
          >
            <option value="">Top level</option>
            {tree.map(({ doc, depth }) => (
              <option key={doc.id} value={doc.key}>{`${"  ".repeat(depth)}${doc.title ?? doc.key}`}</option>
            ))}
          </select>
          {create.error ? <p role="alert" className="text-sm text-destructive">{errorText(create.error)}</p> : null}
          <Button type="submit" size="sm" disabled={!KEY_PATTERN.test(newKey) || create.isPending}>Create page</Button>
        </form>
      </aside>
      <section>
        {selectedKey ? (
          <ProjectDocumentPage key={selectedKey} projectId={projectId} docKey={selectedKey} pages={list.data ?? []} onDeleted={() => {
            setSelectedKey(null);
            void invalidate();
          }} onChanged={() => void invalidate()} />
        ) : (
          <p className="text-sm text-muted-foreground">Choose a page, or create one.</p>
        )}
      </section>
    </div>
  );
}

function slug(text: string) {
  return text.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
}

function ProjectDocumentPage({ projectId, docKey, pages, onDeleted, onChanged }: {
  projectId: string;
  docKey: string;
  pages: ProjectDocumentSummary[];
  onDeleted: () => void;
  onChanged: () => void;
}) {
  const queryClient = useQueryClient();
  const doc = useQuery({ queryKey: projectDocumentKeys.one(projectId, docKey), queryFn: () => projectDocumentsApi.get(projectId, docKey) });
  const revisions = useQuery({ queryKey: projectDocumentKeys.revisions(projectId, docKey), queryFn: () => projectDocumentsApi.revisions(projectId, docKey) });
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [baseRevisionId, setBaseRevisionId] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [linkType, setLinkType] = useState<"issue" | "decision">("issue");
  const [linkId, setLinkId] = useState("");

  useEffect(() => {
    if (!doc.data || baseRevisionId !== null) return;
    setTitle(doc.data.title ?? "");
    setBody(doc.data.body);
    setBaseRevisionId(doc.data.latestRevisionId);
    setConflict(false);
  }, [doc.data?.latestRevisionId, baseRevisionId]); // eslint-disable-line react-hooks/exhaustive-deps

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: projectDocumentKeys.one(projectId, docKey) });
    void queryClient.invalidateQueries({ queryKey: projectDocumentKeys.revisions(projectId, docKey) });
    onChanged();
  };

  const save = useMutation({
    mutationFn: () => projectDocumentsApi.upsert(projectId, docKey, { title: title.trim() || null, format: "markdown", body, baseRevisionId }),
    onSuccess: (saved) => {
      setBaseRevisionId(saved.latestRevisionId);
      refresh();
    },
    // Someone saved first: keep this draft on screen and say so; nothing is overwritten.
    onError: (error) => {
      if (error instanceof ApiError && error.status === 409) setConflict(true);
    },
  });
  const restore = useMutation({
    mutationFn: (revisionId: string) => projectDocumentsApi.restore(projectId, docKey, revisionId),
    onSuccess: (restored) => {
      setTitle(restored.title ?? "");
      setBody(restored.body);
      setBaseRevisionId(restored.latestRevisionId);
      setConflict(false);
      refresh();
    },
  });
  const remove = useMutation({ mutationFn: () => projectDocumentsApi.remove(projectId, docKey), onSuccess: onDeleted });
  const addLink = useMutation({
    mutationFn: () => projectDocumentsApi.addLink(projectId, docKey, { targetType: linkType, targetId: linkId.trim() }),
    onSuccess: () => {
      setLinkId("");
      refresh();
    },
  });
  const removeLink = useMutation({
    mutationFn: (id: string) => projectDocumentsApi.removeLink(projectId, docKey, id),
    onSuccess: refresh,
  });

  if (doc.isLoading) return <p className="text-sm text-muted-foreground">Loading…</p>;
  if (doc.error || !doc.data) return <p role="alert" className="text-sm text-destructive">{errorText(doc.error)}</p>;
  const parent = pages.find((p) => p.key === doc.data.parentKey);

  return (
    <article className="space-y-4" aria-label={doc.data.title ?? doc.data.key}>
      <div className="flex flex-wrap items-center gap-2">
        {parent ? <span className="text-sm text-muted-foreground">{parent.title ?? parent.key} /</span> : null}
        <Input aria-label="Title" className="max-w-md" value={title} onChange={(e) => setTitle(e.target.value)} />
        <span className="text-xs text-muted-foreground">Version {doc.data.latestRevisionNumber}</span>
        <div className="ml-auto flex gap-2">
          <Button size="sm" onClick={() => save.mutate()} disabled={save.isPending}>Save</Button>
          <Button size="sm" variant="outline" asChild>
            <a href={projectDocumentsApi.exportUrl(projectId, docKey)} download={`${docKey}.md`}>Export Markdown</a>
          </Button>
          <Button size="sm" variant="ghost" onClick={() => {
            if (window.confirm("Delete this page? Its subpages move to the top level.")) remove.mutate();
          }}>Delete</Button>
        </div>
      </div>
      {conflict ? (
        <div role="alert" className="rounded border border-amber-500 p-3 text-sm">
          Someone else saved this page while you were editing. Your text is still here.{" "}
          <Button size="xs" variant="outline" onClick={() => {
            void doc.refetch().then((r) => r.data && setBaseRevisionId(r.data.latestRevisionId));
            setConflict(false);
          }}>Keep my text and save over theirs next</Button>{" "}
          <Button size="xs" variant="ghost" onClick={() => {
            setConflict(false);
            void doc.refetch().then((r) => {
              if (!r.data) return;
              setBody(r.data.body);
              setTitle(r.data.title ?? "");
              setBaseRevisionId(r.data.latestRevisionId);
            });
          }}>Load their version</Button>
        </div>
      ) : null}
      {save.error && !conflict ? <p role="alert" className="text-sm text-destructive">{errorText(save.error)}</p> : null}
      <MarkdownEditor value={body} onChange={setBody} ariaLabel="Page text" bordered />

      <section aria-label="Links" className="space-y-2">
        <h3 className="text-sm font-medium">Linked tasks and decisions</h3>
        <ul className="space-y-1 text-sm">
          {doc.data.links.map((link) => (
            <li key={link.id} className="flex items-center gap-2">
              <span className="text-muted-foreground">{link.targetType === "issue" ? "Task" : "Decision"}</span>
              <span>{link.target ? (link.target.identifier ? `${link.target.identifier} ${link.target.title ?? ""}` : link.target.title) : "(missing)"}</span>
              <Button size="xs" variant="ghost" onClick={() => removeLink.mutate(link.id)}>Remove</Button>
            </li>
          ))}
        </ul>
        <form className="flex flex-wrap gap-2" onSubmit={(e) => {
          e.preventDefault();
          addLink.mutate();
        }}>
          <select aria-label="Link type" className="rounded-md border bg-background px-2 text-sm" value={linkType} onChange={(e) => setLinkType(e.target.value as "issue" | "decision")}>
            <option value="issue">Task</option>
            <option value="decision">Decision</option>
          </select>
          <Input aria-label="Task or decision id" className="max-w-xs" placeholder="id" value={linkId} onChange={(e) => setLinkId(e.target.value)} />
          <Button type="submit" size="sm" variant="outline" disabled={!linkId.trim() || addLink.isPending}>Link</Button>
          {addLink.error ? <span role="alert" className="text-sm text-destructive">{errorText(addLink.error)}</span> : null}
        </form>
      </section>

      <section aria-label="History" className="space-y-2">
        <h3 className="text-sm font-medium">History</h3>
        <ol className="space-y-1 text-sm">
          {(revisions.data ?? []).map((revision) => (
            <li key={revision.id} className="flex items-center gap-2">
              <span>Version {revision.revisionNumber}</span>
              <span className="text-muted-foreground">{new Date(revision.createdAt).toLocaleString()}</span>
              <span className="text-muted-foreground">{revision.createdByAgentId ? "by an agent" : revision.createdByUserId ? "by a person" : ""}</span>
              {revision.changeSummary ? <span className="text-muted-foreground">· {revision.changeSummary}</span> : null}
              {revision.id !== doc.data.latestRevisionId ? (
                <Button size="xs" variant="outline" onClick={() => restore.mutate(revision.id)} disabled={restore.isPending}>
                  Restore version {revision.revisionNumber}
                </Button>
              ) : <span className="text-xs text-muted-foreground">(current)</span>}
            </li>
          ))}
        </ol>
      </section>
    </article>
  );
}
