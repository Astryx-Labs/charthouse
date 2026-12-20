import { beforeEach, describe, expect, test } from "bun:test";

import { approve, createRollout, getRollout, previewRollout } from "./rollouts";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, cluster, org } from "./testing/fixtures";

describe.skipIf(!hasTestDb)("rollouts (database)", () => {
  beforeEach(async () => resetDb(await testDb()));

  test("a dev-only plan needs no approvals (pipeline) and is ready to start", async () => {
    const db = await testDb();
    const o = await org(db);
    const chart = await authoredChart(db, o.id, "billing-api", [{}, { values: { replicaCount: 3 } }]);
    await cluster(db, o.id, { name: "dev-a", environment: "dev" }, [{ chart: "billing-api", version: chart.versions[0]!.version }]);
    await cluster(db, o.id, { name: "prod-a", environment: "prod" }, [{ chart: "billing-api", version: chart.versions[0]!.version }]);

    const plan = await previewRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: { environments: ["dev"] } });
    expect(plan.targets.map((t) => t.name)).toEqual(["dev-a"]);
    expect(plan.blockedBy).toEqual([]);
    expect(plan.targets[0]!.valuesChanges.map((c) => c.path)).toContain("replicaCount");

    const { ref } = await createRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: { environments: ["dev"] } }, o.owner);
    const r = await getRollout(db, o.id, ref);
    expect(r.status).toBe("approved");
    expect(r.approvalsRequired).toBe(0);
  });

  test("prod in the same wave as its promotion source is refused", async () => {
    const db = await testDb();
    const o = await org(db, { members: [{ name: "Alice", role: "admin" }] });
    const chart = await authoredChart(db, o.id, "billing-api", [{}, {}]);
    await cluster(db, o.id, { name: "stg-a", environment: "staging" }, [{ chart: "billing-api", version: chart.versions[0]!.version }]);
    await cluster(db, o.id, { name: "prod-a", environment: "prod" }, [{ chart: "billing-api", version: chart.versions[0]!.version }]);

    const all = await previewRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: { waves: "single" } });
    expect(all.blockedBy.some((b) => /promotion evidence/.test(b))).toBe(true);
    await expect(createRollout(db, o.id, { chartId: chart.chartId, toVersionId: chart.versions[1]!.id, slice: { waves: "single" } }, o.owner)).rejects.toThrow(/Blocked by policy/);
  });
});
