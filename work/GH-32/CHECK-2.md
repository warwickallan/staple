**PASS**

CHECK-1's fault is fixed.

- **The fix works.** `post()` first calls `alreadyReported` with the default `'prepare'` purpose, which ignores `error` comments. An earlier `error` therefore no longer blocks a later `safe`, `needs-work` or `breaks` result. The `'post'` purpose is used only when the new result is `error`, so a repeat `error` isn't posted twice. That is the rule CHECK-1 asked for.
- **The test covers it.** I traced "a real result is posted after an earlier error, but only once" step by step:
  1. The first run posts one `error`.
  2. The second run skips, so there is still one comment.
  3. After the safe result is written, the third run posts it.
  4. The fourth run skips, leaving two comments.
- **No new wrong "safe".**
  - The empty test list now throws.
  - The result file is still written as `error`, and the job fails.
  - `post` then treats the failed trial job as `error`.
- **No silent miss.** Odd paths become `?` and the list is capped at 100, so a real conflict still reports as `needs-work`. `validateTrial` accepts every path that comes out of that cleanup.
- **No new write or arbitrary-post risk.** The trial job is read-only. The post job runs only trusted code, and the comment is rebuilt from validated fields.
- **Runs on GitHub.** The artifact path matches (`trial-artifact/trial-result.json`), and the `needs` and `if` wiring looks right.

**Minor worries**
- `failedTests` entries are not cleaned the way `conflicts` are. A listed test path with an odd character, or more than 100 listed tests, makes `validateTrial` throw, so the result becomes `error`. That fails safe.
- A persistent `error` reruns the 40-minute trial every day. This costs runner time only.
- A trial that runs untrusted code could still write its own `safe` result. That is inherent in this design, and the job has no write access.
- `app/.nvmrc` and the `packageManager` field in `app/package.json` must exist in the old tree, or the `trial` job fails and posts `error`. I couldn't check them.
- `pathPattern` still allows `@`, but `validateTrial` rejects it. The cleanup in `runTrial` makes this harmless, so it's only untidy.
