You are the independent checker (second check) for branch gh-9-follow-ups (a different model family built it). Read AGENTS.md, work/GH-9/FOLLOW-UP-BUILD.md (the order) and work/GH-9/FOLLOW-UP-REPORT.md, then review the diff against origin/main (`git diff origin/main -- app`).

Check, citing file:line:
1. Does the change do what the order asks, and nothing more? In particular, the builder ADDED reasons to isAutomaticFollowUp (restart, provider wait, capacity retry, storage retry, max-turn retry, native replacement). Is each truly an automatic follow-up, or could classifying it as one stop real work from being retried or woken? Flag any that would be a behaviour change upstream wouldn't expect.
2. Does the inventory test actually fail when a new uncategorised reason is added, and is it robust (no false failures from test files, comments, or computed strings)?
3. Is the board-action test correct for the embedded-Postgres style of its neighbours, and would it fail without the GH-9 guard?
4. Is the ledger finding accurate?
You can't run the tests (no dependencies, no network; don't install). Read carefully.

First read work/GH-9/FOLLOW-UP-CHECK-1.md and FOLLOW-UP-FIX-1.md and confirm each finding is fixed or properly noted. The git dir may be unreadable; then compare against the files directly. Write work/GH-9/FOLLOW-UP-CHECK-2.md: verdict PASS or FAIL on the first line, then numbered findings marked blocking or minor. Don't edit any other file. Don't commit.
