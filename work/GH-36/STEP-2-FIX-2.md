# GH-36 step 2, fix 2

The second check (work/GH-36/STEP-2-CHECK-2.md) says FAIL. Read it in full, then fix on this branch:

- **Finding 1 (blocking):** anonymous `/api/health` in authenticated mode returns no `version` (app/server/src/routes/health.ts). Sign in with the login file (as work/GH-7/accept.mjs does) and read `/api/health` with that session to compare the version, for both the forward and rollback checks; keep a separate plain "up" check (`status: ok`). Never log the cookie or password. Make the unit test use the redacted anonymous shape too, so it can't hide this again.
- **Finding 2 (blocking) and 3:** make rollback survive Ctrl-C, hangup and terminal loss: ignore INT/TERM/HUP while restoring, and make sure the log write can't kill it (e.g. don't depend on a tee pipe during rollback).
- **Finding 4:** tie the installed packages back to the verified tarball hashes if npm records integrity in the lockfile; otherwise note it.
- Findings 5 and 6: note in the report.

You can't use WSL, the network or install anything. Commit on this branch; if git refuses, leave the files and say so. Append a "Fix 2" section to work/GH-36/STEP-2-REPORT.md.
