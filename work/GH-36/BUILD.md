# GH-36 step 1: build one installable package from each main SHA

Issue: https://github.com/warwickallan/staple/issues/36. Read AGENTS.md first. Do only step 1.

This worktree is **sparse**: only workflows, scripts, package.json files and upstream's release scripts are checked out, to save the HP's disk. To read any other file use `git show HEAD:<path>` (for example `git show HEAD:app/scripts/pack-staged-packages.mjs`). Don't widen the checkout.

## Background
`app/` is Paperclip (v2026.1207.0) plus our changes. Live and the test copy run the published npm package `paperclipai` (installed with npm into a folder, then `node node_modules/paperclipai/dist/index.js run`). Upstream already knows how to build that: `app/scripts/build-npm.sh`, `app/scripts/release.sh` (with `--dry-run`), `pack-staged-packages.mjs`, `release-package-manifest.json`, `app/.github/workflows/release*.yml`. Reuse their scripts; don't rewrite them.

## Build
`.github/workflows/staple-package.yml`:
- Triggers: push to main, pull_request touching app/** or this workflow (for proof), workflow_dispatch.
- One job, `permissions: contents: read`, `persist-credentials: false`, no secrets, no publish, no cache writes from PRs. Pin actions to the same versions as `.github/workflows/staple-tests.yml`.
- Builds exactly what an npm install of `paperclipai` needs, from the checked-out SHA, using upstream's own build and pack steps with publishing turned off. Version: upstream's version plus `-staple.<first 12 chars of SHA>`, so it can never be confused with a real Paperclip release.
- Output: every packed `.tgz` plus `SHA256SUMS` and `manifest.json` (staple SHA, upstream version, build time, run URL, file list with sizes and digests), uploaded as one artifact named `staple-package-<sha>` and kept 30 days.
- A final check in the job: install the packed tarballs into an empty folder with npm, with no network access to our own packages (they must come from the tarballs, not the registry), and run `node node_modules/paperclipai/dist/index.js --version`. It must print the staple version. Fail the job otherwise.

Put any logic in a small, tested Node script under `scripts/` (no dependencies; node:test), as GH-32 did, rather than long shell in YAML.

## Limits
No network in your sandbox and dependencies aren't installed: don't install anything. You can't run the workflow; GitHub will on the PR. Don't commit or push. Don't touch other workflows.

## Finish
Write work/GH-36/REPORT.md, under 300 words: what it builds and how, which upstream scripts it reuses and any it had to work around, how the install check proves the package came from our tarballs, and what you couldn't verify.
