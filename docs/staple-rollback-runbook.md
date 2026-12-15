# Staple rollback and roll-forward runbook (test copy)

For #23 steps 7-8. Mack runs it in WSL Ubuntu-24.04 as `staple-test`, on the test copy (:3200). Step 3 is scripted: `scripts/staple-rollback.sh` (GH-36); the same script rolls back live with `--target live` and every target flag typed out (`docs/staple-live-install.md`). Run it from the checkout in `/home/staple-test`. Steps 3 and 4 change the live test copy.

**Needs Warwick's yes on the card before step 3 (rollback) and again before step 4 (roll-forward).** Steps 0 to 2 touch nothing live. Warwick's yes is a direct yes on the card, not relayed text.

If a command fails or its check does not match, stop and go to step 6. Never improvise, and never delete.

## 0. Preconditions and "before" snapshot

```sh
RC=<40-char main SHA of the release you installed>    # the one now running
export STAPLE_TEST_LOGIN=<login file, mode 600>
H=scripts/staple-test-install.mjs; D=scripts/staple-restore-drill.mjs
I=/home/staple-test/.paperclip/instances/default
NEW=$(readlink -f ~/pc)
NEWV=$(node -p "require('$NEW/node_modules/paperclipai/package.json').version"); V=$NEWV
OLD=<the install dir you are rolling back to, under ~/installs/>
OLDV=$(node -p "require('$OLD/node_modules/paperclipai/package.json').version")
echo "$RC $NEW $NEWV $OLD $OLDV"
test -d "$OLD" && test "$OLD" != "$NEW" && echo OLD-OK
node $H health-version "$NEWV" "$STAPLE_TEST_LOGIN"; echo "exit=$?"
node $D companies http://127.0.0.1:3200 "$STAPLE_TEST_LOGIN"
stat -c '%a' $I $I/.env
# start-test.sh returns before the server is ready; a check straight after it fails with "fetch failed"
wait_version() { local end=$((SECONDS + 300)); until node $H health-version "$1" "$STAPLE_TEST_LOGIN" 2>/dev/null; do
  ((SECONDS < end)) || { node $H health-version "$1" "$STAPLE_TEST_LOGIN"; return 1; }; sleep 2; done; }
```

How you know it worked:
- `OLD-OK` prints. `OLD` and `NEW` are different, and `OLDV` and `NEWV` differ. The installer leaves the old install in place (`~/installs/<version>`) and prints it on its last line: `PASS installed <V> on :3200 from <sha>; old install retained at <OLD>`.
- `health-version` prints nothing and `exit=0`.
- `companies: N` prints. Write N on the card as the "before" count.
- `stat` prints `700` and `600`. Check presence and mode only. Never print `.env`.

## 1. Pick the archive

The installer takes the backup itself, just before it switches `~/pc` (`--backup-done` is refused). The archive holds the OLD state and is named after the release that was installed next, so it is the one with `$RC` in its name.

```sh
ls -l ~/backups/staple-pre-$RC-*.tgz ~/backups/staple-pre-$RC-*.tgz.sha256
A=<the newest staple-pre-$RC-<timestamp>-<pid>.tgz from that list>
(cd ~/backups && sha256sum -c "$(basename $A).sha256")
stat -c '%a' $A ~/backups
tar -tzf $A | grep -Fx -e .env -e config.json -e secrets/master.key
```

How you know it worked:
- Both files are listed. The archive is `-rw-------` and its `.sha256` sidecar is beside it.
- `sha256sum -c` prints `staple-pre-...tgz: OK`.
- `stat` prints `600` and `700`.
- `tar | grep` prints `.env`, `config.json` and `secrets/master.key`. The database folder (its path comes from the archived `config.json`) also holds `PG_VERSION`. Step 2 checks that.

If the archive is missing: the installer keeps only the newest 5 `staple-pre-*.tgz` (`STAPLE_BACKUP_KEEP`), and a later install may have pruned it. Do not rebuild it by hand and do not use a newer archive in its place. Stop (step 6), report it on the card, and leave the post-RC instance as it is.

## 2. Prove it restores (gate)

Run this on the archive you are about to roll back to, with :3200 still up. It touches nothing live, and it removes its scratch folder. It takes the installer lock and refuses if an install is running.

```sh
scripts/staple-restore-drill.sh --archive "$A"
```

Add `--expect-equal` only if nothing has changed on the test copy since that backup. If anything changed, which is the normal case after a release, scratch and live differ by design. Without the flag, differences are reported as `DIFF ...` lines and do not fail. With the flag, any difference is a FAIL. Write down the `compared <live> live and <M> scratch companies` line: M is the company count the rollback should end with.

The drill starts with `--no-repair`, so a missing JWT secret in the archived `.env` fails it instead of being quietly regenerated. It starts the current release (NEW) on the old data, so it proves the archive restores, not that OLD reads it. Step 3 proves that.

How you know it worked: the last line is exactly `RESTORE DRILL: PASS`. Anything else, or exit 1 or 2, stops here (step 6). Do not start step 3.

## 3. Roll back (#23 step 7) — needs Warwick's yes

Scripted (GH-36). It does exactly the manual chain below, checks OLD, the archive (mode 600, `.sha256`, `.env`, `config.json`, no `external-db/`) and `.post-` before it stops anything, and on a failure after the move it does the step 6 recovery itself:

```sh
scripts/staple-rollback.sh --rc "$RC" --archive "$A" --old "$OLD" --confirm-rollback [--plugin-dir <unpacked plugin package>]
```

`--confirm-rollback` is your statement that Warwick said yes. `--plugin-dir` relinks the plugin to OLD's own `@paperclipai/plugin-sdk` (refused before any stop if OLD has none: disable the plugin through the board API first). Its last line is `PASS rolled back to <OLDV> on :3200; post-RC instance kept at <path>`. Then run the checks under "Then:" below.

Manual chain (what the script runs):

```sh
~/stop-test.sh && test -z "$(find $I -name postmaster.pid -print -quit)" && test ! -e $I.post-$RC \
 && mv $I $I.post-$RC && (umask 077; mkdir -m 700 $I) && tar -C $I -xzpf $A --no-same-owner \
 && ln -sfn $OLD ~/pc && ~/start-test.sh \
 && wait_version "$OLDV" && node $H smoke "$STAPLE_TEST_LOGIN"
```

If `$I` is not the instance dir your `config.json` lives in, or the archive lists `external-db/`, stop: the layout is not the installer default.

Then:

```sh
readlink -f ~/pc; stat -c '%a' $I $I/.env
node $H no-login
node $D companies http://127.0.0.1:3200 "$STAPLE_TEST_LOGIN"
```

How you know it worked:
- `smoke` prints `PASS health and authenticated board API read on :3200`. `wait_version` printed nothing and the chain went on, so the running version is `OLDV`.
- `readlink` prints `$OLD`. `stat` prints `700 600`.
- `no-login` prints `PASS unauthenticated GET /api/companies refused with HTTP 401` (or 403).
- Startup doctor clean: the service log that `start-test.sh` writes has none of these strings: `PAPERCLIP_AGENT_JWT_SECRET missing`, `Secrets key file does not exist`, `Invalid key material`, `Could not read secrets key file`, `Doctor found blocking issues`. For example `grep -aE '<those strings>' <log> || echo CLEAN`.
- `companies: M`, the count from the drill's `scratch` side. The companies created after the backup are gone, so M is below the step 0 count N. If nothing was created after the backup, M equals N and this check proves nothing: say so on the card.

## 4. Roll forward (#23 step 8) — needs Warwick's yes

If the card-sync plugin is installed, it must be linked to NEW's own SDK before NEW starts, or it keeps running on OLD's. `link_sdk` does that and fails if NEW has no SDK. Without a plugin, leave `link_sdk $NEW &&` out of the chain.

```sh
P=<the unpacked plugin package, the same path as --plugin-dir>
link_sdk() { local s=$1/node_modules/@paperclipai/plugin-sdk l=$P/node_modules/@paperclipai/plugin-sdk
  test -d "$P" && test -f "$s/package.json" && mkdir -p "$(dirname "$l")" && ln -sfn "$s" "$l" && test "$(readlink -f "$l")" = "$(readlink -f "$s")"; }
~/stop-test.sh && test -z "$(find $I -name postmaster.pid -print -quit)" && test ! -e $I.rolledback \
 && mv $I $I.rolledback && mv $I.post-$RC $I && ln -sfn $NEW ~/pc && link_sdk $NEW && ~/start-test.sh \
 && wait_version "$V" && node $H no-login && node $H smoke "$STAPLE_TEST_LOGIN"
node $D companies http://127.0.0.1:3200 "$STAPLE_TEST_LOGIN"; readlink -f ~/pc; stat -c '%a' $I $I/.env
```

How you know it worked:
- `wait_version "$V"` printed nothing and the chain went on, so the RC version is running.
- `no-login` prints `PASS unauthenticated ... refused with HTTP 401` (or 403), then `smoke` prints its `PASS` line.
- `companies: N`, the same as the step 0 count. The post-backup companies are back.
- `readlink` prints `$NEW`. `stat` prints `700 600`.
- With the plugin: `readlink -f $P/node_modules/@paperclipai/plugin-sdk` is inside `$NEW`, and the plugin shows as ready.

## 5. Cleanup

Delete nothing until Warwick says so on the card. Keep:
- the archive `$A` and its `.sha256`;
- `$I.rolledback` (the restored OLD instance);
- `$I.post-$RC` if you stopped after step 3 (it holds the post-RC instance; after step 4 it is back at `$I`);
- `$OLD` and `$NEW`.

Before any later install, remember the installer prunes `staple-pre-*.tgz` beyond the newest 5. Move `$A` (and its `.sha256`) out of `~/backups/` if you want it kept.

## 6. If something fails

Stop, change nothing else, and post on the card: the step, the command, and the output. Nothing is deleted, so the instance you moved aside is the known-good state. `wait_version` is defined in step 0, `link_sdk` and `P` in step 4; leave `link_sdk` out if no plugin is installed.

- Failed in step 3 (after `mv $I $I.post-$RC`): `~/stop-test.sh; mv $I $I.failed-rollback; mv $I.post-$RC $I; ln -sfn $NEW ~/pc; link_sdk $NEW; ~/start-test.sh; wait_version "$V"`. That is back on the RC with its own data.
- Failed in step 4 (after `mv $I $I.rolledback`): `~/stop-test.sh; mv $I $I.failed-forward; mv $I.rolledback $I; ln -sfn $OLD ~/pc; link_sdk $OLD; ~/start-test.sh; wait_version "$OLDV"`. That is back on the rolled-back OLD.
- If a `mv` fails because the target exists, the earlier step left a dir behind. Do not overwrite it. Report it.
- If recovery also fails, leave the service stopped and report. Do not edit `config.json`, `.env` or `secrets/`.

## Sources

- Backup name, location, contents and checks: `scripts/staple-test-install.sh:382` (name), `:380-381` (modes), `:394-433` (stage, `tar`, required entries), `:441-452` (`.sha256`, `sha256sum -c`); `docs/staple-test-install.md`.
- Instance path and old-install retention: `scripts/staple-test-install.sh:107`, `:105-106`, `:468`. `--backup-done` refused: `:45`.
- Retention (newest 5, `STAPLE_BACKUP_KEEP`): `scripts/staple-test-install.sh:65-69`, `:230-257`.
- Free-space check (2x payload): `scripts/staple-test-install.sh:164-228`.
- `stop-test.sh` and `start-test.sh` in `$HOME`: `scripts/staple-test-install.sh:86`, `:392`, `:459`. The postmaster check: `:393`. Their logs are not in this repo.
- `health-version`, `no-login`, `smoke`: `scripts/staple-test-install.mjs:215-245` (`health-version`, `no-login`, `smoke`), `:260-262` (dispatch).
- Drill gate, `--archive`, `--expect-equal`, `--no-repair`, doctor strings, last line: `scripts/staple-restore-drill.sh:32-33`, `:133-135` (lock), `:138-163` (archive), `:258-261` (doctor strings), `:118-119`; `docs/staple-restore-drill.md`.
- `companies` count: `scripts/staple-restore-drill.mjs:318-321`, `:372`.
- Rollback and roll-forward commands: Hermes's "Corrected #23 lines" (#23 comment, 13 Dec), adjusted as above. Step 3 scripted in `scripts/staple-rollback.sh` (GH-36), fixture-tested by `scripts/staple-rollback.test.sh`.
- Why `.env` must be in the archive: `docs/lessons.md:62`.
