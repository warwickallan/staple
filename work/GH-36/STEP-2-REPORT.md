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
