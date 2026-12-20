/**
 * Apply pending migrations from ./drizzle. Run locally with `bun run db:migrate`
 * and in production from the init container (dist/migrate.js). An advisory lock
 * keeps two pods from migrating at once.
 *
 * Once it holds that lock, the session sets `lock_timeout` (MIGRATE_LOCK_TIMEOUT,
 * default 5s): a migration statement that would wait longer for a table lock
 * (an ALTER TABLE or CREATE INDEX behind a long query on a busy table) fails
 * instead of queueing every later query on that table behind it. Drizzle applies
 * pending migrations in one transaction, so a timeout rolls them all back and the
 * init container's restart simply tries again. The advisory lock is taken before
 * the timeout is set, so a second pod still waits for the first one to finish.
 */
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { fileURLToPath } from "node:url";

const LOCK_KEY = 0x63_68_72_74; // "chrt"

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set");
  process.exit(1);
}
const lockTimeout = process.env.MIGRATE_LOCK_TIMEOUT ?? "5s";
if (!/^\d+(ms|s|min)?$/.test(lockTimeout)) {
  console.error(`MIGRATE_LOCK_TIMEOUT must look like 5s, 500ms or 0 (got ${lockTimeout})`);
  process.exit(1);
}

const folder = process.env.MIGRATIONS_DIR ?? fileURLToPath(new URL("../drizzle", import.meta.url));
// One connection: the advisory lock and the session's lock_timeout cover everything migrate runs.
const sql = postgres(url, { max: 1, onnotice: () => {} });

try {
  await sql`select pg_advisory_lock(${LOCK_KEY})`;
  await sql.unsafe(`set lock_timeout = '${lockTimeout}'`);
  await migrate(drizzle(sql), { migrationsFolder: folder, migrationsSchema: "drizzle", migrationsTable: "__drizzle_migrations" });
  console.log("[migrate] up to date");
} finally {
  await sql`select pg_advisory_unlock(${LOCK_KEY})`.catch(() => {});
  await sql.end();
}
