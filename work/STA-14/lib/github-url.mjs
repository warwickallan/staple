// Strict GitHub link validation shared by the server (trace-view, build-view).
// public/build.html carries a functionally identical copy of safeGithubUrl between its BEGIN/END markers;
// test/trace-hardening.test.mjs and test/github-url-hardening.test.mjs run that copy against the same tables.

export const GH_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
export const GH_REPO_RE = /^[A-Za-z0-9._-]+$/;

// GitHub reserved top-level non-repo paths (case-insensitive) that cannot be repository owners.
export const RESERVED_GITHUB_OWNERS = new Set([
  'login', 'logout', 'sessions', 'session', 'settings', 'signup', 'join',
  'account', 'auth', 'oauth', 'password_reset', 'orgs', 'organizations',
  'marketplace', 'sponsors', 'explore', 'notifications', 'pulls', 'issues',
  'new', 'codespaces', 'copilot', 'features', 'pricing', 'enterprise',
  'security', 'about', 'contact', 'site', 'topics', 'trending',
  'collections', 'events', 'apps', 'users', 'search', 'stars',
  'watching', 'dashboard',
]);

export function isGithubOwnerRepo(owner, repo) {
  return GH_OWNER_RE.test(owner)
    && !RESERVED_GITHUB_OWNERS.has(owner.toLowerCase())
    && GH_REPO_RE.test(repo)
    && repo !== '.'
    && repo !== '..';
}

// Accepts only https://github.com/<owner>/<repo>[/...][?query][#hash]. Returns the normalised href or null.
// Path checks run on the RAW string, because URL() would silently resolve "/a/../x" away.
export function safeGithubUrl(u) {
  if (typeof u !== 'string') return null;
  const raw = u.trim();
  const m = /^https:\/\/github\.com\/([^?#]*)([?#].*)?$/i.exec(raw);
  if (!m || /[\\\u0000-\u001f\u007f]/.test(raw)) return null;
  if (/%(?:2f|5c|0[0-9a-f]|1[0-9a-f]|7f)/i.test(m[1])) return null;
  const segs = m[1].split('/');
  if (segs.length < 2 || !isGithubOwnerRepo(segs[0], segs[1])) return null;
  if (segs.some((s) => /^(?:\.|%2e){1,2}$/i.test(s))) return null;
  try {
    const p = new URL(raw);
    if (p.protocol !== 'https:' || p.hostname !== 'github.com' || p.username || p.password || p.port) return null;
    return p.href;
  } catch {
    return null;
  }
}
