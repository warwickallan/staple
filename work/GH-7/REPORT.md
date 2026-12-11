# GH-7 report

Added `runtimeConfig.heartbeat.selfWakeOnly`, defaulting to false. An authenticated agent can use its own `/agents/:id/wakeup` endpoint even with `wakeOnDemand: false`. The queue removes task identifiers from that wake's payload and context, gives each call its own run, and keeps normal invokability, budget, audit, and write-limit checks. Other wake requests receive a persisted `heartbeat.selfWakeOnly` skip. A queued automatic run from before the setting changed is refused at claim.

Automatic paths traced: assignments, comments, mentions, status changes, dependency and interaction wakes, board manual wakes, timers, deferred wake promotion, queued dispatch, missing-comment retries, bounded retries, run-liveness continuation, immediate release recovery, disposition repair, provider-quota delayed recovery, the assigned-work sweep, and blocker-stall wakes. The queue gate covers normal admission; timer scheduling has no deadline for these agents. Retry and direct recovery writers return before inserting a run. Release recovery and the assigned-work sweep leave owned cards untouched. Deferred promotion is skipped; an already queued automatic wake is stopped at claim.

Added embedded-Postgres regression tests for the gate, unscoped self runs, two rapid wakes, the shared 20-write cap and attribution, retry suppression, the sweep, and default policy. The comment/status test exercises the attribution and cap service with database writes; the full HTTP route journey remains for `accept.mjs`.

Not run here: tests, typecheck, or `accept.mjs`. Dependencies are absent, and the build brief forbids installing them. `git diff --check` passed. GitHub CI and Marley's acceptance run remain the required behavior checks.
