# GH-36 step 2b — local artifact folder

## What changed

`scripts/staple-test-install.sh` accepts `--artifact-dir PATH` with a required full lowercase 40-character main SHA. This path never calls or requires `gh`. The existing GitHub download path still works. Dry-run prints the local-copy plan without copying files.

The local source must be a real directory whose immediate entries are all regular files; symlinks, subfolders, and other file types are rejected. The installer copies the files into its own `.download-<sha>-<pid>` folder under `/home/staple-test/installs` and runs the existing artifact verifier on those copies. That verifier checks both manifest SHAs, main ref, event, version, inventory, each size and SHA-256, and `SHA256SUMS`. The existing install check still ties Staple lockfile entries to the verified local tarball hashes. The source folder is the only new read path outside `/home/staple-test`; installer writes remain under that home.

## Mack's command

The checkout must be inside `/home/staple-test`. As Linux user `staple-test` in WSL Ubuntu-24.04, with `pc` already linked into `installs`, first take and verify the embedded-Postgres backup described in `STEP-2-REPORT.md`. Then run:

```bash
cd /home/staple-test/staple
read -r -p 'Path to existing test-board login file (mode 600): ' STAPLE_TEST_LOGIN
export STAPLE_TEST_LOGIN
bash scripts/staple-test-install.sh --dry-run --artifact-dir /mnt/c/ClaudeStuff/Shared/staple-artifacts/898a47360b675942d99aa3c429f8cdd5d43d7bec 898a47360b675942d99aa3c429f8cdd5d43d7bec
bash scripts/staple-test-install.sh --backup-done --artifact-dir /mnt/c/ClaudeStuff/Shared/staple-artifacts/898a47360b675942d99aa3c429f8cdd5d43d7bec 898a47360b675942d99aa3c429f8cdd5d43d7bec
```

## Evidence and limits

`node --test scripts/staple-test-install.test.mjs` passed 9 tests; one symlink test was skipped because this Windows environment denied symlink creation. The new cases cover the local-folder happy path, a subfolder, a missing SHA, and symlink rejection where symlink creation is available. `bash -n scripts/staple-test-install.sh` and `git diff --check` passed. I did not use WSL, the network, or npm install; I did not run Mack's test copy, backup, service switch, smoke test, repros, or rollback. This is local build evidence, not independent verification.

The commit could not be made: `git add` failed to create `C:/Staple/.git/worktrees/gh-36-artifact-dir/index.lock` with `Permission denied`. The four requested files remain in the worktree, unstaged. Nothing was pushed.
