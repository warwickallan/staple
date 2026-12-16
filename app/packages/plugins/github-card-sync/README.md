# GitHub Card Sync

This plugin checks labelled issues in one GitHub repository and reconciles their Paperclip cards. Each configured company is handled separately. The first matching issue URL in a card description determines its GitHub issue; later URLs are mentions. New cards are unassigned. A closed issue creates a card already `done`, or `cancelled` when GitHub's reason is `not_planned`. An open issue creates a `backlog` card.

On later runs, a closed issue finishes its nonterminal card, `done` or `cancelled` by the same rule, even when an agent is assigned (GH-199). The assignee stays on the card. While that agent has a live (queued or running) run on the card, the card is left alone and a `live-run-skip` is logged; a later run finishes it. Cards assigned to a person are still left unchanged and reported as `assigned-skip`. Duplicates and a reopened GitHub issue whose card is already done are also reported in the plugin log and left unchanged. Existing done or cancelled cards are never changed. A removed label does not remove a card. The default is a dry run, which logs planned updates without checking for live runs.

A builder that has opened a PR ends its run by moving its own card to `backlog`, not `done`. This existing status is the one that neither restarts the run nor reports it as stalled: the successful-run handoff only acts on `in_progress`, liveness continuations only on `todo` and `in_progress`, the assigned-work sweep only on `todo`, `in_progress` and `blocked`, and the review-path recovery only on `in_review`. An agent's `in_review` card with no reviewer, interaction, approval or monitor is reported as a stalled review and its agent is woken again. `server/src/services/recovery/pr-open-card-status.test.ts` proves both. The card sync then finishes the card when the issue closes.

## Settings

In the test copy's selected company plugin settings, set `repo` (`owner/name`), `label`, and `company` (the same Paperclip company ID). `interval` is an integer number of minutes, default 15; `dryRun` defaults to true. For a public repository, the GitHub token is optional. If GitHub authentication is needed, bind `githubTokenRef` to a company secret. The token is resolved only for a run and never logged.

The host's scheduled job runs once a minute. The handler contacts GitHub only at UTC minute slots divisible by `interval`; a manual job run bypasses this gate. With no company configuration, the handler makes no network or issue calls. This periodic external reconciliation uses Paperclip's existing plugin job scheduler because GitHub changes have no webhook ingress in this plugin. The host job still fires once a minute even when there is no configuration.

## Build and install on a test copy

Install workspace dependencies and run `pnpm --filter @paperclipai/plugin-github-card-sync build` in the test copy's checkout. The build uses `esbuild` via `@paperclipai/plugin-sdk/bundlers` to bundle `@paperclipai/plugin-sdk` into `dist/worker.js` and compile `dist/manifest.js` with zero runtime dependencies, so `pnpm --filter @paperclipai/plugin-github-card-sync pack` produces a standalone tarball that installs cleanly without workspace links. Point the **test copy's** Paperclip CLI at that instance, confirm the CLI's pre-install target probe, then run `paperclipai plugin install <absolute path to this package>`. Set the company settings above, inspect a manual `sync` job with `dryRun: true`, and only then change `dryRun` to false. Do not install this package on the live instance as part of this change.

Run `pnpm --filter @paperclipai/plugin-github-card-sync test` and `pnpm --filter @paperclipai/plugin-github-card-sync typecheck` after dependencies are available.

## Authority boundary

The manifest requests `issues.read`, `issue.subtree.read` (to see a card's live runs), `issues.create`, `issues.update`, `http.outbound`, `jobs.schedule`, and `secrets.read-ref` (the last is for an optional token). It declares no agent or wake capability. The plugin host's `issues.update` implementation in `server/src/services/plugin-host-services.ts` calls `issues.update` directly and logs the change. The API PATCH route's heartbeat and assignment wake logic lives separately in `server/src/routes/issues.ts`. So finishing a card, assigned or not, wakes nobody and starts no run. A card that was waiting on the finished card is woken by Paperclip's existing periodic dependency backstop (`reconcileResolvedDependencyWakeBackstop` in `server/src/services/recovery/service.ts`); the plugin adds no wake for it.
