import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runDatabaseBackup, runDatabaseRestore } from "./backup-lib.js";
import { applyPendingMigrations, ensurePostgresDatabase, inspectMigrations } from "./client.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./test-embedded-postgres.js";

// GH-32: Paperclip v2026.1214.0 brought seven migrations whose numbers Staple had
// already used. They run after ours as 0525 to 0531, contents unchanged. Their
// hashes in upstream's release are pinned here: a database knows a migration by
// its contents, so editing one of these files would make it run twice.
const UPSTREAM = {
  "0525_lame_ricochet.sql": "6f08fc427936c286ef53d9a8c259178e4886ed05bc14245727c01c920fd61dbf",
  "0526_fixed_grandmaster.sql": "93565e98894896e475a3a50553c5058c716d66ab619b002adac1b80f8e98cf2f",
  "0527_exotic_spectrum.sql": "3c593b8e3733f267292efd5651c39d0f465769f8cc843945c4753779eddef04e",
  "0528_happy_luminals.sql": "634eb4a4af53046f4a64e22b31c77d60ffd2d800a1af8fb99601d74bbe5725ee",
  "0529_yielding_dracula.sql": "2ffbbb70f1660e77a74a2b1679386dcb9f45649fb3293086ef1dba0a5ab7eae8",
  "0530_serious_earthquake.sql": "6f10e423fa9e7f9f7879326d9e6fff73194a42505609c0be27e166e0b5750234",
  "0531_fuzzy_rafael_vega.sql": "c73ce2664c83e90cc6d9306ced57fa71fdfc28036d33857fd5260ec299a7e377",
};
// v2026.1221.0 brought twelve more, 0521 to 0532 in its own numbers. They run after ours as 0534 to 0545.
const UPSTREAM_1221 = {
  "0534_clear_gargoyle.sql": "31ff5e2e32090473cb5f72cb59e7437dcaa91cf651352e42568af898af8af48f",
  "0535_shallow_luke_cage.sql": "c6a5ed7a355c85d1d24a0f916d5d8afc9decec1034e36b2383e5c6cf867bc132",
  "0536_dry_hellcat.sql": "e571f69cf5b4e8403def20f5c8938e57146ec9c726e98dccb05fd40ed617b03e",
  "0537_tired_morbius.sql": "c99697925c93d67fd6a088134a500f700c23059690575d7bf0e6a7037326631a",
  "0538_dashing_sentinel.sql": "a0898b7abb69ff6b64631ff7357b6100140087f30059a27fb5db10e6591fb671",
  "0539_connection_oauth_secret_purpose.sql": "6eda7333d87f2ff79f1acf0e6841bf74b55e678c90e9190b2e9a7257300ec9cb",
  "0540_mature_zaran.sql": "0704d9e6270082cfe6f8f1a4754008c055929669fd828900efbff3e3ba137128",
  "0541_sturdy_mandroid.sql": "dff89238cbf9af569edf226874a94d49da42fca7fc9147699475753bb023ff96",
  "0542_far_apocalypse.sql": "0d7c31e51ac95a0379907aeb0593fec527822bbbe5e269e5722b5e61c8827606",
  "0543_stormy_titania.sql": "ea0f004d6202ff190da537ae07dbca455e3c23a5cfa05c52e6acca8bd817af2f",
  "0544_mean_skreet.sql": "3cda44c50edaad15eb3e9fe88f35a06e830096b045482298cf4a06e28e4d27ca",
  "0545_freezing_gertrude_yorkes.sql": "31767f3d0c6eb8f68dcf9bf1c90ca8373ee8a277f224465079cf96f52f83c6dd",
};
const FILES = Object.keys(UPSTREAM);
const FILES_1221 = Object.keys(UPSTREAM_1221);
const folder = new URL("./migrations/", import.meta.url);
const read = (file: string) => readFile(new URL(file, folder), "utf8");
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
// The columns the upgrades add to tables that have rows here.
const ADDED: Record<string, string> = {
  issue_attachments: "issue_level", tool_invocations: "execution_run_id",
  companies: "stop_reason,stopped_at,ai_billing_policy", labels: "label_key,label_value",
};

const support = await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("Paperclip upgrade migrations on a Staple database", () => {
  let server: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let wanted: Awaited<ReturnType<typeof schema>>;
  let total = 0;

  beforeAll(async () => {
    server = await startEmbeddedPostgresTestDatabase("paperclip-1214-migrations-");
    const fresh = await database("fresh_db");
    await applyPendingMigrations(fresh);
    wanted = await schema(fresh);
    total = await recorded(fresh);
  }, 300_000);
  afterAll(async () => { await server?.cleanup(); }, 120_000);

  async function database(name: string) {
    const url = new URL(server.connectionString);
    url.pathname = "/postgres";
    await ensurePostgresDatabase(url.toString(), name);
    url.pathname = `/${name}`;
    return url.toString();
  }

  async function open<T>(url: string, run: (sql: ReturnType<typeof postgres>) => Promise<T>) {
    const sql = postgres(url, { max: 1, onnotice: () => {} });
    try { return await run(sql); } finally { await sql.end(); }
  }

  const recorded = (url: string) => open(url, async (sql) =>
    (await sql<{ count: number }[]>`SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations`)[0]!.count);

  const schema = (url: string) => open(url, async (sql) => ({
    columns: await sql`SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_schema = 'public' ORDER BY 1, 2`.then((rows) => [...rows]),
    indexes: await sql`SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1`.then((rows) => [...rows]),
    constraints: await sql`SELECT conrelid::regclass::text AS "table", conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint
      WHERE connamespace = 'public'::regnamespace ORDER BY 1, 2`.then((rows) => [...rows]),
    invalid: await sql`SELECT indexrelid::regclass::text FROM pg_index WHERE NOT indisvalid`.then((rows) => [...rows]),
  }));

  /** One fingerprint per table, over every column except the ones the upgrade adds. `toSecond` drops fractions of a second. */
  const rows = (url: string, toSecond = false) => open(url, async (sql) => {
    const out: Record<string, string> = {};
    for (const { table } of await sql<{ table: string }[]>`SELECT tablename AS "table" FROM pg_tables WHERE schemaname = 'public'`) {
      const text = `(to_jsonb(q) - '{${ADDED[table] ?? ""}}'::text[])::text`;
      const line = toSecond ? `regexp_replace(${text}, '(T[0-9:]{8})[.][0-9]+', '\\1', 'g')` : text;
      const [row] = await sql.unsafe(`SELECT count(*)::int || ':' || coalesce(md5(string_agg(x, '|' ORDER BY x)), '') AS mark
        FROM (SELECT ${line} AS x FROM public."${table}" q) z`);
      out[table] = row!.mark as string;
    }
    return out;
  });

  /** Exactly what Staple had before an upgrade: every migration ahead of its `first` file, recorded, with rows in the tables the upgrade touches. */
  async function beforeUpgrade(name: string, first = FILES[0]) {
    const url = await database(name);
    const journal = JSON.parse(await read("meta/_journal.json")) as { entries: Array<{ tag: string; when: number }> };
    const ours = journal.entries.slice(0, journal.entries.findIndex((entry) => `${entry.tag}.sql` === first));
    await open(url, async (sql) => {
      await sql.unsafe(`CREATE SCHEMA drizzle; CREATE TABLE drizzle.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)`);
      for (const { tag, when } of ours) {
        const content = await read(`${tag}.sql`);
        // One transaction per file, like the migrator, except for the files that can't run inside one.
        const topLevel = /\bCONCURRENTLY\b|^\s*CALL\b/im.test(content);
        if (!topLevel) await sql.unsafe("BEGIN");
        for (const statement of content.split("--> statement-breakpoint")) if (statement.trim()) await sql.unsafe(statement);
        if (!topLevel) await sql.unsafe("COMMIT");
        await sql`INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES (${sha(content)}, ${when})`;
      }
      const company = randomUUID(), agent = randomUUID(), issue = randomUUID(), asset = randomUUID(), run = randomUUID();
      await sql`INSERT INTO companies (id, name, issue_prefix) VALUES (${company}, 'Upgrade', 'UPG')`;
      await sql`INSERT INTO agents (id, company_id, name) VALUES (${agent}, ${company}, 'Worker')`;
      await sql`INSERT INTO heartbeat_runs (id, company_id, agent_id, status, context_snapshot) VALUES (${run}, ${company}, ${agent}, 'running', ${sql.json({ issueId: issue })})`;
      await sql`INSERT INTO issues (id, company_id, title, status, execution_run_id, created_by_user_id) VALUES (${issue}, ${company}, 'Task', 'in_progress', ${run}, 'person')`;
      await sql`INSERT INTO issue_comments (company_id, issue_id, author_user_id, body) VALUES (${company}, ${issue}, 'person', 'Hello')`;
      await sql`INSERT INTO assets (id, company_id, provider, object_key, content_type, byte_size, sha256) VALUES (${asset}, ${company}, 'local', 'key', 'text/plain', 1, 'x')`;
      await sql`INSERT INTO issue_attachments (company_id, issue_id, asset_id) VALUES (${company}, ${issue}, ${asset})`;
      await sql`INSERT INTO activity_log (company_id, actor_type, actor_id, action, entity_type, entity_id) VALUES (${company}, 'user', 'person', 'issue.created', 'issue', ${issue})`;
      await sql`INSERT INTO approvals (company_id, type, status, payload) VALUES (${company}, 'hire_agent', 'approved', ${sql.json({ name: "Worker" })})`;
      await sql`INSERT INTO agent_wakeup_requests (company_id, agent_id, source, status, payload) VALUES (${company}, ${agent}, 'assignment', 'queued', ${sql.json({ issueId: issue })})`;
      await sql`INSERT INTO labels (company_id, name, color) VALUES (${company}, 'Urgent', '#ff0000')`;
      await sql`INSERT INTO tool_invocations (company_id, tool_name) VALUES (${company}, 'example')`;
      // Cases is switched on on live, and v2026.1221.0 removes the feature (GH-357). Its setting and its empty tables stay as they are.
      await sql`INSERT INTO instance_settings (experimental) VALUES (${sql.json({ enableCases: true, enableEnvironments: true })})`;
    });
    return url;
  }

  async function expectUpgraded(url: string, before: Record<string, string>) {
    const after = await rows(url);
    expect(Object.keys(before).filter((table) => before[table] !== after[table]), "tables whose rows changed").toEqual([]);
    expect((await inspectMigrations(url)).status).toBe("upToDate");
    expect(await recorded(url)).toBe(total);
    expect(await schema(url)).toEqual(wanted);
  }

  it("keeps the contents of upstream's files", async () => {
    for (const [file, hash] of Object.entries({ ...UPSTREAM, ...UPSTREAM_1221 })) expect(sha(await read(file)), file).toBe(hash);
  });

  it("a fresh database gets every migration and no broken index", async () => {
    const files = (JSON.parse(await read("meta/_journal.json")) as { entries: unknown[] }).entries.length;
    expect(total).toBe(files);
    expect(wanted.invalid).toEqual([]);
  });

  it("a database that already has ours runs upstream's, keeps every row and matches a fresh one", async () => {
    const url = await beforeUpgrade("has_ours_db"), before = await rows(url), state = await inspectMigrations(url);
    expect(Object.values(before).filter((mark) => !mark.startsWith("0:")).length).toBeGreaterThanOrEqual(11);
    expect(state.status === "needsMigrations" && state.pendingMigrations.slice(0, FILES.length)).toEqual(FILES);
    await applyPendingMigrations(url);
    await expectUpgraded(url, before);
    await applyPendingMigrations(url);
    await expectUpgraded(url, before);
  }, 300_000);

  it("a restored backup upgrades the same way", async () => {
    const source = await beforeUpgrade("backup_source_db"), target = await database("backup_target_db");
    const dir = await mkdtemp(path.join(tmpdir(), "paperclip-1214-backup-"));
    try {
      const backup = await runDatabaseBackup({ connectionString: source, backupDir: dir, backupEngine: "javascript",
        retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 } });
      await runDatabaseRestore({ connectionString: target, backupFile: backup.backupFile });
    } finally { await rm(dir, { recursive: true, force: true }); }
    // JavaScript backups keep milliseconds, not microseconds.
    expect(await rows(target, true)).toEqual(await rows(source, true));
    const before = await rows(target);
    await applyPendingMigrations(target);
    await expectUpgraded(target, before);
  }, 300_000);

  it("an upgrade stopped halfway finishes when run again", async () => {
    const url = await beforeUpgrade("halfway_db"), before = await rows(url);
    await applyPendingMigrations(url);
    // As if stopped after the second migration: the third's work is there but not recorded,
    // the fourth has one index missing and one build cut off, and nothing later has run.
    await open(url, async (sql) => {
      for (const file of FILES.slice(2)) await sql`DELETE FROM drizzle.__drizzle_migrations WHERE hash = ${sha(await read(file))}`;
      for (const file of FILES.slice(5)) for (const [, index] of (await read(file)).matchAll(/IF NOT EXISTS "([^"]+)"/g)) await sql.unsafe(`DROP INDEX "${index}"`);
      await sql.unsafe("ALTER TABLE tool_invocations DROP COLUMN execution_run_id; DROP INDEX issues_company_execution_run_idx");
      await sql`UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'issue_comments_company_created_at_idx'::regclass`;
    });
    expect((await inspectMigrations(url)).status).toBe("needsMigrations");
    await applyPendingMigrations(url);
    await expectUpgraded(url, before);
  }, 300_000);

  // From v2026.1214.0 to v2026.1221.0: the database live Staple has now.
  it("a database on the release before this one runs the twelve new ones and matches a fresh one", async () => {
    const url = await beforeUpgrade("on_1214_db", FILES_1221[0]), before = await rows(url), state = await inspectMigrations(url);
    expect(state.status === "needsMigrations" && state.pendingMigrations).toEqual(FILES_1221);
    await applyPendingMigrations(url);
    await expectUpgraded(url, before);
    expect(await open(url, (sql) => sql`SELECT experimental FROM instance_settings`.then((r) => [...r])))
      .toEqual([{ experimental: { enableCases: true, enableEnvironments: true } }]);
    const after = await rows(url);
    for (const table of ["cases", "case_issue_links", "case_events", "case_documents", "case_labels", "case_attachments", "case_access_sources", "case_handoffs"]) {
      expect(after[table], table).toBe("0:");
    }
    expect(await open(url, (sql) => sql`SELECT stopped_at, ai_billing_policy FROM companies`.then((r) => [...r])))
      .toEqual([{ stopped_at: null, ai_billing_policy: "allow_paid" }]);
  }, 300_000);

  it("an upgrade to v2026.1221.0 stopped halfway finishes when run again", async () => {
    const url = await beforeUpgrade("halfway_1221_db", FILES_1221[0]), before = await rows(url);
    // Two done and recorded, the third done but not recorded, and the fourth stopped with one index half built.
    await open(url, async (sql) => {
      for (const file of FILES_1221.slice(0, 3)) for (const statement of (await read(file)).split("--> statement-breakpoint")) await sql.unsafe(statement);
      const { entries } = JSON.parse(await read("meta/_journal.json")) as { entries: Array<{ tag: string; when: number }> };
      for (const file of FILES_1221.slice(0, 2)) await sql`INSERT INTO drizzle.__drizzle_migrations (hash, created_at)
        VALUES (${sha(await read(file))}, ${entries.find((entry) => `${entry.tag}.sql` === file)!.when})`;
      const fourth = await read(FILES_1221[3]!);
      await sql.unsafe(fourth.split("--> statement-breakpoint")[0]!);
      await sql`UPDATE pg_index SET indisvalid = false WHERE indexrelid = ${/IF NOT EXISTS "([^"]+)"/.exec(fourth)![1]!}::regclass`;
    });
    await applyPendingMigrations(url);
    await expectUpgraded(url, before);
  }, 300_000);
});
