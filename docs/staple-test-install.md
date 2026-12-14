# Staple test installer backups

Run `scripts/staple-test-install.sh` in WSL Ubuntu-24.04 as `staple-test`. The installer snapshots the default test instance at `~/.paperclip/instances/default` while its service is stopped, before changing `~/pc`.

Each archive is written under `~/backups/` with the archive mode set to `600` and directory mode set to `700`. It contains `.env`, `config.json`, `secrets/`, the embedded PostgreSQL data directory, and `data/storage/` when that local-storage directory exists. A configured embedded database path inside the instance keeps its configured relative path in the archive. A database outside the instance is stored under `external-db/`; when restoring, extract that directory to the configured database path before starting Paperclip. External PostgreSQL, `DATABASE_URL`, ambiguous relative database paths, and environment overrides that select another config, home, instance, or secrets key file stop the install before the `pc` link changes. If the instance has no `secrets/` folder, the installer prints a WARNING that it is not backed up and continues; a `secrets/` folder that exists must still copy and verify.

Before switching, the installer checks that PostgreSQL stopped, rejects symlinks and special files in the database, secrets, and optional local storage trees, creates a `.partial` archive with a restrictive umask, checks gzip integrity, compares archived files with the stopped source, and confirms the required restore files are present. A private staging directory contains only symlinks, so verification does not make another plaintext copy of the database. It renames the archive to `.tgz` only after those checks pass. If backup creation or verification fails after stopping the service, the existing `pc` link remains in place and the installer restarts and health-checks the old version. It retains any incomplete `.partial` archive for inspection. The newly staged package is also retained; move that exact version directory aside before retrying the same release SHA.

The backup does not perform the separate #23 restore and rollback drill. Keep archives until that drill's retention decision is made.

Run the synthetic installer checks from the WSL checkout with:

```sh
bash scripts/staple-test-backup-archive.test.sh
bash scripts/staple-test-installer-failure-fixture.test.sh
```
