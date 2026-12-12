# GH-36 step 2b: install from a local artifact folder (no GitHub login on the test copy)

Issue #36. Read AGENTS.md, then scripts/staple-test-install.sh, scripts/staple-test-install.mjs, their test, and work/GH-36/STEP-2-REPORT.md (all merged in PR 41). Do only this job.

Why: the test copy's Linux user (staple-test) has no GitHub login and shouldn't get a token. Marley downloads the artifact on Windows with the existing login into C:\ClaudeStuff\Shared\staple-artifacts\<full sha>\ (in WSL: /mnt/c/ClaudeStuff/Shared/staple-artifacts/<full sha>/), already done for 898a47360b675942d99aa3c429f8cdd5d43d7bec.

## Build
- Add `--artifact-dir <path>` to scripts/staple-test-install.sh. With it: no `gh` call at all, and a full 40-hex main SHA argument is REQUIRED (no "newest" default). Everything else is checked exactly as in the download path: manifest headSha/stapleSha equal the SHA given, main ref, event, version string, file inventory, every size and SHA-256, SHA256SUMS consistency, and later the lockfile/tarball hash ties.
- Refuse the folder if it, or anything in it, is a symlink, or if it contains anything other than regular files (no subfolders). Copy the files into the script's own tarball folder under /home/staple-test/installs before verifying, and verify the copies (so the source can't change between check and install).
- The artifact folder may be outside /home/staple-test (it's under /mnt/c); that's the only path outside home the script may READ. It must still write only under /home/staple-test.
- `--dry-run --artifact-dir` prints the plan without copying.
- Tests: add cases for a symlink, a subfolder, a missing SHA argument, and the happy path from a folder (pure parts only).
You can't use WSL, the network or install anything. Commit on branch gh-36-artifact-dir; if git refuses, leave the files and say so. Write work/GH-36/STEP-2B-REPORT.md (what changed, Mack's exact command, what you couldn't test).
