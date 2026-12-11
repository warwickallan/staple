# GH-32 trial merge report

## What works

- Preparation reads releases from `paperclipai/paperclip`, rejects empty or unusable lists, and finds our current version from the newest `app` subtree split and its matching upstream tag (using the peeled commit for annotated tags). No matching tag is an error.
- A prior `error` result permits another trial for the same release and Staple commit. Posting still deduplicates every result, including `error`.
- Trial failures at merge, install, typecheck, test, and timeout stages produce `needs-work`, `breaks`, or `error` as appropriate. Missing or invalid trial evidence cannot produce a `safe` comment. The existing throwaway subtree merge and isolated posting workflow remain in place.

## How I proved it

- `node --test scripts/trial-merge.test.mjs`: 11 passed. New checks first failed against the defects, then passed after fixes. Local Git history checks cover a stale commit title, a newer subtree split, and matching tags. Injected commands cover each failing trial stage; posting tests cover missing and tampered artifacts and duplicate `error` comments.
- `node --check` passed for both scripts.

## Not tested

- No live GitHub Actions run, release API call, issue comment, or network fetch. App dependencies are not installed locally, so the real Paperclip typecheck and listed Vitest suite were not run. No independent review was performed here.

## Marley's check on the real thing

- Real 1202 to 1207 merge from GitHub: clean, and the resulting `app/` is byte-for-byte Paperclip's 1207 tree.
- Same merge with one of our files rewritten and another deleted: both named as clashes.
