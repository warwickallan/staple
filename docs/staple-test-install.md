# Staple test installer backups

Run `scripts/staple-test-install.sh` in WSL Ubuntu-24.04 as `staple-test`. The installer snapshots the default test instance at `~/.paperclip/instances/default` while its service is stopped, before changing `~/pc`.

Each archive is written under `~/backups/` with the archive mode set to `600` and directory mode set to `700`. It contains `.env`, `config.json`, `secrets/`, the embedded PostgreSQL data directory, and `data/storage/` when that local-storage directory exists. A configured embedded database path inside the instance keeps its configured relative path in the archive. A database outside the instance is stored under `external-db/`; when restoring, extract that directory to the configured database path before starting Paperclip. External PostgreSQL, `DATABASE_URL`, ambiguous relative database paths, and environment overrides that select another config, home, instance, or secrets key file stop the install before the `pc` link changes. If the instance has no `secrets/` folder, the installer prints a WARNING that it is not backed up and continues; a `secrets/` folder that exists must still copy and verify.

Before stopping the service (both preflight before downloading and again after staging the new package), the installer estimates the backup payload with `du -sk` over `.env`, `config.json`, the configured embedded database, and optional `secrets/` and `data/storage/` when present, and checks free space with `df -Pk` on `~/backups/` (or its nearest existing ancestor directory if `~/backups/` does not exist yet). If available space is less than ~2x the estimated payload size, it refuses before stopping `:3200` or switching `~/pc`.

Before switching, the installer checks that PostgreSQL stopped, rejects symlinks and special files in the database, secrets, and optional local storage trees, creates a `.partial` archive with a restrictive umask, checks gzip integrity, compares archived files with the stopped source, and confirms the required restore files are present. A private staging directory contains only symlinks, so verification does not make another plaintext copy of the database. It renames the archive to `staple-pre-<sha>-<timestamp>-<pid>.tgz` only after those checks pass. If backup creation or verification fails after stopping the service, the existing `pc` link remains in place and the installer restarts and health-checks the old version. It retains any incomplete `.partial` archive for inspection. The newly staged package is also retained; move that exact version directory aside before retrying the same release SHA.

Retention defaults to keeping the newest `5` `staple-pre-*.tgz` archives and can be configured via `STAPLE_BACKUP_KEEP` (positive integer `>= 1`, validated upfront before stopping services). Older `staple-pre-*.tgz` archives are pruned only after the new archive passes verification and is renamed into `~/backups/`, while always protecting the newly created archive regardless of mtime or filename sort order. Incomplete `.partial` files, `.entries` files, and unrelated `.tgz` files are never deleted, and failed backup or verification runs never prune existing backups.

Run the synthetic installer checks from the WSL checkout with:

```sh
bash scripts/staple-test-backup-archive.test.sh
bash scripts/staple-test-installer-failure-fixture.test.sh
bash scripts/staple-test-installer-secrets-optional.test.sh
bash scripts/staple-test-installer-space-retention.test.sh
```
