# GH-36 FIX-1

The independent check passed this (work/GH-36/CHECK-1.md), with minor points. Fix these five, because step 2 will rely on them, and change nothing else:

1. **Record where a build came from.** Add `event`, `ref` and `headSha` (from GitHub's context, passed through env) to manifest.json. Step 2 will only install artifacts from push-to-main runs, so make that unambiguous.
2. **Valid version always.** Use `-staple.g<sha12>`, so the identifier is never purely numeric with a leading zero.
3. **Triggers.** Add `scripts/staple-package*.mjs` to the pull_request paths.
4. **Stricter install check.** Scan every lockfile key ending in `node_modules/paperclipai` or `node_modules/@paperclipai/<name>`, nested included, and require each to resolve to one of our tarballs.
5. **Map by name.** Map packed results by package name, not by input order.

Update the helper's tests to cover 2, 4 and 5. Same limits as BUILD.md. Add a "FIX-1" section to work/GH-36/REPORT.md, under 120 words.
