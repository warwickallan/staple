PASS

I could only check the prompt text, so I couldn't compare any of this against upstream's scripts. I found no blockers.

1. **MINOR – Security:** The workflow is sound.
   - It uses `pull_request` rather than `pull_request_target`, with `contents: read` and no secrets, publishing or caches.
   - No `${{ }}` value reaches a shell, so branch names can't inject anything.
   - Actions are pinned by tag, matching your convention.
   - A PR run's artifact is named after the PR's merge-commit SHA, so it can't overwrite one from main.
   - The manifest doesn't record `GITHUB_EVENT_NAME` or `GITHUB_REF`. A later script can't tell a main build from a PR build, or from a `workflow_dispatch` run on any branch, so it must only trust artifacts from push-to-main runs. Add `event`, `ref` and `headSha` to the manifest.
   - The `pull_request` path filter omits `scripts/staple-package*.mjs`, so changes to the helper don't trigger a run.

2. **MINOR – Install check:** It can't pass with upstream's `@paperclipai/*` packages. The `.npmrc` sends that scope to a closed port, and `paperclipai` is pinned to its tarball in the lockfile.
   - `assertLocalInstall` only inspects top-level `node_modules/<name>` entries. Make it scan every lockfile key ending in `node_modules/@paperclipai/*` or `node_modules/paperclipai`, so a nested registry copy can't slip through.
   - The check uses `--ignore-scripts --omit=dev` and only runs `--version`. It never loads the server, UI dist or adapters, or runs any install scripts, so a broken payload would still pass.

3. **MINOR – Version label:** `2026.1207.0-staple.<sha12>` is clearly distinct from a real release and sorts below the upstream release.
   - If all 12 SHA characters are digits and the first is `0`, the prerelease identifier is invalid semver. That happens about once in 2,900 builds. Prefix it, for example `staple.g<sha>`.
   - The upstream version comes from the first commit subject under `app/` that mentions `Paperclip vX`. Any later commit subject that mentions an older version would be picked up instead. Reading it from a tagged import marker would be safer.
   - Re-running the same SHA produces a different build with the same label.

4. **MINOR – Manifest and SHA256SUMS:** The `sha256sum -c` format is right and the file list is complete.
   - `manifest.json` has no digest anywhere, and both files sit in the same artifact. They detect corruption but not tampering.
   - Record the artifact digest from `upload-artifact`, or attest it.
   - The manifest should also name the root package, the expected count and the install order.
   - `nameByFile` assumes `packStagedPackages` returns results in input order. With `concurrency: 4` that's unproven. Map by package name instead. A mix-up would fail the lock check, but it could fail intermittently.

5. **MINOR – Fragility:** Four upstream modules are imported by name and the build scripts are called with specific flags and one environment variable. `stageSource` re-implements upstream's staging step, including a hardcoded list of directories that get skills. If upstream changes what it stages, these tarballs would silently differ from what upstream publishes, and the `--version` check wouldn't notice. Reusing upstream's own stage function would be better. Failures from the other imports and flags will at least show up in CI.
