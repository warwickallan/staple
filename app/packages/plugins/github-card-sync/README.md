# GitHub Card Sync

This plugin checks labelled issues in one GitHub repository and reconciles their Paperclip cards. Each configured company is handled separately. The first matching issue URL in a card description determines its GitHub issue; later URLs are mentions. New cards are unassigned. A closed issue creates a card already `done`, or `cancelled` when GitHub's reason is `not_planned`. An open issue creates a `backlog` card.

On later runs, a closed issue can finish an unassigned, nonterminal card. Duplicates, assigned cards that would need a status change, and a reopened GitHub issue whose card is already done are reported in the plugin log and left unchanged. Existing done or cancelled cards are never changed. A removed label does not remove a card. The default is a dry run.

## Settings

In the test copy's selected company plugin settings, set `repo` (`owner/name`), `label`, and `company` (the same Paperclip company ID). `interval` is an integer number of minutes, default 15; `dryRun` defaults to true. For a public repository, the GitHub token is optional. If GitHub authentication is needed, bind `githubTokenRef` to a company secret. The token is resolved only for a run and never logged.

The host's scheduled job runs once a minute. The handler contacts GitHub only at UTC minute slots divisible by `interval`; a manual job run bypasses this gate. With no company configuration, the handler makes no network or issue calls. This periodic external reconciliation uses Paperclip's existing plugin job scheduler because GitHub changes have no webhook ingress in this plugin. The host job still fires once a minute even when there is no configuration.

## Build and install on a test copy

Install workspace dependencies and run `pnpm --filter @paperclipai/plugin-github-card-sync build` in the test copy's checkout. The build uses `esbuild` via `@paperclipai/plugin-sdk/bundlers` to bundle `@paperclipai/plugin-sdk` into `dist/worker.js` and compile `dist/manifest.js` with zero runtime dependencies, so `pnpm --filter @paperclipai/plugin-github-card-sync pack` produces a standalone tarball that installs cleanly without workspace links. Point the **test copy's** Paperclip CLI at that instance, confirm the CLI's pre-install target probe, then run `paperclipai plugin install <absolute path to this package>`. Set the company settings above, inspect a manual `sync` job with `dryRun: true`, and only then change `dryRun` to false. Do not install this package on the live instance as part of this change.

Run `pnpm --filter @paperclipai/plugin-github-card-sync test` and `pnpm --filter @paperclipai/plugin-github-card-sync typecheck` after dependencies are available.

## Authority boundary

The manifest requests `issues.read`, `issues.create`, `issues.update`, `http.outbound`, `jobs.schedule`, and `secrets.read-ref` (the last is for an optional token). It declares no agent or wake capability. The plugin host's `issues.update` implementation in `server/src/services/plugin-host-services.ts` calls `issues.update` directly and logs the change. The API PATCH route's heartbeat and assignment wake logic lives separately in `server/src/routes/issues.ts`. The plugin never updates an assigned card, so it has no assignee to wake.
