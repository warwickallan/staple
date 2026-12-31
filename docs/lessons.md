# Lessons

One line each, newest first: what went wrong or nearly did, and what to do instead. A PR that teaches something adds its
line here and names it under **Lesson** in the PR template (#18). Keep each line short, and link where it was learned.
`node scripts/lessons-gap.mjs` lists merged PRs whose lesson isn't here yet; `--write` adds them.

## 30 December 2026

- **A dated checker change must be tested on both sides of the date, including tests whose default clock is already past it.** A test that listed Rook among names whose verdict never counts would fail after the Rook cutoff. *(GH-567.)*
- **`programme.mjs status` must not walk leftover work folders for links.** Merge already does that walk before it removes anything. Status only needs the quick checks, then "finished and still here". *(GH-560.)*
- **Two checks of the same handover must use the same rules.** Loose phrases anywhere in the text let a wrong page pass and a right one fail. Look for the exact headings, in order, each at the start of its own line. *(#564.)*
- **A test that reads the gate log, or a 503 reason, must wait for that thing to be there.** The log is written behind the gate, and the reason is set on the next tick; a short wait or an immediate read fails by chance. *(#561.)*
- **A board list read 100 cards at a time can repeat one card and miss another if the board moves between pages.** Keep each card once, read the whole list again when any id came back twice, and look again before making a card. *(#556.)*
- **A card owned by a process agent must keep the status that was set.** Paperclip's display rule shows In progress only while it has a run; our chat agents are `adapter_type = process`, even when their record holds a command that does nothing. *(GH-555.)*
- **On Windows, `git worktree remove` can unregister a folder and still leave junctions behind.** Unlink those leftovers without following them. Leave the folder if a link points outside it, or if any part of it cannot be read. *(GH-560.)*

## 25 December 2026: from the week's builds

- **Before writing rules to fix one batch of faults, agree the pass mark and the number of tries.** Each new set of rules can fix some faults and make others. *(mabel#105 and mabel#141: the third try did worse than the second, and the agreed limit ended it there.)*
- **A button that records a decision does nothing until its item has been on screen long enough to see.** Count from when the item is drawn, not from the last press, and cover the keyboard too. *(mabel#138: a quick second press could approve the next item unread.)*
- **A worked example must never come from the test set.** Search the instructions for the test items before judging the result. *(mabel#105: an example in the instructions was one of the items being marked, and came back as the answer.)*
- **When an old test fails on new code, treat the code as wrong until the test's author has looked.** *(mabel#138: a failing test looked out of date, but had found a real fault. The code changed and the test's checks didn't.)*
- **After undoing something, try the same act again.** *([#414](https://github.com/warwickallan/staple/issues/414), [PR #415](https://github.com/warwickallan/staple/pull/415): a question withdrawn and then asked again got the old, closed one back with a success code, so nobody saw it.)*
- **Test two PRs that share a contract together, even when they merge without a conflict.** The second takes in the new main branch and passes its tests there before it merges. *(mabel#109 and mabel#111 each passed alone, then left five tests failing on master. mabel#112 fixed it.)*
- **After a merge, look for two functions with one name in the same file.** Git shows no conflict, and one silently replaces the other. *(mabel#128, commit 12cb4a0.)*
- **Before writing an issue, read the file it would change.** *(cap#55: the test runner already did what the issue asked for, so the finished PR was closed unmerged.)*
- **GitHub closes an issue when merge text says "fix GH-n", even by accident.** Until an issue is proven, write "Part of #n", and don't end a branch name with "fix". *([PR #364](https://github.com/warwickallan/staple/pull/364): a branch ending in "-fix" came just before "GH-361" in the merge text, and that closed [#361](https://github.com/warwickallan/staple/issues/361).)*
- **A stand-in must refuse what the real service refuses, be as slow, and store values the same way.** Otherwise the tests pass and the real thing fails. *([PR #362](https://github.com/warwickallan/staple/pull/362) for refusing, [PR #385](https://github.com/warwickallan/staple/pull/385) for a false time-out, [PR #382](https://github.com/warwickallan/staple/pull/382) for a value stored as text where the real one stores a number.)*
- **A feature that needs live settings isn't done when its code merges.** It's done when it's switched on and seen working. *([PR #406](https://github.com/warwickallan/staple/pull/406): the code for [#296](https://github.com/warwickallan/staple/issues/296) merged on 21 December, was never switched on, and nothing said so.)*
- **A test result covers only the commit it ran on.** Name that commit, and say when it isn't the one being merged. *(mabel#137 and mabel#138: the whole run was on a branch holding both, and each PR says so.)*
- **Tests remove their own temp folders.** One shared helper can remove them after a pass and keep a failed run's for a day. *(mabel#138.)*

## 25 December 2026: picked by hand from PRs 166 to 421

- **When one call to an upgraded service is refused, compare every call before fixing that one.** *([PR #363](https://github.com/warwickallan/staple/pull/363): one refusal was reported, and three calls were wrong.)*
- **When two devices share a connection, test what happens when it drops while both are open.** *([PR #348](https://github.com/warwickallan/staple/pull/348): the dead connection stayed in use until both were closed.)*
- **Never write today's date into a test.** Pin the clock, or let the code supply the date. *([PR #345](https://github.com/warwickallan/staple/pull/345), [PR #392](https://github.com/warwickallan/staple/pull/392): both tests passed until the day changed.)*
- **Before reusing a check, list everything it refuses.** *([PR #335](https://github.com/warwickallan/staple/pull/335): a privacy check also refused hidden tasks, which would have taken decisions away from people allowed to see them.)*
- **A test that something stopped must look at the thing that should stop.** *([PR #333](https://github.com/warwickallan/staple/pull/333): the old check could pass while the work carried on.)*
- **A link is a read of its target.** Check that the reader may open the target, not only the page holding the link. *([PR #331](https://github.com/warwickallan/staple/pull/331).)*
- **A script should enforce only what it can see.** A rule about something it can't see makes people guess. *([PR #232](https://github.com/warwickallan/staple/pull/232): a rule about model versions stalled a PR.)*
- **When a PR changes who approves what, say so in plain words before asking for the yes.** A yes to the merge isn't a yes to a rule nobody pointed out. *([PR #211](https://github.com/warwickallan/staple/pull/211).)*
- **Put a check inside the same lock as the write that depends on it.** A check made in one call and acted on in the next can be out of date. *([PR #207](https://github.com/warwickallan/staple/pull/207).)*
- **Green CI covers only the tests it was given.** After an upgrade, check that our own tests were in the run. *([PR #202](https://github.com/warwickallan/staple/pull/202): 37 of ours hadn't been.)*
- **When waiting for a server to start, watch the process as well as the health address.** Otherwise a crash looks like a slow start until the time runs out. *([PR #183](https://github.com/warwickallan/staple/pull/183): a failed start now rolls back in about 2 seconds, not 5 minutes.)*
- **When a permission replaces a role check, list every route that reads it.** It may open more than the one being changed. *([PR #176](https://github.com/warwickallan/staple/pull/176).)*
- **An alert that travels over the thing it watches can't arrive while that thing is down.** Hold it, and say so on recovery. *([PR #174](https://github.com/warwickallan/staple/pull/174).)*
- **Record what the other side confirmed, not what you asked for.** It can refuse, or give you something else, without saying so. *([PR #173](https://github.com/warwickallan/staple/pull/173): "listening" was logged at the request and hid an hour of silence. [PR #175](https://github.com/warwickallan/staple/pull/175): a new chat could come up on another model.)*
- **A change to how state is stored needs a rollback note as well as a forward migration.** *([PR #168](https://github.com/warwickallan/staple/pull/168): the older version ignores messages the newer one has queued.)*

## 15 December 2026: added by scripts/lessons-gap.mjs

- **reproduce acceptance with real agent keys through `actorMiddleware`, not injected actors.** Some gates read the role, grants and responsible user from the database, and an injected actor skips that. *([PR #165](https://github.com/warwickallan/staple/pull/165), GH-8.)*
- **`scripts/ci-gate.mjs:16` runs the Staple tests only when `app/` or the tests workflow changes, so a carbon-buzz-only PR such as 161 skips them.** Yet `buzz-work-link-acceptance.test.ts` (listed in `app/staple-tests.txt`) runs `carbon-buzz/bridge.mjs`, so main went red without anyone seeing it. Adding `/^carbon-buzz\//` to the gate's `tests` paths would close that gap; I've left it out of this PR for Marley to decide. *([PR #164](https://github.com/warwickallan/staple/pull/164), GH-22.)*
- **a handover note can arrive while `send-message` is still running, the same race as PR 66 finding 1.** The token must be live before the request is sent. The test caught it, and it's fixed. *([PR #163](https://github.com/warwickallan/staple/pull/163), GH-84.)*
- **read every line drizzle-kit generates.** Snapshot drift re-added a column that 0517 already created, and pruning tracked snapshots deletes history. *([PR #162](https://github.com/warwickallan/staple/pull/162), GH-14.)*
- **drain free cap slots before deciding to queue, so order holds and no spurious "queued" notices go out.** *([PR #161](https://github.com/warwickallan/staple/pull/161), GH-22.)*
- **Make a safety check name the one safe case ("is :3200"), not one dangerous case ("is :3100"), so a new port fails safe.** *([PR #160](https://github.com/warwickallan/staple/pull/160), GH-36.)*
- **Qualify the deploy path, not just the artifact: run the exact install and rollback against a target shaped like live before calling a release ready.** *([PR #159](https://github.com/warwickallan/staple/pull/159), GH-36.)*
- **"two weekly resets" in a provider app may be a granted reset credit, not a second window.** Read the whole response before assuming a missing window. *([PR #158](https://github.com/warwickallan/staple/pull/158), GH-52.)*
- **the board has no status-change column, but the activity log's `_previous` carries it.** Check there before settling for `updatedAt` as a proxy. *([PR #157](https://github.com/warwickallan/staple/pull/157), GH-19.)*
- **a pnpm `pack` of a workspace plugin silently relies on workspace links; prove packaging with a clean install.** *([PR #156](https://github.com/warwickallan/staple/pull/156), GH-44.)*
- **a rule that "every PR's lesson goes in lessons.md" needs a gap check, or it drifts.** *([PR #155](https://github.com/warwickallan/staple/pull/155), GH-18.)*
- **a Windows default path is a relative name on Linux, so resolve defaults per platform in one place.** *([PR #154](https://github.com/warwickallan/staple/pull/154), GH-52.)*

## 14 December 2026: added by scripts/lessons-gap.mjs

- **Qualify the deploy path, not just the artifact.** Run the exact install and rollback against a target shaped like live before calling a release ready. *(GH-36: RC1 ff634a73 was qualified on the test copy, whose layout differs from live's (upstream CLI, systemd unit, shim); #36 step 4 was missed.)*
- **An ownership field needs both an authz rule (who may set it) and a protection rule (who may not take it away).** *([PR #151](https://github.com/warwickallan/staple/pull/151), GH-14.)*
- **Privacy has to be checked on every count path, not just lists; aggregates that query issues directly bypass issueReadSqlCondition.** *([PR #150](https://github.com/warwickallan/staple/pull/150), GH-13.)*
- **Reproduce the acceptance end to end before changing code; the gaps then come with evidence.** *([PR #149](https://github.com/warwickallan/staple/pull/149), GH-16.)*
- **A health measure is only outcome-based if its timestamps are; updatedAt is activity.** *([PR #148](https://github.com/warwickallan/staple/pull/148), GH-19.)*
- **Dedupe keys must not include labels that can change for the same event.** *([PR #146](https://github.com/warwickallan/staple/pull/146), GH-21.)*
- **Moving inline JS into a module means checking the CSP; 'unsafe-inline' alone blocks same-origin modules.** *([PR #144](https://github.com/warwickallan/staple/pull/144), GH-19.)*
- **Write runbooks from the real scripts, not from earlier notes.** *([PR #142](https://github.com/warwickallan/staple/pull/142), GH-23.)*
- **Escalate delivery failures to their owner first; reach Warwick only when the owner hasn't cleared it.** *([PR #141](https://github.com/warwickallan/staple/pull/141), GH-21.)*
- **Consent-based sharing must store who consented and re-check it at read time.** *([PR #139](https://github.com/warwickallan/staple/pull/139), GH-15.)*
- **Audit what changed, not what was requested; read the before-state to know the difference.** *([PR #138](https://github.com/warwickallan/staple/pull/138), GH-8.)*
- **A comment on a done card reopens it, so automated posters must check the card's status first.** *([PR #134](https://github.com/warwickallan/staple/pull/134), GH-71.)*
- **Keep health derivation inside the org-teams service so it stays testable on its own.** *([PR #133](https://github.com/warwickallan/staple/pull/133), GH-15.)*
- **Validate raw path encodings and reserved top-level GitHub paths before URL() normalises them, and loop over all matches.** *([PR #130](https://github.com/warwickallan/staple/pull/130), GH-18.)*
- **Run the scratch copy with --no-repair; repair mode would silently fix the very gaps a restore drill exists to catch.** *([PR #127](https://github.com/warwickallan/staple/pull/127), GH-23.)*

## 14 December 2026: backfilled from merged PRs #92–#128

- **Validate URL paths on the raw string.** `URL()` normalises `..` away before you can see it. *([PR #128](https://github.com/warwickallan/staple/pull/128), GH-18.)*
- **Keep third-party GitHub fetches apart from the local board snapshot route,** and never cache transient errors. *([PR #126](https://github.com/warwickallan/staple/pull/126), GH-18.)*
- **Never prune before the new backup is verified and moved into place.** *([PR #125](https://github.com/warwickallan/staple/pull/125), GH-36.)*
- **In a public repo, a roster holds only declared identity.** Machine-specific facts live in an untracked local file that the checker reads. *([PR #124](https://github.com/warwickallan/staple/pull/124), GH-73.)*
- **Strip a leading UTF-8 BOM when reading JSON or JSONL on Windows,** and clamp Wilson bounds at k=0 and k=n. *([PR #123](https://github.com/warwickallan/staple/pull/123), GH-74.)*
- **Trace by querying the records (titles, branches, verdict comments, check-runs) rather than mirroring them,** and the gaps show up on their own. *([PR #122](https://github.com/warwickallan/staple/pull/122), GH-18.)*
- **Status-change wakes must exclude closed targets.** A "from backlog" check on its own treats closing a card as starting work. *([PR #121](https://github.com/warwickallan/staple/pull/121), GH-120.)*
- **Escalation targets, not level numbers, decide who gets told.** A card with no deputy reaches Warwick at level 1. *([PR #119](https://github.com/warwickallan/staple/pull/119), GH-21.)*
- **`POST /api/companies/:id/issues` needs a parent UUID (not STA-N), and an explicit `parentId: null` for standalone cards.** Search with `?q=<root>` already covers comment bodies. *([PR #117](https://github.com/warwickallan/staple/pull/117), GH-17.)*
- **Hand-rolled crypto must be checked against the official vectors.** They found two bugs that self-consistency tests missed. *([PR #114](https://github.com/warwickallan/staple/pull/114), GH-4.)*
- **Check what has merged since an issue's last comment before reproducing it.** Two slices had already closed most of #13. *([PR #113](https://github.com/warwickallan/staple/pull/113), GH-13.)*
- **A silent cap is worse than a refusal.** Tell the sender once, with when to retry. *([PR #112](https://github.com/warwickallan/staple/pull/112), GH-22.)*
- **The board's list view leaves out dependency fields,** so fetch the single issue for `blockedBy`. *([PR #111](https://github.com/warwickallan/staple/pull/111), GH-19.)*
- **Write retrieval gaps down,** so a fresh seat knows its fallback. *([PR #110](https://github.com/warwickallan/staple/pull/110), GH-20.)*
- **A required check behind a path filter blocks every PR that doesn't touch those paths.** Gate it with an always-run job instead. *([PR #106](https://github.com/warwickallan/staple/pull/106), GH-6.)*
- **Memory provenance dates are mostly written as "13 Dec: ..." at the start of a line.** A date-equals-live-state rule needs to tell those apart. *([PR #99](https://github.com/warwickallan/staple/pull/99), GH-71.)*
- **Trust-preset boundaries require at least one concrete scope field (`issueIds`/`projectIds`/`rootIssueId`)** before reaching the `decideLowTrustAccess` action gates, and `agent_wakeup_requests` records `status: "skipped"` for disabled peer wakes even when zero runs are admitted. *([PR #92](https://github.com/warwickallan/staple/pull/92), GH-49.)*
- **A skipped wake row only shows a wake that was already dispatched and then refused.** Turning `wakeOnDemand` off hid runless writes that start a run when the peer's wake policy is on. *([PR #92](https://github.com/warwickallan/staple/pull/92), GH-49.)*

## 14 December 2026: a living chief executive still receives new hires

- **Stopping a compulsory chief executive is not the same as dropping their chain.** A new hire stays a peer. When a living chief executive already exists, the hire still reports to them. *(PR #102)*

## 13 December 2026: a company with no agent can be finished

- **An empty agent list is not an unfinished company.** Remember when the founder starts human-led, and file a new hire as a peer. A chief executive stays optional. *(#16)*

## 14 December 2026

- **A capped mention is already marked seen.** Keep the newest one and send it when the wake window frees, or it is gone for good. *([PR #107](https://github.com/warwickallan/staple/pull/107), GH-22.)*

## 13 December 2026: project ownership, permissions and schema verification

- **Human member pickers in normal workspaces must use `user-directory`, not `members`.** `ProjectProperties` called `accessApi.listMembers` (gated by `users:manage_permissions`, returning 403 for ordinary operators/members and exposing pending/suspended seats) while active workspaces use `accessApi.listUserDirectory`. *([PR #97](https://github.com/warwickallan/staple/pull/97), GH-14, Carbon.)*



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
- **Size work around outcomes, not steps.** A finding on an open PR is fixed in that PR, not as a new job; nice-to-haves wait to be bundled. *(14 Dec audit: 53 overnight merges, 9 under 100 lines, chains like PR 126/128/130 and 145/147; Warwick's decision, PR #152.)*
- **Remove a PR's worktree when it merges.** *(14 Dec: 46 worktrees left in `.worktrees`, about 9.8 GB of C:.)*

## The release list alone doesn't show a release is ready (GH-215)
- The first version of `scripts/programme.mjs` called release 4 ready. Its items were all merged, but that commit had never run on the test copy and was on hold. Run a new check against a real case you already know the answer to, not only its own tests.

## Try a layout with long content (GH-394)
- **Try a new layout with long content at every size, before the check.** *(24 Dec: JARVIS's new look was only tried with a short chat. On the desktop and the open Fold, a long one ran under the message bar and couldn't be scrolled.)*

## Headless Chrome on Windows makes a failed sign-in (GH-447)
- **A headless Chrome with a new profile makes one failed Windows sign-in as it starts,** unless `AutofillAiWalletPrivatePasses` and `AutofillAmbientAutofill` are off. Enough starts lock the account. *(26 Dec: one real start of Chrome 159 with both off left Windows' count of failed sign-ins at 0. Mack found the fault.)*
- **Chrome reads only the last `--disable-features`, so join the lists and never add a second.** Puppeteer joins yours to its own. Playwright doesn't: yours replaces its 16. *([PR #446](https://github.com/warwickallan/staple/pull/446), closed; the joined list is on its branch, `chrome-setting`.)*
- **Run Paperclip's own browser tests in WSL or Linux, never on a Windows PC.** They start Chrome without the setting.
