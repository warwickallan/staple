# Staple live install (GH-36, part of #36)

How a tested release goes onto live :3100. Mack runs every step in WSL Ubuntu-24.04 as `paperclip` (HOME `/home/paperclip`), from a Staple checkout inside `/home/paperclip`. A release goes live only after it passes its test-copy checks and independent verification, and Warwick, GPT or Crumpet says yes to it (see `AGENTS.md`). A rollback needs the same yes, even if live is down. If it would lose work written since the install, that is destructive, so the yes must come from Warwick. Each step that stops or starts the service is its own step: check health and login before the next one.

The same scripts run the :3200 test copy with no target flags. On live, every run names its target: `--target live` with `--user`, `--home` and `--port` (and, for the installer and rollback, `--key-file`, `--start-script` and `--stop-script`) typed out. Port 3200 is refused for live, and a target-changing flag without `--target live` is refused, so a live command can't fall back to test defaults and a test command can't reach live.

```sh
L="--target live --user paperclip --home /home/paperclip --port 3100"
RC=<40-char main SHA of the release>           # RC1: ff634a738fdb98f469728ae07bd0db434fc36fef
KEY=<deploy board API key file inside /home/paperclip, mode 600>   # minted for the deploy, revoked after; live never takes a password (--login is refused on live)
H="env STAPLE_INSTALL_BASE=http://127.0.0.1:3100 STAPLE_BOARD_AUTH=key STAPLE_INSTALL_TARGET=live node scripts/staple-test-install.mjs"   # direct helper calls: key auth, live target
```

## 0. Read-only dry run (changes nothing)

```sh
scripts/staple-legacy-to-pc.sh --dry-run $L
scripts/staple-test-install.sh --dry-run $L --key-file "$KEY" \
  --start-script /home/paperclip/staple-start.sh --stop-script /home/paperclip/staple-stop.sh "$RC"
```

Expected:
- The conversion prints `Target: live (paperclip, /home/paperclip, :3100, paperclipai.service) DRY RUN: nothing will change`, then `Upstream install: /home/paperclip/.paperclip/cli/installs/npm/2026.1207.0 (paperclipai 2026.1207.0)`, then `would:` lines for: create `/home/paperclip/installs`, hard-link copy to `/home/paperclip/installs/legacy-2026.1207.0`, link `/home/paperclip/pc`, create and write the drop-in `.../paperclipai.service.d/30-staple-pc.conf`, write `staple-start.sh` and `staple-stop.sh`, and `systemctl --user daemon-reload (no restart)`. The last line is `DRY RUN: 7 change(s) would be made; nothing changed.` (7 on live, which has no `~/installs` yet; the :3200 proof, which had one, listed 6).
- The installer prints `Target: live (paperclip, /home/paperclip, :3100)` and a plan that names `:3100` and never `:3200` or `staple-test`.
- Isolation check: `ls -la /home/paperclip` and `systemctl --user cat paperclipai.service` are unchanged; `ss -ltn` still shows 3100 and 54329 listening.

## 1. Convert (no restart)

Back up first, as for any change. Then `scripts/staple-legacy-to-pc.sh $L`. Its last line is `PASS converted (<n> change(s)). The running service is untouched: ...`. It never runs the CLI and never touches `~/.paperclip/cli` or the `~/.local/bin/paperclipai` shim (4 Dec lesson). A second run prints `PASS already converted; nothing changed.` Undo: remove `30-staple-pc.conf`, `systemctl --user daemon-reload`, restart.

## 2. Restart onto ~/pc (its own step)

`~/staple-stop.sh && ~/staple-start.sh`, then health and login with the key: `$H health-version 2026.1207.0 "$KEY"`, `$H no-login`, `$H smoke "$KEY"`. (`STAPLE_BOARD_AUTH=key` sends the key as a Bearer header; `STAPLE_INSTALL_TARGET=live` makes the helper refuse any password sign-in.) The program is the same 2026.1207.0, now started from `~/pc`.

## 3. Install the change

There are no releases: each change goes live by itself. Most go on with `scripts/staple-swap.mjs`. This full installer is for what that one can't place (packages, a database change, skills the app ships).

On live, either one first runs `node scripts/programme.mjs may-go-live "$RC" --live <the commit running now>` and stops, changing nothing, unless the change is checked, tested and, where it needs one, has its yes. If it refuses, tell Marley; don't work round it. Live has no `gh`, so give the full installer's check a short-lived, read-only GitHub App token on stdin: `<token source> | bash scripts/staple-test-install.sh --target live ... --github-token-stdin <RC>` (GH-249). The installer says which route it used. The token goes only into the check's environment, through `scripts/gh-read.mjs`, which makes GET requests to this repo and nothing else; it is never an argument, a file or output. Without a token the check falls back to GitHub's 60 reads an hour, which a check outruns.

A careful change is tried on the test copy first, at the exact commit going live. Whoever tried it, never its builder, says so in a comment on the PR: `Tested: <who>, <YYYY-MM-DD HH:MMZ>, for <full commit>`.

When a change needs a yes, `programme.mjs pr <PR>` prints the question. Marley asks it in the Staple App, as plainly as possible, keeping in the PR's number, "go live" and what it changes: the check looks for those, not for a fixed form. If Warwick answers in a chat, use its verified `go live` decision, and start **What it covers** with the printed line, for example `PR 628 goes on the live Staple board. It changes who can do what.` A direct yes from GPT or Crumpet goes in a comment on the PR: `Yes: <GPT|Crumpet>, <where>, <YYYY-MM-DD HH:MMZ>, for PR 628: who can do what`. The yes belongs to that PR and what it names, so joining main in doesn't ask again, and a new kind of change does. The check stops for a later refusal, an unclear answer or a conditional yes, and says where it found it.

Set `STAPLE_RELEASE_COMPANY_ID` to the Staple company ID, `STAPLE_RELEASE_REQUESTER_ID` to the seat that asks these questions, and `STAPLE_RELEASE_WARWICK_ID` to Warwick's board user ID. Mack uses the installer's existing board credential, or sets `STAPLE_RELEASE_BOARD_KEY_FILE` to another credential belonging to the installer that can see the question. Only a credential for the asking seat can take that question back. If Mack's installer sees the question still waiting after a yes elsewhere, it names it and goes ahead on the verified yes. The HP's installed decisions reader uses `DECISIONS_DIR` when set, otherwise the Vault's `Decisions` folder.

```sh
scripts/staple-test-install.sh $L --key-file "$KEY" \
  --start-script /home/paperclip/staple-start.sh --stop-script /home/paperclip/staple-stop.sh "$RC"
```

Before it stops live, it checks that live would come back up (GH-337): that the service would start the version in `~/pc`, and that the program's own start-up checks (`paperclipai doctor`, which `run` obeys) pass for the new version and for the one it would go back to. If any of them would refuse, it stops there, says why on the terminal, and live keeps running. On the test copy the same check only reports. A folder left by a failed attempt is refused with the command that moves it aside.

It backs up the whole instance first (`.env`, `config.json`, `secrets/`, the embedded database and `data/storage/`), verified, mode 600 with a `.sha256`, into `~/backups/staple-pre-$RC-*.tgz`, then switches `~/pc`, starts, and checks health, unauthenticated refusal and an authenticated board read. Last line: `PASS installed <V> on :3100 from <sha>; old install retained at /home/paperclip/installs/legacy-2026.1207.0`. Any failure after the stop restores the old install.

## 4. Plugin

Install the plugin package through the board API, then link its SDK to this release's own `@paperclipai/plugin-sdk`. The installer does this with `--plugin-dir <unpacked plugin package>` on a later install; for the first link, check that `<install>/node_modules/@paperclipai/plugin-sdk/package.json` has the release's version, then `ln -sfn <that SDK dir> <plugin>/node_modules/@paperclipai/plugin-sdk`. Never an SDK from another version, and never a bundled swap. Enable the plugin and confirm its first scheduled tick.

### Swapping an installed plugin for a newer one

Do this after the release install, as its own step. Never use the product's plugin "upgrade" call for it: when the new package asks for a new permission, that call stops the plugin, then refuses, and the status still reads "ready".

1. Build the package from the release's own SHA. The script refuses a release that doesn't match the source, and prints a sha256:
   `node scripts/staple-plugin-package.mjs --sha <full sha> --source <checkout at that sha> --release <release folder> --out <dir>`
2. Copy it to the service user's plugin folder, check the sha256 there, and unpack it into a new folder named after the SHA. Keep the old folder: it is the way back.
3. Set the plugin to practice mode (`dryRun`) in its settings, so its first run only lists what it would close.
4. Check, changing nothing. `--approve` must name exactly the permissions that are new:
   `STAPLE_INSTALL_TARGET=live STAPLE_INSTALL_BASE=http://127.0.0.1:3100 STAPLE_BOARD_AUTH=key node scripts/staple-plugin-install.mjs --to <new folder> --login "$KEY" --approve issue.subtree.read --check-only`
5. Run the same command without `--check-only`. If any step fails it installs the old package again and checks that it is running.
6. Read the practice run's list, then turn practice mode off.
7. Use the new folder as `--plugin-dir` in later installs.

Way back: the same command with `--to <old folder>` and no `--approve`.

## 4a. Let the server shut down before its database

The service must stop with `KillMode=mixed`. With systemd's default, the embedded database is killed at the same moment as the server, so running agents can't be recorded as interrupted and take about a minute to come back instead of seconds. Once, before a release's stop:

```sh
mkdir -p ~/.config/systemd/user/paperclipai.service.d
printf '[Service]\nKillMode=mixed\n' > ~/.config/systemd/user/paperclipai.service.d/50-killmode.conf
systemctl --user daemon-reload && systemctl --user show paperclipai -p KillMode
```

After the stop, the log should say `graceful heartbeat run drain complete`.

## 5. Roll back (needs a yes first, see `AGENTS.md`)

First a rollback dry run that changes nothing: the same command with `--check-only` in place of `--confirm-rollback` must print `CHECK-ONLY PASS: ... nothing changed.` Then `docs/staple-rollback-runbook.md` steps 1-3, with `scripts/staple-rollback.sh $L --key-file "$KEY" --start-script /home/paperclip/staple-start.sh --stop-script /home/paperclip/staple-stop.sh --rc "$RC" --archive <staple-pre-$RC-*.tgz> --old /home/paperclip/installs/legacy-2026.1207.0 --confirm-rollback [--plugin-dir <plugin>]`.
