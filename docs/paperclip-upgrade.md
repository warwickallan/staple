# Taking a Paperclip release

How to bring an upstream release into `app/`. First done this way for v2026.1214.0 (#32). The weekly check on #32 says when there is one and which files clash.

1. **Merge from upstream's own tag**, on a branch from current main:
   `git subtree merge --prefix=app --squash <release commit> -m "Bring in Paperclip v<version> (MIT) (part of #<issue>)"`.
   Keep those words: the package version is read from that subject line.
2. **Migrations: ours keep their numbers, upstream's new ones go after them.**
   - Rename each new upstream `.sql` file to the next free number. Never change its contents: a database knows a migration by its contents, not its name.
   - List them in `meta/_journal.json` after ours, with later `when` values.
   - If upstream listed any in `MIGRATIONS_WITH_TOP_LEVEL_STATEMENTS` (`packages/db/src/client.ts`), rename them there too.
   - Keep our snapshots. Build `packages/db`, run `drizzle-kit generate`, and compare: the generated SQL should be upstream's new statements and nothing else. Save its snapshot under the last number, then remove the generated SQL file and journal entry.
3. **Settle the clashes, then look for what did not clash.** Upstream often rewrites a query in a new file, and our rule is lost without a conflict.
   - Check that every line we ever added to a file upstream also changed is still there.
   - For each of our rules (private tasks, project leads, grants), find upstream's new code that answers the same question and check the rule holds there too.
4. **Prove the migrations** on a fresh database, one built by the code live runs, and a restored backup. Same rows before and after, the full migration list, and the same schema on all three.
5. **Merge the PR with "Create a merge commit", never squash.** Squashing drops the upstream commit from history, and the next release then brings every old clash back.
