# GH-36 step 2 — test-copy installer

## What it does

`scripts/staple-test-install.sh` is a manual WSL Ubuntu-24.04 command for Linux user `staple-test`. It selects the newest successful `Staple package` run on `main`, or a successful run for a supplied full main SHA, from the latest 100 runs. It downloads that run's `staple-package-<sha>` artifact with WSL `gh`. The WSL user's existing `gh` authentication or `GH_TOKEN` must already be available; no credential is stored in the script.

Before stopping anything, it checks the manifest SHA and main ref, every file's size and SHA-256, the full `SHA256SUMS` list, and the artifact inventory. It installs all Staple tarballs from local files into `/home/staple-test/installs/<version>`. The scoped registry is blocked and the installed lockfile is checked for local Staple tarballs. Third-party npm dependencies may come from the registry. The install directory and old install are retained. The log is `/home/staple-test/installs/install-<sha>-<time>-<pid>.log`, beside the version folder.

It records the old `pc` target, runs `stop-test.sh`, points `pc` at the new folder, runs `start-test.sh`, waits for `http://127.0.0.1:3200/api/health`, and reads `/api/companies` using the existing test-board login. If `pc` was a directory, it first moves that entire directory to a unique `installs/legacy-...` path after stopping. A failure from the stop step onward triggers restoration of the old target, a start, and a health check; the command exits nonzero. It never addresses :3100 or the live account. All installer writes stay under `/home/staple-test`.

`--dry-run` prints the plan without contacting GitHub, writing files, stopping the service, or installing anything. `--repro` also runs `work/GH-7/accept.mjs self` and `work/GH-9/repro.mjs` on :3200 after the smoke test. Both need `STAPLE_TEST_LOGIN`, an existing file with a `password:` line for `warwick@staple.test`. GH-7 creates then archives a test company; GH-9 creates a throwaway test company and leaves it for inspection. They take several minutes because of deliberate waits. A repro failure triggers the same rollback.

## Mack's commands

Put this checkout under `/home/staple-test` (for example `/home/staple-test/staple`) so the installer, helper and optional repro scripts all run inside that home. In WSL Ubuntu-24.04, as `staple-test` with `HOME=/home/staple-test`:

```bash
cd /home/staple-test/staple
read -r -p 'Path to existing test-board login file: ' STAPLE_TEST_LOGIN
export STAPLE_TEST_LOGIN
bash scripts/staple-test-install.sh --dry-run
bash scripts/staple-test-install.sh
```

To pin a particular main commit and include both repros, replace the last command with:

```bash
bash scripts/staple-test-install.sh --repro 0123456789abcdef0123456789abcdef01234567
```

Replace that example SHA with the actual full main commit SHA. The login path entered at the prompt must be an existing file inside `/home/staple-test`. The `staple-test` user needs `gh`, `npm`, `node`, `curl`, access to its existing GitHub credentials, and executable `start-test.sh` and `stop-test.sh` in its home. The script does not set up any of these.

## Evidence and limits

`node --test scripts/staple-test-install.test.mjs` passed four tests covering matching and mismatched SHAs, main ref, tampered tarball, missing checksum, extra artifact, local package lock, and the dry-run plan. `bash -n scripts/staple-test-install.sh` passed. I did not download an artifact, install packages, run the WSL command, sign in to the test board, switch the service, run the repros, or exercise rollback on Mack's test copy. No independent agent has checked the change; it is ready for that check after a PR exists.

The commit could not be made in this sandbox: `git add` failed to create `C:/Staple/.git/worktrees/gh-36-install/index.lock` with `Permission denied`. The four new step 2 files remain untracked in the worktree. `STEP-2-BUILD.md` was already untracked and was not changed.

Mack should compare `gh7-rollback.sh` with this script's assumptions about `pc` (directory versus link), whether moving the legacy directory affects embedded Postgres or other mutable paths, the stop/start commands and user-systemd environment, the :3200 health timeout, and the exact test-board login file. If the old script handles any extra service state, carry that handling into the manual test before switching. The script deliberately refuses a pre-existing `<version>` folder and a `pc` target outside `/home/staple-test`.

## Fix 1

This section supersedes the earlier description of moving a real `pc` directory and the earlier run commands. The installer now refuses a real `/home/staple-test/pc` before stopping anything and prints its top-level contents. It proceeds only when `pc` is already a link into `/home/staple-test/installs/`. The one-time conversion is a separate manual job for Mack: inspect the contents of `pc`, the service working directory, and `start-test.sh`/`stop-test.sh`; identify any embedded-Postgres data, other data, config, `.env`, pid, and lock files under `pc` or paths that resolve through it. Establish independent, stable locations for mutable state before conversion. Take a consistent database backup, stop the test service, move the old install to a retained folder under `installs`, create `pc` as a link to that folder, start the service, and check the board and database before using this installer. Do not convert by blindly moving `pc`: Mack must verify the data and service paths first. Compare these steps with `gh7-rollback.sh`.

Before **each** real installer run, Mack must take and verify a consistent snapshot or database-aware backup of the **embedded-Postgres data directory**, including the whole cluster. The default is `/home/staple-test/.paperclip/instances/default/db`; if `PAPERCLIP_HOME`, `PAPERCLIP_INSTANCE_ID`, or `database.embeddedPostgresDataDir` in the test instance's config changes it, snapshot the resolved directory actually used by `start-test.sh` instead. A live file copy is not necessarily consistent. The script requires `--backup-done` before any stop. Repointing code to the old install cannot undo database migrations made by the new version; restoring data would be a separate, manual recovery step.

After Mack completes the conversion and backup, the commands are:

```bash
cd /home/staple-test/staple
read -r -p 'Path to existing test-board login file (mode 600): ' STAPLE_TEST_LOGIN
export STAPLE_TEST_LOGIN
bash scripts/staple-test-install.sh --dry-run
bash scripts/staple-test-install.sh --backup-done
```

For a pinned push build plus both repros, use `bash scripts/staple-test-install.sh --backup-done --repro 0123456789abcdef0123456789abcdef01234567`, replacing the example SHA with the full main SHA. `--health-timeout-seconds N` changes the default 300-second wait for both the new version and rollback. The installer selects successful **push** runs on main. It leaves the downloaded tarballs in a separate `.download-<sha>-<pid>` directory beside the version install, and checks the lockfile's local `file:` tarball entries. Health must report the expected package version after the switch and the old package version after rollback. A failed rollback stop leaves the service and `pc` untouched for Mack to inspect; it does not start another process. The login file must have mode 600, and an empty `password:` line is rejected.

Finding 7 remains open for Mack's first manual run: `npm install --ignore-scripts` could prevent a native or binary package from preparing itself. Finding 9 remains: rollback records the resolved old target, so an intermediate link in a `pc` link chain is flattened. The password regex in `work/GH-7/accept.mjs` and `work/GH-9/repro.mjs` still has the empty-value issue; this fix changes only the new installer helper. Failed artifact verification can leave its `.download-...` directory; `gh` and `npm` still have no explicit runtime limit.

Local evidence for Fix 1: `node --test scripts/staple-test-install.test.mjs` passed 6 of 6, including bare `file:name.tgz`, a separate tarball folder, empty password rejection, and health version mismatch. `bash -n scripts/staple-test-install.sh` and `git diff --check` passed. The WSL test copy, artifact download, npm install, backup, switch, smoke, repros, and rollback were not run here. This is a local fix awaiting independent checking; it is not marked verified.

The Fix 1 commit could not be made: `git add` failed to create `C:/Staple/.git/worktrees/gh-36-install/index.lock` with `Permission denied`. The four modified files remain in the worktree, unstaged. Nothing was pushed.

## Fix 2

The health wait now makes a separate anonymous `/api/health` request and requires `status: ok`. It then signs in as `warwick@staple.test` using the existing mode-600 login file and reads `/api/health` with that board session to compare `version`. The same check runs after the forward switch and after rollback. Neither password nor session cookie is printed or logged. The smoke check also uses the separate liveness check and the shared sign-in helper.

The installer now traps INT, TERM and HUP. On a failed switch, the exit handler ignores those signals and PIPE while restoring the old install. It disables `errexit` for rollback so a failed log write cannot abort restoration. Output goes directly to the regular log file, without a `tee` process or pipe that can disappear on Ctrl-C or terminal loss. The log path is printed before redirecting output. SIGKILL, machine failure and failures in the service stop/start commands remain outside this signal protection.

`install-check` reads the local tarball named by each installed Staple lockfile entry and compares its SHA-256 with the previously verified artifact manifest. When npm records `integrity`, it checks the recorded SHA-256, SHA-384 or SHA-512 digest against those same bytes; a mismatch fails the install before the service stop. If npm omits `integrity`, the command prints a note and still requires the manifest SHA-256 match. A test covers both forms and tampering. This does not prove that files already unpacked under `node_modules` match the tarball; the install command and package version checks remain the evidence for that step.

Finding 5 remains: `--backup-done` is Mack's assertion, not a machine-verifiable backup check. Finding 6 remains: the verified but unreviewed new package's `--version` command runs before the switch, and failure stops the install before the old service is touched.

Local evidence: `node --test scripts/staple-test-install.test.mjs` passed 6 of 6, including an anonymous health response with no `version` followed by an authenticated version read, a version mismatch, a non-ok liveness response, integrity mismatch, and tarball SHA-256 mismatch. `bash -n scripts/staple-test-install.sh` and `git diff --check` passed. I did not use WSL or the network, install packages, access the test board, exercise terminal signals against the real service, switch installs, run the repros, or exercise rollback on Mack's machine. This is a local fix awaiting independent checking, not a verification claim.

The Fix 2 commit could not be made: `git add` failed to create `C:/Staple/.git/worktrees/gh-36-install/index.lock` with `Permission denied`. The four changed files remain unstaged in this worktree. Nothing was pushed.
