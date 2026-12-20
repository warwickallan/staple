// GH-293: where the project page sends a Docs-tab link when it moves to the project's canonical address. A search
// result links by project id with ?page=<key>; the redirect must keep that page, or a reload loses it.
export function projectDocsRedirectPath(canonicalProjectRef: string, search: string) {
  const page = new URLSearchParams(search).get("page");
  return `/projects/${canonicalProjectRef}/docs${page ? `?page=${encodeURIComponent(page)}` : ""}`;
}
