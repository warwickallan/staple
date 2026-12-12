PASS

# GH-36 step 2, check 3 (independent checker, Claude; builder was Codex)

Reviewed `scripts/staple-test-install.sh`, `scripts/staple-test-install.mjs`, `scripts/staple-test-install.test.mjs`, the order, checks 1 and 2, fixes 1 and 2 and the report. For context I read `app/server/src/routes/health.ts`, `app/server/src/version.ts`, `app/server/src/auth/better-auth.ts`, `work/GH-7/accept.mjs` and `work/GH-9/repro.mjs`.

Ran: `node --test scripts/staple-test-install.test.mjs` passed 6 of 6. `bash -n scripts/staple-test-install.sh` passed (the shell works here this time). I did not run the script, use WSL or the network, or install anything. Nothing is committed and no other file was edited.

No blocking findings. The findings below are minor and should be read by Mack before the first run.

## Earlier findings: status

| Finding | Status | Evidence |
|---|---|---|
| Check 1 #1, real `pc` directory moved | Fixed | `.sh:64-69` refuses a real directory, lists its contents, exits 2 before any stop. `.sh:74-75` requires the link to resolve into `installs/`. |
| Check 1 #2, `resolved` form | Fixed | Tarballs are in `$installs/.download-<sha>-<pid>` (`.sh:95-97`). `mjs:65` accepts any `file:` path whose last segment is the tarball name. Tests cover bare, `./` and `../` forms. |
| Check 1 #3, backup | Fixed (honour flag) | `.sh:76-79` refuses without `--backup-done`, before download or stop. It cannot verify a backup exists. The report names the data dir and says why. |
| Check 1 #4, prove running version | Fixed | See check 5 below. |
| Check 1 #5, #6, #8, #10 | Fixed | `.sh:13,36-39` (timeout), `.sh:82` (`--event push`), `mjs:100-109` and `.sh:72` (password regex, mode 600), traps at `.sh:25-28` before anything changes, no start after a failed stop `.sh:134-137`. |
| Check 1 #7, #9 | Noted in report | As ordered. |
| Check 2 #1, anonymous health has no `version` | Fixed | See check 5 below. |
| Check 2 #2, #3, rollback killed by Ctrl-C or hangup | Fixed | `.sh:20` ignores INT, TERM, HUP and PIPE inside `on_exit`. `.sh:100` writes to a plain file (`exec >> "$log"`), with no tee or pipe. `.sh:21` turns off errexit for rollback. |
| Check 2 #4, installed packages vs verified hashes | Fixed | `mjs:66-76` reads the tarball the lockfile points at, compares its SHA-256 to the verified manifest, and compares lockfile `integrity` where present. Tested, including tamper. |
| Check 2 #5, #6 | Noted in report | |

## Re-check of the six points

**1. Safety.**
- :3100 and the live user: neither is referenced in any of the three files (grep for `3100` and `paperclip` as a user found nothing). `BASE` is fixed at `http://127.0.0.1:3200` (`mjs:10`). Both repro scripts hardcode :3200 (`accept.mjs:5`, `repro.mjs:5`).
- Confined to /home/staple-test: the user and HOME check (`.sh:48-50`), the checkout under home (`.sh:51`), the login file resolved inside home (`.sh:71`), `installs` not a symlink (`.sh:73`), and the `pc` target resolved under `installs/` (`.sh:74-75`). All writes go to `$installs`, `$new_dir`, `$log` or `$pc`. npm's cache is under `$HOME`.
- Old install never deleted: the only removals are `rm -- "$pc"` at `.sh:139` and `.sh:160`, a plain `rm` of a symlink, so a directory cannot be removed.
- Rollback: `switch_started=true` is set at `.sh:158`, before the stop at `.sh:159`, so every point from the stop onward is covered. The cases covered are a failed stop, a crash between `rm` and `ln` (`.sh:141` recreates the link), a failed start, health, smoke or repro, and INT, TERM and HUP via the traps (`.sh:25-28`). During rollback the signals are ignored (`.sh:20`) and output goes to a regular file, so SIGPIPE and a lost terminal cannot stop it. It refuses to start if `pc` does not resolve to the old target (`.sh:146-149`).
- Residual: SIGKILL and machine loss cannot be caught (accepted). `start-test.sh` and `stop-test.sh` are unread. See minor 1.

**2. Artifact checks before anything stops.** Select run (`.sh:82-93`), download (`.sh:102`), `verify` (`.sh:103`), local-only install (`.sh:112`), `install-check` (`.sh:113`), the new `--version` (`.sh:114`) and the old version read (`.sh:116-117`) all run before `switch_started=true` and the first stop (`.sh:158-159`). `verifyArtifact` (`mjs:12-53`) checks headSha and stapleSha against the SHA from the run list, the main ref, the event, a safe version, safe file names, the size and SHA-256 of every file including `SHA256SUMS`, the exact file inventory, and that `SHA256SUMS` matches the tarball hashes. A failure exits under `set -e` with `switch_started` still false, so there is no rollback and nothing has been touched.

**3. Secrets.** Nothing prints, logs or stores a token, cookie or password.
- The password is read in memory only (`mjs:106-109`) and sent only to 127.0.0.1:3200 (`mjs:119-122`). The cookie is held in a variable and sent as a header (`mjs:125,133`). Error messages carry only HTTP status codes and fixed text (`mjs:124,126,134,137`).
- `.sh:123` discards output from the retry loop. The log gets only the final error message.
- No token is in the script; `gh` uses its own existing authentication.
- `accept.mjs` and `repro.mjs` print no key, token or cookie (grep found none). The error body, truncated to 300 characters, is printed only on a non-2xx response.

**4. `--dry-run`.** It exits at `.sh:53-56`, after the argument, user and checkout checks. It calls only `node helper plan`, a pure print (`mjs:82-98`). It runs before the tool, `pc`, login, `mkdir`, `gh`, `npm`, stop and start steps, and before the log is opened. It changes and contacts nothing.

**5. Signed-in version check.** `health.ts:46-50` returns full details, including `version: serverVersion` (`health.ts:436`), only when the deployment is not authenticated or the actor is a board or agent. Otherwise it returns the redacted body, which has no `version` (`health.ts:409-431`). `checkHealthVersion` (`mjs:130-138`) first checks anonymous liveness (`status: ok`), then signs in as the board user, then reads `/api/health` with that cookie and compares `body.version`. That matches what an authenticated board session gets. The test (`test:93-97`) uses the redacted shape for the anonymous call and returns `version` only when a cookie is present, so it can no longer hide the problem. It also covers version mismatch and a non-ok status.
- `serverVersion` for a packaged install is the server package's `package.json` version (`version.ts`, `isPackagedInstall`). `install-check` forces every Staple package to the manifest version (`mjs:64`), so it matches. See minor 2 for the old-version side.

**6. Scope.** It does what the order asks. Extras (the `--backup-done` gate, the refusal of a real `pc` directory, the mode-600 login check, `install-check`, the `--version` pre-check, the timeout flag) all came from checks 1 and 2 or are fail-closed tightening. Nothing else is added.

## Minor findings

1. **minor: rollback depends on `stop-test.sh` succeeding when nothing is running (`.sh:134-137`).** If the new version's start fails outright (for example `systemd-run` errors, or a Ctrl-C kills `start-test.sh` halfway), the unit may not exist, and `stop-test.sh` may return non-zero. The script then returns 1 and leaves `pc` pointing at the new install, with the service down. It is documented behaviour ("Mack must intervene") and safe, because nothing is deleted. A safer variant would still repoint `pc` back to the old target, without starting, when the stop fails. It depends on how `stop-test.sh` behaves, which is unread. Mack should check that against `gh7-rollback.sh`.
2. **minor: the version proof for a rollback may false-alarm.** `old_version` is read from the old `paperclipai/package.json` (`.sh:116`), while the running server reports its own `serverVersion`. If an older install's server package version differs from its `paperclipai` package version, `wait_health "$old_version"` (`.sh:153`) fails and prints "needs Mack to intervene" although the old service is up. It is fail-safe and only a wrong alarm.
3. **minor: possible spurious rollback from sign-in rate limiting.** Auth rate limiting is enabled in authenticated mode (`better-auth.ts:83-90`). With better-auth's usual sign-in rule of about 3 per 10 s (not verified here), `wait_health` (1 sign-in), `smoke` (1) and the first repro (1) can run within seconds of each other. A fourth, or repeated version-mismatch retries every 2 s, could return 429 and cause a rollback. Reusing one cookie, or a short sleep before the repros, would avoid it.
4. **minor: the terminal is silent after the log opens (`.sh:100`).** Everything after the "Installer log:" line, including the final PASS (`.sh:170`) and failure messages, goes only to the log. Mack gets just an exit status. Say so in the commands, or print PASS or FAIL to the terminal after rollback.
5. **minor: ignored signals are inherited (`.sh:20`).** If `start-test.sh` starts the service as a direct child rather than through `systemd-run`, that service would inherit ignored INT, TERM and HUP during a rollback start. The order says it uses `systemd-run --user`, where the service is not our child, so this is probably moot. Worth one look when reading `start-test.sh`.
6. **minor: the unit tests cover only the helper.** Signal handling, rollback ordering and the shell flow are checked by reading plus `bash -n`. The report says so and says Mack's first run is the real test.
7. **minor, already noted in the report:** `--backup-done` is an honour flag; `--ignore-scripts` may break a native package on first run (`.sh:112`); `--version` runs verified but unreviewed new code before the switch (`.sh:114`); `gh` and `npm` have no run time limit; a failed verify leaves `.download-<sha>-<pid>`; `workflow_dispatch` runs on main are not selected (`.sh:82`); `accept.mjs` and `repro.mjs` keep the old password regex; the Fix 1 and 2 changes were uncommitted at the time of writing (the report says `git add` hit `index.lock` Permission denied).

## Needed before it goes to Mack
Nothing blocking. Ask Mack to compare minor 1, 2 and 5 against `gh7-rollback.sh`, `start-test.sh` and `stop-test.sh` before the first real run, and to take the database backup first.
