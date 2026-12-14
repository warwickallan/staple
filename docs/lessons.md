# Lessons

One line each, newest first: what went wrong or nearly did, and what to do instead. A PR that teaches something adds its
line here and names it under **Lesson** in the PR template (#18). Keep each line short, and link where it was learned.

## 14 December 2026: a living chief executive still receives new hires

- **Stopping a compulsory chief executive is not the same as dropping their chain.** A new hire stays a peer. When a living chief executive already exists, the hire still reports to them. *(PR #102)*

## 13 December 2026: a company with no agent can be finished

- **An empty agent list is not an unfinished company.** Remember when the founder starts human-led, and file a new hire as a peer. A chief executive stays optional. *(#16)*

## 14 December 2026

- **A capped mention is already marked seen.** Keep the newest one and send it when the wake window frees, or it is gone for good. *(GH-22.)*

## 13 December 2026: project ownership, permissions and schema verification

- **Human member pickers in normal workspaces must use `user-directory`, not `members`.** `ProjectProperties` called `accessApi.listMembers` (gated by `users:manage_permissions`, returning 403 for ordinary operators/members and exposing pending/suspended seats) while active workspaces use `accessApi.listUserDirectory`. *(PR #14, Carbon.)*



## 13 December 2026

- **Append an UNANSWERED line; don't rewrite the bridge log.** The wake path appends `log.jsonl` while the check reads it, and a full rewrite can drop a `woke` line. *(PR #103, GH-21.)*
- **Valid JSON can't vouch for a verdict across the tested-code boundary.** Only the runner's own step outcomes can. *([PR #105](https://github.com/warwickallan/staple/pull/105), GH-32.)*
- **Agents' harnesses may protect AGENTS.md.** Put new working rules in `docs/README.md` unless Warwick approves an AGENTS.md change. *([PR #101](https://github.com/warwickallan/staple/pull/101), GH-4.)*
- **Check the Paperclip API's real limits before you build on it.** `executionPolicy.monitor.kind` accepts only `"external_service"`. `PATCH /api/issues/:id` with `expectedExecutionPolicy` rejects a `comment` in the same request, so a requested `--comment` needs a separate comment POST. `POST /api/companies/:companyId/schedules` accepts unassigned cards without error unless the caller checks `assigneeAgentId` first. *([PR #96](https://github.com/warwickallan/staple/pull/96), GH-52.)*
- **Log dedup and live-DM dedup need separate state fields.** Use `lastLoggedAlertThreshold` and `lastNotifiedThreshold` whenever status writing can run independently of DM delivery, or retry after relay failures. *([PR #85](https://github.com/warwickallan/staple/pull/85), GH-84.)*
- **Clear the sidecar metadata before `agentapi send-message` from `run_command`.** Clear `ANTIGRAVITY_SOURCE_METADATA`, `ANTIGRAVITY_TRAJECTORY_ID` and `ANTIGRAVITY_AGENT`, and pass the sender's `ANTIGRAVITY_CONVERSATION_ID`. Otherwise `principal "run_command"` is rejected. *([PR #88](https://github.com/warwickallan/staple/pull/88), GH-84.)*

## 12 December 2026: caught by cross-family checks and real runs

- **A check that reads a command's output can't prevent what the command already did.** Prove a command is free before making it a default. *(PR #65, Rook: the `agy usage` "no model turn" check ran after agy.)*
- **A sub-bucket isn't the pool.** When an API returns several limits, use only the one that stands for the whole account, and test that the others are refused. *(PR #65, Rook: a model-specific Codex bucket could be reported as all of OpenAI.)*
- **"Newest" means by the event's own time, not by file order.** *(PR #65, Rook: a 07:00 reading beat a 13:58 one.)*
- **Make state live before you show it to anyone.** A token shown to an agent before it's saved can be refused when the agent answers fast. *(PR #66, Rook.)*
- **Record a side effect's intent before doing it.** Mark a token used, and save, BEFORE publishing; then a crash after the server accepts can't leave it reusable. *(PR #66, Rook.)*
- **Retries must rebuild the same thing.** Fix the event's timestamp before the first send, so a retry has the same id. That gives a stable event identity; it only becomes "posted once" if the relay drops duplicate ids. PR #66 proved the stable id and the dedup of the test's fake relay, not the live relay's behaviour. *(PR #66, Rook; wording corrected after Rook's check of PR #69.)*
- **A database backup alone isn't a restore.** Paperclip also needs the instance `.env` (the agent JWT secret), `config.json` and `secrets/`. Archive them owner-only, and fail if `.env` is missing. *(#23 restore drill, Mack: the first run failed the startup doctor.)*
- **`--ignore-scripts` also skips the postinstall steps you need.** Embedded Postgres lost its 14 ICU symlinks. *(PR #59, RC1 test-copy install.)*
- **Fixed sleeps after killing a process make flaky tests.** Wait for the real exit event, and for the NEW process's connection, not a fixed number of milliseconds. *(carbon-buzz/test.mjs: 1 run in 20 failed before this.)*
- **A message "delivered" isn't a message "taken".** An app can accept a message and never act on it. Check that it left the queue. *(HP gateway NOT-TAKEN check: Rook's 5 doorbells sat unread for 5 hours.)*
- **Each full `pnpm install` costs about 3 GB on the HP.** Reuse one installed worktree, and delete `node_modules` when the PR merges. *(12 Dec: C: dropped from 7.4 GB to 3.2 GB.)*
