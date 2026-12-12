You are the independent checker (second check) for branch gh-36-install (a different model family built it). Read AGENTS.md, work/GH-36/STEP-2-BUILD.md (the order) and work/GH-36/STEP-2-REPORT.md, then review scripts/staple-test-install.sh, scripts/staple-test-install.mjs and scripts/staple-test-install.test.mjs.

Check, citing file:line:
1. Safety: can any path touch :3100, the live paperclip user, or anything outside /home/staple-test? Can rollback fail to restore the old install (e.g. moving the old `pc` directory with embedded Postgres data or config inside it, partial repoint, start failure during rollback)? Is the old install ever deleted?
2. Integrity: are SHA256SUMS, sizes and manifest headSha/ref checked before anything stops? Can a tampered or wrong artifact get installed?
3. Secrets: does anything print, log or store a token or the test-board password? Is the login file read safely?
4. Does --dry-run truly change nothing and contact nothing?
5. Does it do what the order asks, nothing more?
Don't run it against WSL or the network; don't install anything. You may run `node --test scripts/staple-test-install.test.mjs` and `bash -n`.

First read work/GH-36/STEP-2-CHECK-1.md and STEP-2-FIX-1.md and confirm each finding is fixed or properly noted. Write work/GH-36/STEP-2-CHECK-2.md: verdict PASS or FAIL on the first line, then numbered findings marked blocking or minor. Don't edit any other file. Don't commit.
