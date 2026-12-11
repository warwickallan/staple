# GH-32 fix 1 (found by Marley)

Read BUILD.md (note its new last section) and your code, then fix only these, each with a test that fails first:

1. **Never finds a release.** `prepare` asks for `/repos/warwickallan/staple/releases`: our own repo, which has none. It must read paperclipai/paperclip. An empty or unusable release list must be an error, not a quiet stop.
2. **Our current version comes from a commit title** ("Bring in Paperclip v…"), which goes stale after the next update. Instead take the newest `git-subtree-split` for `git-subtree-dir: app` in history, and find the upstream tag whose commit matches (`git ls-remote --tags`; prefer the peeled `^{}` entry). No match = error.
3. **An `error` result stops any retry.** A network blip is then never retried for that commit. `prepare` must try again when the only earlier result is `error`; `post` must not add a second `error` comment for the same release and commit.
4. `runTrial` is untested. Test, with injected commands, that each failing stage (conflict, install, typecheck, test, timeout) gives the right result, and that a missing or tampered result can't post as safe.

Same limits: no commits, pushes or posts. Update REPORT.md.
