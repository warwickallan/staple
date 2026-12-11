**FAIL**

1. **`scripts/release-trial.mjs`, `alreadyReported` (the `(purpose === 'post' || data.result !== 'error')` condition, about line 45), called from `post()` with `'post'` (about line 86): a retry that succeeds is never posted.**
   - `post` skips posting if any earlier bot comment exists for the same release and commit. That includes an earlier `error` comment, whatever the new result is.
   - Scenario:
     1. Day 1: a network blip gives an `error` comment for v2026.1208.0 at commit X.
     2. Day 2: `prepare` correctly retries, because the only earlier result is `error`. The trial runs and finds the merge `safe` (or `needs-work` or `breaks`).
     3. `post` finds the day-1 `error` comment and returns without posting.
   - The release stays "unreadable" to Obi's script, and the whole 40-minute trial reruns every day with its result thrown away, until main changes. That is a release missed silently.
   - FIX-1 item 3 only asked that `post` not add a second `error`. The fix is for `post` to skip only when:
     - an existing non-error comment matches, or
     - the new result is `error` and an `error` comment already exists.
   - A test is needed for "earlier `error`, new `safe`, comment posted".

**Minor worries**
- `pathPattern` rejects `@`, `..`, brackets, parentheses, `#`, `$` and non-ASCII characters in file paths. A conflict in a path like `logo@2x.png` becomes `error` instead of `needs-work`. It fails safe, but Obi never sees the conflict list.
- `runTrial` gives `safe` if `staple-tests.txt` has no test lines, because the loop runs zero times. It should be an error when the list is empty.
- A `maxBuffer` of 2 MB per command means very noisy typecheck or test output becomes `error` instead of `breaks`. It fails safe.
- The trial job runs untrusted install and test code that could write its own `safe` result. The strict validation can't stop that. It is inherent in this design, and the job has no write access.
- A persistent `error` retries and burns a trial run every day. This is cost only.
- `app/.nvmrc` and `pnpm` `packageManager` must exist in the old tree. I couldn't check that without tools.
