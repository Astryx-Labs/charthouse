/** The installation-wide counts behind the API's Prometheus gauges. */
import { beforeEach, describe, expect, test } from "bun:test";

import { schema } from "@charthouse/db";
import { eq } from "drizzle-orm";

import { operationalCounts } from "./ops-metrics";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, cluster, org } from "./testing/fixtures";

describe.skipIf(!hasTestDb)("operational counts (database)", () => {
  beforeEach(async () => resetDb(await testDb()));

  test("rollouts by state, scan queue, outbox and agent states across organizations", async () => {
    const db = await testDb();
    const a = await org(db);
    const b = await org(db);
    const chart = await authoredChart(db, a.id, "web");
    const v = chart.versions[0]!.id;
    for (const [i, status] of (["running", "running", "done"] as const).entries()) {
      await db.insert(schema.rollouts).values({ organizationId: a.id, ref: `R-${i}`, chartId: chart.chartId, toVersionId: v, status, severity: "safe", approvalsRequired: 1, plan: {}, createdBy: "u", createdByName: "U" });
    }
    await db.insert(schema.chartVersionScans).values({ chartVersionId: v, status: "queued" });
    await cluster(db, a.id, { name: "reporting" });
    const silent = await cluster(db, b.id, { name: "silent" });
    await db.update(schema.clusters).set({ lastSeenAt: new Date(Date.now() - 3 * 3_600_000) }).where(eq(schema.clusters.id, silent.id));
    const never = await cluster(db, b.id, { name: "never" });
    await db.update(schema.clusters).set({ lastSeenAt: null }).where(eq(schema.clusters.id, never.id));
    const gone = await cluster(db, b.id, { name: "gone" });
    await db.update(schema.clusters).set({ deregisteredAt: new Date() }).where(eq(schema.clusters.id, gone.id));

    const c = await operationalCounts(db);
    expect(Object.fromEntries(c.rollouts.map((r) => [r.state, r.count]))).toEqual({ running: 2, done: 1 });
    expect(c.scanQueue).toEqual([
      { kind: "chart_version", count: 1 },
      { kind: "image", count: 0 },
    ]);
    expect(Object.fromEntries(c.clusters.map((r) => [r.agent, r.count]))).toEqual({ reporting: 1, silent: 1, never: 1 });
    expect(c.outbox).toEqual([]);
  });
});
