FAIL

# GH-36 step 2, check 2 (independent checker)

Reviewed `scripts/staple-test-install.sh`, `scripts/staple-test-install.mjs` and `scripts/staple-test-install.test.mjs`. For context I also read `work/GH-7/accept.mjs`, `work/GH-9/repro.mjs`, `scripts/staple-package.mjs`, `app/server/src/routes/health.ts` and `app/server/src/version.ts`.

Ran `node --test scripts/staple-test-install.test.mjs`: 6 of 6 pass. `bash -n` could not run, because Windows bash exits with 0xC0000142 here. I read the shell by hand and saw no syntax problem, but syntax is unchecked by tool. I did not use WSL or the network. The Fix 1 changes are still uncommitted: the report says `git add` hit `index.lock` Permission denied, and my own `git status` failed here too.

The design is much better after Fix 1. Two blocking problems remain.

## Check 1 findings

| # | Status | Evidence |
|---|---|---|
| 1 real `pc` dir moved | Fixed | `.sh:62-67` refuses a real directory, lists its top-level contents, and exits 2. This happens before any stop at `.sh:156`. `.sh:73` requires the link to resolve into `installs/`. The manual conversion is documented in the report's Fix 1 section. |
| 2 `resolved` form | Fixed | The tarballs are now in `$installs/.download-<sha>-<pid>` (`.sh:93`), separate from the project. `mjs:65` accepts any `file:` path whose last segment is the tarball name. The test covers `file:./x`, bare `file:x` and `file:../.download-tarballs/x` (`test:65-83`). |
| 3 backup | Fixed, honour system | `.sh:74-77` refuses without `--backup-done`, before `mkdir`, download and stop. The flag cannot verify that a backup exists. The report says what to snapshot and why a code rollback cannot undo migrations. |
| 4 prove running version | **Not working** (see finding 1 below) | The code is there (`mjs:100-105`, `.sh:117-126`), but it depends on a field that anonymous health calls do not return. |
| 5 health wait | Fixed | Default 300 s, set with `--health-timeout-seconds` (`.sh:13`, `:34-37`, `:117-126`). |
| 6 `--event push` | Fixed | `.sh:80`. |
| 8 password parsing, mode | Fixed | `mjs:90` uses `[ \t]*([^\r\n]+)`. `mjs:96` requires mode 600 via `login-check` (`.sh:70`). `test:87-91` covers empty values. The old regex in `accept.mjs:6` and `repro.mjs:6` is only noted in the report, as ordered. |
| 10 trap, rollback stop | Mostly fixed | The traps are set before anything changes (`.sh:24-26`). `restore_old` does not start if stop fails (`.sh:131-134`). The tee gap is finding 2 below. |
| 7, 9 | Noted in report | As ordered. |

## Findings

1. **BLOCKING: `/api/health` does not return `version` to an anonymous caller in authenticated mode, so the version proof can never succeed.**
   - `checkHealthVersion` (`mjs:100-105`) calls `/api/health` with no cookie and asserts `body.version`.
   - In `app/server/src/routes/health.ts:46-52`, `shouldExposeFullHealthDetails` returns true only when `deploymentMode !== "authenticated"` or the caller is a board or agent actor.
   - The redacted response (`health.ts:409-431`) omits `version`. Its comment says "an anonymous caller still learns liveness and nothing else".
   - The test copy has email sign-in with a board login, so it is almost certainly in authenticated mode. I could not confirm that from here.
   - Effects:
     - `wait_health "$version"` at `.sh:160` would always time out after 300 s. The script would then roll back every time, so it can never install anything.
     - The rollback check `wait_health "$old_version"` (`.sh:150`) would also fail. The old service would be running again, but the script reports "Rollback needs Mack to intervene", which is a false alarm.
     - The unit test (`test:93-97`) feeds a fake response containing `version`, so it hides this.
   - This is fail-closed, so nothing is damaged. It does stop the script doing its job, and the rollback confirmation is wrong.
   - Suggested fix:
     - Sign in with the login file, then read `/api/health` with the session cookie, which gives full details. Use this for both the forward and rollback checks.
     - Or compare the server's real process path under `$new_dir`.
     - Also keep a plain "up" check (`status: ok`) separate from the version check.
   - Add a test with a redacted response that has no `version`.

2. **BLOCKING (likely, from reading only; I could not run it): Ctrl-C or terminal hangup can kill the rollback.**
   - `.sh:97` sends all output through `exec > >(tee -a ...) 2>&1`. That `tee` is a process substitution in the same process group, so a terminal Ctrl-C (SIGINT) or hangup (SIGHUP) reaches it too, and it dies at once.
   - The script's INT trap (`.sh:25`) then runs `exit 130`, and `on_exit` calls `restore_old`. Its first line is `echo ... >&2` (`.sh:130`).
   - That write goes to a pipe with no reader, so the script gets SIGPIPE and dies. The EXIT trap was already cleared at `.sh:19`, and SIGPIPE is not ignored (`.sh:20` ignores only INT and TERM).
   - The result would be a stopped service, `pc` still pointing at the new install, and no rollback. The old install is not lost, but the main promise (any failure rolls back) is broken for the most common manual interruption. Mack can run for up to 300 s during health and several minutes for repros, so interrupting it is likely.
   - Suggested fix:
     - Start tee with its signals ignored, for example `> >(trap '' INT HUP; exec tee -a -- "$log")`.
     - Also ignore HUP and PIPE in `on_exit`, or send rollback output to `$log` or `/dev/null` directly.
   - SIGKILL cannot be caught, but that is an accepted limit.

3. **minor: SIGHUP is not trapped (`.sh:24-26`).** Bash runs the EXIT trap on SIGHUP, so this is mostly covered, but `on_exit` does not ignore HUP, so a hangup during rollback can interrupt it. Fix it together with finding 2.

4. **minor: `install-check` does not tie the installed tarballs back to the verified hashes (`mjs:55-69`).**
   - It checks only that the lockfile's `resolved` ends in the right file name under `file:`, plus the version.
   - There is no check of directory (`file:/somewhere/else/paperclipai-x.tgz` would pass) and no `integrity` comparison against the verified SHA-256.
   - The window between verify and install is tiny and same-user, so this is acceptable. Pinning the `resolved` directory to `$download` would cost little.

5. **minor: the backup gate is an honour flag (`.sh:74`).** It is documented, and nothing better can be done from inside the script.

6. **minor: `--version` runs new, verified but unreviewed code before the switch (`.sh:111`).** It happens before any stop and fails closed. Say so in the report if you want it recorded.

7. **minor: the Fix 1 files are still uncommitted** because of the `index.lock` permission error. Marley or Mack will need to commit them.

## Answers to the five questions

**1. Safety.**
- No path touches :3100 or the live user. `BASE` is fixed to `127.0.0.1:3200` (`mjs:10`), and the two repro scripts hardcode 3200 (`accept.mjs:5`, `repro.mjs:5`).
- The script enforces user `staple-test` and `HOME`, the checkout under home, the login file inside home, and the `pc` target under `installs/` (`.sh:46-49`, `:69`, `:73`).
- The only deletion is `rm -- "$pc"` (`.sh:136`, `:157`). That is a plain `rm` of a path that is a symlink, so it cannot remove a directory. The old install is never deleted.
- Rollback restores `pc` as a link to the resolved old target. Embedded Postgres data and config inside the old `pc` are no longer a risk, because the real-directory case is refused. Its failure paths are guarded: stop failure, missing target, a link that does not resolve to the old target, and start or health failure. The one real gap is finding 2.
- A partial repoint is covered: if `rm` succeeds and `ln` fails, rollback sees no `pc` and recreates it.
- `start-test.sh` and `stop-test.sh` are still unread and remain the residual risk.

**2. Integrity.**
- Everything runs before the stop at `.sh:156`: run selection from the GitHub list, then `verify` (`mjs:12-53`) and `install-check`.
- `verify` checks `headSha` and `stapleSha` against the SHA from the run list, the ref `refs/heads/main`, the event, a safe version, safe file names, the size and SHA-256 of every file including `SHA256SUMS`, the exact file inventory, and that `SHA256SUMS` equals the tarball hashes.
- A tampered or wrong artifact is rejected. The remaining trust root is the artifact's own `manifest.json`, which is acceptable because the SHA comes from the run list.

**3. Secrets.**
- Nothing prints or stores a token or the password. The helper throws only HTTP statuses and fixed messages, and the password goes only to `127.0.0.1:3200`. No token is in the script.
- The tee'd log contains no secrets.
- The login file is path-checked, mode-checked (600) and parsed without capturing the next line.
- The repro scripts still use the old regex (noted). They read the file only after `login-check` has passed.

**4. Dry-run.** Yes, it changes nothing and contacts nothing. It exits at `.sh:51-54`, after argument, user and checkout checks only. `plan` is a pure print. It runs before `mkdir`, `gh`, any stop or start, and any `pc` or login check. It does not show real state, which is acceptable.

**5. Scope.** It does what the order and Fix 1 ask. Extras are `install-check`, the `--version` check, `--backup-done`, the timeout option, and the home-path restrictions. All are reasonable tightening.

## Needed before PASS
Fix findings 1 and 2, add a test that a redacted health response without `version` is handled, then recheck. The other findings are optional.

Nothing was edited except this file. Nothing was committed.
