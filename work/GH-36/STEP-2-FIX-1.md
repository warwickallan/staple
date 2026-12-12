# GH-36 step 2, fix 1

The independent check (work/GH-36/STEP-2-CHECK-1.md) says FAIL. Read it in full, then fix, on this branch:

- **Finding 1 (blocking):** never move a real `pc` directory automatically. If `pc` is a real directory, stop before anything is stopped, print its top-level contents, and tell Mack the one-time conversion to the link layout is a separate manual step (document that step in the report, including what to check for data, config, .env and lock files). Only proceed when `pc` is already a link into `/home/staple-test/installs/`.
- **Finding 2 (blocking):** install from a separate tarball folder (outside the project folder), as step 1 does, and accept the `resolved` forms npm actually writes. Add a test for the bare `file:name.tgz` form and for the separate-folder form.
- **Finding 3:** add an explicit, required pre-switch data backup step: before stopping, refuse unless `--backup-done` is given, and say in the report exactly what Mack should snapshot (the embedded-Postgres data dir) and why rollback can't undo migrations.
- **Finding 4:** after the switch, prove the running process is the new install (process path or version), not just that :3200 answers. Same for rollback.
- **Finding 5:** make the health wait longer (about 5 minutes) and configurable.
- **Finding 6:** add `--event push` to run selection (and accept workflow_dispatch on main if step 1 allows it).
- **Finding 8:** fix the password regex so an empty value can't capture the next line (in the new script only; leave accept.mjs and repro.mjs alone but note them), and refuse a login file that isn't mode 600.
- **Finding 10:** set the signal trap before anything can change; in rollback, don't start if stop failed, report instead.
Leave findings 7 and 9 as notes in the report.

Update the tests. You can't use WSL, the network or install anything. Commit on this branch with a clear message; if git refuses, leave the files and say so. Append a "Fix 1" section to work/GH-36/STEP-2-REPORT.md.
