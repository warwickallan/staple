# GH-36 step 2: install a main build on the test copy (:3200), check it, switch back on failure

Issue: https://github.com/warwickallan/staple/issues/36. Read AGENTS.md first, then step 1: `.github/workflows/staple-package.yml` and `scripts/staple-package.mjs` (artifact `staple-package-<sha>`: npm tarballs, SHA256SUMS, manifest with event/ref/headSha). Do only this job.

## The test copy (from Mack, who runs it)
- Runs in WSL (Ubuntu-24.04) as Linux user `staple-test`, on 127.0.0.1:3200, embedded Postgres.
- A transient systemd USER unit `staple-test-paperclip`, started by `/home/staple-test/start-test.sh` (systemd-run --user --collect) and stopped by `/home/staple-test/stop-test.sh`. It doesn't survive a reboot.
- Node runs from `/home/staple-test/pc/node_modules/paperclipai` (an npm install in `/home/staple-test/pc`).
- Switch = stop-test.sh, repoint `pc` at the new install folder, start-test.sh, smoke test. Revert = repoint back, start-test.sh.
- Mack has an existing `gh7-rollback.sh` doing a version of this; you can't read it. Say in the report what Mack should compare.
- The live copy (:3100, user paperclip) uses `~/.paperclip/cli/installs/npm/<version>` plus a `current` link. Mirror that layout for the test copy: `/home/staple-test/installs/<version>` plus `pc` as a link, if that's safe to introduce; otherwise explain.

## Build
`scripts/staple-test-install.sh` (bash, runs inside WSL as staple-test; Mack runs it, never automatically):
1. Takes a main commit SHA (default: newest successful `Staple package` run on main). Downloads that exact artifact with `gh run download` (from Windows or WSL, say which; no tokens in the script or the repo).
2. Checks every tarball against SHA256SUMS and the manifest's headSha against the SHA asked for. Stops on any mismatch.
3. Installs the tarballs into a new folder with `npm install --offline`-style local tarballs only (no registry fetch of our packages; third-party deps may come from the registry, say so).
4. Records the current target, stops, repoints, starts, waits for /api/health on :3200, then runs a smoke test (health, one board API read) and, if given `--repro`, `work/GH-7/accept.mjs` and `work/GH-9/repro.mjs` against :3200 (read both first; note what each needs, e.g. a board login).
5. On any failure after the switch: repoint back, start, confirm health, exit non-zero. Never deletes the old install.
6. `--dry-run` prints every step without changing anything. Logs to a file beside the install.
7. Never touches :3100, the live user, live data, or anything outside /home/staple-test.

Also a small test (bash or node) for the pure parts: SHA/manifest checks and the dry-run plan.

You can't run it against the test copy, and you can't install anything or use the network. Read carefully.

## Finish
Commit on this branch (gh-36-install). Write work/GH-36/STEP-2-REPORT.md: what it does, how Mack runs it (exact commands), what you couldn't test, and what to compare with gh7-rollback.sh. Don't push.
