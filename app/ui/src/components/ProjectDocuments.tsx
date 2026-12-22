// GH-31: the project's Docs tab: a tree of pages and subpages, an editor with stale-write protection, version history
// with restore, links to tasks and decisions, and a Markdown export of each page.
// GH-328: design pass. One main action per state (Save on an open page, Create page otherwise); the page key comes from
// the title; tasks link by the number people see (STA-19); decisions are picked by title; History names who saved.
import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FileText, History, Link2, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MarkdownEditor } from "./MarkdownEditor";
import {
  projectDocumentsApi,
  type ProjectDocumentRevision,
  type ProjectDocumentSummary,
} from "../api/projectDocuments";
import { ApiError } from "../api/client";
import { issuesApi } from "../api/issues";
import { decisionsApi } from "../api/decisions";
import { agentsApi } from "../api/agents";
import { accessApi } from "../api/access";
import { queryKeys } from "../lib/queryKeys";
import { buildCompanyUserLabelMap } from "../lib/company-members";

const KEY_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TASK_NUMBER_PATTERN = /^[A-Za-z][A-Za-z0-9]*-\d+$/;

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

function slug(text: string) {
  return text.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
}

// GH-328: the page key is made from the title and never typed. A title with no letters or digits gets "page"; a key
// already used in this project gets -2, -3 and so on, so two pages called "Notes" never collide.
export function pageKeyFor(title: string, takenKeys: Iterable<string>): string {
  const taken = new Set(takenKeys);
  const base = slug(title) || "page";
  if (!taken.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const candidate = `${base}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

// GH-328: what the person typed in the task box. A task number (STA-19, any case) is looked up; a raw id is used as is.
export function parseTaskReference(text: string): { kind: "number"; value: string } | { kind: "id"; value: string } | null {
  const value = text.trim();
  if (TASK_NUMBER_PATTERN.test(value)) return { kind: "number", value: value.toUpperCase() };
  if (UUID_PATTERN.test(value)) return { kind: "id", value };
  return null;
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
  const [newTitle, setNewTitle] = useState("");
  const [newParent, setNewParent] = useState("");
  // GH-328: the new-page form folds away while a page is open, so on a phone the page sits straight under the list.
  const [newOpen, setNewOpen] = useState(false);
  const formOpen = !selectedKey || newOpen;

  const list = useQuery({
    queryKey: projectDocumentKeys.list(projectId, query),
    queryFn: () => projectDocumentsApi.list(projectId, query || undefined),
  });
  // Every key in the project, not only the ones the search shows, so a new key never clashes with a hidden page.
  const allPages = useQuery({
    queryKey: projectDocumentKeys.list(projectId, ""),
    queryFn: () => projectDocumentsApi.list(projectId),
  });
  const tree = useMemo(() => buildProjectDocumentTree(list.data ?? []), [list.data]);
  const parentChoices = useMemo(() => buildProjectDocumentTree(allPages.data ?? []), [allPages.data]);
  const newKey = pageKeyFor(newTitle, (allPages.data ?? []).map((d) => d.key));
  const invalidate = () => queryClient.invalidateQueries({ queryKey: projectDocumentKeys.all(projectId) });

  const create = useMutation({
    mutationFn: () => projectDocumentsApi.upsert(projectId, newKey, {
      title: newTitle.trim(),
      format: "markdown",
      // GH-328: the title field is the page's heading; starting the text with "# Title" showed it twice.
      body: "",
      baseRevisionId: null,
      parentKey: newParent || null,
    }),
    onSuccess: (doc) => {
      setSelectedKey(doc.key);
      setNewTitle("");
      setNewParent("");
      setNewOpen(false);
      void invalidate();
    },
  });

  return (
    <div className="grid gap-6 md:grid-cols-[16rem_1fr]" data-testid="project-documents">
      <aside className="flex min-w-0 flex-col gap-4">
        <Input
          aria-label="Search pages"
          placeholder="Search pages"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <nav aria-label="Project pages" className="max-h-64 overflow-y-auto md:max-h-none">
          {list.isLoading ? <p className="px-2 text-sm text-muted-foreground">Loading pages…</p> : null}
          {list.error ? (
            <div role="alert" className="space-y-2 px-2 text-sm">
              <p className="text-destructive">Couldn't load this project's pages. {errorText(list.error)}</p>
              <Button size="sm" variant="outline" onClick={() => void list.refetch()}>Try again</Button>
            </div>
          ) : null}
          {list.data && tree.length === 0 ? (
            <p className="px-2 text-sm text-muted-foreground">{query ? `No page matches "${query}".` : "No pages yet."}</p>
          ) : null}
          <ul className="space-y-0.5">
            {tree.map(({ doc, depth }) => {
              const label = doc.title ?? doc.key;
              return (
                <li key={doc.id}>
                  <button
                    type="button"
                    title={label}
                    className={`flex w-full min-w-0 items-center gap-2 rounded-md py-1.5 pr-2 text-left text-sm hover:bg-accent outline-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-(length:--rad-3) ${selectedKey === doc.key ? "bg-accent font-medium text-foreground" : "text-muted-foreground"}`}
                    style={{ paddingLeft: `${0.5 + depth * 1}rem` }}
                    aria-current={selectedKey === doc.key ? "page" : undefined}
                    onClick={() => setSelectedKey(doc.key)}
                  >
                    <FileText className="size-4 shrink-0" aria-hidden="true" />
                    <span className="truncate">{label}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </nav>
        {/* The browser also fires toggle when the form first opens with no page chosen. Count only the person's own
            toggles while a page is open, or the form would never fold away. */}
        <details
          className="border-t pt-4"
          open={formOpen}
          onToggle={(event) => {
            if (selectedKey) setNewOpen(event.currentTarget.open);
          }}
        >
        <summary className="flex h-9 cursor-pointer list-none items-center gap-2 rounded-md px-2 text-sm font-medium outline-none hover:bg-accent focus-visible:ring-ring/50 focus-visible:ring-(length:--rad-3)">
          <Plus className="size-4" aria-hidden="true" />New page
        </summary>
        <form
          className="mt-2 space-y-2"
          aria-label="New page"
          onSubmit={(event) => {
            event.preventDefault();
            if (newTitle.trim()) create.mutate();
          }}
        >
          <Input aria-label="Page title" placeholder="Title" value={newTitle} onChange={(e) => setNewTitle(e.target.value)} />
          <select
            aria-label="Parent page"
            className="h-9 w-full rounded-md border bg-background px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-(length:--rad-3)"
            value={newParent}
            onChange={(e) => setNewParent(e.target.value)}
          >
            <option value="">Top level</option>
            {parentChoices.map(({ doc, depth }) => (
              <option key={doc.id} value={doc.key}>{`${"  ".repeat(depth)}${doc.title ?? doc.key}`}</option>
            ))}
          </select>
          {create.error ? <p role="alert" className="text-sm text-destructive">{errorText(create.error)}</p> : null}
          <Button
            type="submit"
            size="sm"
            variant={selectedKey ? "outline" : "default"}
            disabled={!newTitle.trim() || create.isPending}
          >
            {create.isPending ? "Creating…" : "Create page"}
          </Button>
        </form>
        </details>
      </aside>
      <section className="min-w-0">
        {selectedKey ? (
          <ProjectDocumentPage key={selectedKey} projectId={projectId} docKey={selectedKey} pages={allPages.data ?? list.data ?? []} onDeleted={() => {
            setSelectedKey(null);
            setNewOpen(false);
            void invalidate();
          }} onChanged={() => void invalidate()} />
        ) : (
          <div className="rounded-md border border-dashed p-6 text-sm text-muted-foreground">
            {list.data && list.data.length === 0 && !query
              ? "This project has no pages yet. Give your first page a title under New page."
              : "Choose a page on the left, or make a new one."}
          </div>
        )}
      </section>
    </div>
  );
}

// GH-328: History names who saved each version. Falls back to "an agent" or "a person" until the names load, or
// when the saver has left the company.
function authorOf(revision: ProjectDocumentRevision, agentNames: Map<string, string>, userNames: Map<string, string>) {
  if (revision.createdByAgentId) return agentNames.get(revision.createdByAgentId) ?? "an agent";
  if (revision.createdByUserId) return userNames.get(revision.createdByUserId) ?? "a person";
  return null;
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
  const companyId = doc.data?.companyId ?? null;
  const agents = useQuery({
    queryKey: queryKeys.agents.list(companyId ?? ""),
    queryFn: () => agentsApi.list(companyId!),
    enabled: !!companyId,
  });
  const people = useQuery({
    queryKey: queryKeys.access.companyUserDirectory(companyId ?? ""),
    queryFn: () => accessApi.listUserDirectory(companyId!),
    enabled: !!companyId,
  });
  const agentNames = useMemo(() => new Map((agents.data ?? []).map((a) => [a.id, a.name])), [agents.data]);
  const userNames = useMemo(() => buildCompanyUserLabelMap(people.data?.users), [people.data?.users]);

  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [baseRevisionId, setBaseRevisionId] = useState<string | null>(null);
  const [savedBody, setSavedBody] = useState<string | null>(null);
  const [savedTitle, setSavedTitle] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [linkType, setLinkType] = useState<"issue" | "decision">("issue");
  const [taskText, setTaskText] = useState("");
  const [decisionId, setDecisionId] = useState("");

  const decisions = useQuery({
    queryKey: queryKeys.decisions.list(companyId ?? ""),
    queryFn: () => decisionsApi.list(companyId!, {}),
    enabled: !!companyId && linkType === "decision",
  });

  useEffect(() => {
    if (!doc.data || baseRevisionId !== null) return;
    setTitle(doc.data.title ?? "");
    setBody(doc.data.body);
    setSavedTitle(doc.data.title ?? "");
    setSavedBody(doc.data.body);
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
      setSavedBody(saved.body);
      setSavedTitle(saved.title ?? "");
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
      setSavedTitle(restored.title ?? "");
      setSavedBody(restored.body);
      setBaseRevisionId(restored.latestRevisionId);
      setConflict(false);
      refresh();
    },
  });
  const remove = useMutation({ mutationFn: () => projectDocumentsApi.remove(projectId, docKey), onSuccess: onDeleted });
  const addLink = useMutation({
    mutationFn: async () => {
      if (linkType === "decision") {
        return projectDocumentsApi.addLink(projectId, docKey, { targetType: "decision", targetId: decisionId });
      }
      const reference = parseTaskReference(taskText);
      if (!reference) throw new Error(`Type a task number such as STA-19.`);
      let targetId = reference.value;
      if (reference.kind === "number") {
        try {
          targetId = (await issuesApi.get(reference.value)).id;
        } catch (error) {
          if (error instanceof ApiError && error.status === 404) throw new Error(`There is no task ${reference.value}. Check the number on the task.`);
          throw error;
        }
      }
      try {
        return await projectDocumentsApi.addLink(projectId, docKey, { targetType: "issue", targetId });
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) throw new Error(`Task ${reference.value} isn't in this company, so it can't be linked here.`);
        throw error;
      }
    },
    onSuccess: () => {
      setTaskText("");
      setDecisionId("");
      refresh();
    },
  });
  const removeLink = useMutation({
    mutationFn: (id: string) => projectDocumentsApi.removeLink(projectId, docKey, id),
    onSuccess: refresh,
  });

  if (doc.isLoading) return <p className="text-sm text-muted-foreground">Loading page…</p>;
  if (doc.error || !doc.data) {
    return (
      <div role="alert" className="space-y-2 text-sm">
        <p className="text-destructive">Couldn't open this page. {errorText(doc.error)}</p>
        <Button size="sm" variant="outline" onClick={() => void doc.refetch()}>Try again</Button>
      </div>
    );
  }
  const parent = pages.find((p) => p.key === doc.data.parentKey);
  const unsaved = savedBody !== null && (body !== savedBody || title !== savedTitle);
  const linkedDecisionIds = new Set(doc.data.links.filter((l) => l.targetType === "decision").map((l) => l.targetId));
  const decisionChoices = (decisions.data ?? []).filter((d) => !linkedDecisionIds.has(d.id));
  const canLink = linkType === "issue" ? !!taskText.trim() : !!decisionId;

  return (
    <article className="space-y-6" aria-label={doc.data.title ?? doc.data.key}>
      <header className="space-y-2">
        {parent ? <p className="truncate text-sm text-muted-foreground">Under {parent.title ?? parent.key}</p> : null}
        <div className="flex flex-wrap items-center gap-2">
          <Input
            aria-label="Title"
            className="min-w-0 flex-1 basis-64 text-lg font-semibold"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
          <div className="flex items-center gap-2">
            <Button size="sm" onClick={() => save.mutate()} disabled={save.isPending}>{save.isPending ? "Saving…" : "Save"}</Button>
            <Button size="sm" variant="ghost" asChild>
              <a href={projectDocumentsApi.exportUrl(projectId, docKey)} download={`${docKey}.md`}>Export</a>
            </Button>
            <Button size="sm" variant="ghost" onClick={() => {
              if (window.confirm("Delete this page? Its subpages move to the top level.")) remove.mutate();
            }}>Delete</Button>
          </div>
        </div>
        <p className="text-xs text-muted-foreground" aria-live="polite">
          {`Version ${doc.data.latestRevisionNumber}, ${unsaved ? "unsaved changes" : "saved"}`}
        </p>
      </header>
      {conflict ? (
        <div role="alert" className="space-y-2 rounded-md border border-destructive p-3 text-sm">
          <p>Someone else saved this page while you were editing. Your text is still here.</p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={() => {
              void doc.refetch().then((r) => r.data && setBaseRevisionId(r.data.latestRevisionId));
              setConflict(false);
            }}>Keep my text and save over theirs next</Button>
            <Button size="sm" variant="ghost" onClick={() => {
              setConflict(false);
              void doc.refetch().then((r) => {
                if (!r.data) return;
                setBody(r.data.body);
                setTitle(r.data.title ?? "");
                setSavedBody(r.data.body);
                setSavedTitle(r.data.title ?? "");
                setBaseRevisionId(r.data.latestRevisionId);
              });
            }}>Load their version</Button>
          </div>
        </div>
      ) : null}
      {save.error && !conflict ? <p role="alert" className="text-sm text-destructive">{errorText(save.error)}</p> : null}
      <MarkdownEditor value={body} onChange={setBody} ariaLabel="Page text" bordered />

      <section aria-label="Links" className="space-y-3">
        <h3 className="flex items-center gap-2 text-sm font-medium"><Link2 className="size-4 text-muted-foreground" aria-hidden="true" />Linked tasks and decisions</h3>
        {doc.data.links.length === 0 ? <p className="text-sm text-muted-foreground">Nothing linked yet.</p> : (
          <ul className="space-y-1 text-sm">
            {doc.data.links.map((link) => (
              <li key={link.id} className="flex min-w-0 items-center gap-2">
                {link.private ? null : <span className="shrink-0 text-muted-foreground">{link.targetType === "issue" ? "Task" : "Decision"}</span>}
                <span className="min-w-0 truncate">
                  {link.private ? (link.targetType === "issue" ? "Private task" : "Private decision") : link.target
                    ? link.target.identifier
                      ? <><span className="font-mono">{link.target.identifier}</span> {link.target.title ?? ""}</>
                      : link.target.title
                    : "No longer exists"}
                </span>
                <Button size="sm" variant="ghost" className="ml-auto shrink-0" onClick={() => removeLink.mutate(link.id)}>Remove</Button>
              </li>
            ))}
          </ul>
        )}
        <form className="flex flex-wrap items-center gap-2" aria-label="Add a link" onSubmit={(e) => {
          e.preventDefault();
          if (canLink) addLink.mutate();
        }}>
          <select
            aria-label="Link type"
            className="h-9 rounded-md border bg-background px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-(length:--rad-3)"
            value={linkType}
            onChange={(e) => {
              setLinkType(e.target.value as "issue" | "decision");
              addLink.reset();
            }}
          >
            <option value="issue">Task</option>
            <option value="decision">Decision</option>
          </select>
          {linkType === "issue" ? (
            <Input aria-label="Task number" className="w-40" placeholder="STA-19" value={taskText} onChange={(e) => setTaskText(e.target.value)} />
          ) : decisions.isLoading ? (
            <span className="text-sm text-muted-foreground">Loading decisions…</span>
          ) : decisions.error ? (
            <span role="alert" className="text-sm text-destructive">Couldn't load decisions. {errorText(decisions.error)}</span>
          ) : decisionChoices.length === 0 ? (
            <span className="text-sm text-muted-foreground">
              {(decisions.data ?? []).length === 0 ? "No decisions in this company yet." : "Every decision is already linked."}
            </span>
          ) : (
            <select
              aria-label="Decision"
              className="h-9 min-w-0 max-w-full flex-1 basis-48 rounded-md border bg-background px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-(length:--rad-3)"
              value={decisionId}
              onChange={(e) => setDecisionId(e.target.value)}
            >
              <option value="">Choose a decision</option>
              {decisionChoices.map((decision) => (
                <option key={decision.id} value={decision.id}>{decision.title}</option>
              ))}
            </select>
          )}
          <Button type="submit" size="sm" variant="outline" disabled={!canLink || addLink.isPending}>Link</Button>
          {addLink.error ? <p role="alert" className="basis-full text-sm text-destructive">{errorText(addLink.error)}</p> : null}
        </form>
      </section>

      <section aria-label="History" className="space-y-3">
        <h3 className="flex items-center gap-2 text-sm font-medium"><History className="size-4 text-muted-foreground" aria-hidden="true" />History</h3>
        {revisions.error ? <p role="alert" className="text-sm text-destructive">Couldn't load the history. {errorText(revisions.error)}</p> : null}
        {restore.error ? <p role="alert" className="text-sm text-destructive">{errorText(restore.error)}</p> : null}
        <ol className="space-y-1 text-sm">
          {(revisions.data ?? []).map((revision) => {
            const author = authorOf(revision, agentNames, userNames);
            return (
              <li key={revision.id} className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="font-medium">Version {revision.revisionNumber}</span>
                <span className="text-muted-foreground">{new Date(revision.createdAt).toLocaleString()}{author ? `, by ${author}` : ""}</span>
                {revision.changeSummary ? <span className="text-muted-foreground">({revision.changeSummary})</span> : null}
                {revision.id !== doc.data.latestRevisionId ? (
                  <Button size="sm" variant="outline" className="ml-auto" onClick={() => restore.mutate(revision.id)} disabled={restore.isPending}>
                    Restore version {revision.revisionNumber}
                  </Button>
                ) : <span className="ml-auto text-xs text-muted-foreground">Current</span>}
              </li>
            );
          })}
        </ol>
      </section>
    </article>
  );
}
