# GH-32: trial merge of new Paperclip releases

Read AGENTS.md, .github/workflows/staple-tests.yml and app/staple-tests.txt. `app/` is a squashed git subtree of https://github.com/paperclipai/paperclip (last subtree commit: 13372c56, v2026.1207.0). Obi (another agent) already has a script that spots releases; you build the part that tries one. Do only this job.

## Build
1. `scripts/trial-merge.mjs` (Node, no dependencies): given a release tag and an upstream URL/path, in a throwaway branch it merges that release into `app/` with `git subtree` squash and writes a JSON result plus, if clean, leaves the merged tree for testing. List every conflicted file (handle >1, renames, add/add, modify/delete). Any unexpected error must exit non-zero, never look like safe. Never push anything.
2. `.github/workflows/release-trial.yml`: daily schedule plus workflow_dispatch with an optional tag.
   - Find the newest stable (not draft/prerelease, strict version tag) Paperclip release. Stop cheaply if it isn't newer than the version in our tree, or if issue 32 already has a result from `github-actions[bot]` for that release AND this Staple commit.
   - Trial job: merge, install, server typecheck, then the listed tests.
   - Post one comment on issue 32 with a short plain line and one fenced JSON block: release, stapleCommit, result (`safe`, `needs-work`, `breaks`, or `error`), conflicts, failedTests, runUrl. Clean merge and tests pass = safe; conflicts = needs-work; clean merge but typecheck/tests fail = breaks; anything that couldn't be established (install, network, timeout, our own fault) = error, never safe or breaks.
   - SECURITY: the repo is public and the merged code is not ours yet. The trial job has `contents: read` only, `persist-credentials: false`, no secrets, no cache writes. A separate job with `issues: write` posts, runs none of the merged code, and treats the trial's output as untrusted data: validate it strictly (length, characters, known enums), so it can't inject shell, mentions or markdown. Pass values through env, never by interpolating expressions into shell. Take the tag, commit and run URL from GitHub, not from the trial's output. A workflow failure must not be able to show as safe.
   - Scheduled workflows run from main only; don't touch main.
3. Add `server/src/__tests__/heartbeat-self-wake-only.test.ts` to app/staple-tests.txt: GH-7's own tests are missing from the always-run list, so a release could break them unnoticed.
4. `scripts/trial-merge.test.mjs` (node:test), each in its own temp clone/repo with a made-up upstream: clean merge; made-up clash; modify/delete clash; missing tag; output-validation abuse. Put logic the workflow needs (choosing a release, validating, deciding the result, making the comment) in testable code.

## Limits
No network in your sandbox, so use local repos in tests. Don't commit, push, or post; Marley does that. Don't touch other app files. Keep it small.

## Finish
Run the tests. Write work/GH-32/REPORT.md, under one page: what works, how you proved it, what you didn't test.

## Format Obi's script expects (agreed 11 Dec)
release is the full tag (v2026.1207.0); stapleCommit is all 40 characters; conflicts and failedTests are lists, empty if none; runUrl points at the run in warwickallan/staple. A result `error` reads as "unreadable" to Obi's script, which is fine.
