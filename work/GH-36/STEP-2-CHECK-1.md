FAIL

# GH-36 step 2 check 1 (independent checker, different model family from the builder)

Reviewed: `scripts/staple-test-install.sh`, `scripts/staple-test-install.mjs`, `scripts/staple-test-install.test.mjs`, plus `work/GH-7/accept.mjs`, `work/GH-9/repro.mjs` and `scripts/staple-package.mjs` for context.

Ran: `node --test scripts/staple-test-install.test.mjs` passed, 4 of 4. `bash -n` could not run here: Windows bash exits with 0xC0000142 (no working shell), so syntax is unchecked by me. I did not run the script, use WSL, or touch the network.

The safety design is sound apart from finding 1. Integrity checks are strong, the secrets handling is clean, and the dry-run is clean. Findings 1 and 2 stop it from being ready for Mack.

## Findings

1. **BLOCKING: moving the whole legacy `pc` directory is unproven and may take mutable state with it.** `staple-test-install.sh:83-87` and `:126` do `mv "$pc" "$installs/legacy-…"` when `pc` is a real directory. Mack says `pc` is an `npm install` folder, but nothing proves it holds only `node_modules`, `package*.json` and `.npmrc`. Embedded-Postgres data, config, `.env`, pid or lock files, or a `--cwd`/data path under `pc` would move away from the path `start-test.sh` expects. Consequences:
   - The new install would start with empty or missing data. The smoke login would then fail, which triggers a rollback.
   - A successful run would leave the service on a fresh database, which is a silent data switch.
   - Rollback (`:104-107`) restores `pc` as a symlink to the legacy dir, not the original real directory. Anything that assumes `pc` is a real directory would then see a different layout.

   The order said to introduce the link layout only "if that's safe". The script cannot know that. Fix: refuse (exit before any stop) unless the top-level contents of a real `pc` are in an allowlist (`node_modules`, `package.json`, `package-lock.json`, `.npmrc`). Alternatively, make the one-time directory-to-link conversion a separate, manual, documented step for Mack. Print the contents in the plan either way.

2. **BLOCKING (very likely): the local-tarball check will reject a correct install.** `staple-test-install.mjs:65` requires `resolved` to end with `/<file>`. The tarballs sit inside the project dir (`$new_dir`, `staple-test-install.sh:75-77`). npm normally records such tarballs relative to the lockfile as `file:paperclipai-….tgz`, with no slash. Step 1's `staple-package.mjs:39` works only because its tarballs live outside the consumer dir.
   - The unit test uses `file:./<tarball>` (`staple-test-install.test.mjs:65`), which hides the problem.
   - The failure is fail-closed (`install-check` at `.sh:78` runs before any stop), so it is safe. But the script probably can never succeed.
   - Fix: accept `^file:(?:.*/)?<file>$`, and add a test case for the bare `file:name.tgz` form. Better still, install from a separate tarball directory so the layout matches step 1.

3. **minor (should fix): rollback restores the old code but not the data.** The embedded-Postgres database is shared across installs. The new version may run forward migrations on it before the smoke or repro fails (`.sh:128-133`). The old install may then not start against a migrated DB, so "Rollback needs Mack to intervene" (`:110`). There is no pre-switch DB backup or snapshot. The report should say so plainly. Mack should snapshot the data dir before the first real run.

4. **minor: "healthy" does not prove which version is running.** `wait_health` (`.sh:90-98`) and `smoke` (`mjs:87-104`) check only HTTP success on :3200. If `stop-test.sh` returned 0 but the old process stayed up, the script would print PASS for the old version. The same applies to "Rollback healthy" (`:110`). Compare the running version or process path to `$new_dir`, for example via `/api/health` if it reports a version.

5. **minor: health timeout may be too short.** 30 tries × (≤5s curl + 2s sleep) is at most about 3.5 min, but typically about 60s (`:92-95`). A first start that runs migrations could exceed that and cause a spurious rollback. The rollback `wait_health` uses the same limit.

6. **minor: run selection.** `gh run list --branch main` (`.sh:48`) has no `--event push`. A run from a fork PR whose branch is named `main` could be selected as "newest". `verifyArtifact` then rejects it (ref and event, `mjs:18-19`), so it fails closed, but it blocks installing the real newest main build. Add `--event push` (or `--event workflow_dispatch`).

7. **minor: `--ignore-scripts` (`.sh:77`) may break native or binary packages.** Embedded-Postgres platform packages may need their postinstall hooks, such as symlink hydration. Step 1 used it only for a throwaway check. If the service then fails to start, the script rolls back, so it is safe, but Mack should expect a possible first-run failure here. This is not verified either way.

8. **minor: login file parsing.** `mjs:90`, `accept.mjs:6` and `repro.mjs:6` use `/^password:\s*(.+)$/m`. `\s*` can span a newline, so `password:` followed by an empty value captures the next line. A missing match in the repro scripts throws a TypeError, which prints no secret. The file is checked with `-f` and resolved inside the home (`.sh:40-41`), but no mode check (600) is done.

9. **minor: rollback target.** `old_target=$(readlink -f "$pc")` (`.sh:81`) records the fully resolved target, not the link's immediate value. A chain such as `pc -> current -> 1.2.3` is flattened on restore.

10. **minor, housekeeping:**
    - A failed verify leaves `.download-<sha>-<pid>` behind (`:61-63`). This is acceptable under "never deletes", but should be noted.
    - A second signal during rollback can interrupt it. `trap … INT` is set only at `:121`.
    - In `restore_old`, if `stop-test.sh` fails (`:103`) the script still starts the service, which could double-start.
    - The tee'd log (`:65`) may lose its last lines on exit.
    - Nothing bounds how long `gh` or `npm` can hang.

## Answers to the five questions

**1. Safety.**
- No path in the script, `mjs`, `accept.mjs` or `repro.mjs` addresses :3100 or the live user. Both repro scripts hardcode `127.0.0.1:3200` (`accept.mjs:5`, `repro.mjs:5`). The script enforces user `staple-test` and `HOME` (`.sh:26`), the checkout under home (`:29`), and the login file and `pc` target resolved inside home (`:41`, `:44`).
- Every write goes to `$installs` or `$pc`. npm's cache is under `$HOME`, so it stays inside the home too.
- `start-test.sh` and `stop-test.sh` are Mack's and unread. They are the only unreviewed code that can reach the service, so their contents (user-systemd env, unit name) are the residual risk.
- The old install is never deleted. The only deletion is `rm` of the `pc` symlink (`:104`, `:126`), and `rm` without `-r` cannot touch a directory. `:126` takes the `rm` branch only when `pc` is a link.
- Rollback is correct for failure at stop (`:125`) and after `mv` or `ln` (`:126-127`). It is correct for start, health, smoke and repro failures, and for INT/TERM through the EXIT trap (`:114-122`), because `restore_old || true` is outside `set -e`. The two gaps are findings 1 and 3.

**2. Integrity.** Verification at `.sh:68` and `mjs:12-53` runs before the stop at `:125`. It checks:
- `headSha` and `stapleSha` against a SHA taken from the GitHub run list (not from the artifact), the main ref, the event, and a safe version string.
- Safe file names, the size and SHA-256 of every file (including `SHA256SUMS`), and the exact file inventory.
- That `SHA256SUMS` equals the tarball hashes, and package-name sanity.

A tampered or wrong artifact is rejected. The remaining trust root is the artifact's own `manifest.json`, which is acceptable because the SHA comes from the GitHub API. `install-check` is the post-install backstop, but it has the bug in finding 2.

**3. Secrets.**
- Nothing prints or stores a token or the password. `smoke` throws only HTTP statuses. `accept.mjs` holds agent keys in variables and never logs them. `must()` prints at most 300 characters of an error body, which is only a risk if a server echoed a secret.
- The tee'd log captures all output, including the repros', but contains no secret.
- GH auth is the user's existing `gh` or `GH_TOKEN`, with no token in the script or repo.
- The login file is read with `readFileSync` from a path that is checked and resolved inside home. See finding 8 for the minor parsing and mode points.

**4. Dry-run.** The `--dry-run` branch (`.sh:31-34`) runs only the user, home and checkout checks, then `node … plan`. `plan` is a pure function that prints text. It writes no files and makes no network calls, and it runs before `mkdir` (`:46`), `gh`, and any `stop` or `start` call. Confirmed by reading. It does not resolve the real SHA or `pc` target, so it does not show the true plan state.

**5. Scope.** The order is followed. Additions are the pre-switch `install-check`, the `--version` check, and the legacy-directory move (finding 1). The checkout-location and login-in-home restrictions are defensible tightening.

## Needed before PASS
Fix 1 and 2, add a test for the bare `file:name.tgz` form, and address or document 3 in the report. The rest are optional hardening.

Nothing is committed, and no files were edited besides this one.
