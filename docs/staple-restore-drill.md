# Staple restore drill

`scripts/staple-restore-drill.sh` proves, in one command, that a backup restores into a separate scratch instance that matches the test copy. It never touches the live copy: no stop, no start, no write, no `pc` change, no use of the live ports (3200 and 3100, plus the live config's server and Postgres ports). Mack runs it in WSL Ubuntu-24.04 as `staple-test`, with `STAPLE_TEST_LOGIN` set as for the installer.

```sh
scripts/staple-restore-drill.sh                      # newest ~/backups/staple-pre-*.tgz
scripts/staple-restore-drill.sh --archive PATH       # a named archive
scripts/staple-restore-drill.sh --expect-equal       # any scratch/live difference is a FAIL
```

Other flags: `--live-url URL` (loopback only, default `http://127.0.0.1:3200`), `--ports SERVER,PG` (force scratch ports; still refused if they collide with a live or reserved port), `--health-timeout-seconds N` (default 120). Exit 0 on PASS, 1 on FAIL, 2 for a usage or environment error. The last line is `RESTORE DRILL: PASS` or `RESTORE DRILL: FAIL`.

## What it does

1. Takes the installer's lock first (see step 2), then picks the archive, prints its name and sha256, and checks gzip integrity and the required entries (`.env`, `config.json`, `secrets/master.key` when `secrets/` is present, `<db>/PG_VERSION`). A bad or missing archive, or one with a symlink or hardlink entry, fails before anything is extracted; scratch is re-checked for links after extraction.
2. Takes the installer's lock (`~/.staple-test-install.lock`, non-blocking). If an install is running it refuses.
3. Extracts into `~/restore-drill-XXXXXX` (mode 700). Needs free space of at least 3 times the archive size. Confirms the archive's sha256 is unchanged, `PG_VERSION` exists, `.env` is mode 600 and there is no `postmaster.pid`.
4. Rewrites the scratch `config.json`: every path into the live instance dir is re-pointed into scratch, the database, log, storage, backup and secrets-key paths are made explicit, and `server.port` and `database.embeddedPostgresPort` get free ports that are not live or reserved. It refuses if any string still contains the live instance dir. Before the rewrite it also refuses an archive config that is not `embedded-postgres` or has a `connectionString`, and an archive `.env` that sets `DATABASE_URL`, `PAPERCLIP_CONFIG`, `PAPERCLIP_HOME`, `PAPERCLIP_INSTANCE_ID` or `PAPERCLIP_SECRETS_MASTER_KEY_FILE`, or any value naming the live instance or live `.paperclip` (messages name the key, never the value).
5. Starts the installed release (`node ~/pc/node_modules/paperclipai/dist/index.js run --config <scratch>/config.json --no-repair --yes`) with `PAPERCLIP_CONFIG`, `PORT`, `HOST=127.0.0.1` and `HOME`/`PAPERCLIP_HOME` inside scratch, logging to `<scratch>/drill.log`. `--no-repair` matters: with repair on, a missing `.env` JWT secret would be quietly regenerated and hide the very gap the drill exists to find.
6. Hard checks (FAIL): healthy within the timeout; no startup-doctor error in `drill.log` (missing JWT secret, missing or invalid secrets key, "Doctor found blocking issues"); an unauthenticated `GET /api/companies` returns 401 or 403; at least one company. Then it compares scratch with live through read-only GETs after a board login: company count, per-company issue counts and 3 sample cards each (id, identifier, title, status). Differences are reported as `DIFF` lines; with `--expect-equal` they fail.
7. Always tears down (EXIT, INT, TERM): stops the scratch server; stops scratch Postgres only if `<db>/postmaster.pid` names a process whose `-D` data dir is inside scratch; confirms both scratch ports are closed; removes the scratch dir (path-guarded).

The script prints no secrets: it never prints `.env`, config values or log text, only fixed messages, ids and counts.

## Scratch .env rules

Paperclip loads the instance `.env` with `dotenv` (`app/cli/src/config/env.ts:61`, `app/server/src/config.ts:40`), not Node's `util.parseEnv`. The drill therefore validates what Paperclip actually sees: it loads the **release's own dotenv** (`createRequire` anchored at `<pc>/node_modules/paperclipai/package.json`, falling back to the release's `@paperclipai/server`; `app/cli/package.json:65` and `app/server/package.json:103` both depend on `dotenv ^17.4.2`), requires the resolved file to lie inside the release dir, runs `dotenv.parse` on the scratch `.env` and applies the denied-key and path checks to the parsed keys and values. The release dir is passed by the script as `--release-dir "$pc"`. If dotenv cannot be loaded the drill refuses (`cannot load the release's dotenv to validate .env`), it never skips this check. A strict grammar stays as a second layer and a file is refused if either layer refuses. The strict layer strips a leading BOM, splits lines on CRLF, CR or LF, and accepts only blank lines, `#` comments and `[export ]KEY=value` (one space after `export`, no whitespace before the key or around `=`). Any other line, or an unterminated quote, refuses the whole file as "line N not understood" (never the content). Then it refuses the denied keys, any value naming the live instance, and any path value outside scratch: a key ending `_DIR`, `_PATH`, `_FILE`, `_HOME` or `_ROOT`, or any value containing `/` or `\`, or starting with `~` or `.`, is resolved (`~` to the drill home, relative against the scratch dir) and must lie inside scratch. Errors name the key only.

Paperclip itself writes two keys into the instance `.env`: `PAPERCLIP_AGENT_JWT_SECRET` and `PAPERCLIP_TOOL_ACTION_SIGNING_SECRET` (`app/cli/src/config/env.ts:79-117`). There is deliberately no key allowlist: the instance `.env` can hold any `PAPERCLIP_*` key (`env.ts:10, 36-42`, and the worktree path at `worktree.ts:2516`), so unknown keys with plain (non-path) values are allowed.

## Pinned environment

Paperclip loads `.env` with `override: false`, so a variable already in the process environment wins over the `.env`, while a variable that is merely unset is filled from it. Before starting the scratch server the script therefore exports a safe scratch value for each sensitive key (the same list is commented, with file:line, in `scripts/staple-restore-drill.sh`; paths below are under `app/`):

| Key | Pinned to | Why it is safe |
| --- | --- | --- |
| `DATABASE_URL`, `DATABASE_MIGRATION_URL` | empty | `server/src/config.ts:180,389` use `??` so `""` is kept; `server/src/index.ts:543` tests truthiness, so empty means embedded Postgres from `config.json` |
| `PAPERCLIP_HOME` | `<scratch>/h/.paperclip` | `packages/shared/src/home-paths.ts:17` |
| `PAPERCLIP_CONFIG` | `<scratch>/config.json` | `cli/src/commands/run.ts:63`, `cli/src/config/store.ts:36` |
| `PAPERCLIP_INSTANCE_ID` | `default` | `home-paths.ts:23` |
| `PAPERCLIP_STORAGE_LOCAL_DIR`, `PAPERCLIP_STORAGE_PROVIDER` | `<scratch>/data/storage`, `local_disk` | `server/src/storage/config.ts:22-28` use `??`, so empty would be used as-is |
| `PAPERCLIP_DB_BACKUP_DIR` | `<scratch>/data/backups` | `server/src/config.ts:295` uses `??` |
| `PAPERCLIP_DB_BACKUP_ALERT_FILE` | `<scratch>/data/health/db-backup-to-s3.failure` | `server/src/index.ts:965` (`||`); real path equal to the default |
| `PAPERCLIP_SECRETS_MASTER_KEY_FILE` | `<scratch>/secrets/master.key` | `server/src/config.ts:435`, `cli/src/config/secrets-key.ts:26` |
| `PAPERCLIP_SECRETS_MASTER_KEY` | empty | `cli/src/config/secrets-key.ts:21`, `server/src/secrets/local-encrypted-provider.ts:136` trim and test length, so empty falls through to the key file |
| `PAPERCLIP_SECRETS_PROVIDER` | `local_encrypted` | `server/src/config.ts:168-174` |
| `PAPERCLIP_RUNNER_STATE_DIR` | `<scratch>/h/.paperclip/instances/default/runtime/paperclip-runner` | `server/src/services/native-runtime/native-harness-backup-stamp.ts:21` uses `??` |
| `PAPERCLIP_CONTEXT` | `<scratch>/h/.paperclip/context.json` | `cli/src/client/context.ts:46` |
| `PAPERCLIP_PG_DUMP_PATH`, `PAPERCLIP_PSQL_PATH` | empty | `packages/db/src/backup-lib.ts:332,363` use `||`, so empty falls through to plain `pg_dump` / `psql` |
| `PAPERCLIP_WORKTREES_DIR` | empty | `server/src/services/workspace-instance-cleanup.ts:239` uses `||`, falling through to `$HOME/.paperclip-worktrees` (inside scratch) |

There is no env key for the log dir; it comes only from `config.json` (`logging.logDir`), which the drill re-points into scratch. `PAPERCLIP_AGENT_JWT_SECRET` is deliberately not pinned: the `.env` must supply it, that gap is what the drill exists to find. Non-path keys such as the public URL are still unset rather than pinned. The `.env` check above remains the guard for any path key not in this table.

## Not covered

The live rollback and roll-forward (#23 checklist steps 7-8) stay manual and Warwick-gated. This drill does not replace them.

## Tests

```sh
bash scripts/staple-restore-drill.test.sh          # WSL or Linux (needs flock and /proc); /tmp fixtures only
node --test scripts/staple-restore-drill.test.mjs  # config rewrite, port picking, comparison
node --test scripts/staple-restore-drill-env.test.mjs  # strict .env grammar, paths inside scratch
bash scripts/staple-restore-drill-safety.test.sh   # refusals: external DB, risky .env, archive links
node --test scripts/staple-restore-drill-safety.test.mjs
node --test scripts/staple-restore-drill-dotenv.test.mjs  # validation with the release's dotenv (DRILL_TEST_DOTENV=<path to a real dotenv> adds the real-module cases)
bash scripts/staple-restore-drill-pin.test.sh     # pinned env, fail-closed dotenv, bypass refusals through the whole script
```

The shell test uses a synthetic home, a tar-built archive and a fake HTTP server in place of Paperclip, so it proves the drill's own logic, not the real embedded Postgres, the real `paperclipai` start or the real board login. Those are proven by the first real run (#23 R7).
