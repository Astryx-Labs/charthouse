/**
 * Run the DB-backed tests (*.db.test.ts) against a throwaway database on the
 * local Postgres: creates `charthouse_test` if missing, then runs every
 * package's tests with TEST_DATABASE_URL set. The harness migrates it and
 * truncates between tests, so never point this at a database you care about.
 *
 *   bun run test:db                 (Postgres from `docker compose up -d`)
 *   TEST_DATABASE_URL=postgres://…/charthouse_test bun run test:db
 */
import postgres from "postgres";

const base = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:55434/charthouse";
const target = process.env.TEST_DATABASE_URL ?? (() => {
  const u = new URL(base);
  u.pathname = "/charthouse_test";
  return u.toString();
})();
const name = new URL(target).pathname.slice(1);
if (!/test/i.test(name)) throw new Error(`Refusing to use database "${name}" for tests: its name must contain "test"`);

const admin = new URL(target);
admin.pathname = "/postgres";
const sql = postgres(admin.toString(), { max: 1, onnotice: () => {} });
const [exists] = await sql`select 1 from pg_database where datname = ${name}`;
if (!exists) {
  await sql.unsafe(`create database "${name}"`);
  console.log(`[test:db] created ${name}`);
}
await sql.end();

const proc = Bun.spawn(["bunx", "turbo", "run", "test", "--filter=@charthouse/domain", "--force"], {
  stdout: "inherit",
  stderr: "inherit",
  env: { ...process.env, TEST_DATABASE_URL: target },
});
process.exit(await proc.exited);
