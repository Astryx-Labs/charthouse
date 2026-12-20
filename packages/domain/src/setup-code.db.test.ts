/**
 * The first-owner setup code against a real database: issued only while no
 * user exists, wrong codes refused, single use, refused once a user exists,
 * released again when creating the owner fails, and safe under concurrency.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";

import { DomainError } from "./errors";
import { claimSetupCode, issueSetupCode, needsOwner, releaseSetupCodes } from "./setup-code";
import { hasTestDb, resetDb, testDb } from "./testing/db";

const reason = async (p: Promise<unknown>) => {
  try {
    await p;
    return "ok";
  } catch (err) {
    if (err instanceof DomainError) return (err.data as { reason: string }).reason;
    throw err;
  }
};

const addUser = (db: Db) => db.insert(schema.user).values({ id: randomUUID(), name: "Someone", email: `${randomUUID().slice(0, 8)}@example.test` });

describe.skipIf(!hasTestDb)("setup code (database)", () => {
  let db: Db;
  beforeEach(async () => {
    db = await testDb();
    await resetDb(db);
  });

  test("issued only while no user exists; only the hash is stored", async () => {
    expect(await needsOwner(db)).toBe(true);
    const code = await issueSetupCode(db);
    expect(code).toMatch(/^CHS-/);
    const rows = await db.select().from(schema.setupCodes);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(rows)).not.toContain(code!.replace(/-/g, "").slice(3));

    await addUser(db);
    expect(await issueSetupCode(db)).toBeNull();
    expect(await db.select().from(schema.setupCodes)).toHaveLength(0);
  });

  test("a wrong code is refused and consumes nothing", async () => {
    const code = (await issueSetupCode(db))!;
    expect(await reason(claimSetupCode(db, "CHS-0000-0000-0000-0000"))).toBe("invalid");
    expect(await reason(claimSetupCode(db, "not a code"))).toBe("invalid");
    expect(await reason(claimSetupCode(db, code.toLowerCase()))).toBe("ok");
  });

  test("single use: a second claim is refused, with any code", async () => {
    const a = (await issueSetupCode(db))!;
    const b = (await issueSetupCode(db))!; // a second replica's code
    expect(await reason(claimSetupCode(db, b))).toBe("ok");
    expect(await reason(claimSetupCode(db, b))).toBe("used");
    expect(await reason(claimSetupCode(db, a))).toBe("used");
  });

  test("refused once any user exists, even with the right code", async () => {
    const code = (await issueSetupCode(db))!;
    await addUser(db);
    expect(await reason(claimSetupCode(db, code))).toBe("owner-exists");
  });

  test("released when the owner couldn't be created, but never after a user exists", async () => {
    const code = (await issueSetupCode(db))!;
    await claimSetupCode(db, code);
    await releaseSetupCodes(db);
    expect(await reason(claimSetupCode(db, code))).toBe("ok");
    await addUser(db);
    await releaseSetupCodes(db);
    expect(await reason(claimSetupCode(db, code))).toBe("owner-exists");
  });

  test("concurrent claims with the right code: exactly one wins", async () => {
    const code = (await issueSetupCode(db))!;
    const results = await Promise.all(Array.from({ length: 5 }, () => reason(claimSetupCode(db, code))));
    expect(results.filter((r) => r === "ok")).toHaveLength(1);
    expect(results.filter((r) => r === "used")).toHaveLength(4);
  });

  test("with no code issued, nothing matches", async () => {
    expect(await reason(claimSetupCode(db, "CHS-0000-0000-0000-0000"))).toBe("invalid");
  });
});
