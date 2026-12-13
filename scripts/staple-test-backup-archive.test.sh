#!/usr/bin/env bash
set -Eeuo pipefail

scratch=$(mktemp -d "${TMPDIR:-/tmp}/staple-backup-fixture.XXXXXX")
case "$(realpath -- "$scratch")" in /tmp/staple-backup-fixture.*) ;; *) echo 'Unexpected fixture path.' >&2; exit 1 ;; esac
trap 'rm -rf -- "$scratch"' EXIT
umask 077
instance="$scratch/instance"
database="$scratch/external-db"
backups="$scratch/backups"
stage="$scratch/stage"
mkdir -p "$instance/secrets" "$instance/data/storage" "$instance/db/base" "$database/base" "$backups" "$stage/data"
ln -s "$instance/.env" "$stage/.env"
ln -s "$instance/config.json" "$stage/config.json"
ln -s "$instance/secrets" "$stage/secrets"
ln -s "$database" "$stage/external-db"
ln -s "$instance/data/storage" "$stage/data/storage"
chmod 700 "$backups"
printf 'PAPERCLIP_INSTANCE_ID=default\n' > "$instance/.env"
printf '{"database":{"embeddedPostgresDataDir":"%s"}}\n' "$database" > "$instance/config.json"
printf 'fixture-only-key-bytes\n' > "$instance/secrets/master.key"
printf '18\n' > "$database/PG_VERSION"
printf 'fake database page\n' > "$database/base/fake"
printf 'fake attachment\n' > "$instance/data/storage/fake"
printf '18\n' > "$instance/db/PG_VERSION"
printf 'fake embedded page\n' > "$instance/db/base/fake"

archive="$backups/pre-install.tgz"
partial="$archive.partial"
archive_paths=(.env config.json secrets data/storage external-db)
export TAR_OPTIONS='--exclude=external-db/PG_VERSION'
unset TAR_OPTIONS
tar --dereference -czf "$partial" -C "$stage" "${archive_paths[@]}"
chmod 600 "$partial"
gzip -t -- "$partial"
tar --dereference -dzf "$partial" -C "$stage" "${archive_paths[@]}"
printf 'changed fixture page\n' > "$database/base/fake"
if tar --dereference -dzf "$partial" -C "$stage" "${archive_paths[@]}" >/dev/null 2>&1; then
  echo 'A changed external database file unexpectedly passed tar comparison.' >&2
  exit 1
fi
printf 'fake database page\n' > "$database/base/fake"
tar --dereference -dzf "$partial" -C "$stage" "${archive_paths[@]}"
tar -tzf "$partial" > "$scratch/archive.entries"
for entry in .env config.json secrets/master.key data/storage/fake external-db/PG_VERSION external-db/base/fake; do
  grep -Fxq -- "$entry" "$scratch/archive.entries"
done
[[ $(stat -c '%a' "$backups") == 700 ]]
[[ $(stat -c '%a' "$partial") == 600 ]]
mv -- "$partial" "$archive"

cp -- "$archive" "$scratch/corrupt.tgz"
printf 'corrupt' >> "$scratch/corrupt.tgz"
if gzip -t -- "$scratch/corrupt.tgz" >/dev/null 2>&1; then
  echo 'Corrupt archive unexpectedly passed gzip verification.' >&2
  exit 1
fi
internal_stage="$scratch/internal-stage"
mkdir -p "$internal_stage/data"
ln -sT "$instance/.env" "$internal_stage/.env"
ln -sT "$instance/config.json" "$internal_stage/config.json"
ln -sT "$instance/secrets" "$internal_stage/secrets"
ln -sT "$instance/db" "$internal_stage/db"
ln -sT "$instance/data/storage" "$internal_stage/data/storage"
internal_archive_paths=(.env config.json secrets db data/storage)
tar --dereference -czf "$backups/internal.tgz" -C "$internal_stage" "${internal_archive_paths[@]}"
chmod 600 "$backups/internal.tgz"
gzip -t -- "$backups/internal.tgz"
tar --dereference -dzf "$backups/internal.tgz" -C "$internal_stage" "${internal_archive_paths[@]}"
tar -tzf "$backups/internal.tgz" | grep -Fxq 'db/PG_VERSION'
[[ $(stat -c '%a' "$backups/internal.tgz") == 600 ]]
echo 'PASS synthetic embedded/external database archives, optional storage, owner-only modes, source comparison, and corruption rejection'
