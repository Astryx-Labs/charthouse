/**
 * Database test harness: real Postgres, real migrations.
 *
 * DB tests live in `*.db.test.ts` and run only when TEST_DATABASE_URL is set
 * (`bun run test:db` at the repo root sets it up locally; CI runs a Postgres
 * service). Use `describe.skipIf(!hasTestDb)` so plain `bun test` still passes
 * without a database.
 *
 *   const db = await testDb();          // migrated once per process
 *   beforeEach(() => resetDb(db));      // every table truncated
 *
 * Never point TEST_DATABASE_URL at a database you care about: resetDb
 * truncates everything in it. As a guard, the database name must contain "test".
 */
import { fileURLToPath } from "node:url";

import { createDb, type Db } from "@charthouse/db";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
export const hasTestDb = !!TEST_DATABASE_URL;

let shared: Promise<Db> | null = null;

/** The test database, migrated to the latest schema (once per process). */
export function testDb(): Promise<Db> {
  if (!TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL is not set (use describe.skipIf(!hasTestDb))");
  const name = new URL(TEST_DATABASE_URL).pathname.slice(1);
  if (!/test/i.test(name)) throw new Error(`Refusing to use database "${name}" for tests: its name must contain "test"`);
  shared ??= (async () => {
    const db = createDb(TEST_DATABASE_URL, { applicationName: "charthouse-tests" });
    const folder = fileURLToPath(new URL("../../../db/drizzle", import.meta.url));
    await migrate(db as never, { migrationsFolder: folder, migrationsSchema: "drizzle", migrationsTable: "__drizzle_migrations" });
    return db;
  })();
  return shared;
}

/** Truncate every application table (migrations bookkeeping excluded). */
export async function resetDb(db: Db): Promise<void> {
  const rows = (await db.execute(sql`select tablename from pg_tables where schemaname = 'public'`)) as unknown as { tablename: string }[];
  const tables = rows.map((r) => `"public"."${r.tablename}"`);
  if (tables.length) await db.execute(sql.raw(`truncate ${tables.join(", ")} restart identity cascade`));
}
