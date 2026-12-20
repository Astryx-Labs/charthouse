/**
 * The promotions board and the promote check over real reports: candidates,
 * evidence (met, not yet), freezes, the single-environment case, and
 * organization scoping.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import type { Db } from "@charthouse/db";
import { schema } from "@charthouse/db";
import { eq } from "drizzle-orm";

import { createFreeze } from "./policies";
import { promotionBoard, promotionCheck } from "./promotions";
import { hasTestDb, resetDb, testDb } from "./testing/db";
import { authoredChart, cluster, HEALTHY, org } from "./testing/fixtures";

const HOUR = 3_600_000;

/** billing-api 0.1.0 and 0.2.0; staging runs 0.2.0 healthy, prod runs 0.1.0. */
async function pipelineFleet(db: Db, healthyForHours: number) {
  const o = await org(db);
  const chart = await authoredChart(db, o.id, "billing-api", [{}, {}]);
  const stg = await cluster(db, o.id, { name: "stg-a", environment: "staging" }, [{ chart: "billing-api", version: "0.2.0", health: HEALTHY }]);
  await cluster(db, o.id, { name: "prod-a", environment: "prod", driver: "argocd" }, [{ chart: "billing-api", version: "0.1.0", health: HEALTHY }]);
  await db
    .update(schema.observedReleases)
    .set({ updatedAt: new Date(Date.now() - healthyForHours * HOUR) })
    .where(eq(schema.observedReleases.clusterId, stg.id));
  return { o, chart };
}

describe.skipIf(!hasTestDb)("promotions (database)", () => {
  beforeEach(async () => resetDb(await testDb()));

  test("a version healthy long enough in staging is ready for prod", async () => {
    const db = await testDb();
    const { o, chart } = await pipelineFleet(db, 25);
    const board = await promotionBoard(db, o.id);
    expect(board.stages.map((s) => [s.name, s.clusters, s.evidenceFrom, s.evidenceRequired])).toEqual([
      ["staging", 1, null, false],
      ["prod", 1, "staging", true],
    ]);
    expect(board.stagesWithClusters).toBe(2);
    const [row] = board.rows;
    expect(row).toMatchObject({ chart: "billing-api", status: "ready", behind: true, newest: { version: "0.2.0" } });
    expect(row!.cells.map((c) => [c.environment, c.versions.map((v) => `${v.version}:${v.healthy}/${v.clusters}`)])).toEqual([
      ["staging", ["0.2.0:1/1"]],
      ["prod", ["0.1.0:1/1"]],
    ]);
    expect(row!.steps).toEqual([{ from: "staging", to: "prod", required: true, candidate: { version: "0.2.0", chartVersionId: chart.versions[1]!.id }, verdict: "ready", reasons: [], evidence: { qualified: 1, needed: 1, readyAt: null } }]);
    expect(board.counts).toEqual({ all: 1, ready: 1, held: 0, behind: 1 });
  });

  test("not healthy long enough, or frozen: held, with the reason", async () => {
    const db = await testDb();
    const { o } = await pipelineFleet(db, 1);
    let step = (await promotionBoard(db, o.id)).rows[0]!.steps[0]!;
    expect(step.verdict).toBe("held");
    expect(step.reasons.join(" ")).toMatch(/healthy in staging for ≥24 ?h on 0 of 1/);

    await createFreeze(db, o.id, { environment: "prod", startsAt: new Date(Date.now() - 60_000), endsAt: new Date(Date.now() + HOUR), reason: "quarter end" }, o.owner);
    const board = await promotionBoard(db, o.id);
    step = board.rows[0]!.steps[0]!;
    expect(step.reasons[0]).toMatch(/prod is frozen until .*quarter end/);
    expect(board.stages[1]!.frozen?.reason).toBe("quarter end");
  });

  test("the promote check gathers evidence, freezes, scan policy, approvals and targets", async () => {
    const db = await testDb();
    const { o, chart } = await pipelineFleet(db, 25);
    const check = await promotionCheck(db, o.id, { chartId: chart.chartId, chartVersionId: chart.versions[1]!.id, environment: "prod" });
    expect(check.source).toMatchObject({ from: "staging", required: true, clusters: 1, onVersion: 1, healthy: 1, failing: 0 });
    expect(check.evidence?.allowed).toBe(true);
    expect(check.freezes).toEqual({ active: [], upcoming: [] });
    expect(check.scan.decision).toBe("pass");
    expect(check.fleetPolicy).toEqual({ blocked: [], warnings: [] });
    expect(check.approvals).toBe(2);
    expect(check.crds).toMatchObject({ worst: null, moving: 1, changed: [], cantRollBack: [] });
    expect(check.compareAgainst).toEqual({ chartVersionId: chart.versions[0]!.id, version: "0.1.0" });
    expect(check.targets).toEqual([{ clusterId: expect.any(String), name: "prod-a", driver: "argocd", repo: null, runs: "0.1.0", moves: true }]);
  });

  test("one environment with clusters: cells are real, nothing to promote", async () => {
    const db = await testDb();
    const o = await org(db);
    await authoredChart(db, o.id, "podinfo", [{}, {}]);
    await cluster(db, o.id, { name: "k8s-prod", environment: "prod" }, [{ chart: "podinfo", version: "0.1.0", health: HEALTHY }]);
    const board = await promotionBoard(db, o.id);
    expect(board.stagesWithClusters).toBe(1);
    expect(board.rows[0]).toMatchObject({ status: "current", behind: true, steps: [] });
    expect(board.rows[0]!.cells[0]!.versions.map((v) => v.version)).toEqual(["0.1.0"]);
  });

  test("another organization's charts are neither listed nor checkable", async () => {
    const db = await testDb();
    const { chart } = await pipelineFleet(db, 25);
    const other = await org(db);
    expect((await promotionBoard(db, other.id)).rows).toEqual([]);
    await expect(promotionCheck(db, other.id, { chartId: chart.chartId, chartVersionId: chart.versions[1]!.id, environment: "prod" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
