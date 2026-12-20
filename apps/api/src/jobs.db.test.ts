/**
 * The job lock against a real Postgres (TEST_DATABASE_URL, skipped without one): a session-level
 * advisory lock on a reserved connection, with no transaction left open while the job runs.
 * Uses only advisory locks and pg_stat_activity, so it needs no tables and can share the database
 * with the domain suites.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { createDb, type Db } from "@charthouse/db";

import { withSessionLock } from "./jobs";

const url = process.env.TEST_DATABASE_URL;
const name = url ? new URL(url).pathname.slice(1) : "";
if (url && !/test/i.test(name)) throw new Error(`Refusing to use database "${name}" for tests: its name must contain "test"`);

describe.skipIf(!url)("job lock (Postgres)", () => {
  const replicaA: Db = url ? createDb(url, { applicationName: "charthouse-jobs-test-a", max: 3 }) : (null as never);
  const replicaB: Db = url ? createDb(url, { applicationName: "charthouse-jobs-test-b", max: 3 }) : (null as never);
  afterAll(async () => {
    await replicaA?.$client.end({ timeout: 2 });
    await replicaB?.$client.end({ timeout: 2 });
  });

  test("only one replica runs the job; the other gets false while it's held", async () => {
    const key = `charthouse:job:test-${randomUUID()}`;
    let release!: () => void;
    let ranA = false;
    const a = withSessionLock(replicaA.$client, key, async () => {
      ranA = true;
      await new Promise<void>((r) => (release = r));
      return true;
    });
    while (!ranA) await Bun.sleep(5);
    let ranB = false;
    expect(await withSessionLock(replicaB.$client, key, async () => (ranB = true))).toBe(false);
    expect(ranB).toBe(false);
    release();
    expect(await a).toBe(true);
    // Released in finally: the other replica can take it now.
    expect(await withSessionLock(replicaB.$client, key, async () => true)).toBe(true);
  });

  test("no transaction is open while the job runs", async () => {
    const key = `charthouse:job:test-${randomUUID()}`;
    let states: { state: string | null; xact: boolean }[] = [];
    await withSessionLock(replicaA.$client, key, async () => {
      // Look from the other pool at replica A's sessions.
      states = await replicaB.$client<{ state: string | null; xact: boolean }[]>`
        select state, xact_start is not null as xact from pg_stat_activity
        where application_name = 'charthouse-jobs-test-a' and datname = current_database()`;
      return true;
    });
    expect(states.length).toBeGreaterThan(0);
    expect(states.some((s) => s.state === "idle in transaction" || s.xact)).toBe(false);
  });

  test("a throwing job still unlocks and returns the connection", async () => {
    const key = `charthouse:job:test-${randomUUID()}`;
    await expect(
      withSessionLock(replicaA.$client, key, async () => {
        throw new Error("scan blew up");
      }),
    ).rejects.toThrow("scan blew up");
    expect(await withSessionLock(replicaB.$client, key, async () => true)).toBe(true);
    // Every reserved connection went back: more claims than the pool size still work.
    for (let i = 0; i < 5; i++) expect(await withSessionLock(replicaA.$client, `${key}-${i}`, async () => true)).toBe(true);
  });

  test("keepalive pings the reserved connection during a long job", async () => {
    const key = `charthouse:job:test-${randomUUID()}`;
    expect(await withSessionLock(replicaA.$client, key, async () => (await Bun.sleep(60), true), 10)).toBe(true);
  });
});
