import { beforeEach, describe, expect, test } from "bun:test";

import { schema } from "@charthouse/db";

import { listJobs, setJobEnabled } from "./automation";
import { organizationsFor, pausedOrgs } from "./org-jobs";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { org } from "./testing/fixtures";

describe.skipIf(!hasTestDb)("per-organization job switches (database)", () => {
  beforeEach(async () => resetDb(await testDb()));

  test("pausing a job in one organization leaves the others running", async () => {
    const db = await testDb();
    const a = await org(db, { name: "team-a" });
    const b = await org(db, { name: "team-b" });
    await db.insert(schema.jobState).values([
      { name: "auto-advance", intervalSeconds: 60, nextRunAt: new Date() },
      { name: "notifications", intervalSeconds: 30, nextRunAt: new Date() },
    ]);

    await setJobEnabled(db, a.id, "auto-advance", false, a.owner);
    expect([...(await pausedOrgs(db, "auto-advance"))]).toEqual([a.id]);
    expect(await organizationsFor(db, "auto-advance")).toEqual([b.id]);
    expect((await listJobs(db, a.id)).find((j) => j.name === "auto-advance")!.enabled).toBe(false);
    expect((await listJobs(db, b.id)).find((j) => j.name === "auto-advance")!.enabled).toBe(true);

    // Installation-level plumbing can't be switched off by one organization.
    await expect(setJobEnabled(db, a.id, "notifications", false, a.owner)).rejects.toThrow(/whole installation/);

    await setJobEnabled(db, a.id, "auto-advance", true, a.owner);
    expect(await organizationsFor(db, "auto-advance")).toEqual([a.id, b.id]);
  });
});
