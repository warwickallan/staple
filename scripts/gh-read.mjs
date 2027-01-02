#!/usr/bin/env node
// GH-249: read-only GitHub for the live installer, where there is no `gh`. It stands in for `gh api <path>`, and does
// nothing else: GET only, only paths under repos/warwickallan/staple/, no flags. programme.mjs uses it for reads when
// STAPLE_GH_READ names it; writes still need STAPLE_GH, so this can never merge, comment or label.
//
//   STAPLE_GH_READ="node scripts/gh-read.mjs" node scripts/programme.mjs may-go-live <sha> --live <sha>
//
// A token, if any, comes only from the STAPLE_GH_TOKEN environment variable (the installer reads it from stdin; it is
// never an argument, never written to a file and never printed). It should be a short-lived GitHub App token made
// read-only; without one GitHub allows 60 reads an hour, and a go-live check needs more than that.
export const REPO = 'warwickallan/staple';
export const API = 'https://api.github.com/';

/** The one call this allows, `api <path>`, with the path checked; anything else throws. */
export function readPath(args) {
  if (args.length !== 2 || args[0] !== 'api') throw new Error(`only "api <path>" reads are allowed here, not: ${args.slice(0, 3).join(' ')}`);
  const path = args[1];
  if (!path.startsWith(`repos/${REPO}/`)) throw new Error(`only paths under repos/${REPO}/ are allowed`);
  if (!/^[A-Za-z0-9._~\/?&=,:+%-]+$/.test(path) || /(^|\/)\.\.?(\/|$|\?)/.test(path)) throw new Error('that path has characters or segments this refuses');
  const resolved = new URL(path, API);
  if (resolved.origin !== new URL(API).origin || !resolved.pathname.startsWith(`/repos/${REPO}/`)) throw new Error(`only paths under repos/${REPO}/ are allowed`);
  return path;
}

/** GET one path and return its body as text. Errors carry GitHub's status and message, never the token. */
export async function get(path, { token = '', fetchImpl = fetch } = {}) {
  const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'staple-gh-read' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetchImpl(new URL(path, API).href, { method: 'GET', headers, redirect: 'error' });
  const text = await res.text();
  if (res.ok) return text;
  let message = '';
  try { message = String(JSON.parse(text).message ?? ''); } catch { /* not JSON */ }
  if ((res.status === 403 || res.status === 429) && res.headers.get('x-ratelimit-remaining') === '0') {
    throw new Error(`GitHub's read limit ran out (${token ? 'with the token given' : 'no token: 60 reads an hour'}); try again after ${res.headers.get('x-ratelimit-reset') ?? 'the reset'}`);
  }
  throw new Error(`GitHub answered ${res.status}${message ? `: ${message.slice(0, 200)}` : ''}`);
}

export async function main(args, env = process.env, out = process.stdout) {
  out.write(await get(readPath(args), { token: env.STAPLE_GH_TOKEN ?? '' }));
}

if (process.argv[1] && import.meta.url === (await import('node:url')).pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(e => { process.stderr.write(`gh-read: ${e.message}\n`); process.exitCode = 1; });
}
