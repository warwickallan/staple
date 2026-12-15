import fs from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import postgres from "postgres";
import { createBufferedTextFileWriter, formatDatabaseBackupResult, runDatabaseBackup, runDatabaseRestore } from "./backup-lib.js";
import { applyPendingMigrations, closeRegisteredClients, createDb, ensurePostgresDatabase, getPostgresDataDirectory } from "./client.js";
import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./test-embedded-postgres.js";

const cleanups: Array<() => Promise<void> | void> = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

async function createTempDatabase(): Promise<string> {
  const db = await startEmbeddedPostgresTestDatabase("paperclip-db-backup-");
  cleanups.push(db.cleanup);
  return db.connectionString;
}

async function createSiblingDatabase(connectionString: string, databaseName: string): Promise<string> {
  const adminUrl = new URL(connectionString);
  adminUrl.pathname = "/postgres";
  await ensurePostgresDatabase(adminUrl.toString(), databaseName);
  const targetUrl = new URL(connectionString);
  targetUrl.pathname = `/${databaseName}`;
  return targetUrl.toString();
}

async function readBackupSchemaCatalog(sql: ReturnType<typeof postgres>) {
  return {
    tables: await sql<{ schema: string; name: string; kind: string; persistence: string; rls: boolean; forceRls: boolean }[]>`
      SELECT n.nspname AS schema, c.relname AS name, c.relkind AS kind, c.relpersistence AS persistence,
             c.relrowsecurity AS rls, c.relforcerowsecurity AS "forceRls"
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_%'
      ORDER BY n.nspname, c.relname
    `,
    columns: await sql<{ schema: string; table: string; name: string; type: string; udtSchema: string; udtName: string; nullable: string; default: string | null; identity: string; generated: string; characterLength: number | null; precision: number | null; scale: number | null; datetimePrecision: number | null; generation: string | null }[]>`
      SELECT table_schema AS schema, table_name AS table, column_name AS name, data_type AS type,
             udt_schema AS "udtSchema", udt_name AS "udtName", is_nullable AS nullable,
             column_default AS "default", is_identity AS identity, is_generated AS generated,
             character_maximum_length AS "characterLength", numeric_precision AS precision,
             numeric_scale AS scale, datetime_precision AS "datetimePrecision", generation_expression AS generation
      FROM information_schema.columns
      WHERE table_schema NOT IN ('pg_catalog', 'information_schema') AND table_schema NOT LIKE 'pg_%'
      ORDER BY table_schema, table_name, ordinal_position
    `,
    constraints: await sql<{ schema: string; table: string; name: string; type: string; definition: string; validated: boolean }[]>`
      SELECT n.nspname AS schema, t.relname AS table, c.conname AS name, c.contype AS type,
             pg_get_constraintdef(c.oid, true) AS definition, c.convalidated AS validated
      FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_%'
      ORDER BY n.nspname, t.relname, c.conname
    `,
    indexes: await sql<{ schema: string; table: string; name: string; definition: string }[]>`
      SELECT schemaname AS schema, tablename AS table, indexname AS name, indexdef AS definition
      FROM pg_indexes WHERE schemaname NOT IN ('pg_catalog', 'information_schema') AND schemaname NOT LIKE 'pg_%'
      ORDER BY schemaname, tablename, indexname
    `,
    routines: await sql<{ schema: string; name: string; arguments: string; definition: string }[]>`
      SELECT n.nspname AS schema, p.proname AS name, pg_get_function_identity_arguments(p.oid) AS arguments,
             replace(pg_get_functiondef(p.oid), E'\\r\\n', E'\\n') AS definition
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE p.prokind IN ('f', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_%'
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
      ORDER BY n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)
    `,
    triggers: await sql<{ schema: string; table: string; name: string; definition: string; enabled: string }[]>`
      SELECT n.nspname AS schema, c.relname AS table, t.tgname AS name, pg_get_triggerdef(t.oid, true) AS definition,
             t.tgenabled AS enabled
      FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE NOT t.tgisinternal AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_%'
      ORDER BY n.nspname, c.relname, t.tgname
    `,
    views: await sql<{ schema: string; name: string; definition: string }[]>`
      SELECT schemaname AS schema, viewname AS name, definition FROM pg_views
      WHERE schemaname NOT IN ('pg_catalog', 'information_schema') AND schemaname NOT LIKE 'pg_%'
      ORDER BY schemaname, viewname
    `,
    sequences: await sql<{ schema: string; name: string; type: string; start: string; minimum: string; maximum: string; increment: string; cycle: boolean }[]>`
      SELECT schemaname AS schema, sequencename AS name, data_type AS type, start_value::text AS start,
             min_value::text AS minimum, max_value::text AS maximum, increment_by::text AS increment,
             cycle AS cycle
      FROM pg_sequences WHERE schemaname NOT IN ('pg_catalog', 'information_schema') AND schemaname NOT LIKE 'pg_%'
      ORDER BY schemaname, sequencename
    `,
    enums: await sql<{ schema: string; name: string; labels: string[] }[]>`
      SELECT n.nspname AS schema, t.typname AS name, array_agg(e.enumlabel ORDER BY e.enumsortorder) AS labels
      FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace JOIN pg_enum e ON e.enumtypid = t.oid
      WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_%'
      GROUP BY n.nspname, t.typname ORDER BY n.nspname, t.typname
    `,
    extensions: await sql<{ name: string; schema: string }[]>`
      SELECT e.extname AS name, n.nspname AS schema FROM pg_extension e
      JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname <> 'plpgsql' ORDER BY e.extname
    `,
  };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    await cleanup?.();
  }
}, 60_000);

describe("createBufferedTextFileWriter", () => {
  it("preserves line boundaries across buffered flushes", async () => {
    const tempDir = createTempDir("paperclip-buffered-writer-");
    const outputPath = path.join(tempDir, "backup.sql");
    const writer = createBufferedTextFileWriter(outputPath, 16);
    const lines = [
      "-- header",
      "BEGIN;",
      "",
      "INSERT INTO test VALUES (1);",
      "-- footer",
    ];

    for (const line of lines) {
      writer.emit(line);
    }

    await writer.close();

    expect(fs.readFileSync(outputPath, "utf8")).toBe(lines.join("\n"));
  });
});

describe("runDatabaseBackup", () => {
  let support: ReturnType<typeof getEmbeddedPostgresTestSupport> | undefined;
  beforeEach(async ({ skip }) => {
    const result = await (support ??= getEmbeddedPostgresTestSupport());
    if (!result.supported) skip(result.reason ?? "Embedded PostgreSQL is not supported");
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("round-trips the migrated catalogue and applies migration 0523 after restore", async () => {
    const source = await createTempDatabase();
    const target = await createSiblingDatabase(source, "migration_0523_restore_target");
    const migrationTarget = await createSiblingDatabase(source, "migration_0523_pending_restore_target");
    const sourceSql = postgres(source, { max: 1, onnotice: () => {} });
    const targetSql = postgres(target, { max: 1, onnotice: () => {} });
    const migrationTargetSql = postgres(migrationTarget, { max: 1, onnotice: () => {} });
    const migration = fs.readFileSync(new URL("./migrations/0523_lead_user_goal_links.sql", import.meta.url), "utf8");
    const migrationHash = createHash("sha256").update(migration).digest("hex");
    try {
      const migratedSourceCatalog = await readBackupSchemaCatalog(sourceSql);
      const backup = await runDatabaseBackup({
        connectionString: source,
        backupDir: createTempDir("migrated-db-backup-"),
        backupEngine: "javascript",
        retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
      });
      await runDatabaseRestore({ connectionString: target, backupFile: backup.backupFile });
      const restoredCatalog = await readBackupSchemaCatalog(targetSql);
      for (const section of Object.keys(migratedSourceCatalog) as Array<keyof typeof migratedSourceCatalog>) {
        expect(restoredCatalog[section], `catalogue section ${section}`).toEqual(migratedSourceCatalog[section]);
      }

      await sourceSql.unsafe(`
        ALTER TABLE public.responsibility_links DROP CONSTRAINT responsibility_links_single_target_check;
        ALTER TABLE public.responsibility_links DROP CONSTRAINT responsibility_links_goal_id_goals_id_fk;
        DROP INDEX public.responsibility_links_responsibility_goal_uq;
        DROP INDEX public.responsibility_links_goal_idx;
        ALTER TABLE public.responsibility_links DROP COLUMN goal_id;
        ALTER TABLE public.projects DROP COLUMN lead_user_id;
        ALTER TABLE public.responsibility_links ADD CONSTRAINT responsibility_links_single_target_check
          CHECK ((project_id IS NOT NULL)::int + (issue_id IS NOT NULL)::int + (routine_id IS NOT NULL)::int + (skill_id IS NOT NULL)::int = 1);
        DELETE FROM drizzle.__drizzle_migrations WHERE hash = '${migrationHash}';
      `);
      const pendingMigrationCatalog = await readBackupSchemaCatalog(sourceSql);
      const pendingMigrationBackup = await runDatabaseBackup({
        connectionString: source,
        backupDir: createTempDir("migration-0523-pending-backup-"),
        backupEngine: "javascript",
        retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
      });
      await runDatabaseRestore({ connectionString: migrationTarget, backupFile: pendingMigrationBackup.backupFile });
      const restoredPendingCatalog = await readBackupSchemaCatalog(migrationTargetSql);
      for (const section of Object.keys(pendingMigrationCatalog) as Array<keyof typeof pendingMigrationCatalog>) {
        expect(restoredPendingCatalog[section], `pre-0523 catalogue section ${section}`).toEqual(pendingMigrationCatalog[section]);
      }
      await applyPendingMigrations(migrationTarget);
      const migratedCatalog = await readBackupSchemaCatalog(migrationTargetSql);
      for (const section of Object.keys(migratedSourceCatalog) as Array<keyof typeof migratedSourceCatalog>) {
        expect(migratedCatalog[section], `post-0523 catalogue section ${section}`).toEqual(migratedSourceCatalog[section]);
      }
      const restoredCheck = await migrationTargetSql<{ definition: string }[]>`
        SELECT pg_get_constraintdef(oid, true) AS definition
        FROM pg_constraint
        WHERE conrelid = 'public.responsibility_links'::regclass
          AND conname = 'responsibility_links_single_target_check'
      `;
      expect(restoredCheck).toHaveLength(1);
      expect(restoredCheck[0]?.definition).toContain("goal_id");
      expect(await migrationTargetSql`SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations WHERE hash = ${migrationHash}`)
        .toEqual([{ count: 1 }]);
    } finally {
      await sourceSql.end();
      await targetSql.end();
      await migrationTargetSql.end();
    }
  }, 180_000);

  it("round-trips CHECK and NULLS NOT DISTINCT constraints in JavaScript backups", async () => {
    const source = await createTempDatabase();
    const target = await createSiblingDatabase(source, "constraint_restore_target");
    const sourceSql = postgres(source, { max: 1, onnotice: () => {} });
    const targetSql = postgres(target, { max: 1, onnotice: () => {} });
    try {
      await sourceSql.unsafe(`
        CREATE TABLE public.constraint_restore_fixture (
          id integer PRIMARY KEY,
          scope text,
          value integer,
          CONSTRAINT constraint_restore_fixture_check CHECK (value >= 0),
          CONSTRAINT constraint_restore_fixture_unique UNIQUE NULLS NOT DISTINCT (scope)
        );
        INSERT INTO public.constraint_restore_fixture VALUES (1, NULL, 3);
      `);
      const backup = await runDatabaseBackup({
        connectionString: source,
        backupDir: createTempDir("constraint-backup-"),
        backupEngine: "javascript",
        retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
      });
      await runDatabaseRestore({ connectionString: target, backupFile: backup.backupFile });

      const sourceConstraints = await sourceSql<{ name: string; definition: string }[]>`
        SELECT conname AS name, pg_get_constraintdef(oid, true) AS definition
        FROM pg_constraint
        WHERE conrelid = 'public.constraint_restore_fixture'::regclass
        ORDER BY conname
      `;
      const restoredConstraints = await targetSql<{ name: string; definition: string }[]>`
        SELECT conname AS name, pg_get_constraintdef(oid, true) AS definition
        FROM pg_constraint
        WHERE conrelid = 'public.constraint_restore_fixture'::regclass
        ORDER BY conname
      `;
      expect(restoredConstraints).toEqual(sourceConstraints);
    } finally {
      await sourceSql.end();
      await targetSql.end();
    }
  }, 30_000);

  it("fails loudly with the name of a view the JavaScript engine cannot export", async () => {
    const source = await createTempDatabase();
    const sourceSql = postgres(source, { max: 1, onnotice: () => {} });
    try {
      await sourceSql.unsafe("CREATE VIEW public.js_backup_unsupported_view AS SELECT 1 AS value");
      await expect(runDatabaseBackup({
        connectionString: source,
        backupDir: createTempDir("unsupported-view-backup-"),
        backupEngine: "javascript",
        retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
      })).rejects.toThrow("view public.js_backup_unsupported_view");
    } finally {
      await sourceSql.end();
    }
  }, 30_000);

  it("rejects user-defined window functions in JavaScript backups", async () => {
    const source = await createTempDatabase();
    const sourceSql = postgres(source, { max: 1, onnotice: () => {} });
    try {
      await sourceSql.unsafe(`CREATE FUNCTION public.js_backup_window() RETURNS bigint
        LANGUAGE internal WINDOW AS 'window_row_number'`);
      await expect(runDatabaseBackup({
        connectionString: source,
        backupDir: createTempDir("window-function-backup-"),
        backupEngine: "javascript",
        retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
      })).rejects.toThrow("window function public.js_backup_window");
    } finally {
      await sourceSql.end();
    }
  }, 30_000);

  it("skips unsupported relations owned by extensions", async () => {
    const source = await createTempDatabase();
    const target = await createSiblingDatabase(source, "extension_relation_restore_target");
    const sourceSql = postgres(source, { max: 1, onnotice: () => {} });
    const targetSql = postgres(target, { max: 1, onnotice: () => {} });
    try {
      await sourceSql.unsafe(`CREATE EXTENSION pg_stat_statements`);
      const backup = await runDatabaseBackup({
        connectionString: source,
        backupDir: createTempDir("extension-relation-backup-"),
        backupEngine: "javascript",
        retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
      });
      await runDatabaseRestore({ connectionString: target, backupFile: backup.backupFile });
      expect(await targetSql`SELECT extname FROM pg_extension WHERE extname = 'pg_stat_statements'`)
        .toEqual([{ extname: "pg_stat_statements" }]);
      expect(await targetSql`SELECT relname FROM pg_class WHERE relname = 'pg_stat_statements'`)
        .toContainEqual({ relname: "pg_stat_statements" });
    } finally {
      await sourceSql.end();
      await targetSql.end();
    }
  }, 30_000);

  it.each([
    ["missing", path.join(os.tmpdir(), `missing-pg-dump-${process.pid}-${Date.now()}.exe`), "pg_dump is unavailable"],
    ["failing", process.execPath, "pg_dump failed (exit code 9)"],
  ] as const)("falls back to JavaScript when pg_dump is %s", async (_mode, binary, reason) => {
    const connectionString = await createTempDatabase();
    const originalPgDumpPath = process.env.PAPERCLIP_PG_DUMP_PATH;
    process.env.PAPERCLIP_PG_DUMP_PATH = binary;
    try {
      const backup = await runDatabaseBackup({
        connectionString,
        backupDir: createTempDir("pg-dump-fallback-"),
        backupEngine: "auto",
        retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
      });
      expect(backup.engine).toBe("javascript");
      expect(backup.fallbackReason).toBe(reason);
      const summary = formatDatabaseBackupResult(backup);
      expect(summary).toContain(`fallback: ${reason}`);
      expect(summary).not.toContain(binary);
      expect(summary).not.toContain(connectionString);
      expect(gunzipSync(await fs.promises.readFile(backup.backupFile)).toString("utf8"))
        .toContain(`(fallback: ${reason})`);
    } finally {
      if (originalPgDumpPath === undefined) delete process.env.PAPERCLIP_PG_DUMP_PATH;
      else process.env.PAPERCLIP_PG_DUMP_PATH = originalPgDumpPath;
    }
  }, 60_000);

  it("quotes embedded double quotes in JavaScript backup column names", async () => {
    const source = await createTempDatabase();
    const sourceSql = postgres(source, { max: 1, onnotice: () => {} });
    try {
      await sourceSql.unsafe(`CREATE TABLE public.js_backup_quoted_columns ("say""hello" text); INSERT INTO public.js_backup_quoted_columns VALUES ('hello')`);
      const backup = await runDatabaseBackup({
        connectionString: source,
        backupDir: createTempDir("quoted-column-backup-"),
        backupEngine: "javascript",
        retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
      });
      const sqlText = gunzipSync(await fs.promises.readFile(backup.backupFile)).toString("utf8");
      expect(sqlText).toContain('"say""hello"');
      const restore = await createSiblingDatabase(source, "quoted_column_restore_target");
      await runDatabaseRestore({ connectionString: restore, backupFile: backup.backupFile });
      const restoreSql = postgres(restore, { max: 1, onnotice: () => {} });
      try {
        const rows = await restoreSql`SELECT "say""hello" FROM public.js_backup_quoted_columns`;
        expect(rows).toEqual([{ 'say"hello': "hello" }]);
      } finally {
        await restoreSql.end();
      }
    } finally {
      await sourceSql.end();
    }
  }, 60_000);

  it("preserves a post-pg_dump verification error without falling back or pruning", async () => {
    const connectionString = await createTempDatabase();
    const backupDir = createTempDir("checkpoint-pg-dump-");
    const executable = path.join(backupDir, "pg-dump-fixture");
    fs.writeFileSync(executable, "#!/bin/sh\nprintf 'SELECT 1;\\n'\n", { mode: 0o700 });
    const history = path.join(backupDir, "paperclip-history.sql.gz");
    const historyBytes = gzipSync("SELECT 'history';");
    fs.writeFileSync(history, historyBytes);
    fs.utimesSync(history, new Date(0), new Date(0));
    const previous = process.env.PAPERCLIP_PG_DUMP_PATH;
    process.env.PAPERCLIP_PG_DUMP_PATH = executable;
    const failure = new Error("fixture archive fsync failed");
    let verified = 0;
    try {
      await expect(runDatabaseBackup({
        connectionString, backupDir,
        retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
        verifyBeforePrune: async archive => {
          verified++;
          expect(gunzipSync(fs.readFileSync(archive)).toString()).toBe("SELECT 1;\n");
          throw failure;
        },
      })).rejects.toBe(failure);
      expect(verified).toBe(1);
      expect(fs.readFileSync(history)).toEqual(historyBytes);
      expect(fs.readdirSync(backupDir).filter(name => name.endsWith(".sql.gz"))).toEqual(["paperclip-history.sql.gz"]);
    } finally {
      if (previous === undefined) delete process.env.PAPERCLIP_PG_DUMP_PATH;
      else process.env.PAPERCLIP_PG_DUMP_PATH = previous;
    }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("preserves identity generation, sequence options and progress in JavaScript backups", async () => {
    const source = await createTempDatabase();
    const target = await createSiblingDatabase(source, "identity_restore_target");
    const sourceSql = postgres(source, { max: 1, onnotice: () => {} });
    const targetSql = postgres(target, { max: 1, onnotice: () => {} });
    try {
      await sourceSql.unsafe(`
        CREATE SCHEMA identity_fixture;
        CREATE TABLE identity_fixture.records (
          id bigint GENERATED ALWAYS AS IDENTITY (START WITH 7 INCREMENT BY 2) PRIMARY KEY,
          default_id integer GENERATED BY DEFAULT AS IDENTITY,
          value text NOT NULL
        );
        INSERT INTO identity_fixture.records (value) VALUES ('one'), ('two');
      `);
      const backup = await runDatabaseBackup({ connectionString: source, backupDir: createTempDir("identity-backup-"), backupEngine: "javascript", retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 } });
      await runDatabaseRestore({ connectionString: target, backupFile: backup.backupFile });
      expect(await targetSql`SELECT id::text, default_id, value FROM identity_fixture.records ORDER BY id`)
        .toEqual([{ id: "7", default_id: 1, value: "one" }, { id: "9", default_id: 2, value: "two" }]);
      expect(await targetSql`INSERT INTO identity_fixture.records (value) VALUES ('three') RETURNING id::text, default_id`)
        .toEqual([{ id: "11", default_id: 3 }]);
      await expect(targetSql`INSERT INTO identity_fixture.records (id, value) VALUES (99, 'explicit')`).rejects.toThrow("non-DEFAULT");
    } finally {
      await sourceSql.end();
      await targetSql.end();
    }
  }, 30_000);

  it(
    "keeps the newest backup for each retained calendar month",
    async () => {
      const sourceConnectionString = await createTempDatabase();
      const backupDir = createTempDir("paperclip-db-backup-retention-");
      const realDateNow = Date.now;
      Date.now = () => Date.UTC(2026, 2, 31, 12, 0, 0);

      const janNewest = path.join(backupDir, "paperclip-test-2026-01-28T12-00-00.sql.gz");
      const janOlder = path.join(backupDir, "paperclip-test-2026-01-10T12-00-00.sql.gz");
      const decOld = path.join(backupDir, "paperclip-test-2025-12-15T12-00-00.sql.gz");

      try {
        fs.writeFileSync(janNewest, "jan-newest");
        fs.writeFileSync(janOlder, "jan-older");
        fs.writeFileSync(decOld, "dec-old");

        fs.utimesSync(janNewest, new Date("2026-01-28T12:00:00Z"), new Date("2026-01-28T12:00:00Z"));
        fs.utimesSync(janOlder, new Date("2026-01-10T12:00:00Z"), new Date("2026-01-10T12:00:00Z"));
        fs.utimesSync(decOld, new Date("2025-12-15T12:00:00Z"), new Date("2025-12-15T12:00:00Z"));

        const result = await runDatabaseBackup({
          connectionString: sourceConnectionString,
          backupDir,
          retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 2 },
          filenamePrefix: "paperclip-test",
        });

        expect(result.prunedCount).toBe(2);
        expect(fs.existsSync(janNewest)).toBe(true);
        expect(fs.existsSync(janOlder)).toBe(false);
        expect(fs.existsSync(decOld)).toBe(false);
      } finally {
        Date.now = realDateNow;
      }
    },
    30_000,
  );

  it(
    "backs up and restores large table payloads without materializing one giant string",
    async () => {
      const sourceConnectionString = await createTempDatabase();
      const restoreConnectionString = await createSiblingDatabase(
        sourceConnectionString,
        "paperclip_restore_target",
      );
      const backupDir = createTempDir("paperclip-db-backup-output-");
      const sourceSql = postgres(sourceConnectionString, { max: 1, onnotice: () => {} });
      const restoreSql = postgres(restoreConnectionString, { max: 1, onnotice: () => {} });

      try {
        await sourceSql.unsafe(`
          CREATE TYPE "public"."backup_test_state" AS ENUM ('pending', 'done');
        `);
        await sourceSql.unsafe(`
          CREATE TABLE "public"."backup_test_records" (
            "id" serial PRIMARY KEY,
            "title" text NOT NULL,
            "payload" text NOT NULL,
            "state" "public"."backup_test_state" NOT NULL,
            "metadata" jsonb,
            "created_at" timestamptz NOT NULL DEFAULT now()
          );
        `);
        await sourceSql.unsafe(`
          CREATE FUNCTION "public"."backup_test_mark_done"()
          RETURNS trigger
          LANGUAGE plpgsql
          AS $$
          BEGIN
            NEW."state" := 'done';
            RETURN NEW;
          END;
          $$;
          CREATE TRIGGER "backup_test_mark_done_trigger"
          BEFORE UPDATE OF "title" ON "public"."backup_test_records"
          FOR EACH ROW
          EXECUTE FUNCTION "public"."backup_test_mark_done"();
        `);

        const payload = "x".repeat(8192);
        for (let index = 0; index < 160; index += 1) {
          const createdAt = new Date(Date.UTC(2026, 0, 1, 0, 0, index));
          await sourceSql`
            INSERT INTO "public"."backup_test_records" (
              "title",
              "payload",
              "state",
              "metadata",
              "created_at"
            )
            VALUES (
              ${`row-${index}`},
              ${payload},
              ${index % 2 === 0 ? "pending" : "done"}::"public"."backup_test_state",
              ${JSON.stringify({ index, even: index % 2 === 0 })}::jsonb,
              ${createdAt}
            )
          `;
        }

        const result = await runDatabaseBackup({
          connectionString: sourceConnectionString,
          backupDir,
          retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
          filenamePrefix: "paperclip-test",
          backupEngine: "javascript",
        });

        expect(result.backupFile).toMatch(/paperclip-test-.*\.sql\.gz$/);
        expect(result.sizeBytes).toBeGreaterThan(0);
        expect(fs.existsSync(result.backupFile)).toBe(true);

        await runDatabaseRestore({
          connectionString: restoreConnectionString,
          backupFile: result.backupFile,
        });

        const counts = await restoreSql.unsafe<{ count: number }[]>(`
          SELECT count(*)::int AS count
          FROM "public"."backup_test_records"
        `);
        expect(counts[0]?.count).toBe(160);

        const sampleRows = await restoreSql.unsafe<{
          title: string;
          payload: string;
          state: string;
          metadata: { index: number; even: boolean } | string;
        }[]>(`
          SELECT "title", "payload", "state"::text AS "state", "metadata"
          FROM "public"."backup_test_records"
          WHERE "title" IN ('row-0', 'row-159')
          ORDER BY "title"
        `);
        expect(sampleRows.map((row) => ({
          ...row,
          metadata: typeof row.metadata === "string" ? JSON.parse(row.metadata) : row.metadata,
        }))).toEqual([
          {
            title: "row-0",
            payload,
            state: "pending",
            metadata: { index: 0, even: true },
          },
          {
            title: "row-159",
            payload,
            state: "done",
            metadata: { index: 159, even: false },
          },
        ]);

        await restoreSql.unsafe(`
          UPDATE "public"."backup_test_records"
          SET "title" = 'triggered'
          WHERE "title" = 'row-0'
        `);
        const triggeredRows = await restoreSql.unsafe<{ state: string }[]>(`
          SELECT "state"::text AS "state"
          FROM "public"."backup_test_records"
          WHERE "title" = 'triggered'
        `);
        expect(triggeredRows).toEqual([{ state: "done" }]);
      } finally {
        await sourceSql.end();
        await restoreSql.end();
      }
    },
    60_000,
  );

  it(
    "backs up and restores non-public database schemas and migration history",
    async () => {
      const sourceConnectionString = await createTempDatabase();
      const restoreConnectionString = await createSiblingDatabase(
        sourceConnectionString,
        "paperclip_full_logical_restore_target",
      );
      const backupDir = createTempDir("paperclip-db-full-logical-backup-");
      const sourceSql = postgres(sourceConnectionString, { max: 1, onnotice: () => {} });
      const restoreSql = postgres(restoreConnectionString, { max: 1, onnotice: () => {} });

      try {
        await sourceSql.unsafe(`
          CREATE SCHEMA IF NOT EXISTS "drizzle";
          CREATE TABLE IF NOT EXISTS "drizzle"."__drizzle_migrations" (
            "id" serial PRIMARY KEY,
            "hash" text NOT NULL,
            "created_at" bigint
          );
          INSERT INTO "drizzle"."__drizzle_migrations" ("hash", "created_at")
          VALUES ('paperclip-migration-history', 1770000000000);
        `);
        await sourceSql.unsafe(`
          CREATE TABLE "public"."backup_parent_records" (
            "id" uuid PRIMARY KEY,
            "name" text NOT NULL
          );
          INSERT INTO "public"."backup_parent_records" ("id", "name")
          VALUES ('11111111-1111-4111-8111-111111111111', 'parent');
        `);
        await sourceSql.unsafe(`
          CREATE TABLE "public"."plugin_rows" (
            "id" serial PRIMARY KEY,
            "note" text NOT NULL
          );
          CREATE TABLE "public"."audit_rows" (
            "id" serial PRIMARY KEY,
            "secret_note" text
          );
          INSERT INTO "public"."plugin_rows" ("note")
          VALUES ('public-collision');
          INSERT INTO "public"."audit_rows" ("secret_note")
          VALUES ('public-secret');
        `);
        await sourceSql.unsafe(`
          CREATE SCHEMA "plugin_backup_scope";
          CREATE TYPE "plugin_backup_scope"."plugin_status" AS ENUM ('ready', 'done');
          CREATE TABLE "plugin_backup_scope"."plugin_rows" (
            "id" serial PRIMARY KEY,
            "parent_id" uuid NOT NULL REFERENCES "public"."backup_parent_records"("id") ON DELETE CASCADE,
            "status" "plugin_backup_scope"."plugin_status" NOT NULL,
            "note" text NOT NULL
          );
          CREATE TABLE "plugin_backup_scope"."audit_rows" (
            "id" serial PRIMARY KEY,
            "secret_note" text
          );
          CREATE UNIQUE INDEX "plugin_rows_note_uq" ON "plugin_backup_scope"."plugin_rows" ("note");
          INSERT INTO "plugin_backup_scope"."plugin_rows" ("parent_id", "status", "note")
            VALUES ('11111111-1111-4111-8111-111111111111', 'ready', 'first');
          INSERT INTO "plugin_backup_scope"."audit_rows" ("secret_note")
          VALUES ('plugin-secret');
        `);

        const result = await runDatabaseBackup({
          connectionString: sourceConnectionString,
          backupDir,
          retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
          filenamePrefix: "paperclip-full-logical-test",
          backupEngine: "javascript",
          excludeTables: ["plugin_rows"],
          nullifyColumns: {
            audit_rows: ["secret_note"],
          },
        });

        await runDatabaseRestore({
          connectionString: restoreConnectionString,
          backupFile: result.backupFile,
        });

        const migrationRows = await restoreSql.unsafe<{ hash: string }[]>(`
          SELECT "hash"
          FROM "drizzle"."__drizzle_migrations"
          WHERE "hash" = 'paperclip-migration-history'
        `);
        expect(migrationRows).toEqual([{ hash: "paperclip-migration-history" }]);

        const pluginRows = await restoreSql.unsafe<{ note: string; status: string; parent_name: string }[]>(`
          SELECT r."note", r."status"::text AS "status", p."name" AS "parent_name"
          FROM "plugin_backup_scope"."plugin_rows" r
          JOIN "public"."backup_parent_records" p ON p."id" = r."parent_id"
        `);
        expect(pluginRows).toEqual([{ note: "first", status: "ready", parent_name: "parent" }]);

        const publicCollisionRows = await restoreSql.unsafe<{ count: number }[]>(`
          SELECT count(*)::int AS count
          FROM "public"."plugin_rows"
        `);
        expect(publicCollisionRows[0]?.count).toBe(0);

        const publicAuditRows = await restoreSql.unsafe<{ secret_note: string | null }[]>(`
          SELECT "secret_note"
          FROM "public"."audit_rows"
        `);
        expect(publicAuditRows).toEqual([{ secret_note: null }]);

        const pluginAuditRows = await restoreSql.unsafe<{ secret_note: string | null }[]>(`
          SELECT "secret_note"
          FROM "plugin_backup_scope"."audit_rows"
        `);
        expect(pluginAuditRows).toEqual([{ secret_note: "plugin-secret" }]);

        await expect(
          restoreSql.unsafe(`
            INSERT INTO "plugin_backup_scope"."plugin_rows" ("parent_id", "status", "note")
            VALUES ('11111111-1111-4111-8111-111111111111', 'done', 'first')
          `),
        ).rejects.toThrow();
      } finally {
        await sourceSql.end();
        await restoreSql.end();
      }
    },
    60_000,
  );

  it(
    "preserves composite foreign key column order without duplicate referenced columns",
    async () => {
      const sourceConnectionString = await createTempDatabase();
      const restoreConnectionString = await createSiblingDatabase(
        sourceConnectionString,
        "paperclip_composite_fk_restore_target",
      );
      const backupDir = createTempDir("paperclip-db-composite-fk-backup-");
      const sourceSql = postgres(sourceConnectionString, { max: 1, onnotice: () => {} });
      const restoreSql = postgres(restoreConnectionString, { max: 1, onnotice: () => {} });

      try {
        await sourceSql.unsafe(`
          CREATE SCHEMA "plugin_composite_fk";
          CREATE TABLE "plugin_composite_fk"."content_cases" (
            "id" uuid PRIMARY KEY,
            "company_id" uuid NOT NULL,
            "title" text NOT NULL,
            CONSTRAINT "content_cases_company_case_unique" UNIQUE ("company_id", "id")
          );
          CREATE TABLE "plugin_composite_fk"."content_case_signals" (
            "company_id" uuid NOT NULL,
            "case_id" uuid NOT NULL,
            "signal" text NOT NULL,
            "scopes" text[] NOT NULL,
            "warnings" jsonb DEFAULT '[]'::jsonb NOT NULL,
            CONSTRAINT "content_case_signals_company_case"
              FOREIGN KEY ("company_id", "case_id")
              REFERENCES "plugin_composite_fk"."content_cases" ("company_id", "id")
              ON DELETE CASCADE
          );
          INSERT INTO "plugin_composite_fk"."content_cases" ("company_id", "id", "title")
          VALUES (
            '11111111-1111-4111-8111-111111111111',
            '22222222-2222-4222-8222-222222222222',
            'case'
          );
          INSERT INTO "plugin_composite_fk"."content_case_signals" ("company_id", "case_id", "signal", "scopes", "warnings")
          VALUES (
            '11111111-1111-4111-8111-111111111111',
            '22222222-2222-4222-8222-222222222222',
            'signal',
            ARRAY['upstream_import:preview', 'scope with space', 'quoted "scope"', 'NULL', 'null'],
            jsonb_build_array('json warning', jsonb_build_object('code', 'quoted "value"'))
          );
        `);

        const result = await runDatabaseBackup({
          connectionString: sourceConnectionString,
          backupDir,
          retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
          filenamePrefix: "paperclip-composite-fk-test",
          backupEngine: "javascript",
        });

        await runDatabaseRestore({
          connectionString: restoreConnectionString,
          backupFile: result.backupFile,
        });

        const rows = await restoreSql.unsafe<{
          signal: string;
          title: string;
          scopes: string[];
          warnings: Array<string | { code: string }>;
        }[]>(`
          SELECT s."signal", c."title", s."scopes", s."warnings"
          FROM "plugin_composite_fk"."content_case_signals" s
          JOIN "plugin_composite_fk"."content_cases" c
            ON c."company_id" = s."company_id"
           AND c."id" = s."case_id"
        `);
        expect(rows).toEqual([
          {
            signal: "signal",
            title: "case",
            scopes: ["upstream_import:preview", "scope with space", 'quoted "scope"', "NULL", "null"],
            warnings: ["json warning", { code: 'quoted "value"' }],
          },
        ]);

        await expect(
          restoreSql.unsafe(`
            INSERT INTO "plugin_composite_fk"."content_case_signals" ("company_id", "case_id", "signal", "scopes")
            VALUES (
              '11111111-1111-4111-8111-111111111111',
              '33333333-3333-4333-8333-333333333333',
              'orphan',
              ARRAY[]::text[]
            )
          `),
        ).rejects.toThrow();
      } finally {
        await sourceSql.end();
        await restoreSql.end();
      }
    },
    60_000,
  );

  it(
    "restores fallback COPY data when child tables are dumped before parent tables",
    async () => {
      const sourceConnectionString = await createTempDatabase();
      const restoreConnectionString = await createSiblingDatabase(
        sourceConnectionString,
        "paperclip_copy_fk_restore_target",
      );
      const backupDir = createTempDir("paperclip-db-copy-fk-backup-");
      const sourceSql = postgres(sourceConnectionString, { max: 1, onnotice: () => {} });
      const restoreSql = postgres(restoreConnectionString, { max: 1, onnotice: () => {} });
      const originalPgDumpPath = process.env.PAPERCLIP_PG_DUMP_PATH;
      const originalPsqlPath = process.env.PAPERCLIP_PSQL_PATH;
      process.env.PAPERCLIP_PG_DUMP_PATH = process.execPath;
      process.env.PAPERCLIP_PSQL_PATH = "/bin/false";

      try {
        await sourceSql.unsafe(`
          CREATE TABLE "public"."zzz_parent_records" (
            "id" uuid PRIMARY KEY,
            "name" text NOT NULL
          );
          CREATE TABLE "public"."aaa_child_records" (
            "id" uuid PRIMARY KEY,
            "parent_id" uuid NOT NULL REFERENCES "public"."zzz_parent_records"("id") ON DELETE CASCADE,
            "note" text NOT NULL
          );
          INSERT INTO "public"."zzz_parent_records" ("id", "name")
          VALUES ('11111111-1111-4111-8111-111111111111', 'parent');
          INSERT INTO "public"."aaa_child_records" ("id", "parent_id", "note")
          VALUES (
            '22222222-2222-4222-8222-222222222222',
            '11111111-1111-4111-8111-111111111111',
            'child emitted before parent'
          );
        `);

        const result = await runDatabaseBackup({
          connectionString: sourceConnectionString,
          backupDir,
          retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
          filenamePrefix: "paperclip-copy-fk-test",
          backupEngine: "auto",
        });

        const backupSql = gunzipSync(await fs.promises.readFile(result.backupFile)).toString("utf8");
        expect(result.engine).toBe("javascript");
        expect(result.fallbackReason).toBe("pg_dump failed (exit code 9)");
        expect(formatDatabaseBackupResult(result)).toContain("fallback: pg_dump failed (exit code 9)");
        expect(backupSql).toContain("-- Backup engine: javascript (fallback: pg_dump failed (exit code 9))");
        expect(backupSql.indexOf("-- Data for: public.aaa_child_records")).toBeGreaterThan(-1);
        expect(backupSql.indexOf("-- Data for: public.aaa_child_records")).toBeLessThan(
          backupSql.indexOf("-- Data for: public.zzz_parent_records"),
        );
        expect(backupSql).not.toContain(" FROM stdin;");

        const transformed = await runDatabaseBackup({
          connectionString: sourceConnectionString,
          backupDir: createTempDir("paperclip-copy-fk-transform-backup-"),
          retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 1 },
          backupEngine: "auto",
          excludeTables: ["public.not_present"],
        });
        expect(transformed.engine).toBe("javascript");
        expect(transformed.fallbackReason).toBe("data filters or transforms require the JavaScript engine");

        await runDatabaseRestore({
          connectionString: restoreConnectionString,
          backupFile: result.backupFile,
        });

        const rows = await restoreSql.unsafe<{ note: string; name: string }[]>(`
          SELECT child."note", parent."name"
          FROM "public"."aaa_child_records" child
          JOIN "public"."zzz_parent_records" parent ON parent."id" = child."parent_id"
        `);
        expect(rows).toEqual([{ note: "child emitted before parent", name: "parent" }]);
      } finally {
        if (originalPgDumpPath === undefined) {
          delete process.env.PAPERCLIP_PG_DUMP_PATH;
        } else {
          process.env.PAPERCLIP_PG_DUMP_PATH = originalPgDumpPath;
        }
        if (originalPsqlPath === undefined) {
          delete process.env.PAPERCLIP_PSQL_PATH;
        } else {
          process.env.PAPERCLIP_PSQL_PATH = originalPsqlPath;
        }
        await sourceSql.end();
        await restoreSql.end();
      }
    },
    60_000,
  );

  it(
    "restores legacy public-only backups without migration history",
    async () => {
      const restoreConnectionString = await createTempDatabase();
      const restoreSql = postgres(restoreConnectionString, { max: 1, onnotice: () => {} });
      const backupDir = createTempDir("paperclip-db-restore-manual-");
      const backupFile = path.join(backupDir, "manual.sql");

      try {
        await fs.promises.writeFile(
          backupFile,
          [
            "-- Paperclip database backup",
            "-- Created: 2026-04-06T00:00:00.000Z",
            "",
            "BEGIN;",
            "-- paperclip statement breakpoint 69f6f3f1-42fd-46a6-bf17-d1d85f8f3900",
            "CREATE TABLE public.restore_stream_test (id integer primary key, payload text not null);",
            "-- paperclip statement breakpoint 69f6f3f1-42fd-46a6-bf17-d1d85f8f3900",
            "INSERT INTO public.restore_stream_test (id, payload)",
            "VALUES (1, 'hello');",
            "-- paperclip statement breakpoint 69f6f3f1-42fd-46a6-bf17-d1d85f8f3900",
            "COMMIT;",
            "-- paperclip statement breakpoint 69f6f3f1-42fd-46a6-bf17-d1d85f8f3900",
          ].join("\n"),
          "utf8",
        );

        await runDatabaseRestore({
          connectionString: restoreConnectionString,
          backupFile,
        });

        const rows = await restoreSql.unsafe<{ payload: string }[]>(`
          SELECT payload
          FROM public.restore_stream_test
        `);
        expect(rows).toEqual([{ payload: "hello" }]);
      } finally {
        await restoreSql.end();
      }
    },
    20_000,
  );

});

describe("runDatabaseBackup (local PostgreSQL)", () => {
  it.skipIf(process.platform === "win32").for([
    { backupEngine: "javascript", native: false },
    { backupEngine: "auto", native: false },
    { backupEngine: "auto", native: true },
    { backupEngine: "pg_dump", native: true },
  ] as const)(
    "backs up and restores over a Unix socket with $backupEngine (native tools: $native)",
    { timeout: 60_000 },
    async ({ backupEngine, native }, context) => {
      const nativeClientMajors: number[] = [];
      if (native) {
        for (const command of [process.env.PAPERCLIP_PG_DUMP_PATH || "pg_dump", process.env.PAPERCLIP_PSQL_PATH || "psql"]) {
          const result = spawnSync(command, ["--version"], { timeout: 5_000, encoding: "utf8" });
          if (result.status !== 0) {
            context.skip("Native socket round trip requires both pg_dump and psql");
          }
          const major = result.stdout.match(/\(PostgreSQL\)\s+(\d+)/)?.[1];
          if (!major) context.skip("Cannot determine native PostgreSQL client versions");
          nativeClientMajors.push(Number(major));
        }
      }
      const options = { localOnly: true };
      const support = await getEmbeddedPostgresTestSupport(options);
      if (!support.supported) context.skip(support.reason ?? "Embedded PostgreSQL is not supported");
      const db = await startEmbeddedPostgresTestDatabase("paperclip-db-backup-socket-", options);
      context.onTestFinished(db.cleanup);
      const tcpUrl = db.connectionString;
      const probe = postgres(tcpUrl, { max: 1 });
      let socketDir: string;
      try {
        const [row] = await probe`SHOW unix_socket_directories`;
        socketDir = row.unix_socket_directories.split(",")[0].trim();
        if (native) {
          const [version] = await probe`SHOW server_version_num`;
          const serverMajor = Math.floor(Number(version.server_version_num) / 10_000);
          const [pgDumpMajor] = nativeClientMajors;
          if (pgDumpMajor < serverMajor) {
            context.skip(`pg_dump ${pgDumpMajor} cannot dump PostgreSQL ${serverMajor}`);
          }
          if (serverMajor < 17 && pgDumpMajor >= 17) {
            context.skip(`PostgreSQL ${serverMajor} cannot restore pg_dump ${pgDumpMajor}'s SET transaction_timeout`);
          }
        }
      } finally {
        await probe.end();
      }
      expect(path.isAbsolute(socketDir)).toBe(true);
      const url = new URL(tcpUrl);
      url.hostname = "127.0.0.2";
      url.searchParams.set("host", socketDir);
      const sourceUrl = url.toString();
      const targetUrl = await createSiblingDatabase(sourceUrl, "socket_restore_target");
      const source = createDb(sourceUrl, { connectTimeoutSeconds: 2 }).$client;
      const target = createDb(targetUrl, { connectTimeoutSeconds: 2 }).$client;
      const originalPgDumpPath = process.env.PAPERCLIP_PG_DUMP_PATH;
      const originalPsqlPath = process.env.PAPERCLIP_PSQL_PATH;
      try {
        if (!native) {
          const missingTools = createTempDir("paperclip-no-native-tools-");
          process.env.PAPERCLIP_PG_DUMP_PATH = path.join(missingTools, "pg_dump");
          process.env.PAPERCLIP_PSQL_PATH = path.join(missingTools, "psql");
        }
        const [connection] = await source`SELECT inet_server_addr() AS address`;
        expect(connection.address).toBeNull();
        expect(await getPostgresDataDirectory(sourceUrl)).toBe(await getPostgresDataDirectory(tcpUrl));
        await source`CREATE TABLE socket_probe (value text NOT NULL)`;
        await source`INSERT INTO socket_probe VALUES ('socket-backup-fixture')`;
        const backup = await runDatabaseBackup({
          connectionString: sourceUrl,
          backupDir: createTempDir("paperclip-socket-backup-"),
          retention: { dailyDays: 7, weeklyWeeks: 4, monthlyMonths: 2 },
          backupEngine,
        });
        const dump = gunzipSync(fs.readFileSync(backup.backupFile)).toString("utf8");
        expect(dump).toContain(native ? "-- PostgreSQL database dump" : "-- Paperclip database backup");
        await runDatabaseRestore({ connectionString: targetUrl, backupFile: backup.backupFile });
        const [restored] = await target`SELECT value FROM socket_probe`;
        expect(restored.value).toBe("socket-backup-fixture");
      } finally {
        if (originalPgDumpPath === undefined) {
          delete process.env.PAPERCLIP_PG_DUMP_PATH;
        } else {
          process.env.PAPERCLIP_PG_DUMP_PATH = originalPgDumpPath;
        }
        if (originalPsqlPath === undefined) {
          delete process.env.PAPERCLIP_PSQL_PATH;
        } else {
          process.env.PAPERCLIP_PSQL_PATH = originalPsqlPath;
        }
        await closeRegisteredClients(sourceUrl);
      }
    },
  );
});
