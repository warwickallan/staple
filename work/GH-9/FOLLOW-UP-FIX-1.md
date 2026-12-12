# GH-9 follow-ups, fix 1

The independent check (work/GH-9/FOLLOW-UP-CHECK-1.md) says FAIL. Read it in full, then fix on this branch:

1. **Blocking 1:** remove the wait/restart/replacement/storage/max-turn/native-replacement reasons you added to the follow-up list. Keep the follow-up list to true successors (the checker lists them). Put the others in a separate, named "resumption" set: classified (so the inventory test accepts them) but NOT counted as follow-ups, so `retries.ts` budgets, provider-limit waits and disposition repair behave exactly as before this branch. Add a test proving a server_restart (or storage) retry run can still be retried again within its own budget.
2. **Blocking 2:** make the inventory test also collect `reason:` string literals passed in enqueueWakeup option objects (or check at the single place wakeReason is derived, whichever is more robust), so `task_retry` and any future `{ reason: "x" }` wake are caught. Classify `task_retry` correctly. Exclude `*.fixture.ts` / `*.test-fixture.ts` from the scan.
3. **Blocking 3:** in the board-action test, mark the repair's wake request completed before expecting `escalated`, as the sibling test does.
Note the minor findings you don't fix in the report.

You can't run tests (no dependencies, no network; don't install). Commit on this branch; if git refuses, leave the files and say so. Append a "Fix 1" section to work/GH-9/FOLLOW-UP-REPORT.md.
